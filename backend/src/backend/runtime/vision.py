"""CPU ONNX inference, one decode/detector per frame, no network calls.

SCRFD decode/alignment follows InsightFace (Jia Guo, MIT); MiniFASNet context
cropping follows MiniVision (Apache-2.0). See THIRD_PARTY_NOTICES.md.
"""

from dataclasses import dataclass
from io import BytesIO
import logging
from threading import Lock
from time import perf_counter
import warnings

import cv2
import numpy as np
from PIL import Image, UnidentifiedImageError

from .assets import ASSETS, LEGACY_MODEL_ID, MODEL_ID, verify
from .errors import AppError
from .quality import check_quality
from .settings import Settings

logger = logging.getLogger(__name__)
ALIGNMENT = np.array(
    [[38.2946, 51.6963], [73.5318, 51.5014], [56.0252, 71.7366], [41.5493, 92.3655], [70.7299, 92.2041]],
    dtype=np.float64,
)


@dataclass(frozen=True)
class Face:
    location: tuple[int, int, int, int]
    embedding: np.ndarray | None = None


@dataclass(frozen=True)
class AnalyzedFace:
    location: tuple[int, int, int, int]
    embedding: np.ndarray | None = None
    status: str = "ready"  # ready | spoof | quality_failed | ignored
    issue: str | None = None
    liveness_score: float | None = None
    quality: dict | None = None


@dataclass(frozen=True)
class BatchAnalysis:
    image: np.ndarray
    faces: tuple[AnalyzedFace, ...]
    stages_ms: dict[str, float]
    total_detected: int = 0


@dataclass(frozen=True)
class Analysis:
    image: np.ndarray
    faces: tuple[Face, ...]
    stages_ms: dict[str, float]
    quality: dict | None = None

    def jpeg(self) -> bytes:
        image = self.image
        if max(image.shape[:2]) > 1280:
            scale = 1280 / max(image.shape[:2])
            image = cv2.resize(image, None, fx=scale, fy=scale)
        ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 85])
        if not ok:
            raise AppError("image_encoding", "Không tạo được ảnh minh chứng.")
        return encoded.tobytes()


def decode(raw: bytes, max_pixels: int) -> np.ndarray:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(raw)) as source:
                if source.format not in {"JPEG", "PNG"} or source.width * source.height > max_pixels:
                    raise AppError("image_dimensions", "Ảnh không hợp lệ hoặc có kích thước quá lớn.")
                if min(source.size) < 32:
                    raise AppError("image_dimensions", "Ảnh quá nhỏ để nhận diện.")
                rgb = np.asarray(source.convert("RGB"), dtype=np.uint8)
    except (
        UnidentifiedImageError,
        OSError,
        ValueError,
        Image.DecompressionBombError,
        Image.DecompressionBombWarning,
    ) as error:
        raise AppError("invalid_image", "Không đọc được ảnh JPG/PNG.") from error
    return cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR)


def decode_fast(raw: bytes, max_pixels: int) -> np.ndarray:
    """Fast OpenCV JPEG/PNG decode with strict format and dimension checks."""
    if not raw or not (raw.startswith(b"\xff\xd8\xff") or raw.startswith(b"\x89PNG\r\n\x1a\n")):
        raise AppError("invalid_image", "Không đọc được ảnh JPG/PNG.")
    arr = np.frombuffer(raw, dtype=np.uint8)
    bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
    if bgr is None or bgr.ndim != 3 or bgr.shape[2] != 3:
        raise AppError("invalid_image", "Không đọc được ảnh JPG/PNG.")
    height, width = bgr.shape[:2]
    if width * height > max_pixels:
        raise AppError("image_dimensions", "Ảnh không hợp lệ hoặc có kích thước quá lớn.")
    if min(width, height) < 32:
        raise AppError("image_dimensions", "Ảnh quá nhỏ để nhận diện.")
    return bgr


def _box_location(image: np.ndarray, box: np.ndarray) -> tuple[int, int, int, int]:
    x, y, w, h = box[:4]
    return (
        max(0, int(y)),
        min(image.shape[1], int(x + w)),
        min(image.shape[0], int(y + h)),
        max(0, int(x)),
    )


