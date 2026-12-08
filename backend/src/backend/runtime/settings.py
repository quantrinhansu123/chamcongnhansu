from dataclasses import dataclass, field
from datetime import time
import math
import os
from pathlib import Path
import re
from zoneinfo import ZoneInfo

ROOT = Path(__file__).resolve().parents[3]


def _parse_hhmm(value: str, field_name: str) -> time:
    if not isinstance(value, str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value):
        raise ValueError(f"{field_name} must use HH:MM format")
    return time.fromisoformat(value)


def _parse_bool(value: str, field_name: str) -> bool:
    if isinstance(value, bool):
        return value
    if not isinstance(value, str):
        raise ValueError(f"{field_name} must be true or false")
    normalized = value.strip().lower()
    if normalized in {"", "0", "false", "no", "off"}:
        return False
    if normalized in {"1", "true", "yes", "on"}:
        return True
    raise ValueError(f"{field_name} must be true or false")


@dataclass(frozen=True)
class Settings:
    environment: str = "development"
    log_level: str = "INFO"
    storage_backend: str = "sqlite"
    data_dir: Path = field(default_factory=lambda: ROOT / "data" / "runtime")
    model_dir: Path = field(default_factory=lambda: ROOT / "models")
    engine: str = "insightface"
    timezone: str = "Asia/Ho_Chi_Minh"
    cosine_threshold: float = 0.50
    recognition_margin: float = 0.08
    liveness_threshold: float = 0.85
    min_face_pixels: int = 80
    min_sharpness: float = 40.0
    min_brightness: float = 45.0
    max_brightness: float = 220.0
    detector_size: int = 320
    multi_detector_size: int = 640
    recognition_mode: str = "nearest"
    max_identify_faces: int = 4
    liveness_mode: str = "crowd_balanced"
    cpu_threads: int = 1
    max_upload_bytes: int = 5 * 1024 * 1024
    max_image_pixels: int = 12_000_000
    gallery_refresh_seconds: float = 30
    gallery_max_age_seconds: float = 120
    min_punch_interval_seconds: int = 30
    pending_timeout_seconds: int = 120
    personal_session_ttl_seconds: int = 300
    workday_start: str = "08:00"
    workday_end: str = "17:00"
    saturday_start: str = "08:00"
    saturday_end: str = "12:00"
    admin_key: str = ""
    kiosk_key: str = ""
    supabase_url: str = ""
    supabase_secret_key: str = ""
    cors_origins: tuple[str, ...] = ("http://localhost:5173", "http://127.0.0.1:5173")
    production_api_key_min_length: int = 32
    public_kiosk: bool = False

    def __post_init__(self):
        for name in (
            "min_sharpness",
            "min_brightness",
            "max_brightness",
            "gallery_refresh_seconds",
            "gallery_max_age_seconds",
        ):
            if not math.isfinite(getattr(self, name)):
                raise ValueError(f"{name} must be finite")
        if self.environment not in {"development", "production"}:
            raise ValueError("APP_ENV must be development or production")
        if self.log_level not in {"DEBUG", "INFO", "WARNING", "ERROR", "CRITICAL"}:
            raise ValueError("FACE_LOG_LEVEL must be DEBUG, INFO, WARNING, ERROR or CRITICAL")
        if self.storage_backend not in {"sqlite", "supabase"}:
            raise ValueError("STORAGE_BACKEND must be sqlite or supabase; import CSV first")
        if self.engine not in {"insightface", "dlib"}:
            raise ValueError("FACE_ENGINE must be insightface or dlib")
        for name in ("cosine_threshold", "recognition_margin", "liveness_threshold"):
            if not 0 < getattr(self, name) < 1:
                raise ValueError(f"{name} must be between 0 and 1")
        if self.detector_size < 160 or self.detector_size > 1280 or self.detector_size % 32:
            raise ValueError("FACE_DETECTOR_SIZE must be 160..1280, divisible by 32")
        if self.multi_detector_size < 160 or self.multi_detector_size > 1280 or self.multi_detector_size % 32:
            raise ValueError("FACE_MULTI_DETECTOR_SIZE must be 160..1280, divisible by 32")
        if self.recognition_mode not in {"multi", "nearest"}:
            raise ValueError("FACE_RECOGNITION_MODE must be multi or nearest")
        if not 1 <= self.max_identify_faces <= 15:
            raise ValueError("FACE_MAX_IDENTIFY_FACES must be between 1 and 15")
        if self.liveness_mode not in {"crowd_balanced", "strict"}:
            raise ValueError("FACE_LIVENESS_MODE must be crowd_balanced or strict")
        if not 1 <= self.cpu_threads <= 16 or self.min_face_pixels < 24 or self.min_sharpness < 0:
            raise ValueError("Invalid vision limits")
        if not 0 <= self.min_brightness < self.max_brightness <= 255:
            raise ValueError("Invalid face brightness range")
        if self.max_upload_bytes < 1 or self.max_image_pixels < 1:
            raise ValueError("Invalid upload limits")
        if not 1 <= self.gallery_refresh_seconds < self.gallery_max_age_seconds:
            raise ValueError("Gallery refresh must be positive and smaller than max age")
        if self.min_punch_interval_seconds < 0 or self.pending_timeout_seconds < 10:
            raise ValueError("Invalid attendance time limits")
        if not 30 <= self.personal_session_ttl_seconds <= 900:
            raise ValueError("FACE_PERSONAL_SESSION_TTL_SECONDS must be between 30 and 900")
        start_time = _parse_hhmm(self.workday_start, "FACE_WORKDAY_START")
        end_time = _parse_hhmm(self.workday_end, "FACE_WORKDAY_END")
        if start_time >= end_time:
            raise ValueError("FACE_WORKDAY_START must be earlier than FACE_WORKDAY_END")
        sat_start_time = _parse_hhmm(self.saturday_start, "FACE_SATURDAY_START")
        sat_end_time = _parse_hhmm(self.saturday_end, "FACE_SATURDAY_END")
        if sat_start_time >= sat_end_time:
            raise ValueError("FACE_SATURDAY_START must be earlier than FACE_SATURDAY_END")
        ZoneInfo(self.timezone)
        if self.production_api_key_min_length < 10:
            raise ValueError("FACE_PRODUCTION_API_KEY_MIN_LENGTH must be at least 10")
        production = self.environment == "production"
        min_key_length = self.production_api_key_min_length if production else 32
        if production and len(self.admin_key) < min_key_length:
            raise ValueError(f"Production requires FACE_ADMIN_API_KEY of at least {min_key_length} characters")
        if self.kiosk_key and (len(self.kiosk_key) < min_key_length or self.kiosk_key == self.admin_key):
            raise ValueError(f"FACE_KIOSK_API_KEY must be distinct and at least {min_key_length} characters")
        if not production and self.admin_key and len(self.admin_key) < 6:
            raise ValueError("FACE_ADMIN_API_KEY must have at least 6 characters")
        if self.kiosk_key and not self.admin_key:
            raise ValueError("Kiosk authentication requires an admin key")
        if any(
            not key.isascii() or any(character.isspace() for character in key)
            for key in (self.admin_key, self.kiosk_key)
        ):
            raise ValueError("API keys must be ASCII without whitespace")
        if "*" in self.cors_origins:
            raise ValueError("Use explicit FACE_CORS_ORIGINS")
        if self.storage_backend == "supabase" and (
            not self.supabase_url.startswith("https://") or not self.supabase_secret_key
        ):
            raise ValueError("Supabase requires an HTTPS URL and server secret key")

    @classmethod
    def from_env(cls):
        from dotenv import load_dotenv

        load_dotenv(ROOT / ".env", override=False)
        d = cls()

        def value(key, default, convert=str):
            return convert(os.environ[key]) if key in os.environ else default

        return cls(
            environment=value("APP_ENV", d.environment),
            log_level=value("FACE_LOG_LEVEL", d.log_level).upper(),
            storage_backend=value("STORAGE_BACKEND", d.storage_backend),
            data_dir=value("FACE_DATA_DIR", d.data_dir, Path),
            model_dir=value("FACE_MODEL_DIR", d.model_dir, Path),
            engine=value("FACE_ENGINE", d.engine),
            timezone=value("FACE_TIMEZONE", d.timezone),
            cosine_threshold=value("FACE_COSINE_THRESHOLD", d.cosine_threshold, float),
            recognition_margin=value("FACE_RECOGNITION_MARGIN", d.recognition_margin, float),
            liveness_threshold=value("FACE_LIVENESS_THRESHOLD", d.liveness_threshold, float),
            min_face_pixels=value("FACE_MIN_FACE_PIXELS", d.min_face_pixels, int),
            min_sharpness=value("FACE_MIN_SHARPNESS", d.min_sharpness, float),
            min_brightness=value("FACE_MIN_BRIGHTNESS", d.min_brightness, float),
            max_brightness=value("FACE_MAX_BRIGHTNESS", d.max_brightness, float),
            detector_size=value("FACE_DETECTOR_SIZE", d.detector_size, int),
            multi_detector_size=value("FACE_MULTI_DETECTOR_SIZE", d.multi_detector_size, int),
            recognition_mode=value("FACE_RECOGNITION_MODE", d.recognition_mode).strip().lower(),
            max_identify_faces=value("FACE_MAX_IDENTIFY_FACES", d.max_identify_faces, int),
            liveness_mode=value("FACE_LIVENESS_MODE", d.liveness_mode).strip().lower(),
            cpu_threads=value("FACE_CPU_THREADS", d.cpu_threads, int),
            max_upload_bytes=value("FACE_MAX_UPLOAD_BYTES", d.max_upload_bytes, int),
            max_image_pixels=value("FACE_MAX_IMAGE_PIXELS", d.max_image_pixels, int),
            gallery_refresh_seconds=value("FACE_GALLERY_REFRESH_SECONDS", d.gallery_refresh_seconds, float),
            gallery_max_age_seconds=value("FACE_GALLERY_MAX_AGE_SECONDS", d.gallery_max_age_seconds, float),
            min_punch_interval_seconds=value("FACE_MIN_PUNCH_INTERVAL_SECONDS", d.min_punch_interval_seconds, int),
            pending_timeout_seconds=value("FACE_PENDING_TIMEOUT_SECONDS", d.pending_timeout_seconds, int),
            personal_session_ttl_seconds=value(
                "FACE_PERSONAL_SESSION_TTL_SECONDS", d.personal_session_ttl_seconds, int
            ),
            workday_start=value("FACE_WORKDAY_START", d.workday_start),
            workday_end=value("FACE_WORKDAY_END", d.workday_end),
            saturday_start=value("FACE_SATURDAY_START", d.saturday_start),
            saturday_end=value("FACE_SATURDAY_END", d.saturday_end),
            admin_key=value("FACE_ADMIN_API_KEY", ""),
            kiosk_key=value("FACE_KIOSK_API_KEY", ""),
            supabase_url=value("SUPABASE_URL", ""),
            supabase_secret_key=value("SUPABASE_SECRET_KEY", ""),
            cors_origins=tuple(
                x.strip() for x in value("FACE_CORS_ORIGINS", ",".join(d.cors_origins)).split(",") if x.strip()
            ),
            production_api_key_min_length=value(
                "FACE_PRODUCTION_API_KEY_MIN_LENGTH", d.production_api_key_min_length, int
            ),
            public_kiosk=value(
                "FACE_PUBLIC_KIOSK", d.public_kiosk, lambda raw: _parse_bool(raw, "FACE_PUBLIC_KIOSK")
            ),
        )
