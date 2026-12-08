import concurrent.futures
from dataclasses import replace
from datetime import datetime, timedelta, timezone
from io import BytesIO
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4
from zoneinfo import ZoneInfo

from fastapi.testclient import TestClient
import numpy as np
from PIL import Image

from backend.runtime.app import create_app
from backend.runtime.assets import MODEL_ID
from backend.runtime.errors import AppError
from backend.runtime.gallery import Gallery
from backend.runtime.settings import Settings
from backend.runtime.store import replace_profile
from backend.runtime.vision import (
    Analysis,
    AnalyzedFace,
    BatchAnalysis,
    Face,
    Vision,
    align,
    context_crop,
    decode,
    decode_fast,
    face_proximity_score,
)


class FakeVision:
    model_id = MODEL_ID
    dimensions = 512
    ready = True

    def __init__(self):
        self.count = 1
        self.spoof = False
        self.vector = np.eye(1, 512, dtype=np.float32).ravel()
        self.calls = 0
        self.color = 120

    def warm_up(self):
        self.ready = True

    def analyze(self, raw, *, liveness=True):
        self.calls += 1
        if self.spoof and liveness:
            raise AppError("spoof_detected", "Chưa xác minh được khuôn mặt thật.", 403)
        image = np.full((192, 192, 3), self.color, dtype=np.uint8)
        return Analysis(image, tuple(Face((10, 180, 180, 10), self.vector.copy()) for _ in range(self.count)), {})


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.settings = Settings(data_dir=Path(self.temp.name))
        self.now = datetime(2026, 11, 14, 8, 30, tzinfo=ZoneInfo(self.settings.timezone))
        self.vision = FakeVision()
        self.client = self.start()

    def start(self, settings=None):
        client = TestClient(create_app(settings or self.settings, vision=self.vision, clock=lambda: self.now))
        client.__enter__()
        return client

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self.temp.cleanup()

    def enroll(self, name="  Nguyễn   Kiểm Thử ", consent="true", count=1):
        return self.client.post(
            "/api/employees",
            data={"name": name, "consent": consent},
            files=[("image", (f"test{i}.jpg", b"fake", "image/jpeg")) for i in range(count)],
        )

    def punch(self, request_id=None, action="auto", client=None):
        return (client or self.client).post(
            "/api/recognize",
            data={"request_id": str(request_id or uuid4()), "action": action},
            files={"image": ("frame.jpg", b"fake", "image/jpeg")},
        )

    def test_custom_employee_code_and_validation(self):
        def register(code, name):
            return self.client.post("/api/employees", data={"name": name, "consent": "true", "employee_code": code}, files={"image": ("test.jpg", b"fake", "image/jpeg")})
        self.assertEqual(register("bad code", "Invalid").json()["code"], "invalid_employee_id")
        saved = register("NV001", "First")
        self.assertEqual(saved.status_code, 201)
        self.assertEqual(saved.json()["employee_id"], "NV001")
        self.assertEqual(self.client.get("/api/employees").json()[0]["employee_id"], "NV001")
        self.vision.vector = np.roll(self.vision.vector, 1)
        self.assertEqual(register("NV001", "Second").status_code, 409)

    def test_uptime_probe_supports_get_and_head_without_database_or_inference(self):
        core = self.client.app.state.core
        with patch.object(core.store, "check_health", side_effect=AssertionError("Liveness must not query storage")):
            get = self.client.get("/healthz")
            head = self.client.head("/healthz", headers={"User-Agent": "UptimeRobot/2.0"})
        self.assertEqual(get.status_code, 200)
        self.assertEqual(get.json(), {"status": "ok"})
        self.assertEqual(head.status_code, 200)
        self.assertEqual(head.content, b"")
        self.assertEqual(head.headers["content-length"], get.headers["content-length"])
        self.assertEqual(self.vision.calls, 0)

    def test_complete_flow_uses_receipt_and_preserves_first_times(self):
        self.assertEqual(self.enroll(count=3).status_code, 201)
        key = str(uuid4())
        arrival = self.punch(key)
        self.assertEqual(arrival.status_code, 200, arrival.text)
        first = arrival.json()["attendance"][0]
        self.assertTrue(first["is_arrive"])
        self.assertEqual(first["arrived_at"], self.now.isoformat())
        self.assertIsNone(first["departed_at"])
        self.now += timedelta(hours=8)
        replay = self.punch(key).json()
        self.assertEqual(replay["attendance"][0], first)
        self.assertTrue(replay["replayed"])
        checkout = self.punch().json()["attendance"][0]
        self.assertEqual(checkout["arrived_at"], first["arrived_at"])
        self.assertEqual(checkout["departed_at"], self.now.isoformat())
        self.now += timedelta(hours=1)
        self.assertEqual(self.punch().json()["attendance"][0], checkout)
        self.assertEqual(len(list(self.settings.data_dir.rglob("*.jpg"))), 0)

    def test_guided_enrollment_requires_all_named_poses_and_consent(self):
        import json

        poses = ["front", "left", "right", "up", "down"]

        def submit(count=5, labels=poses, consent="true"):
            return self.client.post(
                "/api/employees",
                data={
                    "name": "Guided Synthetic",
                    "consent": consent,
                    "capture_mode": "guided",
                    "pose_labels": json.dumps(labels),
                },
                files=[("image", (f"{i}.jpg", b"fake", "image/jpeg")) for i in range(count)],
            )

        self.assertEqual(submit(4).json()["code"], "pose_set")
        self.assertEqual(submit(labels=["front"] * 5).json()["code"], "pose_set")
        self.assertEqual(submit(consent="false").json()["code"], "consent_required")
        self.assertEqual(self.client.app.state.core.store.list_employees(), [])
        self.assertEqual(submit().json()["template_count"], 5)

    def test_guided_error_identifies_bad_image_and_never_writes_partial_profile(self):
        import json

        original = self.vision.analyze
        calls = []

        def analyze(raw, **kwargs):
            calls.append(raw)
            if len(calls) == 3:
                raise AppError("face_blurry", "Ảnh đang mờ.")
            return original(raw, **kwargs)

        with patch.object(self.vision, "analyze", side_effect=analyze):
            result = self.client.post(
                "/api/employees",
                data={
                    "name": "Guided Synthetic",
                    "consent": "true",
                    "capture_mode": "guided",
                    "pose_labels": json.dumps(["front", "left", "right", "up", "down"]),
                },
                files=[("image", (f"{i}.jpg", b"fake", "image/jpeg")) for i in range(5)],
            )
        self.assertEqual(result.json()["image_index"], 2)
        self.assertEqual(result.json()["code"], "face_blurry")
        self.assertEqual(self.client.app.state.core.store.list_employees(), [])

    def validate_photo(self, *, pose="front", consent="true", raw=b"candidate", reference=None):
        files = [("image", ("candidate.jpg", raw, "image/jpeg"))]
        if reference is not None:
            files.append(("reference", ("front.jpg", reference, "image/jpeg")))
        return self.client.post("/api/enrollment/validate", data={"pose": pose, "consent": consent}, files=files)

    def test_preflight_policy_and_success_are_stateless_without_biometric_leaks(self):
        policy = self.client.get("/api/enrollment/policy").json()
        self.assertEqual(policy["version"], "face-quality-v2")
        self.assertEqual(policy["crop_size"], 128)
        self.assertEqual(policy["min_sharpness"], self.settings.min_sharpness)
        core = self.client.app.state.core
        snapshot = core.gallery.snapshot()
        with patch.object(self.vision, "analyze", wraps=self.vision.analyze) as analyze:
            front = self.validate_photo()
            side = self.validate_photo(pose="left", reference=b"front")
        self.assertEqual(front.status_code, 200, front.text)
        self.assertFalse(front.json()["reference_checked"])
        self.assertEqual(side.json()["pose"], "left")
        self.assertTrue(side.json()["reference_checked"])
        self.assertTrue(all(call.kwargs == {"liveness": False} for call in analyze.call_args_list))
        self.assertEqual(len(analyze.call_args_list), 3)
        self.assertIs(core.gallery.snapshot(), snapshot)
        self.assertEqual(core.store.list_employees(), [])
        self.assertEqual(core.store.list_attendance(self.now.date().isoformat()), [])
        self.assertFalse(list(self.settings.data_dir.rglob("*.jpg")))
        self.assertNotIn("embedding", side.text)
        self.assertNotIn("face_encoding", side.text)

    def test_preflight_requires_consent_reference_and_admin(self):
        before = self.vision.calls
        self.assertEqual(self.validate_photo(consent="false").json()["code"], "consent_required")
        self.assertEqual(self.validate_photo(pose="left").json()["code"], "reference_required")
        self.assertEqual(self.vision.calls, before)
        settings = replace(
            self.settings, data_dir=self.settings.data_dir / "auth", admin_key="a" * 32, kiosk_key="k" * 32
        )
        with TestClient(create_app(settings, vision=self.vision)) as client:
            for key, status in [(None, 401), ("k" * 32, 403), ("a" * 32, 200)]:
                headers = {"Authorization": "Bearer " + key} if key else {}
                self.assertEqual(client.get("/api/enrollment/policy", headers=headers).status_code, status)
                response = client.post(
                    "/api/enrollment/validate",
                    headers=headers,
                    data={"consent": "true"},
                    files={"image": ("a.jpg", b"fake", "image/jpeg")},
                )
                self.assertEqual(response.status_code, status)

    def test_preflight_rejects_quality_and_wrong_identity_before_counting_sample(self):
        with patch.object(self.vision, "analyze", side_effect=AppError("face_blurry", "Ảnh đang mờ.")):
            self.assertEqual(self.validate_photo().json()["code"], "face_blurry")
        original = self.vision.analyze

        def analyze(raw, **kwargs):
            self.vision.vector = np.eye(1, 512, k=1 if raw == b"other" else 0, dtype=np.float32).ravel()
            return original(raw, **kwargs)

        with patch.object(self.vision, "analyze", side_effect=analyze):
            result = self.validate_photo(pose="right", raw=b"other", reference=b"front")
            self.assertEqual(result.json()["code"], "different_faces")
            # Retaking front must compare too, otherwise the other slots become stale.
            self.assertEqual(self.validate_photo(raw=b"other", reference=b"front").json()["code"], "different_faces")
        self.assertEqual(self.client.app.state.core.store.list_employees(), [])
        self.assertEqual(self.validate_photo().status_code, 200)

    def test_preflight_has_bounded_concurrency_and_releases_lock_after_failure(self):
        core = self.client.app.state.core
        core._preflight_lock.acquire()
        try:
            response = self.validate_photo()
            self.assertEqual(response.status_code, 429)
            self.assertEqual(response.headers["Retry-After"], "1")
        finally:
            core._preflight_lock.release()
        with patch.object(self.vision, "analyze", side_effect=AppError("face_blurry", "Ảnh đang mờ.")):
            self.assertEqual(self.validate_photo().status_code, 422)
        self.assertEqual(self.validate_photo().status_code, 200)

    def test_final_save_revalidates_even_after_successful_preflight(self):
        self.assertEqual(self.validate_photo().status_code, 200)
        with patch.object(self.vision, "analyze", side_effect=AppError("face_blurry", "Ảnh đang mờ.")):
            self.assertEqual(self.enroll().json()["code"], "face_blurry")
        self.assertEqual(self.client.app.state.core.store.list_employees(), [])

    def test_preflight_invalid_reference_requires_restart_and_releases_inference(self):
        original = self.vision.analyze

        def analyze(raw, **kwargs):
            if raw == b"bad-reference":
                raise AppError("face_blurry", "Ảnh đang mờ.")
            return original(raw, **kwargs)

        with patch.object(self.vision, "analyze", side_effect=analyze):
            result = self.validate_photo(pose="left", reference=b"bad-reference")
        self.assertEqual(result.json()["code"], "reference_invalid")
        self.assertEqual(self.validate_photo().status_code, 200)
        self.assertEqual(self.client.app.state.core.store.list_employees(), [])

    def test_enrollment_identity_switch_returns_index_and_no_partial_profile(self):
        original = self.vision.analyze
        calls = []

        def analyze(raw, **kwargs):
            calls.append(raw)
            if len(calls) == 2:
                self.vision.vector = np.eye(1, 512, k=1, dtype=np.float32).ravel()
            return original(raw, **kwargs)

        with patch.object(self.vision, "analyze", side_effect=analyze):
            result = self.enroll(count=3)
        self.assertEqual(result.json()["code"], "different_faces")
        self.assertEqual(result.json()["image_index"], 1)
        self.assertEqual(self.client.app.state.core.store.list_employees(), [])

    def test_duplicate_click_does_not_immediately_check_out(self):
        self.enroll()
        self.punch()
        self.now += timedelta(seconds=1)
        result = self.punch().json()
        self.assertIsNone(result["attendance"][0]["departed_at"])
        self.assertEqual(result["attendance_updated"], [])
        self.assertEqual(len(list(self.settings.data_dir.rglob("*.jpg"))), 0)

    def test_receipt_survives_restart_and_skips_model(self):
        self.enroll()
        key = str(uuid4())
        first = self.punch(key).json()
        self.client.__exit__(None, None, None)
        self.client = self.start()
        self.vision.spoof = True
        before = self.vision.calls
        replay = self.punch(key)
        self.assertEqual(replay.status_code, 200)
        self.assertEqual(replay.json()["attendance"], first["attendance"])
        self.assertEqual(self.vision.calls, before)

    def test_spoof_does_not_create_pending_or_attendance(self):
        self.enroll()
        self.vision.spoof = True
        self.assertEqual(self.punch().status_code, 403)
        core = self.client.app.state.core
        with core.store.connection() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM punch_requests").fetchone()[0], 0)
        self.assertFalse(self.client.get("/api/employees").json()[0]["is_arrive"])

    def test_no_face_unknown_and_multiple_faces_do_not_write(self):
        self.enroll()
        self.vision.count = 0
        self.assertEqual(self.punch().json()["status"], "unmatched")
        self.vision.count = 2
        self.assertEqual(self.punch().status_code, 422)
        self.vision.count = 1
        self.vision.vector = np.roll(self.vision.vector, 1)
        self.assertEqual(self.punch().json()["status"], "unmatched")
        self.assertFalse(self.client.get("/api/employees").json()[0]["is_arrive"])

    def test_punch_does_not_save_photo(self):
        self.enroll()
        photos = self.client.app.state.core.photos
        with patch.object(photos, "save", side_effect=AssertionError("photo must not be saved")):
            self.assertEqual(self.punch().json()["status"], "confirmed")
        self.assertEqual(list(self.settings.data_dir.rglob("*.jpg")), [])

    def test_db_failure_keeps_pending_and_retry_finishes_once(self):
        self.enroll()
        key = str(uuid4())
        store = self.client.app.state.core.store
        with patch.object(store, "complete", side_effect=AppError("storage_unavailable", "Unavailable", 503)):
            self.assertEqual(self.punch(key).status_code, 503)
        self.assertEqual(self.client.get(f"/api/recognition-requests/{key}").json()["status"], "pending")
        self.assertEqual(self.punch(key).json()["status"], "confirmed")
        self.assertEqual(list(self.settings.data_dir.rglob("*.jpg")), [])

    def test_concurrent_distinct_intents_do_not_turn_arrival_into_departure(self):
        self.enroll()

        def call(_):
            return self.punch().status_code

        with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
            results = list(pool.map(call, range(8)))
        self.assertTrue(all(code in (200, 409) for code in results), results)
        row = self.client.get("/api/employees").json()[0]
        self.assertTrue(row["is_arrive"])
        self.assertIsNone(row["departed_at"])

    def test_expired_pending_is_abandoned_and_late_completion_rejected(self):
        self.enroll()
        first_id, second_id = str(uuid4()), str(uuid4())
        store = self.client.app.state.core.store
        context = {"faces": [], "distance": 0.1}
        first = store.reserve(first_id, "emp_001", "auto", self.now, MODEL_ID, context)
        self.now += timedelta(seconds=121)
        store.reserve(second_id, "emp_001", "auto", self.now, MODEL_ID, context)
        self.assertEqual(first["status"], "pending")
        with self.assertRaises(AppError):
            store.complete(first_id, "photo")

    def test_require_consent_uuid_and_valid_upload(self):
        self.assertEqual(self.enroll(consent="false").status_code, 422)
        self.assertEqual(self.enroll(count=6).status_code, 422)
        self.assertEqual(
            self.client.post("/api/recognize", files={"image": ("a.jpg", b"a", "image/jpeg")}).status_code, 422
        )
        self.assertEqual(
            self.client.post(
                "/api/employees",
                data={"name": "X", "consent": "true"},
                files={"image": ("x.svg", b"x", "image/svg+xml")},
            ).status_code,
            415,
        )

    def test_no_vectors_or_keys_in_public_response(self):
        self.enroll()
        response = self.client.get("/api/employees")
        self.assertEqual(response.json()[0]["name"], "Nguyễn Kiểm Thử")
        for forbidden in ("face_encoding", "face_templates", "face_profiles", "API_KEY"):
            self.assertNotIn(forbidden, response.text)
        self.assertEqual(response.headers["cache-control"], "no-store")

    def test_gallery_cached_on_punch_and_list_paths(self):
        self.enroll()
        with patch.object(
            self.client.app.state.core.store,
            "list_employees",
            side_effect=AssertionError("gallery fetched during request"),
        ):
            self.assertEqual(self.punch().status_code, 200)
            self.assertEqual(self.client.get("/api/employees").status_code, 200)

    def test_kiosk_cannot_read_other_employees_or_admin_endpoints_but_can_identify(self):
        self.client.__exit__(None, None, None)
        admin, kiosk = "a" * 32, "k" * 32
        self.client = self.start(replace(self.settings, admin_key=admin, kiosk_key=kiosk))
        self.assertEqual(self.client.get("/api/employees").status_code, 401)
        self.assertEqual(self.client.get("/api/identify/status").status_code, 401)
        self.assertEqual(self.client.get("/api/me").status_code, 401)

        self.client.headers["Authorization"] = "Bearer " + kiosk
        self.assertEqual(self.client.get("/api/session").json()["role"], "kiosk")
        self.assertEqual(
            self.client.get("/api/identify/status").json(),
            {
                "has_employees": False,
                "has_compatible_employees": False,
                "recognition_mode": "nearest",
                "max_identify_faces": 1,
            },
        )
        self.assertEqual(self.enroll().status_code, 403)
        self.assertEqual(self.client.get("/api/employees").status_code, 403)
        self.assertEqual(self.client.get("/api/attendance").status_code, 403)
        self.assertEqual(self.client.get("/api/attendance/records").status_code, 403)
        self.assertEqual(self.client.get("/api/attendance/records", params={"start": "2026-11-01"}).status_code, 403)
        self.assertEqual(self.punch().status_code, 403)
        self.assertEqual(self.client.get(f"/api/recognition-requests/{uuid4()}").status_code, 403)

        self.client.headers["Authorization"] = "Bearer " + admin
        self.assertEqual(self.enroll().status_code, 201)
        self.assertEqual(self.client.get("/api/employees").status_code, 200)
        self.assertEqual(self.client.get("/api/attendance").status_code, 200)
        self.assertEqual(self.client.get("/api/attendance/records", params={"start": "2026-11-01"}).status_code, 200)

        self.client.headers["Authorization"] = "Bearer " + kiosk
        self.assertEqual(
            self.client.get("/api/identify/status").json(),
            {
                "has_employees": True,
                "has_compatible_employees": True,
                "recognition_mode": "nearest",
                "max_identify_faces": 1,
            },
        )
        identified = self.client.post("/api/identify", files={"image": ("frame.jpg", b"fake", "image/jpeg")})
        self.assertEqual(identified.status_code, 200)
        self.assertEqual(identified.json()["status"], "identified")

    def test_attendance_records_list_only_saved_punches_without_private_fields(self):
        self.assertEqual(self.client.get("/api/attendance/records").json()["records"], [])
        self.enroll()
        self.assertEqual(self.client.get("/api/attendance/records").json()["records"], [])
        self.punch()
        self.now += timedelta(hours=8)
        self.punch()
        previous = self.now
        self.now += timedelta(days=1)
        self.punch()
        today = self.client.get("/api/attendance/records").json()
        self.assertEqual([row["status"] for row in today["records"]], ["working"])
        history = self.client.get(
            "/api/attendance/records", params={"start": previous.date().isoformat(), "end": self.now.date().isoformat()}
        ).json()
        self.assertEqual([row["status"] for row in history["records"]], ["working", "completed"])
        self.assertFalse(history["truncated"])
        row = history["records"][1]
        self.assertEqual(set(row), {"attendance_date", "employee_id", "name", "arrived_at", "departed_at", "status"})
        self.assertEqual(row["name"], "Nguyễn Kiểm Thử")
        self.assertEqual(self.client.get("/api/attendance/records", params={"start": "2026-11-20", "end": "2026-11-01"}).status_code, 422)
        self.assertEqual(self.client.get("/api/attendance/records", params={"start": "2026-01-01", "end": "2026-12-31"}).status_code, 422)

    def test_identify_does_not_write_attendance_and_enforces_liveness(self):
        self.enroll(name="Alice")
        self.vision.spoof = True
        self.assertEqual(
            self.client.post("/api/identify", files={"image": ("frame.jpg", b"fake", "image/jpeg")}).status_code, 403
        )
        self.vision.spoof = False
        self.vision.count = 2
        self.assertEqual(
            self.client.post("/api/identify", files={"image": ("frame.jpg", b"fake", "image/jpeg")}).status_code, 422
        )
        self.vision.count = 1
        self.vision.vector = np.roll(self.vision.vector, 1)
        unmatched = self.client.post("/api/identify", files={"image": ("frame.jpg", b"fake", "image/jpeg")}).json()
        self.assertEqual(unmatched["status"], "unmatched")
        self.assertIsNone(unmatched["session_token"])
        self.vision.vector = np.eye(1, 512, dtype=np.float32).ravel()
        identified = self.client.post("/api/identify", files={"image": ("frame.jpg", b"fake", "image/jpeg")}).json()
        self.assertEqual(identified["status"], "identified")
        self.assertTrue(identified["session_token"])
        self.assertFalse(identified["employee"]["is_arrive"])
        self.assertEqual(self.client.app.state.core.store.list_attendance(self.now.date().isoformat()), [])
        with self.client.app.state.core.store.connection() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM punch_requests").fetchone()[0], 0)

    def test_personal_session_isolates_employees_and_binds_punch_and_history(self):
        self.client.__exit__(None, None, None)
        admin, kiosk = "a" * 32, "k" * 32
        self.client = self.start(replace(self.settings, admin_key=admin, kiosk_key=kiosk))
        self.client.headers["Authorization"] = "Bearer " + admin
        alice_id = self.enroll(name="Alice").json()["employee_id"]
        alice_vec = self.vision.vector.copy()
        self.vision.vector = np.roll(alice_vec, 1)
        bob_id = self.enroll(name="Bob").json()["employee_id"]
        bob_vec = self.vision.vector.copy()

        self.client.headers["Authorization"] = "Bearer " + kiosk
        self.vision.vector = alice_vec
        token_a = self.client.post("/api/identify", files={"image": ("a.jpg", b"fake", "image/jpeg")}).json()["session_token"]
        self.vision.vector = bob_vec
        token_b = self.client.post("/api/identify", files={"image": ("b.jpg", b"fake", "image/jpeg")}).json()["session_token"]
        hdr_a = {"X-Employee-Session": token_a}
        hdr_b = {"X-Employee-Session": token_b}

        # Alice cannot forge employee_id or check out before checking in.
        self.assertEqual(
            self.client.post(
                "/api/me/punch",
                headers=hdr_a,
                json={"request_id": str(uuid4()), "action": "in", "employee_id": bob_id},
            ).status_code,
            422,
        )
        refused = self.client.post(
            "/api/me/punch", headers=hdr_a, json={"request_id": str(uuid4()), "action": "out"}
        )
        self.assertEqual((refused.status_code, refused.json()["code"]), (422, "arrival_required"))

        # Alice checks in idempotently, waits cooldown, then checks out.
        req_a = str(uuid4())
        in_a = self.client.post("/api/me/punch", headers=hdr_a, json={"request_id": req_a, "action": "in"}).json()
        self.assertEqual(in_a["attendance"][0]["employee_id"], alice_id)
        self.assertEqual(
            self.client.post("/api/me/punch", headers=hdr_a, json={"request_id": req_a, "action": "in"}).json()["attendance"],
            in_a["attendance"],
        )
        early = self.client.post("/api/me/punch", headers=hdr_a, json={"request_id": str(uuid4()), "action": "out"})
        self.assertEqual((early.status_code, early.json()["code"]), (409, "punch_too_soon"))
        self.now += timedelta(seconds=self.settings.min_punch_interval_seconds)
        out_a = self.client.post("/api/me/punch", headers=hdr_a, json={"request_id": str(uuid4()), "action": "out"}).json()
        self.assertEqual(out_a["action"], "out")
        self.assertEqual(out_a["attendance"][0]["employee_id"], alice_id)

        # Bob checks in; Alice cannot see Bob's history or receipt or reuse Bob's request_id.
        req_b = str(uuid4())
        in_b = self.client.post("/api/me/punch", headers=hdr_b, json={"request_id": req_b, "action": "in"}).json()
        self.assertEqual(in_b["attendance"][0]["employee_id"], bob_id)

        alice_history = self.client.get(
            "/api/me/attendance/records", headers=hdr_a, params={"employee_id": bob_id}
        ).json()
        self.assertEqual([row["employee_id"] for row in alice_history["records"]], [alice_id])
        bob_history = self.client.get(
            "/api/me/attendance/records", headers=hdr_b, params={"employee_id": alice_id}
        ).json()
        self.assertEqual([row["employee_id"] for row in bob_history["records"]], [bob_id])
        self.assertEqual(
            self.client.get(f"/api/me/punch-requests/{req_b}", headers=hdr_a).json()["status"], "not_found"
        )
        self.assertEqual(
            self.client.post("/api/me/punch", headers=hdr_a, json={"request_id": req_b, "action": "in"}).status_code,
            409,
        )
        self.assertEqual(
            self.client.get(f"/api/me/punch-requests/{req_b}", headers=hdr_b).json()["status"], "confirmed"
        )

        # Personal token bound to kiosk station cannot be replayed on an admin station.
        self.client.headers["Authorization"] = "Bearer " + admin
        self.assertEqual(self.client.get("/api/me", headers=hdr_b).status_code, 401)

    def test_personal_session_expiry_and_logout_revocation(self):
        self.enroll(name="Alice")
        self.assertEqual(self.client.get("/api/me").status_code, 401)
        self.assertEqual(self.client.get("/api/me", headers={"X-Employee-Session": "invalid-token-123456"}).status_code, 401)

        token = self.client.post("/api/identify", files={"image": ("a.jpg", b"fake", "image/jpeg")}).json()["session_token"]
        hdr = {"X-Employee-Session": token}
        self.assertEqual(self.client.get("/api/me", headers=hdr).status_code, 200)
        self.now += timedelta(seconds=self.settings.personal_session_ttl_seconds)
        expired = self.client.get("/api/me", headers=hdr)
        self.assertEqual((expired.status_code, expired.json()["code"]), (401, "personal_session_expired"))
        self.assertEqual(
            self.client.post("/api/me/punch", headers=hdr, json={"request_id": str(uuid4()), "action": "in"}).status_code,
            401,
        )

        token2 = self.client.post("/api/identify", files={"image": ("a.jpg", b"fake", "image/jpeg")}).json()["session_token"]
        hdr2 = {"X-Employee-Session": token2}
        self.assertEqual(self.client.post("/api/me/logout", headers=hdr2).json()["status"], "logged_out")
        self.assertEqual(self.client.get("/api/me", headers=hdr2).status_code, 401)
        self.assertEqual(self.client.get("/api/me/attendance/records", headers=hdr2).status_code, 401)

    def test_production_accepts_configured_short_keys_with_distinct_roles(self):
        admin_key = "testAdmin@"
        kiosk_key = "testKiosk@"
        env = {
            "APP_ENV": "production",
            "FACE_DATA_DIR": self.temp.name,
            "FACE_PRODUCTION_API_KEY_MIN_LENGTH": "10",
            "FACE_ADMIN_API_KEY": admin_key,
            "FACE_KIOSK_API_KEY": kiosk_key,
        }
        with patch.dict("os.environ", env, clear=True), patch("dotenv.load_dotenv"):
            settings = Settings.from_env()

        self.client.__exit__(None, None, None)
        self.client = self.start(settings)
        admin_headers = {"Authorization": f"Bearer {admin_key}"}
        kiosk_headers = {"Authorization": f"Bearer {kiosk_key}"}
        self.assertEqual(self.client.get("/api/session").status_code, 401)
        self.assertEqual(self.client.get("/api/session", headers=admin_headers).json()["role"], "admin")
        self.assertEqual(self.client.get("/api/session", headers=kiosk_headers).json()["role"], "kiosk")
        self.assertEqual(self.client.get("/api/employees", headers=kiosk_headers).status_code, 403)

        with self.assertRaisesRegex(ValueError, "FACE_PRODUCTION_API_KEY_MIN_LENGTH"):
            replace(settings, production_api_key_min_length=9)
        with self.assertRaisesRegex(ValueError, "FACE_ADMIN_API_KEY of at least 10"):
            replace(settings, admin_key=admin_key[:-1])
        with self.assertRaisesRegex(ValueError, "FACE_KIOSK_API_KEY must be distinct and at least 10"):
            replace(settings, kiosk_key=kiosk_key[:-1])
        with self.assertRaisesRegex(ValueError, "FACE_KIOSK_API_KEY must be distinct"):
            replace(settings, kiosk_key=admin_key)
        with self.assertRaisesRegex(ValueError, "FACE_ADMIN_API_KEY of at least 32"):
            replace(settings, production_api_key_min_length=32)

    def test_production_public_kiosk_opt_in_opens_attendance_while_protecting_admin_and_privacy(self):
        admin_key = "AdminSecretKey_Production_123456"
        kiosk_key = "KioskSecretKey_Production_123456"
        env = {
            "APP_ENV": "production",
            "STORAGE_BACKEND": "sqlite",
            "FACE_DATA_DIR": str(self.settings.data_dir),
            "FACE_ADMIN_API_KEY": admin_key,
            "FACE_KIOSK_API_KEY": kiosk_key,
            "FACE_PUBLIC_KIOSK": "true",
        }
        with patch.dict("os.environ", env, clear=True), patch("dotenv.load_dotenv"):
            settings = Settings.from_env()
        self.assertTrue(settings.public_kiosk)

        with patch.dict("os.environ", {**env, "FACE_PUBLIC_KIOSK": "maybe"}, clear=True), patch("dotenv.load_dotenv"):
            with self.assertRaisesRegex(ValueError, "FACE_PUBLIC_KIOSK must be true or false"):
                Settings.from_env()

        with patch.dict("os.environ", {**env, "FACE_PUBLIC_KIOSK": ""}, clear=True), patch("dotenv.load_dotenv"):
            self.assertFalse(Settings.from_env().public_kiosk)

        client = self.start(settings)
        try:
            admin_headers = {"Authorization": f"Bearer {admin_key}"}
            kiosk_headers = {"Authorization": f"Bearer {kiosk_key}"}

            session_res = client.get("/api/session")
            self.assertEqual(session_res.status_code, 200)
            self.assertEqual(session_res.json(), {"role": "kiosk", "authentication_required": True})
            self.assertEqual(client.get("/api/identify/status").status_code, 200)
            self.assertEqual(client.get("/api/identify/status", headers=kiosk_headers).status_code, 200)

            self.assertEqual(client.get("/api/session", headers={"Authorization": "Bearer wrong-key"}).status_code, 401)
            self.assertEqual(client.get("/api/session", headers={"Authorization": "Token invalid"}).status_code, 401)

            admin_gets = (
                "/api/employees",
                "/api/attendance",
                "/api/attendance/records",
                "/api/enrollment/policy",
                f"/api/recognition-requests/{uuid4()}",
            )
            for path in admin_gets:
                self.assertEqual(client.get(path).status_code, 403, path)
                self.assertEqual(client.get(path, headers=kiosk_headers).status_code, 403, path)

            enroll_payload = {
                "data": {"name": "Nhân viên Kiosk", "consent": "true"},
                "files": {"image": ("enroll.jpg", b"fake", "image/jpeg")},
            }
            validate_files = {"image": ("check.jpg", b"fake", "image/jpeg")}
            self.assertEqual(client.post("/api/enrollment/validate", files=validate_files).status_code, 403)
            self.assertEqual(
                client.post("/api/enrollment/validate", headers=kiosk_headers, files=validate_files).status_code, 403
            )
            self.assertEqual(client.post("/api/employees", **enroll_payload).status_code, 403)
            self.assertEqual(client.post("/api/employees", headers=kiosk_headers, **enroll_payload).status_code, 403)
            self.assertEqual(client.put("/api/employees/emp-1/face", **enroll_payload).status_code, 403)
            self.assertEqual(
                client.post(
                    "/api/recognize",
                    data={"request_id": str(uuid4()), "action": "auto"},
                    files={"image": ("frame.jpg", b"fake", "image/jpeg")},
                ).status_code,
                403,
            )

            for path in (
                "/api/me",
                "/api/me/attendance/records",
                "/api/me/attendance/summary",
                f"/api/me/punch-requests/{uuid4()}",
            ):
                self.assertEqual(client.get(path).status_code, 401, path)
            self.assertEqual(
                client.post("/api/me/punch", json={"request_id": str(uuid4()), "action": "in"}).status_code,
                401,
            )

            admin_session = client.get("/api/session", headers=admin_headers)
            self.assertEqual(admin_session.status_code, 200)
            self.assertEqual(admin_session.json(), {"role": "admin", "authentication_required": True})
            enrolled = client.post("/api/employees", headers=admin_headers, **enroll_payload)
            self.assertEqual(enrolled.status_code, 201, enrolled.text)
            employee_id = enrolled.json()["employee_id"]
            self.assertEqual(len(client.get("/api/employees", headers=admin_headers).json()), 1)

            self.vision.spoof = True
            spoof_res = client.post("/api/identify", files={"image": ("spoof.jpg", b"fake", "image/jpeg")})
            self.assertEqual(spoof_res.status_code, 403)
            self.vision.spoof = False

            ident = client.post("/api/identify", files={"image": ("live.jpg", b"fake", "image/jpeg")})
            self.assertEqual(ident.status_code, 200, ident.text)
            emp_headers = {"X-Employee-Session": ident.json()["session_token"]}

            me_res = client.get("/api/me", headers=emp_headers)
            self.assertEqual(me_res.status_code, 200)
            self.assertEqual(me_res.json()["employee"]["employee_id"], employee_id)
            self.assertEqual(client.get("/api/me/attendance/records", headers=emp_headers).status_code, 200)
            self.assertEqual(client.get("/api/me/attendance/summary", headers=emp_headers).status_code, 200)

            punch_res = client.post(
                "/api/me/punch",
                headers=emp_headers,
                json={"request_id": str(uuid4()), "action": "in"},
            )
            self.assertEqual(punch_res.status_code, 200, punch_res.text)

            self.assertEqual(
                client.get("/api/me/attendance/summary", headers={**admin_headers, **emp_headers}).status_code,
                401,
            )
        finally:
            client.__exit__(None, None, None)

    def test_personal_monthly_summary_work_units_late_hours_and_employee_isolation(self):
        tz = ZoneInfo(self.settings.timezone)
        alice = self.vision.vector.copy()
        self.now = datetime(2026, 11, 1, 7, 0, 0, tzinfo=tz)
        self.enroll(name="Alice")
        bob = np.roll(alice, 1)
        self.vision.vector = bob
        self.enroll(name="Bob")

        self.vision.vector = alice
        for arrived_at, departed_at in (
            (datetime(2026, 11, 2, 7, 59, 59, tzinfo=tz), datetime(2026, 11, 2, 17, 5, 0, tzinfo=tz)),
            (datetime(2026, 11, 3, 8, 0, 0, tzinfo=tz), datetime(2026, 11, 3, 17, 0, 0, tzinfo=tz)),
            (datetime(2026, 11, 4, 8, 15, 0, tzinfo=tz), None),
            (datetime(2026, 11, 7, 8, 30, 0, tzinfo=tz), datetime(2026, 11, 7, 12, 0, 0, tzinfo=tz)),
            (datetime(2026, 11, 8, 9, 0, 0, tzinfo=tz), datetime(2026, 11, 8, 11, 0, 0, tzinfo=tz)),
        ):
            self.now = arrived_at
            self.assertEqual(self.punch(action="in").status_code, 200)
            if departed_at is not None:
                self.now = departed_at
                self.assertEqual(self.punch(action="out").status_code, 200)

        self.vision.vector = bob
        self.now = datetime(2026, 11, 5, 10, 0, 0, tzinfo=tz)
        self.assertEqual(self.punch(action="in").status_code, 200)
        self.now = datetime(2026, 11, 5, 17, 0, 0, tzinfo=tz)
        self.assertEqual(self.punch(action="out").status_code, 200)

        self.now = datetime(2026, 11, 9, 10, 0, 0, tzinfo=tz)
        self.vision.vector = alice
        alice_token = self.client.post("/api/identify", files={"image": ("a.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        alice_hdr = {"X-Employee-Session": alice_token}

        self.vision.vector = bob
        bob_token = self.client.post("/api/identify", files={"image": ("b.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        bob_hdr = {"X-Employee-Session": bob_token}

        expected_alice = {
            "month": "2026-11",
            "start": "2026-11-01",
            "end": "2026-11-09",
            "workday_start": "08:00",
            "workday_end": "17:00",
            "saturday_start": "08:00",
            "saturday_end": "12:00",
            "recorded_days": 5,
            "completed_days": 4,
            "incomplete_days": 1,
            "sunday_recorded_days": 1,
            "work_units": 2.5,
            "full_workdays": 2,
            "half_workdays": 1,
            "late_days": 2,
            "late_minutes": 45,
            "late_seconds": 2700,
            "early_leave_days": 0,
            "early_leave_minutes": 0,
            "unrecorded_workdays": 2,
            "evaluated_workdays": 6,
            "evaluation_start": "2026-11-02",
            "evaluation_end": "2026-11-07",
            "employee_created_date": "2026-11-01",
            "today_pending_cutoff": True,
            "truncated": False,
        }
        alice_res = self.client.get("/api/me/attendance/summary?month=2026-11", headers=alice_hdr)
        self.assertEqual(alice_res.status_code, 200, alice_res.text)
        expected_alice["work_units"] = 2.4375
        self.assertEqual(alice_res.json(), expected_alice)
        self.assertEqual(self.client.get("/api/me/attendance/summary", headers=alice_hdr).json(), expected_alice)

        bob_res = self.client.get("/api/me/attendance/summary?month=2026-11", headers=bob_hdr)
        self.assertEqual(bob_res.status_code, 200)
        self.assertEqual(bob_res.json()["work_units"], 0.75)
        self.assertEqual(bob_res.json()["late_minutes"], 120)
        self.assertEqual(bob_res.json()["late_seconds"], 7200)
        self.assertEqual(bob_res.json()["early_leave_days"], 0)
        self.assertEqual(bob_res.json()["early_leave_minutes"], 0)
        self.assertEqual(bob_res.json()["unrecorded_workdays"], 5)

        for bad_month, code in (("2026-13", "invalid_month"), ("bad", "invalid_month"), ("2026-12", "future_month")):
            invalid = self.client.get(f"/api/me/attendance/summary?month={bad_month}", headers=alice_hdr)
            self.assertEqual((invalid.status_code, invalid.json()["code"]), (422, code))

        self.assertEqual(self.client.get("/api/me/attendance/summary").status_code, 401)
        self.assertEqual(self.client.post("/api/me/logout", headers=bob_hdr).status_code, 200)
        self.assertEqual(self.client.get("/api/me/attendance/summary", headers=bob_hdr).status_code, 401)
        self.now += timedelta(seconds=self.settings.personal_session_ttl_seconds)
        expired = self.client.get("/api/me/attendance/summary", headers=alice_hdr)
        self.assertEqual((expired.status_code, expired.json()["code"]), (401, "personal_session_expired"))

    def test_personal_monthly_summary_today_cutoff_weekday_saturday_sunday(self):
        tz = ZoneInfo(self.settings.timezone)
        self.now = datetime(2026, 11, 9, 7, 0, 0, tzinfo=tz)
        self.enroll(name="Cutoff User")

        # Weekday cutoff (17:00:00 inclusive still pending; 17:00:01 counted).
        for check_at, expected_unrecorded, expected_pending in (
            (datetime(2026, 11, 9, 16, 59, 59, tzinfo=tz), 0, True),
            (datetime(2026, 11, 9, 17, 0, 0, tzinfo=tz), 0, True),
            (datetime(2026, 11, 9, 17, 0, 1, tzinfo=tz), 1, False),
        ):
            self.now = check_at
            token = self.client.post("/api/identify", files={"image": ("c.jpg", b"fake", "image/jpeg")}).json()[
                "session_token"
            ]
            res = self.client.get(
                "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": token}
            )
            self.assertEqual(res.status_code, 200, res.text)
            data = res.json()
            self.assertEqual(data["unrecorded_workdays"], expected_unrecorded)
            self.assertEqual(data["today_pending_cutoff"], expected_pending)

        # Saturday cutoff (12:00:00 inclusive still pending; 12:00:01 counted).
        for check_at, expected_unrecorded, expected_pending, expected_end in (
            (datetime(2026, 11, 14, 11, 59, 59, tzinfo=tz), 5, True, "2026-11-13"),
            (datetime(2026, 11, 14, 12, 0, 0, tzinfo=tz), 5, True, "2026-11-13"),
            (datetime(2026, 11, 14, 12, 0, 1, tzinfo=tz), 6, False, "2026-11-14"),
        ):
            self.now = check_at
            token = self.client.post("/api/identify", files={"image": ("s.jpg", b"fake", "image/jpeg")}).json()[
                "session_token"
            ]
            data = self.client.get(
                "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": token}
            ).json()
            self.assertEqual(data["unrecorded_workdays"], expected_unrecorded)
            self.assertEqual(data["today_pending_cutoff"], expected_pending)
            self.assertEqual(data["evaluation_end"], expected_end)

        # Sunday is excluded even late in the evening.
        self.now = datetime(2026, 11, 15, 18, 0, 0, tzinfo=tz)
        sun_token = self.client.post("/api/identify", files={"image": ("u.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        sun_data = self.client.get(
            "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": sun_token}
        ).json()
        self.assertEqual(sun_data["unrecorded_workdays"], 6)
        self.assertFalse(sun_data["today_pending_cutoff"])
        self.assertEqual(sun_data["evaluation_end"], "2026-11-14")

        # Punching in before shift end clears today_pending_cutoff without marking today unrecorded.
        self.now = datetime(2026, 11, 16, 16, 0, 0, tzinfo=tz)
        self.assertEqual(self.punch(action="in").status_code, 200)
        mon_token = self.client.post("/api/identify", files={"image": ("m.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        mon_data = self.client.get(
            "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": mon_token}
        ).json()
        self.assertEqual(mon_data["unrecorded_workdays"], 6)
        self.assertFalse(mon_data["today_pending_cutoff"])

    def test_personal_monthly_summary_created_at_scope_and_calendar_edges(self):
        tz = ZoneInfo(self.settings.timezone)
        core = self.client.app.state.core

        # 1. Enrolled mid-month (Tue 2026-11-10 08:00): earlier days and prior months excluded.
        mid_vec = self.vision.vector.copy()
        self.now = datetime(2026, 11, 10, 8, 0, 0, tzinfo=tz)
        self.enroll(name="Mid Month")
        self.now = datetime(2026, 11, 14, 13, 0, 0, tzinfo=tz)
        mid_token = self.client.post("/api/identify", files={"image": ("m.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        mid_hdr = {"X-Employee-Session": mid_token}
        nov_mid = self.client.get("/api/me/attendance/summary?month=2026-11", headers=mid_hdr).json()
        self.assertEqual(nov_mid["evaluation_start"], "2026-11-10")
        self.assertEqual(nov_mid["evaluation_end"], "2026-11-14")
        self.assertEqual(nov_mid["evaluated_workdays"], 5)
        self.assertEqual(nov_mid["unrecorded_workdays"], 5)
        self.assertEqual(nov_mid["employee_created_date"], "2026-11-10")

        oct_mid = self.client.get("/api/me/attendance/summary?month=2026-10", headers=mid_hdr).json()
        self.assertEqual(oct_mid["evaluated_workdays"], 0)
        self.assertEqual(oct_mid["unrecorded_workdays"], 0)
        self.assertIsNone(oct_mid["evaluation_start"])
        self.assertIsNone(oct_mid["evaluation_end"])
        self.assertEqual(oct_mid["employee_created_date"], "2026-11-10")

        # 2. Enrolled after today's shift end (Tue 2026-11-10 18:00): enrollment day does not count against user.
        after_vec = np.roll(mid_vec, 1)
        self.vision.vector = after_vec
        self.now = datetime(2026, 11, 10, 18, 0, 0, tzinfo=tz)
        self.enroll(name="After Shift")
        self.now = datetime(2026, 11, 10, 18, 30, 0, tzinfo=tz)
        after_token = self.client.post("/api/identify", files={"image": ("f.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        after_data = self.client.get(
            "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": after_token}
        ).json()
        self.assertEqual(after_data["evaluated_workdays"], 0)
        self.assertEqual(after_data["unrecorded_workdays"], 0)

        # 3. Legacy profile without created_at falls back to full month (regular & leap-year Feb).
        legacy_vec = np.roll(mid_vec, 2)
        core.store.create_employee(
            dict(
                employee_id="legacy_emp",
                name="Legacy User",
                image_filename="legacy.jpg",
                face_encoding=legacy_vec.tolist(),
                face_templates=[legacy_vec.tolist()],
                face_model=MODEL_ID,
            )
        )
        core.gallery.refresh()
        self.vision.vector = legacy_vec
        self.now = datetime(2026, 11, 14, 13, 0, 0, tzinfo=tz)
        legacy_token = self.client.post("/api/identify", files={"image": ("l.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        legacy_hdr = {"X-Employee-Session": legacy_token}
        feb_2026 = self.client.get("/api/me/attendance/summary?month=2026-02", headers=legacy_hdr).json()
        self.assertIsNone(feb_2026["employee_created_date"])
        self.assertEqual(feb_2026["evaluated_workdays"], 24)
        self.assertEqual(feb_2026["unrecorded_workdays"], 24)
        feb_2024 = self.client.get("/api/me/attendance/summary?month=2024-02", headers=legacy_hdr).json()
        self.assertEqual(feb_2024["evaluated_workdays"], 25)
        self.assertEqual(feb_2024["unrecorded_workdays"], 25)

        # 4. Unreliable created_at newer than an existing attendance row falls back to month start.
        carol_vec = np.roll(mid_vec, 3)
        self.vision.vector = carol_vec
        self.now = datetime(2026, 11, 10, 8, 0, 0, tzinfo=tz)
        carol_id = self.enroll(name="Carol").json()["employee_id"]
        with core.store.connection(write=True) as db:
            db.execute(
                "INSERT INTO attendance(attendance_date,employee_id,arrived_at,departed_at,last_distance) VALUES(?,?,?,?,?)",
                ("2026-11-05", carol_id, datetime(2026, 11, 5, 8, 0, tzinfo=tz).isoformat(), None, 0.1),
            )
        self.now = datetime(2026, 11, 14, 13, 0, 0, tzinfo=tz)
        carol_token = self.client.post("/api/identify", files={"image": ("r.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        carol_data = self.client.get(
            "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": carol_token}
        ).json()
        self.assertIsNone(carol_data["employee_created_date"])
        self.assertEqual(carol_data["evaluation_start"], "2026-11-02")
        self.assertEqual(carol_data["evaluated_workdays"], 12)
        self.assertEqual(carol_data["unrecorded_workdays"], 11)

    def test_personal_monthly_summary_timezone_zero_grace_saturday_incomplete_and_privacy(self):
        tz = ZoneInfo(self.settings.timezone)
        core = self.client.app.state.core

        tz_vec = self.vision.vector.copy()
        other_vec = np.roll(tz_vec, 1)
        self.vision.vector = other_vec
        self.now = datetime(2026, 11, 1, 7, 0, 0, tzinfo=tz)
        other_id = self.enroll(name="Other Emp").json()["employee_id"]

        core.store.create_employee(
            dict(
                employee_id="tz_emp",
                name="Timezone User",
                image_filename="tz.jpg",
                created_at="2026-11-09T17:30:00Z",  # 2026-11-10 00:30:00+07:00
                face_encoding=tz_vec.tolist(),
                face_templates=[tz_vec.tolist()],
                face_model=MODEL_ID,
            )
        )
        core.gallery.refresh()

        with core.store.connection(write=True) as db:
            for att_date, emp_id, arr, dep in (
                ("2026-11-10", "tz_emp", "2026-11-10T01:00:00Z", "2026-11-10T10:00:00Z"),
                ("2026-11-11", "tz_emp", "2026-11-11T01:00:01Z", "2026-11-11T10:00:00Z"),
                ("2026-11-14", "tz_emp", "2026-11-14T01:10:00Z", None),
                ("2026-11-12", other_id, "2026-11-12T02:30:00Z", "2026-11-12T10:00:00Z"),
            ):
                db.execute(
                    "INSERT INTO attendance(attendance_date,employee_id,arrived_at,departed_at,last_distance) VALUES(?,?,?,?,?)",
                    (att_date, emp_id, arr, dep, 0.1),
                )

        # UTC Z arrival, 08:00:01 zero-grace lateness, Saturday incomplete -> 0 work unit, and query-param isolation.
        self.vision.vector = tz_vec
        self.now = datetime(2026, 11, 14, 13, 0, 0, tzinfo=tz)
        tz_token = self.client.post("/api/identify", files={"image": ("tz.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        tz_res = self.client.get(
            f"/api/me/attendance/summary?month=2026-11&employee_id={other_id}",
            headers={"X-Employee-Session": tz_token},
        )
        self.assertEqual(tz_res.status_code, 200, tz_res.text)
        tz_data = tz_res.json()
        self.assertEqual(tz_data["employee_created_date"], "2026-11-10")
        self.assertEqual(tz_data["work_units"], 1.9979)
        self.assertEqual(tz_data["full_workdays"], 2)
        self.assertEqual(tz_data["half_workdays"], 0)
        self.assertEqual(tz_data["incomplete_days"], 1)
        self.assertEqual(tz_data["late_days"], 2)
        self.assertEqual(tz_data["late_minutes"], 11)
        self.assertEqual(tz_data["late_seconds"], 660)
        self.assertEqual(tz_data["early_leave_days"], 0)
        self.assertEqual(tz_data["early_leave_minutes"], 0)
        self.assertEqual(tz_data["evaluation_start"], "2026-11-10")
        self.assertEqual(tz_data["evaluation_end"], "2026-11-14")
        self.assertEqual(tz_data["evaluated_workdays"], 5)
        self.assertEqual(tz_data["unrecorded_workdays"], 2)

        # Aware UTC server clock is converted to Asia/Ho_Chi_Minh for Saturday 12:00 cutoff.
        self.vision.vector = other_vec
        self.now = datetime(2026, 11, 14, 5, 0, 0, tzinfo=timezone.utc)  # 12:00:00+07:00
        other_token = self.client.post("/api/identify", files={"image": ("o.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        before_cutoff = self.client.get(
            "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": other_token}
        ).json()
        self.assertTrue(before_cutoff["today_pending_cutoff"])
        self.assertEqual(before_cutoff["evaluation_end"], "2026-11-13")

        self.now = datetime(2026, 11, 14, 5, 0, 1, tzinfo=timezone.utc)  # 12:00:01+07:00
        after_cutoff = self.client.get(
            "/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": other_token}
        ).json()
        self.assertFalse(after_cutoff["today_pending_cutoff"])
        self.assertEqual(after_cutoff["evaluation_end"], "2026-11-14")
        self.assertEqual(after_cutoff["unrecorded_workdays"], before_cutoff["unrecorded_workdays"] + 1)

        # Cross-station token replay is rejected with 401.
        self.client.__exit__(None, None, None)
        admin = "a" * 32
        self.now = datetime(2026, 11, 14, 13, 0, 0, tzinfo=tz)
        self.vision.vector = tz_vec
        self.client = self.start(replace(self.settings, environment="development", admin_key=admin, kiosk_key=""))
        admin_hdr = {"Authorization": "Bearer " + admin}
        kiosk_token = self.client.post("/api/identify", files={"image": ("k.jpg", b"fake", "image/jpeg")}).json()[
            "session_token"
        ]
        self.assertEqual(
            self.client.get(
                "/api/me/attendance/summary?month=2026-11",
                headers={"X-Employee-Session": kiosk_token},
            ).status_code,
            200,
        )
        self.assertEqual(
            self.client.get(
                "/api/me/attendance/summary?month=2026-11",
                headers={**admin_hdr, "X-Employee-Session": kiosk_token},
            ).status_code,
            401,
        )

    def test_personal_monthly_summary_minute_rounding_early_leave_saturday_and_over_shift_clamp(self):
        tz = ZoneInfo(self.settings.timezone)
        core = self.client.app.state.core

        self.now = datetime(2026, 11, 1, 7, 0, 0, tzinfo=tz)
        emp_id = self.enroll(name="Formula Check").json()["employee_id"]

        rows = [
            # Mon 2026-11-02: 1s late + 1s early -> ceil 1m + 1m => 478/480
            ("2026-11-02", datetime(2026, 11, 2, 8, 0, 1, tzinfo=tz), datetime(2026, 11, 2, 16, 59, 59, tzinfo=tz)),
            # Tue 2026-11-03: early arrival + overtime -> capped at base 480/480
            ("2026-11-03", datetime(2026, 11, 3, 7, 30, 0, tzinfo=tz), datetime(2026, 11, 3, 18, 30, 0, tzinfo=tz)),
            # Wed 2026-11-04: early leave 1m40s -> ceil 2m => 478/480
            ("2026-11-04", datetime(2026, 11, 4, 8, 0, 0, tzinfo=tz), datetime(2026, 11, 4, 16, 58, 20, tzinfo=tz)),
            # Thu 2026-11-05: arrived after shift end -> clamped at 0, does not subtract other days
            ("2026-11-05", datetime(2026, 11, 5, 17, 10, 0, tzinfo=tz), datetime(2026, 11, 5, 17, 30, 0, tzinfo=tz)),
            # Fri 2026-11-06: incomplete day -> 0 work units, 6m late, not counted as unrecorded
            ("2026-11-06", datetime(2026, 11, 6, 8, 5, 10, tzinfo=tz), None),
            # Sat 2026-11-07: 10m1s late (11m) + 9m40s early (10m) => 240 - 21 = 219/480
            ("2026-11-07", datetime(2026, 11, 7, 8, 10, 1, tzinfo=tz), datetime(2026, 11, 7, 11, 50, 20, tzinfo=tz)),
            # Sun 2026-11-08: excluded completely
            ("2026-11-08", datetime(2026, 11, 8, 9, 0, 0, tzinfo=tz), datetime(2026, 11, 8, 11, 0, 0, tzinfo=tz)),
            # Sat 2026-11-14: arrived past Saturday shift end -> clamped at 0 without reducing prior days
            ("2026-11-14", datetime(2026, 11, 14, 12, 30, 1, tzinfo=tz), datetime(2026, 11, 14, 13, 0, 0, tzinfo=tz)),
        ]
        with core.store.connection(write=True) as db:
            for att_date, arr, dep in rows:
                db.execute(
                    "INSERT INTO attendance(attendance_date,employee_id,arrived_at,departed_at,last_distance) VALUES(?,?,?,?,?)",
                    (att_date, emp_id, arr.isoformat(), dep.isoformat() if dep else None, 0.1),
                )

        self.now = datetime(2026, 11, 15, 12, 0, 0, tzinfo=tz)
        token = self.client.post("/api/identify", files={"image": ("f.jpg", b"fake", "image/jpeg")}).json()["session_token"]
        res = self.client.get("/api/me/attendance/summary?month=2026-11", headers={"X-Employee-Session": token})
        self.assertEqual(res.status_code, 200, res.text)
        data = res.json()
        # (478 + 480 + 478 + 0 + 0 + 219 + 0) / 480 = 1655 / 480 = 3.4479
        self.assertEqual(data["work_units"], 3.4479)
        self.assertEqual(data["full_workdays"], 4)
        self.assertEqual(data["half_workdays"], 2)
        self.assertEqual(data["incomplete_days"], 1)
        self.assertEqual(data["sunday_recorded_days"], 1)
        self.assertEqual(data["late_days"], 5)
        self.assertEqual(data["late_minutes"], 839)
        self.assertEqual(data["late_seconds"], 50340)
        self.assertEqual(data["early_leave_days"], 3)
        self.assertEqual(data["early_leave_minutes"], 13)
        self.assertEqual(data["unrecorded_workdays"], 5)

    def test_development_admin_key_without_kiosk_defaults_to_kiosk_while_production_requires_auth(self):
        self.client.__exit__(None, None, None)
        admin = "a" * 32
        self.client = self.start(replace(self.settings, environment="development", admin_key=admin, kiosk_key=""))

        # Unauthenticated local development station runs strictly as kiosk.
        self.assertEqual(self.client.get("/api/session").json(), {"role": "kiosk", "authentication_required": True})
        self.assertEqual(self.client.get("/api/identify/status").status_code, 200)
        self.assertEqual(self.client.get("/api/employees").status_code, 403)
        self.assertEqual(self.client.get("/api/attendance").status_code, 403)
        self.assertEqual(self.client.get("/api/attendance/records").status_code, 403)
        self.assertEqual(self.enroll().status_code, 403)
        self.assertEqual(self.punch().status_code, 403)

        # Wrong Bearer token must be rejected with 401, never silently downgraded.
        self.assertEqual(self.client.get("/api/session", headers={"Authorization": "Bearer wrong"}).status_code, 401)

        # Valid admin key unlocks admin operations.
        admin_hdr = {"Authorization": "Bearer " + admin}
        self.assertEqual(
            self.client.get("/api/session", headers=admin_hdr).json(),
            {"role": "admin", "authentication_required": True},
        )
        enrolled = self.client.post(
            "/api/employees",
            headers=admin_hdr,
            data={"name": "Alice", "consent": "true"},
            files=[("image", ("test.jpg", b"fake", "image/jpeg"))],
        )
        self.assertEqual(enrolled.status_code, 201)
        self.assertEqual(self.client.get("/api/employees", headers=admin_hdr).status_code, 200)
        self.assertEqual(self.client.get("/api/attendance/records", headers=admin_hdr).status_code, 200)

        # Local kiosk station can still run live identification and personal session endpoints.
        identified = self.client.post("/api/identify", files={"image": ("frame.jpg", b"fake", "image/jpeg")})
        self.assertEqual(identified.status_code, 200)
        token = identified.json()["session_token"]
        self.assertTrue(token)
        self.assertEqual(self.client.get("/api/me", headers={"X-Employee-Session": token}).status_code, 200)
        self.assertEqual(
            self.client.get("/api/me/attendance/records", headers={"X-Employee-Session": token}).status_code, 200
        )

        # Production without a kiosk key still requires explicit authentication on every route.
        self.client.__exit__(None, None, None)
        self.client = self.start(replace(self.settings, environment="production", admin_key=admin, kiosk_key=""))
        self.assertEqual(self.client.get("/api/session").status_code, 401)
        self.assertEqual(self.client.get("/api/identify/status").status_code, 401)
        self.assertEqual(self.client.get("/api/employees").status_code, 401)
        self.assertEqual(self.client.get("/api/session", headers=admin_hdr).json()["role"], "admin")

    def test_expired_same_intent_is_abandoned_before_reopening_camera(self):
        self.enroll()
        request_id = str(uuid4())
        with patch.object(
            self.client.app.state.core.store, "complete", side_effect=AppError("storage_unavailable", "Unavailable", 503)
        ):
            self.assertEqual(self.punch(request_id).status_code, 503)
        self.now += timedelta(seconds=121)
        status = self.client.get(f"/api/recognition-requests/{request_id}")
        self.assertEqual(status.json()["status"], "abandoned")
        self.assertEqual(self.punch(request_id).json()["code"], "request_expired")
        self.assertEqual(self.client.app.state.core.store.list_attendance(self.now.date().isoformat()), [])

    def test_streamed_or_declared_oversize_body_is_rejected(self):
        # No Content-Length: the streaming guard must still enforce the budget.
        from backend.runtime.app import BodyLimit
        import asyncio

        async def probe():
            sent = []

            async def downstream(scope, receive, send):
                while True:
                    message = await receive()
                    if not message.get("more_body"):
                        break

            async def receive():
                return {"type": "http.request", "body": b"12345", "more_body": True}

            async def send(message):
                sent.append(message)

            with self.assertRaises(Exception) as caught:
                await BodyLimit(downstream, 8)({"type": "http", "headers": []}, receive, send)
            self.assertEqual(caught.exception.status_code, 413)
            await BodyLimit(downstream, 8)({"type": "http", "headers": [(b"content-length", b"9")]}, receive, send)
            self.assertEqual(sent[0]["status"], 413)

        asyncio.run(probe())

    def test_update_face_preserves_attendance_and_legacy_profile(self):
        core = self.client.app.state.core
        core.store.create_employee(
            dict(
                employee_id="emp_010",
                name="Hồ sơ cũ",
                image_filename="old.jpg",
                created_at=self.now.isoformat(),
                face_encoding=[0.1] * 128,
                face_model="dlib-v1",
            )
        )
        core.gallery.refresh()
        self.assertTrue(self.client.get("/api/employees").json()[0]["requires_reenrollment"])
        result = self.client.put(
            "/api/employees/emp_010/face",
            data={"name": "Hồ sơ cũ", "consent": "true"},
            files={"image": ("new.jpg", b"fake", "image/jpeg")},
        )
        self.assertEqual(result.status_code, 200, result.text)
        record = core.store.list_employees()[0]
        self.assertEqual(len(record["face_profiles"]["dlib-v1"][0]), 128)
        self.assertEqual(len(record["face_profiles"][MODEL_ID][0]), 512)
        self.assertFalse(self.client.get("/api/employees").json()[0]["requires_reenrollment"])

    def test_explicit_in_out_are_per_recognized_person_and_idempotent(self):
        self.enroll(name="Alice")
        alice = self.vision.vector.copy()
        self.vision.vector = np.roll(alice, 1)
        self.enroll(name="Bob")
        bob = self.vision.vector.copy()

        # Nobody has arrived: an explicit check-out is refused and nothing is written.
        self.vision.vector = alice
        refused = self.punch(action="out")
        self.assertEqual((refused.status_code, refused.json()["code"]), (422, "arrival_required"))
        self.assertEqual(self.client.app.state.core.store.list_attendance(self.now.date().isoformat()), [])

        # Alice checks in; repeating the same intent or another "in" never moves her arrival.
        key = str(uuid4())
        arrival = self.punch(key, action="in").json()
        self.assertEqual(arrival["action"], "in")
        self.assertEqual(self.punch(key, action="in").json()["attendance"], arrival["attendance"])
        self.now += timedelta(minutes=5)
        again = self.punch(action="in").json()
        self.assertEqual(again["attendance"][0]["arrived_at"], arrival["attendance"][0]["arrived_at"])
        self.assertIsNone(again["attendance"][0]["departed_at"])

        # Bob has not arrived, so he cannot check out even while Alice is inside.
        self.vision.vector = bob
        self.assertEqual(self.punch(action="out").status_code, 422)
        rows = {row["employee_id"]: row for row in self.client.get("/api/employees").json()}
        self.assertEqual([row["is_arrive"] for row in rows.values()], [True, False])

        # Alice checks out once; replaying the request keeps the first departure time.
        self.vision.vector = alice
        out_key = str(uuid4())
        departure = self.punch(out_key, action="out").json()
        self.assertEqual(departure["action"], "out")
        self.assertEqual(departure["attendance"][0]["departed_at"], self.now.isoformat())
        self.now += timedelta(hours=1)
        replay = self.punch(out_key, action="out").json()
        self.assertEqual(replay["attendance"][0]["departed_at"], departure["attendance"][0]["departed_at"])
        self.assertEqual(self.punch(action="out").json()["attendance"][0]["departed_at"], departure["attendance"][0]["departed_at"])

    def test_explicit_checkout_waits_for_cooldown_without_writing(self):
        self.enroll()
        self.punch(action="in")
        early = self.punch(action="out")
        self.assertEqual((early.status_code, early.json()["code"]), (409, "punch_too_soon"))
        row = self.client.get("/api/employees").json()[0]
        self.assertIsNone(row["departed_at"])
        core = self.client.app.state.core
        with core.store.connection() as db:
            self.assertEqual(db.execute("SELECT count(*) FROM punch_requests WHERE action='out'").fetchone()[0], 0)
        self.now += timedelta(seconds=self.settings.min_punch_interval_seconds)
        self.assertEqual(self.punch(action="out").json()["action"], "out")

    def test_explicit_actions_reject_unknown_unmatched_and_spoof_without_writing(self):
        self.enroll()
        self.assertEqual(self.punch(action="leave").status_code, 422)
        self.vision.vector = np.roll(self.vision.vector, 1)
        self.assertEqual(self.punch(action="in").json()["status"], "unmatched")
        self.assertEqual(self.punch(action="out").json()["status"], "unmatched")
        self.vision.vector = np.eye(1, 512, dtype=np.float32).ravel()
        self.vision.spoof = True
        self.assertEqual(self.punch(action="in").status_code, 403)
        self.assertEqual(self.client.app.state.core.store.list_attendance(self.now.date().isoformat()), [])

    def test_checkout_requires_arrival_and_midnight_starts_new_day(self):
        self.enroll()
        self.assertEqual(self.punch(action="out").status_code, 422)
        self.punch()
        self.now += timedelta(days=1)
        self.assertIsNone(self.punch().json()["attendance"][0]["departed_at"])


class GalleryAndVisionTests(unittest.TestCase):
    def test_margin_compares_people_not_templates(self):
        v = FakeVision()
        e = replace_profile(
            {"employee_id": "emp_001", "name": "Synthetic"},
            {"face_model": MODEL_ID, "face_templates": [v.vector.tolist()] * 5, "face_encoding": v.vector.tolist()},
        )

        class Store:
            def list_employees(self):
                return [e]

        gallery = Gallery(Store(), v)
        gallery.refresh()
        self.assertEqual(gallery.match(v.vector, threshold=0.5, margin=0.08)[0], "emp_001")
        with self.assertRaises(ValueError):
            gallery.snapshot().matrix[0, 0] = 0
        gallery._snapshot = replace(gallery.snapshot(), refreshed_at=-1000)
        with self.assertRaises(AppError):
            gallery.snapshot()

    def test_decoder_rejects_invalid_or_excessive_dimensions(self):
        with self.assertRaises(AppError):
            decode(b"not an image", 1000)
        stream = BytesIO()
        Image.new("RGB", (100, 100)).save(stream, format="PNG")
        with self.assertRaises(AppError):
            decode(stream.getvalue(), 9999)

    def test_busy_inference_fails_bounded_and_alignment_rejects_bad_points(self):
        vision = Vision(Settings())
        vision.ready = True
        vision._lock.acquire()
        try:
            with self.assertRaises(AppError) as caught:
                vision.analyze(b"unused")
            self.assertEqual(caught.exception.status, 429)
        finally:
            vision._lock.release()
        with self.assertRaises(AppError):
            align(np.zeros((200, 200, 3), np.uint8), np.zeros((5, 2)))

    def test_context_crop_keeps_edge_faces_inside_image(self):
        image = np.arange(100 * 100 * 3, dtype=np.uint8).reshape(100, 100, 3)
        self.assertEqual(context_crop(image, np.array([0, 0, 50, 50]), 4).shape, (80, 80, 3))

    def test_production_requires_strong_distinct_keys(self):
        with self.assertRaises(ValueError):
            Settings(environment="production")
        with self.assertRaises(ValueError):
            Settings(admin_key="x" * 32, kiosk_key="x" * 32)

    def test_six_character_admin_code_is_allowed_only_in_local_development(self):
        self.assertEqual(Settings(environment="development", admin_key="123456").admin_key, "123456")
        with self.assertRaises(ValueError):
            Settings(environment="development", admin_key="12345")
        with self.assertRaises(ValueError):
            Settings(environment="production", admin_key="123456")
        with self.assertRaises(ValueError):
            Settings(environment="development", admin_key="123456", kiosk_key="k" * 5)

    def test_workday_hours_settings_validation(self):
        defaults = Settings()
        self.assertEqual(
            (defaults.workday_start, defaults.workday_end, defaults.saturday_start, defaults.saturday_end),
            ("08:00", "17:00", "08:00", "12:00"),
        )
        custom = Settings(workday_start="08:30", workday_end="17:30", saturday_start="08:30", saturday_end="12:30")
        self.assertEqual(
            (custom.workday_start, custom.workday_end, custom.saturday_start, custom.saturday_end),
            ("08:30", "17:30", "08:30", "12:30"),
        )
        for bad_start, bad_end in (
            ("8:00", "17:00"),
            ("25:00", "17:00"),
            ("08:60", "17:00"),
            ("08:00", "08:00"),
            ("17:00", "08:00"),
        ):
            with self.assertRaises(ValueError):
                Settings(workday_start=bad_start, workday_end=bad_end)
            with self.assertRaises(ValueError):
                Settings(saturday_start=bad_start, saturday_end=bad_end)

    def test_recognition_mode_settings_validation(self):
        defaults = Settings()
        self.assertEqual(defaults.recognition_mode, "nearest")
        self.assertEqual(defaults.max_identify_faces, 4)
        self.assertEqual(defaults.liveness_mode, "crowd_balanced")
        self.assertEqual(defaults.multi_detector_size, 640)
        self.assertEqual(Settings(recognition_mode="multi", max_identify_faces=4, liveness_mode="strict").recognition_mode, "multi")
        with self.assertRaises(ValueError):
            Settings(recognition_mode="invalid")
        with self.assertRaises(ValueError):
            Settings(max_identify_faces=0)
        with self.assertRaises(ValueError):
            Settings(max_identify_faces=16)
        with self.assertRaises(ValueError):
            Settings(liveness_mode="off")
        with self.assertRaises(ValueError):
            Settings(multi_detector_size=300)

    def test_decode_fast_validates_format_and_dimensions(self):
        stream = BytesIO()
        Image.new("RGB", (64, 64), (100, 120, 140)).save(stream, format="JPEG")
        decoded = decode_fast(stream.getvalue(), 100_000)
        self.assertEqual(decoded.shape, (64, 64, 3))
        with self.assertRaises(AppError):
            decode_fast(b"not-an-image", 100_000)
        with self.assertRaises(AppError):
            decode_fast(stream.getvalue(), 1000)

    def test_face_proximity_score_prioritizes_closer_face(self):
        close_box = np.array([200.0, 100.0, 220.0, 240.0])
        far_box = np.array([250.0, 140.0, 90.0, 100.0])
        close_lm = np.array([[260.0, 180.0], [360.0, 180.0], [310.0, 220.0], [275.0, 270.0], [345.0, 270.0]])
        far_lm = np.array([[275.0, 175.0], [315.0, 175.0], [295.0, 195.0], [280.0, 215.0], [310.0, 215.0]])
        self.assertGreater(
            face_proximity_score(close_box, close_lm, 640, 480),
            face_proximity_score(far_box, far_lm, 640, 480),
        )
        # An off-center closer face must still beat a centered farther face.
        off_center_close = np.array([30.0, 100.0, 185.0, 200.0])
        centered_farther = np.array([235.0, 155.0, 165.0, 175.0])
        self.assertGreater(
            face_proximity_score(off_center_close, None, 640, 480),
            face_proximity_score(centered_farther, None, 640, 480),
        )


class MultiFaceFakeVision(FakeVision):
    def __init__(self):
        super().__init__()
        self.batch_faces: list[AnalyzedFace] = []
        self.batch_total_detected: int | None = None
        self.last_mode: str | None = None
        self.last_max_faces: int | None = None
        self.last_liveness_mode: str | None = None

    def analyze_faces(self, raw, *, mode="multi", max_faces=4, liveness=True, liveness_mode="crowd_balanced"):
        self.calls += 1
        self.last_mode = mode
        self.last_max_faces = max_faces
        self.last_liveness_mode = liveness_mode
        image = np.full((480, 640, 3), self.color, dtype=np.uint8)
        faces = list(self.batch_faces)
        if mode == "nearest" and len(faces) > 1:
            faces = [faces[0]] + [
                AnalyzedFace(f.location, status="ignored", issue="background_face") for f in faces[1:]
            ]
        elif mode == "multi" and len(faces) > max_faces:
            faces = faces[:max_faces] + [
                AnalyzedFace(f.location, status="ignored", issue="background_face") for f in faces[max_faces:]
            ]
        total = self.batch_total_detected if self.batch_total_detected is not None else len(self.batch_faces)
        return BatchAnalysis(image, tuple(faces), {"decode": 1.0, "detect": 5.0}, total_detected=total)


class MultiFaceAndBatchPunchTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.settings = Settings(
            data_dir=Path(self.temp.name),
            recognition_mode="multi",
            max_identify_faces=4,
            min_punch_interval_seconds=30,
        )
        self.now = datetime(2026, 11, 14, 8, 5, tzinfo=ZoneInfo(self.settings.timezone))
        self.vision = MultiFaceFakeVision()
        self.client = self.start(self.settings)

    def start(self, settings):
        client = TestClient(create_app(settings, vision=self.vision, clock=lambda: self.now))
        client.__enter__()
        return client

    def tearDown(self):
        self.client.__exit__(None, None, None)
        self.temp.cleanup()

    def _unit_vec(self, index: int) -> np.ndarray:
        vec = np.zeros(512, dtype=np.float32)
        vec[index] = 1.0
        return vec

    def _enroll_employee(self, code: str, name: str, vec_index: int):
        self.vision.vector = self._unit_vec(vec_index)
        resp = self.client.post(
            "/api/employees",
            data={"name": name, "consent": "true", "employee_code": code},
            files={"image": ("face.jpg", b"fake", "image/jpeg")},
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        return resp.json()

    def test_identify_status_exposes_mode_and_limit(self):
        self._enroll_employee("NV01", "Trần Văn A", 0)
        status = self.client.get("/api/identify/status")
        self.assertEqual(status.status_code, 200)
        self.assertEqual(
            status.json(),
            {
                "has_employees": True,
                "has_compatible_employees": True,
                "recognition_mode": "multi",
                "max_identify_faces": 4,
            },
        )

    def test_batch_identify_multi_isolates_spoof_and_issues_personal_sessions(self):
        self._enroll_employee("NV01", "Trần Văn A", 0)
        self._enroll_employee("NV02", "Lê Thị B", 1)
        self._enroll_employee("NV03", "Phạm Văn C", 2)

        self.vision.batch_faces = [
            AnalyzedFace((40, 200, 220, 40), embedding=self._unit_vec(0), status="ready"),
            AnalyzedFace((40, 400, 220, 240), embedding=self._unit_vec(1), status="ready"),
            AnalyzedFace((50, 580, 210, 420), embedding=None, status="spoof", issue="spoof_detected"),
            AnalyzedFace((240, 220, 400, 60), embedding=self._unit_vec(2), status="ready"),
        ]
        res = self.client.post("/api/identify/batch", files={"image": ("frame.jpg", b"fake", "image/jpeg")})
        self.assertEqual(res.status_code, 200, res.text)
        payload = res.json()
        self.assertEqual(payload["mode"], "multi")
        self.assertEqual(payload["status"], "identified")
        self.assertEqual(payload["total_detected"], 4)
        self.assertEqual([p["employee"]["employee_id"] for p in payload["identified"]], ["NV01", "NV02", "NV03"])
        self.assertEqual([f["status"] for f in payload["faces"]], ["identified", "identified", "spoof", "identified"])

        # Each issued session token accesses ONLY its own personal profile.
        for person in payload["identified"]:
            me = self.client.get("/api/me", headers={"X-Employee-Session": person["session_token"]})
            self.assertEqual(me.status_code, 200)
            self.assertEqual(me.json()["employee"]["employee_id"], person["employee"]["employee_id"])

    def test_batch_identify_nearest_mode_only_recognizes_closest_face(self):
        self._enroll_employee("NV01", "Trần Văn A", 0)
        self._enroll_employee("NV02", "Lê Thị B", 1)
        self.client.__exit__(None, None, None)
        nearest_settings = replace(self.settings, recognition_mode="nearest")
        self.client = self.start(nearest_settings)

        self.vision.batch_faces = [
            AnalyzedFace((30, 260, 280, 40), embedding=self._unit_vec(0), status="ready"),
            AnalyzedFace((80, 520, 200, 400), embedding=self._unit_vec(1), status="ready"),
        ]
        res = self.client.post("/api/identify/batch", files={"image": ("frame.jpg", b"fake", "image/jpeg")})
        self.assertEqual(res.status_code, 200, res.text)
        payload = res.json()
        self.assertEqual(payload["mode"], "nearest")
        self.assertEqual(payload["status"], "identified")
        self.assertEqual([p["employee"]["employee_id"] for p in payload["identified"]], ["NV01"])
        self.assertEqual([f["status"] for f in payload["faces"]], ["identified", "ignored"])

    def test_batch_punch_checkin_checkout_idempotency_and_partial_errors(self):
        self._enroll_employee("NV01", "Trần Văn A", 0)
        self._enroll_employee("NV02", "Lê Thị B", 1)
        self._enroll_employee("NV03", "Phạm Văn C", 2)

        self.vision.batch_faces = [
            AnalyzedFace((40, 200, 220, 40), embedding=self._unit_vec(0), status="ready"),
            AnalyzedFace((40, 400, 220, 240), embedding=self._unit_vec(1), status="ready"),
            AnalyzedFace((40, 600, 220, 440), embedding=self._unit_vec(2), status="ready"),
        ]
        identified = self.client.post("/api/identify/batch", files={"image": ("frame.jpg", b"fake", "image/jpeg")}).json()[
            "identified"
        ]
        tok1, tok2, tok3 = [p["session_token"] for p in identified]

        # 1. Batch check-in NV01 and NV02 together.
        req1, req2 = str(uuid4()), str(uuid4())
        in_resp = self.client.post(
            "/api/me/punch/batch",
            json={
                "action": "in",
                "items": [
                    {"session_token": tok1, "request_id": req1},
                    {"session_token": tok2, "request_id": req2},
                ],
            },
        )
        self.assertEqual(in_resp.status_code, 200, in_resp.text)
        in_data = in_resp.json()
        self.assertEqual((in_data["succeeded_count"], in_data["skipped_count"], in_data["failed_count"]), (2, 0, 0))
        self.assertTrue(all(r["status"] == "confirmed" and r["attendance"]["is_arrive"] for r in in_data["results"]))

        # 2. Replay req1 + fresh check-in for NV02 (already arrived -> skipped) + fresh check-in for NV03 (confirmed).
        in_mixed = self.client.post(
            "/api/me/punch/batch",
            json={
                "action": "in",
                "items": [
                    {"session_token": tok1, "request_id": req1},
                    {"session_token": tok2, "request_id": str(uuid4())},
                    {"session_token": tok3, "request_id": str(uuid4())},
                ],
            },
        ).json()
        self.assertEqual((in_mixed["succeeded_count"], in_mixed["skipped_count"], in_mixed["failed_count"]), (2, 1, 0))
        self.assertTrue(in_mixed["results"][0]["replayed"])
        self.assertEqual(in_mixed["results"][1]["code"], "already_checked_in")
        self.assertEqual(in_mixed["results"][2]["status"], "confirmed")

        # 3. Check-out after 10s (too soon for NV03 who just checked in at 08:05, ok if we advance NV01 first):
        # Advance 10s -> all 3 are < 30s -> punch_too_soon. Advance another 30s -> NV01 & NV02 ready!
        self.now += timedelta(seconds=10)
        too_soon = self.client.post(
            "/api/me/punch/batch",
            json={
                "action": "out",
                "items": [
                    {"session_token": tok1, "request_id": str(uuid4())},
                    {"session_token": "expired-invalid-token-123456", "request_id": str(uuid4())},
                ],
            },
        ).json()
        self.assertEqual((too_soon["succeeded_count"], too_soon["skipped_count"], too_soon["failed_count"]), (0, 0, 2))
        self.assertEqual(too_soon["results"][0]["code"], "punch_too_soon")
        self.assertEqual(too_soon["results"][1]["code"], "personal_session_expired")

        # 4. Advance 45s and check out NV01 & NV02 successfully.
        self.now += timedelta(seconds=45)
        out_resp = self.client.post(
            "/api/me/punch/batch",
            json={
                "action": "out",
                "items": [
                    {"session_token": tok1, "request_id": str(uuid4())},
                    {"session_token": tok2, "request_id": str(uuid4())},
                ],
            },
        ).json()
        self.assertEqual((out_resp["succeeded_count"], out_resp["skipped_count"], out_resp["failed_count"]), (2, 0, 0))
        self.assertTrue(all(r["attendance"]["departed_at"] is not None for r in out_resp["results"]))

    def test_vision_analyze_faces_real_logic_with_mocked_models(self):
        vision = Vision(Settings(recognition_mode="multi", max_identify_faces=3, min_face_pixels=40, min_sharpness=0))
        vision.ready = True
        # Create valid JPEG with textured brightness
        rng = np.random.default_rng(42)
        arr = rng.integers(80, 180, size=(320, 480, 3), dtype=np.uint8)
        buf = BytesIO()
        Image.fromarray(arr).save(buf, format="JPEG")
        raw = buf.getvalue()

        lm1 = np.array([[80, 90], [130, 90], [105, 115], [88, 140], [122, 140]], dtype=np.float64)
        lm2 = np.array([[280, 95], [320, 95], [300, 115], [286, 135], [314, 135]], dtype=np.float64)
        lm3 = np.array([[410, 120], [425, 120], [417, 130], [412, 140], [422, 140]], dtype=np.float64)
        fake_dets = [
            (np.array([400.0, 100.0, 30.0, 30.0]), lm3, 0.90),  # too small -> quality_failed
            (np.array([250.0, 60.0, 100.0, 110.0]), lm2, 0.92),  # spoof
            (np.array([50.0, 50.0, 140.0, 150.0]), lm1, 0.95),  # nearest + live
        ]
        unit = np.eye(1, 512, dtype=np.float32).ravel()
        with (
            patch.object(vision, "_detect_with_scores", return_value=fake_dets),
            patch.object(vision, "_liveness_batch", side_effect=lambda _img, boxes, crowd: [0.96, 0.12][: len(boxes)]),
            patch.object(vision, "_embeddings_from_aligned", side_effect=lambda faces: [unit for _ in faces]),
        ):
            multi = vision.analyze_faces(raw, mode="multi", max_faces=3, liveness=True)
            self.assertEqual(multi.total_detected, 3)
            self.assertEqual([f.status for f in multi.faces], ["ready", "spoof", "quality_failed"])
            self.assertEqual(multi.faces[2].issue, "face_too_small")
            self.assertIsNotNone(multi.faces[0].embedding)

            nearest = vision.analyze_faces(raw, mode="nearest", max_faces=1, liveness=True)
            self.assertEqual([f.status for f in nearest.faces], ["ready", "ignored", "ignored"])


if __name__ == "__main__":
    unittest.main()