def face_proximity_score(box: np.ndarray, landmarks: np.ndarray | None, frame_width: int, frame_height: int) -> float:
    """Estimate closeness to camera using box scale, inter-ocular distance, and gentle center preference."""
    x, y, w, h = (float(n) for n in box[:4])
    size_proxy = float(np.sqrt(max(1.0, w * h)))
    if landmarks is not None:
        pts = np.asarray(landmarks, dtype=np.float64)
        if pts.shape == (5, 2) and np.isfinite(pts).all():
            iod = float(np.hypot(pts[1, 0] - pts[0, 0], pts[1, 1] - pts[0, 1]))
            if iod > 1.0:
                size_proxy = 0.65 * size_proxy + 0.35 * (iod * 2.4)
    cx = (x + w * 0.5) / max(1, frame_width)
    cy = (y + h * 0.5) / max(1, frame_height)
    center_dist = float(np.hypot(cx - 0.5, cy - 0.5))
    center_weight = max(0.95, 1.0 - center_dist * 0.08)
    return size_proxy * center_weight


def align(image: np.ndarray, points: np.ndarray) -> np.ndarray:
    src = np.asarray(points, dtype=np.float64)
    if src.shape != (5, 2) or not np.isfinite(src).all():
        raise AppError("face_alignment", "Không xác định được các điểm khuôn mặt.")
    src_mean, dst_mean = src.mean(0), ALIGNMENT.mean(0)
    src_center, dst_center = src - src_mean, ALIGNMENT - dst_mean
    variance = np.square(src_center).sum() / 5
    if variance < 1e-8:
        raise AppError("face_alignment", "Hãy nhìn thẳng và giữ rõ khuôn mặt.")
    u, singular, vt = np.linalg.svd(dst_center.T @ src_center / 5)
    signs = np.ones(2)
    if np.linalg.det(u @ vt) < 0:
        signs[-1] = -1
    rotation = (u * signs) @ vt
    scale = (singular * signs).sum() / variance
    affine = np.column_stack((scale * rotation, dst_mean - scale * rotation @ src_mean))
    return cv2.warpAffine(image, affine, (112, 112), borderValue=0)


def context_crop(image: np.ndarray, box: np.ndarray, scale: float) -> np.ndarray:
    height, width = image.shape[:2]
    x, y, w, h = (float(n) for n in box[:4])
    scale = min((height - 1) / max(h, 1), (width - 1) / max(w, 1), scale)
    nw, nh = w * scale, h * scale
    left, top = x + w / 2 - nw / 2, y + h / 2 - nh / 2
    right, bottom = left + nw, top + nh
    if left < 0:
        right -= left
        left = 0
    if top < 0:
        bottom -= top
        top = 0
    if right > width - 1:
        left -= right - width + 1
        right = width - 1
    if bottom > height - 1:
        top -= bottom - height + 1
        bottom = height - 1
    roi = image[max(0, int(top)) : int(bottom) + 1, max(0, int(left)) : int(right) + 1]
    if roi.size == 0:
        raise AppError("face_crop", "Hãy đưa khuôn mặt vào giữa khung hình.")
    return cv2.resize(roi, (80, 80))


