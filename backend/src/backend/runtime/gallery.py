"""Atomically published gallery snapshots; lookup never fetches face vectors."""

from dataclasses import dataclass
from threading import Lock
from time import monotonic

import numpy as np

from .assets import LEGACY_MODEL_ID
from .errors import AppError
from .store import templates_for


@dataclass(frozen=True)
class Snapshot:
    employees: tuple[dict, ...]
    matrix: np.ndarray
    identities: tuple[str, ...]
    refreshed_at: float
    person_ids: tuple[str, ...] = ()
    template_person_idx: np.ndarray | None = None


class Gallery:
    def __init__(self, store, vision, max_age: float = 120):
        self.store, self.vision, self.max_age = store, vision, max_age
        self._refresh_lock = Lock()
        self._snapshot = None

    def refresh(self):
        with self._refresh_lock:
            records = self.store.list_employees()
            matrix, identities, employees = [], [], []
            person_ids, template_person_idx = [], []
            person_map: dict[str, int] = {}
            for employee in records:
                templates = templates_for(employee, self.vision.model_id)
                # Preserve only internal scheduling/public metadata in the snapshot's employee list (never biometric vectors).
                employees.append(
                    {
                        "employee_id": employee["employee_id"],
                        "name": employee["name"],
                        "compatible": bool(templates),
                        "created_at": employee.get("created_at"),
                    }
                )
                if not templates:
                    continue
                emp_id = employee["employee_id"]
                p_idx = person_map.get(emp_id)
                if p_idx is None:
                    p_idx = len(person_ids)
                    person_map[emp_id] = p_idx
                    person_ids.append(emp_id)
                for template in templates:
                    vector = np.asarray(template, dtype=np.float32)
                    if vector.shape != (self.vision.dimensions,) or not np.isfinite(vector).all():
                        raise AppError(
                            "invalid_gallery", "Hồ sơ khuôn mặt không hợp lệ; cần quản trị viên kiểm tra.", 503
                        )
                    if self.vision.model_id != LEGACY_MODEL_ID:
                        norm = np.linalg.norm(vector)
                        if norm < 1e-8:
                            raise AppError("invalid_gallery", "Hồ sơ khuôn mặt không hợp lệ.", 503)
                        vector = vector / norm
                    matrix.append(vector)
                    identities.append(emp_id)
                    template_person_idx.append(p_idx)
            values = np.ascontiguousarray(matrix, dtype=np.float32).reshape(-1, self.vision.dimensions)
            values.flags.writeable = False
            idx_arr = np.asarray(template_person_idx, dtype=np.int32)
            idx_arr.flags.writeable = False
            self._snapshot = Snapshot(
                tuple(employees),
                values,
                tuple(identities),
                monotonic(),
                tuple(person_ids),
                idx_arr,
            )

    def snapshot(self) -> Snapshot:
        value = self._snapshot
        if value is None or monotonic() - value.refreshed_at > self.max_age:
            raise AppError("gallery_unavailable", "Danh sách khuôn mặt chưa được đồng bộ. Vui lòng thử lại.", 503)
        return value

    def match(self, embedding, *, threshold: float, margin: float, exclude: str | None = None):
        snapshot = self.snapshot()
        if not len(snapshot.identities):
            return None, None
        vector = np.asarray(embedding, dtype=np.float32)
        if vector.shape != (self.vision.dimensions,) or not np.isfinite(vector).all():
            raise AppError("model_output", "Bộ nhận diện trả dữ liệu không hợp lệ.", 503)
        legacy = self.vision.model_id == LEGACY_MODEL_ID
        scores = (
            -np.linalg.norm(snapshot.matrix - vector, axis=1)
            if legacy
            else snapshot.matrix @ (vector / max(np.linalg.norm(vector), 1e-8))
        )
        by_person = {}
        for identity, score in zip(snapshot.identities, scores, strict=True):
            if identity != exclude:
                by_person[identity] = max(by_person.get(identity, -float("inf")), float(score))
        ranked = sorted(by_person.items(), key=lambda pair: pair[1], reverse=True)
        if not ranked:
            return None, None
        employee_id, best = ranked[0]
        if not legacy:
            best = float(np.clip(best, -1, 1))
        accepted = best >= (-0.45 if legacy else threshold)
        advantage = 0.05 if legacy else margin
        if len(ranked) > 1 and best - ranked[1][1] < advantage:
            accepted = False
        return (employee_id if accepted else None), (-best if legacy else 1 - best)

    def match_batch(
        self,
        embeddings: list[np.ndarray] | np.ndarray,
        *,
        threshold: float,
        margin: float,
    ) -> list[tuple[str | None, float | None]]:
        """Vectorized 1:N matching for multiple simultaneous faces in a single BLAS matmul."""
        snapshot = self.snapshot()
        if len(embeddings) == 0:
            return []
        batch = np.asarray(embeddings, dtype=np.float32)
        if batch.ndim == 1:
            batch = batch.reshape(1, -1)
        count = batch.shape[0]
        if batch.shape[1] != self.vision.dimensions or not np.isfinite(batch).all():
            raise AppError("model_output", "Bộ nhận diện trả dữ liệu không hợp lệ.", 503)
        if not len(snapshot.person_ids) or snapshot.template_person_idx is None:
            return [(None, None) for _ in range(count)]

        legacy = self.vision.model_id == LEGACY_MODEL_ID
        if legacy:
            return [self.match(batch[idx], threshold=threshold, margin=margin) for idx in range(count)]

        norms = np.maximum(np.linalg.norm(batch, axis=1, keepdims=True), 1e-8)
        normed = batch / norms
        sim_matrix = snapshot.matrix @ normed.T
        num_people = len(snapshot.person_ids)
        person_scores = np.full((num_people, count), -np.inf, dtype=np.float32)
        np.maximum.at(person_scores, snapshot.template_person_idx, sim_matrix)

        results: list[tuple[str | None, float | None]] = []
        for idx in range(count):
            col = person_scores[:, idx]
            best_idx = int(np.argmax(col))
            best = float(np.clip(col[best_idx], -1.0, 1.0))
            if num_people > 1:
                second = float(np.clip(np.partition(col, -2)[-2], -1.0, 1.0))
            else:
                second = -1.0
            accepted = best >= threshold and (num_people == 1 or (best - second) >= margin)
            results.append((snapshot.person_ids[best_idx] if accepted else None, 1.0 - best))
        return results

    def employees_with_attendance(self, rows: list[dict]):
        by_person = {row["employee_id"]: row for row in rows}
        return [
            dict(
                employee_id=employee["employee_id"],
                name=employee["name"],
                is_arrive=bool(by_person.get(employee["employee_id"], {}).get("arrived_at")),
                arrived_at=by_person.get(employee["employee_id"], {}).get("arrived_at"),
                departed_at=by_person.get(employee["employee_id"], {}).get("departed_at"),
                requires_reenrollment=not employee["compatible"],
            )
            for employee in self.snapshot().employees
        ]
