import calendar
from collections import OrderedDict
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import re
import secrets
from threading import Lock
from time import monotonic
from zoneinfo import ZoneInfo

import numpy as np

from .assets import LEGACY_MODEL_ID
from .errors import AppError
from .gallery import Gallery
from .settings import Settings
from .store import replace_profile


@dataclass(frozen=True)
class PersonalSession:
    token_hash: str
    employee_id: str
    station_role: str
    issued_at: datetime
    expires_at: datetime
    distance: float
    model_id: str
    faces: tuple[dict, ...]


class AttendanceApplication:
    def __init__(self, settings: Settings, store, photos, vision, clock=None):
        self.settings, self.store, self.photos, self.vision = settings, store, photos, vision
        self.clock = clock or (lambda: datetime.now(ZoneInfo(settings.timezone)))
        self.gallery = Gallery(store, vision, settings.gallery_max_age_seconds)
        self._enrollment_lock = Lock()
        self._preflight_lock = Lock()
        self._receipts = OrderedDict()
        self._receipt_lock = Lock()
        self._personal_sessions: OrderedDict[str, PersonalSession] = OrderedDict()
        self._session_lock = Lock()

    def warm_up(self):
        self.vision.warm_up()
        self.gallery.refresh()

    def close(self):
        self.photos.close()
        self.store.close()

    def employees(self, day=None):
        day = day or self.clock().date().isoformat()
        return self.gallery.employees_with_attendance(self.store.list_attendance(day))

    def identify_status(self):
        employees = self.gallery.snapshot().employees
        return dict(
            has_employees=bool(employees),
            has_compatible_employees=any(employee["compatible"] for employee in employees),
            recognition_mode=self.settings.recognition_mode,
            max_identify_faces=1 if self.settings.recognition_mode == "nearest" else self.settings.max_identify_faces,
        )

    def _public_employee_attendance(self, employee: dict, row: dict | None) -> dict:
        row = row or {}
        return dict(
            employee_id=employee["employee_id"],
            name=employee["name"],
            is_arrive=bool(row.get("arrived_at")),
            arrived_at=row.get("arrived_at"),
            departed_at=row.get("departed_at"),
            requires_reenrollment=not employee["compatible"],
        )

    def _snapshot_employee(self, employee_id: str) -> dict | None:
        return next(
            (item for item in self.gallery.snapshot().employees if item["employee_id"] == employee_id),
            None,
        )

    def attendance_records(self, start: str, end: str, limit: int, *, employee_id: str | None = None):
        """Saved attendance rows only; names come from the public gallery metadata."""
        rows = self.store.list_attendance_range(start, end, limit + 1, employee_id=employee_id)
        if employee_id is not None:
            rows = [row for row in rows if row["employee_id"] == employee_id]
        names = {employee["employee_id"]: employee["name"] for employee in self.gallery.snapshot().employees}
        return dict(
            start=start,
            end=end,
            truncated=len(rows) > limit,
            records=[
                dict(
                    attendance_date=row["attendance_date"],
                    employee_id=row["employee_id"],
                    name=names.get(row["employee_id"], row["employee_id"]),
                    arrived_at=row["arrived_at"],
                    departed_at=row.get("departed_at"),
                    status="completed" if row.get("departed_at") else "working",
                )
                for row in rows[:limit]
            ],
        )

    def validate_enrollment(self, raw: bytes, consent: bool, pose: str, reference: bytes | None = None):
        """Stateless: no profile, photo, receipt, gallery refresh or vector in HTTP."""
        if not consent:
            raise AppError("consent_required", "Cần xác nhận nhân viên đã đồng ý trước khi kiểm tra khuôn mặt.")
        if pose != "front" and reference is None:
            raise AppError("reference_required", "Cần ảnh nhìn thẳng đã được kiểm tra trước khi thu góc tiếp theo.")
        if not self._preflight_lock.acquire(blocking=False):
            raise AppError("busy", "Máy chủ đang kiểm tra ảnh khác. Vui lòng giữ yên một chút.", 429)
        try:
            analysis = self.vision.analyze(raw, liveness=False)
            if len(analysis.faces) != 1:
                raise AppError("face_count", "Mỗi ảnh đăng ký phải có đúng một khuôn mặt.")
            if reference is not None:
                try:
                    original = self.vision.analyze(reference, liveness=False)
                except AppError as error:
                    if error.status in {429, 503}:
                        raise
                    raise AppError("reference_invalid", "Ảnh nhìn thẳng chưa đạt. Hãy thu lại từ đầu.") from error
                if len(original.faces) != 1:
                    raise AppError("reference_invalid", "Ảnh nhìn thẳng chưa đạt. Hãy thu lại từ đầu.")
                if not self._same_person(analysis.faces[0].embedding, original.faces[0].embedding):
                    raise AppError(
                        "different_faces", "Ảnh chưa khớp với góc nhìn thẳng. Hãy để cùng một người trước camera."
                    )
            return dict(valid=True, pose=pose, reference_checked=reference is not None, quality=analysis.quality)
        finally:
            self._preflight_lock.release()

    def _same_person(self, vector, reference):
        return (
            np.linalg.norm(np.asarray(vector) - reference) <= 0.45
            if self.vision.model_id == LEGACY_MODEL_ID
            else float(np.asarray(vector) @ reference) >= self.settings.cosine_threshold
        )

    def enroll(
        self,
        name: str,
        images: list[tuple[str, bytes]],
        consent: bool,
        employee_id=None,
        *,
        new_employee_id=None,
        capture_mode="upload",
        pose_labels=None,
    ):
        if not consent:
            raise AppError("consent_required", "Cần xác nhận nhân viên đã đồng ý trước khi lưu khuôn mặt.")
        name = " ".join(name.split())
        if not name or len(name) > 120:
            raise AppError("invalid_name", "Họ tên phải có từ 1 đến 120 ký tự.")
        if new_employee_id is not None and not re.fullmatch(r"[A-Za-z0-9_-]{1,80}", new_employee_id):
            raise AppError("invalid_employee_id", "Mã nhân viên chỉ gồm chữ không dấu, số, dấu gạch ngang hoặc gạch dưới (tối đa 80 ký tự).")
        if not 1 <= len(images) <= 5:
            raise AppError("image_count", "Chọn từ 1 đến 5 ảnh rõ mặt.")
        if capture_mode == "guided" and (len(images) != 5 or pose_labels != ["front", "left", "right", "up", "down"]):
            raise AppError("pose_set", "Cần đủ 5 góc: thẳng, trái, phải, ngẩng và cúi.")
        vectors = []
        for index, (_, raw) in enumerate(images):
            try:
                analysis = self.vision.analyze(raw, liveness=False)
            except AppError as error:
                raise AppError(error.code, error.message, error.status, image_index=index) from error
            if len(analysis.faces) != 1:
                raise AppError("face_count", "Mỗi ảnh đăng ký phải có đúng một khuôn mặt.", image_index=index)
            vectors.append(np.asarray(analysis.faces[0].embedding))
        for index, vector in enumerate(vectors[1:], start=1):
            if not self._same_person(vector, vectors[0]):
                raise AppError(
                    "different_faces", "Các ảnh chưa khớp cùng một người. Hãy chụp lại rõ mặt.", image_index=index
                )
        with self._enrollment_lock:
            # Include enrollments completed on other workers before duplicate checks.
            self.gallery.refresh()
            duplicate, _ = self.gallery.match(
                vectors[0], threshold=max(0.65, self.settings.cosine_threshold), margin=0, exclude=employee_id
            )
            if duplicate:
                raise AppError("duplicate_face", "Khuôn mặt đã có hồ sơ. Hãy chọn cập nhật nhân viên đó.", 409)
            now = self.clock().isoformat()
            changes = dict(
                face_encoding=vectors[0].tolist(),
                face_templates=[vector.tolist() for vector in vectors],
                face_model=self.vision.model_id,
                face_updated_at=now,
                consented_at=now,
                image_filename=images[0][0],
            )
            if employee_id:
                employee = self.store.update_face(employee_id, changes)
            else:
                employee_data = dict(name=name, created_at=now)
                if new_employee_id is not None:
                    employee_data["employee_id"] = new_employee_id
                employee = self.store.create_employee(replace_profile(employee_data, changes))
            self.gallery.refresh()
        return dict(
            employee_id=employee["employee_id"],
            name=employee["name"],
            image_filename=employee["image_filename"],
            template_count=len(vectors),
        )

    def request_status(self, request_id: str):
        with self._receipt_lock:
            cached = self._receipts.get(request_id)
            if cached and monotonic() - cached[0] < 300:
                return {**cached[1], "replayed": True}
        request = self.store.get_request(request_id)
        if request is None:
            return None
        if (
            request["status"] == "pending"
            and request["created_epoch"] < self.clock().timestamp() - self.settings.pending_timeout_seconds
        ):
            request = self.store.expire_request(request_id, self.clock())
        if request["status"] == "confirmed":
            return {**request["result"], "replayed": True}
        return dict(request_id=request_id, status=request["status"])

    @staticmethod
    def _token_hash(token: str) -> str:
        return hashlib.sha256(token.encode("ascii")).hexdigest()

    def _match_live_face(self, raw: bytes):
        analysis = self.vision.analyze(raw, liveness=True)
        if len(analysis.faces) > 1:
            raise AppError("face_count", "Chỉ một người được đứng trước camera khi chấm công.")
        faces = []
        match = None
        for face in analysis.faces:
            employee_id, distance = self.gallery.match(
                face.embedding, threshold=self.settings.cosine_threshold, margin=self.settings.recognition_margin
            )
            employee = self._snapshot_employee(employee_id) if employee_id else None
            top, right, bottom, left = face.location
            faces.append(
                dict(
                    employee_id=employee_id,
                    name=employee["name"] if employee else "Chưa nhận diện",
                    distance=distance,
                    location=dict(top=top, right=right, bottom=bottom, left=left),
                )
            )
            if employee:
                match = (employee, distance)
        return faces, match

    def _issue_personal_session(
        self,
        employee: dict,
        distance: float,
        faces: list[dict],
        station_role: str,
        now: datetime,
    ) -> tuple[str, datetime]:
        token = secrets.token_urlsafe(32)
        token_hash = self._token_hash(token)
        expires_at = now + timedelta(seconds=self.settings.personal_session_ttl_seconds)
        session = PersonalSession(
            token_hash=token_hash,
            employee_id=employee["employee_id"],
            station_role=station_role,
            issued_at=now,
            expires_at=expires_at,
            distance=float(distance),
            model_id=self.vision.model_id,
            faces=tuple(faces),
        )
        with self._session_lock:
            expired = [key for key, item in self._personal_sessions.items() if now >= item.expires_at]
            for key in expired:
                self._personal_sessions.pop(key, None)
            self._personal_sessions[token_hash] = session
            self._personal_sessions.move_to_end(token_hash)
            while len(self._personal_sessions) > 1000:
                self._personal_sessions.popitem(last=False)
        return token, expires_at

    def identify(self, raw: bytes, station_role: str):
        """Identify a live face and issue a short-lived personal session without writing attendance."""
        faces, match = self._match_live_face(raw)
        if match is None:
            return dict(status="unmatched", faces=faces, employee=None, session_token=None, expires_at=None)
        employee, distance = match
        now = self.clock()
        row = self.store.get_employee_attendance(now.date().isoformat(), employee["employee_id"])
        token, expires_at = self._issue_personal_session(employee, float(distance), faces, station_role, now)
        return dict(
            status="identified",
            faces=faces,
            employee=self._public_employee_attendance(employee, row),
            session_token=token,
            expires_at=expires_at,
        )

    def identify_batch(self, raw: bytes, station_role: str):
        """Identify nearest face or multiple simultaneous faces and issue personal sessions without writing attendance."""
        mode = self.settings.recognition_mode
        max_faces = 1 if mode == "nearest" else self.settings.max_identify_faces
        if hasattr(self.vision, "analyze_faces"):
            analysis = self.vision.analyze_faces(
                raw,
                mode=mode,
                max_faces=max_faces,
                liveness=True,
                liveness_mode=self.settings.liveness_mode,
            )
            analyzed_faces = analysis.faces
            total_detected = analysis.total_detected
        else:
            single = self.vision.analyze(raw, liveness=True)
            analyzed_faces = tuple(
                type(
                    "_CompatFace",
                    (),
                    {
                        "location": f.location,
                        "embedding": f.embedding,
                        "status": "ready" if f.embedding is not None else "quality_failed",
                        "issue": None if f.embedding is not None else "face_count",
                    },
                )()
                for f in single.faces[:max_faces]
            )
            total_detected = len(single.faces)

        if not analyzed_faces:
            return dict(mode=mode, status="no_face", faces=[], identified=[], total_detected=total_detected)

        ready_indices = [idx for idx, f in enumerate(analyzed_faces) if f.status == "ready" and f.embedding is not None]
        ready_embeddings = [analyzed_faces[idx].embedding for idx in ready_indices]
        batch_matches = (
            self.gallery.match_batch(
                ready_embeddings,
                threshold=self.settings.cosine_threshold,
                margin=self.settings.recognition_margin,
            )
            if ready_embeddings
            else []
        )
        match_by_index = {
            idx: pair for idx, pair in zip(ready_indices, batch_matches, strict=True)
        }

        now = self.clock()
        today = now.date().isoformat()
        faces_out: list[dict] = []
        identified_out: list[dict] = []
        seen_employee_ids: set[str] = set()
        has_spoof = False

        for idx, face in enumerate(analyzed_faces):
            top, right, bottom, left = face.location
            loc_dict = dict(top=top, right=right, bottom=bottom, left=left)
            if face.status == "spoof":
                has_spoof = True
                faces_out.append(
                    dict(
                        employee_id=None,
                        name="Nghi ảnh hoặc màn hình",
                        distance=None,
                        location=loc_dict,
                        status="spoof",
                        issue=face.issue or "spoof_detected",
                    )
                )
                continue
            if face.status == "ignored":
                faces_out.append(
                    dict(
                        employee_id=None,
                        name="Đang ưu tiên người gần nhất",
                        distance=None,
                        location=loc_dict,
                        status="ignored",
                        issue=face.issue,
                    )
                )
                continue
            if face.status != "ready":
                faces_out.append(
                    dict(
                        employee_id=None,
                        name="Chưa đủ rõ mặt",
                        distance=None,
                        location=loc_dict,
                        status="quality_failed",
                        issue=face.issue,
                    )
                )
                continue

            employee_id, distance = match_by_index.get(idx, (None, None))
            employee = self._snapshot_employee(employee_id) if employee_id else None
            if employee is None:
                faces_out.append(
                    dict(
                        employee_id=None,
                        name="Chưa nhận diện",
                        distance=float(distance) if distance is not None else None,
                        location=loc_dict,
                        status="unmatched",
                        issue=None,
                    )
                )
                continue

            face_entry = dict(
                employee_id=employee["employee_id"],
                name=employee["name"],
                distance=float(distance) if distance is not None else None,
                location=loc_dict,
                status="identified",
                issue=None,
            )
            faces_out.append(face_entry)

            if employee["employee_id"] in seen_employee_ids:
                continue
            seen_employee_ids.add(employee["employee_id"])
            row = self.store.get_employee_attendance(today, employee["employee_id"])
            public_emp = self._public_employee_attendance(employee, row)
            session_face = dict(
                employee_id=employee["employee_id"],
                name=employee["name"],
                distance=float(distance) if distance is not None else 0.0,
                location=loc_dict,
            )
            token, expires_at = self._issue_personal_session(
                employee,
                float(distance) if distance is not None else 0.0,
                [session_face],
                station_role,
                now,
            )
            identified_out.append(
                dict(
                    employee=public_emp,
                    session_token=token,
                    expires_at=expires_at,
                    distance=float(distance) if distance is not None else 0.0,
                    location=loc_dict,
                )
            )

        if identified_out:
            overall = "identified"
        elif has_spoof:
            overall = "spoof_detected"
        else:
            overall = "unmatched"
        return dict(
            mode=mode,
            status=overall,
            faces=faces_out,
            identified=identified_out,
            total_detected=total_detected,
        )

    def require_personal_session(self, token: str | None, station_role: str) -> PersonalSession:
        expired_error = AppError(
            "personal_session_expired", "Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.", 401
        )
        if not token or not token.isascii() or not 16 <= len(token) <= 128:
            raise expired_error
        token_hash = self._token_hash(token)
        now = self.clock()
        with self._session_lock:
            session = self._personal_sessions.get(token_hash)
            if session is None:
                raise expired_error
            if now >= session.expires_at:
                self._personal_sessions.pop(token_hash, None)
                raise expired_error
            if session.station_role != station_role:
                raise expired_error
        if self._snapshot_employee(session.employee_id) is None:
            raise expired_error
        return session

    def revoke_personal_session(self, token: str | None, station_role: str):
        if token and token.isascii() and 16 <= len(token) <= 128:
            token_hash = self._token_hash(token)
            with self._session_lock:
                existing = self._personal_sessions.get(token_hash)
                if existing and existing.station_role == station_role:
                    self._personal_sessions.pop(token_hash, None)
        return dict(status="logged_out")

    def personal_profile(self, session: PersonalSession):
        employee = self._snapshot_employee(session.employee_id)
        if employee is None:
            raise AppError(
                "personal_session_expired", "Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.", 401
            )
        row = self.store.get_employee_attendance(self.clock().date().isoformat(), session.employee_id)
        return dict(employee=self._public_employee_attendance(employee, row), expires_at=session.expires_at)

    def personal_attendance_records(self, session: PersonalSession, start: str, end: str, limit: int):
        return self.attendance_records(start, end, limit, employee_id=session.employee_id)

    def personal_monthly_summary(self, session: PersonalSession, month: str | None = None):
        tz = ZoneInfo(self.settings.timezone)

        def in_zone(value: datetime) -> datetime:
            return value.replace(tzinfo=tz) if value.tzinfo is None else value.astimezone(tz)

        now = in_zone(self.clock())
        today = now.date()
        now_time = now.time()
        selected = month or f"{today.year:04d}-{today.month:02d}"
        if not re.fullmatch(r"\d{4}-(0[1-9]|1[0-2])", selected):
            raise AppError("invalid_month", "Tháng tổng hợp không hợp lệ (định dạng YYYY-MM).", 422)
        year, month_num = map(int, selected.split("-"))
        start_date = date(year, month_num, 1)
        month_end = date(year, month_num, calendar.monthrange(year, month_num)[1])
        if start_date > today:
            raise AppError("future_month", "Không thể xem tổng hợp cho tháng trong tương lai.", 422)
        end_date = min(month_end, today)

        rows = self.store.list_attendance_range(
            start_date.isoformat(), end_date.isoformat(), 501, employee_id=session.employee_id
        )
        rows = [row for row in rows if row["employee_id"] == session.employee_id]
        truncated = len(rows) > 500
        rows = rows[:500]
        by_day: dict[date, dict] = {}
        for row in rows:
            by_day.setdefault(date.fromisoformat(str(row["attendance_date"])), row)

        weekday_start = time.fromisoformat(self.settings.workday_start)
        weekday_end = time.fromisoformat(self.settings.workday_end)
        sat_start = time.fromisoformat(self.settings.saturday_start)
        sat_end = time.fromisoformat(self.settings.saturday_end)

        def shift_bounds(day: date) -> tuple[time, time] | None:
            weekday = day.weekday()
            if weekday == 6:
                return None
            if weekday == 5:
                return (sat_start, sat_end)
            return (weekday_start, weekday_end)

        def ceil_minutes(delta_seconds: int) -> int:
            return (delta_seconds + 59) // 60 if delta_seconds > 0 else 0

        completed_days = sum(1 for row in by_day.values() if row.get("departed_at"))
        incomplete_days = len(by_day) - completed_days
        sunday_recorded_days = 0
        full_workdays = 0
        half_workdays = 0
        late_days = 0
        late_minutes = 0
        early_leave_days = 0
        early_leave_minutes = 0
        total_work_480 = 0
        for day, row in by_day.items():
            shift = shift_bounds(day)
            if shift is None:
                sunday_recorded_days += 1
                continue
            arrived_dt = in_zone(datetime.fromisoformat(str(row["arrived_at"]))).replace(microsecond=0)
            shift_start_dt = datetime.combine(day, shift[0], tzinfo=tz)
            shift_end_dt = datetime.combine(day, shift[1], tzinfo=tz)
            day_late_min = ceil_minutes(int((arrived_dt - shift_start_dt).total_seconds()))
            if day_late_min > 0:
                late_days += 1
                late_minutes += day_late_min
            if row.get("departed_at"):
                is_saturday = day.weekday() == 5
                if is_saturday:
                    half_workdays += 1
                else:
                    full_workdays += 1
                departed_dt = in_zone(datetime.fromisoformat(str(row["departed_at"]))).replace(microsecond=0)
                day_early_min = ceil_minutes(int((shift_end_dt - departed_dt).total_seconds()))
                if day_early_min > 0:
                    early_leave_days += 1
                    early_leave_minutes += day_early_min
                base_480 = 240 if is_saturday else 480
                total_work_480 += max(0, base_480 - day_late_min - day_early_min)
        late_seconds = late_minutes * 60
        work_units = float((Decimal(total_work_480) / Decimal(480)).quantize(Decimal("0.0001"), rounding=ROUND_HALF_UP))

        employee = self._snapshot_employee(session.employee_id)
        if employee is None:
            raise AppError(
                "personal_session_expired", "Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.", 401
            )
        created_dt: datetime | None = None
        raw_created = employee.get("created_at")
        if isinstance(raw_created, str) and raw_created.strip():
            try:
                parsed = in_zone(datetime.fromisoformat(raw_created.strip()))
                if parsed.date() <= today:
                    created_dt = parsed
            except ValueError:
                created_dt = None
        earliest_record = min(by_day) if by_day else None
        if created_dt is not None and (earliest_record is None or created_dt.date() <= earliest_record):
            employee_created_date: date | None = created_dt.date()
            created_first_day = employee_created_date
            if created_first_day not in by_day:
                created_shift = shift_bounds(created_first_day)
                if created_shift is not None and created_dt.time() > created_shift[1]:
                    created_first_day = created_first_day + timedelta(days=1)
            candidate_start = max(start_date, created_first_day)
        else:
            employee_created_date = None
            candidate_start = start_date

        today_pending_cutoff = False
        if end_date < today:
            candidate_end = end_date
        else:
            today_shift = shift_bounds(today)
            if today_shift is None:
                candidate_end = today - timedelta(days=1)
            elif now_time > today_shift[1]:
                candidate_end = today
            else:
                candidate_end = today - timedelta(days=1)
                if today not in by_day:
                    today_pending_cutoff = True

        eval_days: list[date] = []
        cursor = candidate_start
        while cursor <= candidate_end:
            if cursor.weekday() != 6:
                eval_days.append(cursor)
            cursor += timedelta(days=1)

        return dict(
            month=selected,
            start=start_date,
            end=end_date,
            workday_start=self.settings.workday_start,
            workday_end=self.settings.workday_end,
            saturday_start=self.settings.saturday_start,
            saturday_end=self.settings.saturday_end,
            recorded_days=len(by_day),
            completed_days=completed_days,
            incomplete_days=incomplete_days,
            sunday_recorded_days=sunday_recorded_days,
            work_units=work_units,
            full_workdays=full_workdays,
            half_workdays=half_workdays,
            late_days=late_days,
            late_minutes=late_minutes,
            late_seconds=late_seconds,
            early_leave_days=early_leave_days,
            early_leave_minutes=early_leave_minutes,
            unrecorded_workdays=sum(1 for day in eval_days if day not in by_day),
            evaluated_workdays=len(eval_days),
            evaluation_start=eval_days[0] if eval_days else None,
            evaluation_end=eval_days[-1] if eval_days else None,
            employee_created_date=employee_created_date,
            today_pending_cutoff=today_pending_cutoff,
            truncated=truncated,
        )

    def personal_request_status(self, session: PersonalSession, request_id: str):
        with self._receipt_lock:
            cached = self._receipts.get(request_id)
            if cached and monotonic() - cached[0] < 300:
                attendance = cached[1].get("attendance") or []
                if attendance and attendance[0].get("employee_id") == session.employee_id:
                    return {**cached[1], "replayed": True}
                return None
        request = self.store.get_request(request_id)
        if request is None or request["employee_id"] != session.employee_id:
            return None
        if (
            request["status"] == "pending"
            and request["created_epoch"] < self.clock().timestamp() - self.settings.pending_timeout_seconds
        ):
            request = self.store.expire_request(request_id, self.clock())
        if request["status"] == "confirmed":
            return {**request["result"], "replayed": True}
        return dict(request_id=request_id, status=request["status"])

    def _record_punch(
        self,
        employee_id: str,
        request_id: str,
        action: str,
        *,
        model_id: str,
        faces: list[dict],
        distance: float,
    ):
        now = self.clock()
        if action == "out":
            # An explicit check-out is tied to the recognized person; guard against an accidental immediate repeat.
            saved = self.store.get_employee_attendance(now.date().isoformat(), employee_id)
            if saved and not saved.get("departed_at"):
                elapsed = (now - datetime.fromisoformat(str(saved["arrived_at"]))).total_seconds()
                if elapsed < self.settings.min_punch_interval_seconds:
                    wait = max(1, int(self.settings.min_punch_interval_seconds - elapsed + 0.999))
                    raise AppError(
                        "punch_too_soon", f"Vừa chấm công vào. Vui lòng đợi {wait} giây rồi chấm công ra.", 409
                    )
        request = self.store.reserve(
            request_id, employee_id, action, now, model_id, dict(faces=faces, distance=distance)
        )
        if request["status"] == "abandoned":
            raise AppError("request_expired", "Lượt trước đã hết hạn. Hãy bắt đầu lượt mới.", 409)
        if request["status"] == "confirmed":
            result = {**request["result"], "replayed": True}
        else:
            result = self.store.complete(request_id, None)
        with self._receipt_lock:
            self._receipts[request_id] = (monotonic(), result)
            self._receipts.move_to_end(request_id)
            while len(self._receipts) > 1000:
                self._receipts.popitem(last=False)
        return result

    def personal_punch(self, session: PersonalSession, request_id: str, action: str):
        with self._receipt_lock:
            cached = self._receipts.get(request_id)
            if cached and monotonic() - cached[0] < 300:
                attendance = cached[1].get("attendance") or []
                if attendance and attendance[0].get("employee_id") != session.employee_id:
                    raise AppError("request_conflict", "Lượt chấm công đã thuộc nhân viên khác.", 409)
                return {**cached[1], "replayed": True}
        existing = self.store.get_request(request_id)
        if existing is not None:
            if existing["employee_id"] != session.employee_id:
                raise AppError("request_conflict", "Lượt chấm công đã thuộc nhân viên khác.", 409)
            if (
                existing["status"] == "pending"
                and existing["created_epoch"] < self.clock().timestamp() - self.settings.pending_timeout_seconds
            ):
                existing = self.store.expire_request(request_id, self.clock())
            if existing["status"] == "confirmed":
                return {**existing["result"], "replayed": True}
            if existing["status"] == "abandoned":
                raise AppError("request_expired", "Lượt trước đã hết hạn. Hãy bắt đầu lượt mới.", 409)
        return self._record_punch(
            session.employee_id,
            request_id,
            action,
            model_id=session.model_id,
            faces=list(session.faces),
            distance=session.distance,
        )

    def personal_punch_batch(self, items: list[dict], action: str, station_role: str):
        """Record check-in or check-out independently for each verified personal session in a batch."""
        if not 1 <= len(items) <= 20:
            raise AppError("batch_size", "Chọn từ 1 đến 20 nhân viên cho mỗi lượt chấm công.", 422)
        today = self.clock().date().isoformat()
        results: list[dict] = []
        seen_employees: set[str] = set()
        succeeded = 0
        skipped = 0
        failed = 0

        for item in items:
            token = item["session_token"]
            request_id = str(item["request_id"])
            try:
                session = self.require_personal_session(token, station_role)
            except AppError as error:
                failed += 1
                results.append(
                    dict(
                        employee_id=None,
                        name=None,
                        request_id=request_id,
                        status="failed",
                        action=action,
                        replayed=False,
                        attendance=None,
                        code=error.code,
                        detail=error.message,
                    )
                )
                continue

            employee = self._snapshot_employee(session.employee_id)
            emp_name = employee["name"] if employee else session.employee_id
            if session.employee_id in seen_employees:
                skipped += 1
                results.append(
                    dict(
                        employee_id=session.employee_id,
                        name=emp_name,
                        request_id=request_id,
                        status="skipped",
                        action=action,
                        replayed=False,
                        attendance=None,
                        code="duplicate_in_batch",
                        detail="Nhân viên đã có trong cùng lượt xác nhận này.",
                    )
                )
                continue
            seen_employees.add(session.employee_id)

            # Allow idempotent replays of an already confirmed request_id to pass through personal_punch.
            existing_req = self.personal_request_status(session, request_id)
            is_replay_confirmed = bool(existing_req and existing_req.get("status") == "confirmed")
            if not is_replay_confirmed and employee is not None:
                row = self.store.get_employee_attendance(today, session.employee_id)
                public_emp = self._public_employee_attendance(employee, row)
                if action == "in" and public_emp["is_arrive"]:
                    skipped += 1
                    results.append(
                        dict(
                            employee_id=session.employee_id,
                            name=emp_name,
                            request_id=request_id,
                            status="skipped",
                            action=action,
                            replayed=False,
                            attendance=public_emp,
                            code="already_checked_in",
                            detail="Đã chấm công vào hôm nay; giữ nguyên giờ vào ban đầu.",
                        )
                    )
                    continue
                if action == "out" and not public_emp["is_arrive"]:
                    skipped += 1
                    results.append(
                        dict(
                            employee_id=session.employee_id,
                            name=emp_name,
                            request_id=request_id,
                            status="skipped",
                            action=action,
                            replayed=False,
                            attendance=public_emp,
                            code="arrival_required",
                            detail="Chưa chấm công vào hôm nay nên chưa thể chấm công ra.",
                        )
                    )
                    continue
                if action == "out" and public_emp["departed_at"] is not None:
                    skipped += 1
                    results.append(
                        dict(
                            employee_id=session.employee_id,
                            name=emp_name,
                            request_id=request_id,
                            status="skipped",
                            action=action,
                            replayed=False,
                            attendance=public_emp,
                            code="already_checked_out",
                            detail="Đã chấm công ra hôm nay; giữ nguyên giờ ra đã lưu.",
                        )
                    )
                    continue

            try:
                punch = self.personal_punch(session, request_id, action)
                attendance_list = punch.get("attendance") or []
                att = attendance_list[0] if attendance_list else None
                succeeded += 1
                results.append(
                    dict(
                        employee_id=session.employee_id,
                        name=emp_name,
                        request_id=request_id,
                        status="confirmed",
                        action=punch.get("action") or action,
                        replayed=bool(punch.get("replayed", False)),
                        attendance=att,
                        code=None,
                        detail=None,
                    )
                )
            except AppError as error:
                failed += 1
                results.append(
                    dict(
                        employee_id=session.employee_id,
                        name=emp_name,
                        request_id=request_id,
                        status="failed",
                        action=action,
                        replayed=False,
                        attendance=None,
                        code=error.code,
                        detail=error.message,
                    )
                )

        return dict(
            action=action,
            results=results,
            succeeded_count=succeeded,
            skipped_count=skipped,
            failed_count=failed,
        )

    def recognize(self, raw: bytes, request_id: str, action: str = "auto"):
        previous = self.request_status(request_id)
        if previous and previous["status"] == "confirmed":
            return previous
        if previous and previous["status"] == "abandoned":
            raise AppError("request_expired", "Lượt trước đã hết hạn. Hãy bắt đầu lượt mới.", 409)
        faces, match = self._match_live_face(raw)
        if match is None:
            return dict(
                faces=faces,
                attendance_updated=[],
                attendance=[],
                request_id=request_id,
                status="unmatched",
                action=None,
                replayed=False,
            )
        employee, distance = match
        return self._record_punch(
            employee["employee_id"],
            request_id,
            action,
            model_id=self.vision.model_id,
            faces=faces,
            distance=float(distance),
        )