class Vision:
    def __init__(self, settings: Settings):
        self.settings = settings
        self.model_id = MODEL_ID if settings.engine == "insightface" else LEGACY_MODEL_ID
        self.dimensions = 512 if settings.engine == "insightface" else 128
        self.ready = False
        self._lock = Lock()

    def warm_up(self):
        import onnxruntime as ort

        verify(self.settings.model_dir)
        cv2.setNumThreads(self.settings.cpu_threads)
        cv2.ocl.setUseOpenCL(False)
        options = ort.SessionOptions()
        options.intra_op_num_threads = self.settings.cpu_threads
        options.inter_op_num_threads = 1
        options.log_severity_level = 3
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")

        def load(name):
            return ort.InferenceSession(
                str(self.settings.model_dir / name), sess_options=options, providers=["CPUExecutionProvider"]
            )

        self.pad = [load(name) for name in list(ASSETS)[2:]]
        if self.settings.engine == "insightface":
            self.detector = load("det_500m.onnx")
            self.recognizer = load("w600k_mbf.onnx")
            self._detect(np.zeros((480, 640, 3), dtype=np.uint8))
            self.recognizer.run(
                None, {self.recognizer.get_inputs()[0].name: np.zeros((1, 3, 112, 112), dtype=np.float32)}
            )
        else:
            import dlib
            import face_recognition_models as models

            self.detector = dlib.get_frontal_face_detector()
            self.predictor = dlib.shape_predictor(models.pose_predictor_five_point_model_location())
            self.recognizer = dlib.face_recognition_model_v1(models.face_recognition_model_location())
        for model in self.pad:
            model.run(None, {model.get_inputs()[0].name: np.zeros((1, 80, 80, 3), dtype=np.float32)})
        self.ready = True

    def _detect_with_scores(self, image: np.ndarray, *, size: int | None = None, score_threshold: float = 0.6):
        if self.settings.engine == "dlib":
            rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
            smaller = cv2.resize(rgb, None, fx=0.5, fy=0.5)
            result = []
            for box in self.detector(smaller, 1):
                x, y, right, bottom = [int(n * 2) for n in (box.left(), box.top(), box.right(), box.bottom())]
                result.append((np.array([x, y, right - x, bottom - y], dtype=np.float32), None, 0.99))
            return result
        det_size = size or self.settings.detector_size
        ratio = min(det_size / image.shape[0], det_size / image.shape[1])
        new_w, new_h = max(1, int(image.shape[1] * ratio)), max(1, int(image.shape[0] * ratio))
        canvas = np.zeros((det_size, det_size, 3), dtype=np.uint8)
        canvas[:new_h, :new_w] = cv2.resize(image, (new_w, new_h))
        blob = cv2.dnn.blobFromImage(canvas, 1 / 128, (det_size, det_size), (127.5, 127.5, 127.5), swapRB=True)
        outputs = self.detector.run(None, {self.detector.get_inputs()[0].name: blob})
        boxes, scores, points = [], [], []
        scale = new_h / image.shape[0]
        for level, stride in enumerate((8, 16, 32)):
            score = outputs[level].reshape(-1)
            distance = outputs[level + 3].reshape(-1, 4) * stride
            keypoints = outputs[level + 6].reshape(-1, 10) * stride
            centers = (
                np.stack(np.mgrid[: det_size // stride, : det_size // stride][::-1], axis=-1)
                .astype(np.float32)
                .reshape(-1, 2)
                * stride
            )
            centers = np.repeat(centers, 2, axis=0)
            keep = np.where(score >= score_threshold)[0]
            if not len(keep):
                continue
            center = centers[keep]
            dist = distance[keep]
            boxes.append(
                np.column_stack(
                    (
                        center[:, 0] - dist[:, 0],
                        center[:, 1] - dist[:, 1],
                        center[:, 0] + dist[:, 2],
                        center[:, 1] + dist[:, 3],
                    )
                )
                / scale
            )
            points.append((keypoints[keep].reshape(-1, 5, 2) + center[:, None, :]) / scale)
            scores.append(score[keep])
        if not boxes:
            return []
        boxes, points, scores = np.vstack(boxes), np.vstack(points), np.concatenate(scores)
        order = np.argsort(-scores, kind="stable")
        chosen = []
        while len(order):
            i = order[0]
            chosen.append(i)
            remaining = order[1:]
            xx1 = np.maximum(boxes[i, :2], boxes[remaining, :2])
            xx2 = np.minimum(boxes[i, 2:], boxes[remaining, 2:])
            overlap = np.prod(np.maximum(0, xx2 - xx1 + 1), axis=1)
            area_i = np.prod(boxes[i, 2:] - boxes[i, :2] + 1)
            area_r = np.prod(boxes[remaining, 2:] - boxes[remaining, :2] + 1, axis=1)
            order = remaining[overlap / (area_i + area_r - overlap) <= 0.4]
        return [
            (
                np.array([boxes[i, 0], boxes[i, 1], boxes[i, 2] - boxes[i, 0], boxes[i, 3] - boxes[i, 1]]),
                points[i],
                float(scores[i]),
            )
            for i in chosen
        ]

    def _detect(self, image):
        return [(box, pts) for box, pts, _ in self._detect_with_scores(image)]

    def _run_batched_or_loop(self, session, tensor: np.ndarray) -> np.ndarray:
        input_name = session.get_inputs()[0].name
        if tensor.shape[0] == 1:
            return np.asarray(session.run(None, {input_name: tensor})[0])
        try:
            return np.asarray(session.run(None, {input_name: tensor})[0])
        except Exception:
            return np.concatenate(
                [session.run(None, {input_name: tensor[i : i + 1]})[0] for i in range(len(tensor))], axis=0
            )

    def _liveness_batch(self, image: np.ndarray, boxes: list[np.ndarray], *, crowd: bool) -> list[float]:
        if not boxes:
            return []
        models_and_scales = [(self.pad[0], 2.7)] if crowd else list(zip(self.pad, (2.7, 4.0), strict=True))
        probs = np.zeros((len(boxes), 3), dtype=np.float64)
        for model, scale in models_and_scales:
            crops = np.ascontiguousarray(
                np.stack([context_crop(image, box, scale) for box in boxes], axis=0), dtype=np.float32
            )
            out = self._run_batched_or_loop(model, crops)
            if (
                out.shape != (len(boxes), 3)
                or not np.isfinite(out).all()
                or np.any(out < 0)
                or np.any(out > 1)
                or np.any(np.abs(out.sum(axis=1) - 1) > 0.01)
            ):
                raise AppError("liveness_unavailable", "Chưa xác minh được khuôn mặt thật.", 503)
            probs += out / len(models_and_scales)
        return [float(row[1]) if int(np.argmax(row)) == 1 else 0.0 for row in probs]

    def _embeddings_from_aligned(self, aligned_faces: list[np.ndarray]) -> list[np.ndarray]:
        if not aligned_faces:
            return []
        blobs = cv2.dnn.blobFromImages(aligned_faces, 1 / 127.5, (112, 112), (127.5, 127.5, 127.5), swapRB=True)
        raw_vecs = self._run_batched_or_loop(self.recognizer, np.ascontiguousarray(blobs, dtype=np.float32))
        raw_vecs = raw_vecs.reshape(len(aligned_faces), -1)
        if raw_vecs.shape != (len(aligned_faces), 512) or not np.isfinite(raw_vecs).all():
            raise AppError("model_output", "Bộ nhận diện chưa sẵn sàng.", 503)
        norms = np.linalg.norm(raw_vecs, axis=1, keepdims=True)
        if np.any(norms < 1e-8):
            raise AppError("model_output", "Bộ nhận diện chưa sẵn sàng.", 503)
        return [row for row in (raw_vecs / norms).astype(np.float32)]

    def analyze_faces(
        self,
        raw: bytes,
        *,
        mode: str = "multi",
        max_faces: int | None = None,
        liveness: bool = True,
        liveness_mode: str | None = None,
    ) -> BatchAnalysis:
        """Analyze nearest face (mode='nearest') or up to N closest faces in one batched pass (mode='multi')."""
        if not self.ready:
            raise AppError("models_unavailable", "Bộ nhận diện chưa sẵn sàng.", 503)
        if not self._lock.acquire(timeout=0.15):
            raise AppError("busy", "Trạm đang xử lý. Vui lòng giữ mặt trong khung hình.", 429)
        stages: dict[str, float] = {}

        def timed(name, operation):
            start = perf_counter()
            result = operation()
            stages[name] = round((perf_counter() - start) * 1000, 2)
            return result

        try:
            image = timed("decode", lambda: decode_fast(raw, self.settings.max_image_pixels))
            height, width = image.shape[:2]
            det_size = self.settings.multi_detector_size if mode == "multi" else self.settings.detector_size
            detected = timed("detect", lambda: self._detect_with_scores(image, size=det_size))
            if not detected:
                return BatchAnalysis(image, (), stages, total_detected=0)

            ranked = sorted(
                detected,
                key=lambda item: face_proximity_score(item[0], item[1], width, height),
                reverse=True,
            )
            limit = 1 if mode == "nearest" else max(1, max_faces or self.settings.max_identify_faces)
            selected = ranked[:limit]
            ignored = ranked[limit:]

            results: list[AnalyzedFace | None] = [None] * len(selected)
            quality_passed: list[tuple[int, np.ndarray, np.ndarray | None, tuple[int, int, int, int], dict]] = []

            def run_quality():
                for idx, (box, landmarks, _score) in enumerate(selected):
                    loc = _box_location(image, box)
                    top, right, bottom, left = loc
                    roi = image[top:bottom, left:right]
                    if roi.size == 0:
                        results[idx] = AnalyzedFace(loc, status="quality_failed", issue="face_too_small")
                        continue
                    try:
                        quality = check_quality(roi, self.settings)
                    except AppError as error:
                        results[idx] = AnalyzedFace(loc, status="quality_failed", issue=error.code)
                        continue
                    quality_passed.append((idx, box, landmarks, loc, quality))

            timed("quality", run_quality)

            live_items: list[tuple[int, np.ndarray, np.ndarray | None, tuple[int, int, int, int], dict, float | None]] = []
            if quality_passed:
                effective_liveness_mode = liveness_mode or self.settings.liveness_mode
                crowd = len(ranked) >= 2 and effective_liveness_mode == "crowd_balanced"
                pad_threshold = (
                    max(0.55, self.settings.liveness_threshold - 0.12)
                    if crowd
                    else self.settings.liveness_threshold
                )
                if liveness:
                    scores = timed(
                        "pad",
                        lambda: self._liveness_batch(image, [item[1] for item in quality_passed], crowd=crowd),
                    )
                    for (idx, box, landmarks, loc, quality), pad_score in zip(quality_passed, scores, strict=True):
                        if pad_score < pad_threshold:
                            results[idx] = AnalyzedFace(
                                loc,
                                status="spoof",
                                issue="spoof_detected",
                                liveness_score=pad_score,
                                quality=quality,
                            )
                        else:
                            live_items.append((idx, box, landmarks, loc, quality, pad_score))
                else:
                    for idx, box, landmarks, loc, quality in quality_passed:
                        live_items.append((idx, box, landmarks, loc, quality, None))

            if live_items:
                if self.settings.engine == "dlib":
                    embeddings = timed(
                        "embedding",
                        lambda: [self._embedding(image, e[1], e[2]) for e in live_items],
                    )
                    for (idx, _box, _lm, loc, quality, pad_score), vector in zip(live_items, embeddings, strict=True):
                        results[idx] = AnalyzedFace(
                            loc, embedding=vector, status="ready", liveness_score=pad_score, quality=quality
                        )
                else:
                    aligned_entries: list[
                        tuple[int, tuple[int, int, int, int], dict, float | None, np.ndarray]
                    ] = []
                    for idx, _box, landmarks, loc, quality, pad_score in live_items:
                        if landmarks is None:
                            results[idx] = AnalyzedFace(
                                loc,
                                status="quality_failed",
                                issue="face_alignment",
                                liveness_score=pad_score,
                                quality=quality,
                            )
                            continue
                        try:
                            aligned = align(image, landmarks)
                        except AppError as error:
                            results[idx] = AnalyzedFace(
                                loc,
                                status="quality_failed",
                                issue=error.code,
                                liveness_score=pad_score,
                                quality=quality,
                            )
                            continue
                        aligned_entries.append((idx, loc, quality, pad_score, aligned))

                    if aligned_entries:
                        embeddings = timed(
                            "embedding",
                            lambda: self._embeddings_from_aligned([entry[4] for entry in aligned_entries]),
                        )
                        for (idx, loc, quality, pad_score, _aligned), vector in zip(
                            aligned_entries, embeddings, strict=True
                        ):
                            results[idx] = AnalyzedFace(
                                loc,
                                embedding=vector,
                                status="ready",
                                liveness_score=pad_score,
                                quality=quality,
                            )

            final_faces: list[AnalyzedFace] = [item for item in results if item is not None]
            for box, _lm, _score in ignored:
                final_faces.append(AnalyzedFace(_box_location(image, box), status="ignored", issue="background_face"))

            return BatchAnalysis(image, tuple(final_faces), stages, total_detected=len(ranked))
        finally:
            self._lock.release()
            logger.info("vision_batch_completed | mode=%s | stages_ms=%s", mode, stages)

    def _embedding(self, image, box, landmarks):
        if self.settings.engine == "dlib":
            import dlib

            x, y, w, h = (int(n) for n in box)
            rgb = cv2.cvtColor(image, cv2.COLOR_BGR2RGB)
            shape = self.predictor(rgb, dlib.rectangle(x, y, x + w, y + h))
            return np.asarray(self.recognizer.compute_face_descriptor(rgb, shape, 1), dtype=np.float64)
        aligned = align(image, landmarks)
        blob = cv2.dnn.blobFromImage(aligned, 1 / 127.5, (112, 112), (127.5, 127.5, 127.5), swapRB=True)
        vector = self.recognizer.run(None, {self.recognizer.get_inputs()[0].name: blob})[0].reshape(-1)
        if vector.shape != (512,) or not np.isfinite(vector).all() or np.linalg.norm(vector) < 1e-8:
            raise AppError("model_output", "Bộ nhận diện chưa sẵn sàng.", 503)
        return vector / np.linalg.norm(vector)

    def analyze(self, raw: bytes, *, liveness: bool = True) -> Analysis:
        if not self.ready:
            raise AppError("models_unavailable", "Bộ nhận diện chưa sẵn sàng.", 503)
        if not self._lock.acquire(timeout=0.05):
            raise AppError("busy", "Trạm đang xử lý. Vui lòng giữ mặt trong khung hình.", 429)
        stages = {}

        def timed(name, operation):
            start = perf_counter()
            result = operation()
            stages[name] = round((perf_counter() - start) * 1000, 2)
            return result

        try:
            image = timed("decode", lambda: decode(raw, self.settings.max_image_pixels))
            detected = timed("detect", lambda: self._detect(image))

            def location(box):
                x, y, w, h = box
                return (
                    max(0, int(y)),
                    min(image.shape[1], int(x + w)),
                    min(image.shape[0], int(y + h)),
                    max(0, int(x)),
                )

            if len(detected) != 1:
                return Analysis(image, tuple(Face(location(box)) for box, _ in detected), stages)
            box, landmarks = detected[0]
            top, right, bottom, left = location(box)
            roi = image[top:bottom, left:right]
            quality = timed("quality", lambda: check_quality(roi, self.settings))
            if liveness:
                score = timed("pad", lambda: self.liveness_score(image, box))
                if score < self.settings.liveness_threshold:
                    raise AppError(
                        "spoof_detected", "Chưa xác minh được khuôn mặt thật. Không dùng ảnh hoặc màn hình.", 403
                    )
            embedding = timed("embedding", lambda: self._embedding(image, box, landmarks))
            return Analysis(image, (Face((top, right, bottom, left), embedding),), stages, quality)
        finally:
            self._lock.release()
            logger.info("vision_completed | stages_ms=%s", stages)

    def liveness_score(self, image, box):
        probabilities = np.zeros(3)
        for model, scale in zip(self.pad, (2.7, 4.0), strict=True):
            crop = context_crop(image, box, scale)
            tensor = np.ascontiguousarray(crop[None], dtype=np.float32)
            out = model.run(None, {model.get_inputs()[0].name: tensor})[0].reshape(-1)
            if (
                out.shape != (3,)
                or not np.isfinite(out).all()
                or np.any(out < 0)
                or np.any(out > 1)
                or abs(out.sum() - 1) > 0.01
            ):
                raise AppError("liveness_unavailable", "Chưa xác minh được khuôn mặt thật.", 503)
            probabilities += out / 2
        return float(probabilities[1]) if np.argmax(probabilities) == 1 else 0.0
