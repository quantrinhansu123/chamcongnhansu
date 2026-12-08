"""Public HTTP contracts. Biometric profiles and internal photo paths stay private."""

from datetime import date, datetime
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict


class PublicModel(BaseModel):
    model_config = ConfigDict(extra="forbid", allow_inf_nan=False)


class EmployeeAttendance(PublicModel):
    employee_id: str
    name: str
    is_arrive: bool
    arrived_at: datetime | None
    departed_at: datetime | None
    requires_reenrollment: bool


class AttendanceRecord(PublicModel):
    attendance_date: date
    employee_id: str
    name: str
    arrived_at: datetime
    departed_at: datetime | None
    status: Literal["working", "completed"]


class AttendanceRecords(PublicModel):
    start: date
    end: date
    truncated: bool
    records: list[AttendanceRecord]


class EmployeeCreated(PublicModel):
    employee_id: str
    name: str
    image_filename: str
    template_count: int


class Location(PublicModel):
    top: int
    right: int
    bottom: int
    left: int


class RecognizedFace(PublicModel):
    employee_id: str | None
    name: str
    distance: float | None
    location: Location


class RecognitionResponse(PublicModel):
    faces: list[RecognizedFace]
    attendance_updated: list[str]
    attendance: list[EmployeeAttendance]
    request_id: str
    status: Literal["confirmed", "unmatched"]
    action: Literal["in", "out"] | None
    replayed: bool


class PendingRequest(PublicModel):
    request_id: str
    status: Literal["pending", "abandoned", "not_found"]


class IdentifyStatus(PublicModel):
    has_employees: bool
    has_compatible_employees: bool
    recognition_mode: Literal["multi", "nearest"] = "nearest"
    max_identify_faces: int = 1


class IdentifyResponse(PublicModel):
    status: Literal["identified", "unmatched"]
    faces: list[RecognizedFace]
    employee: EmployeeAttendance | None
    session_token: str | None
    expires_at: datetime | None


class BatchRecognizedFace(PublicModel):
    employee_id: str | None
    name: str
    distance: float | None
    location: Location
    status: Literal["identified", "unmatched", "spoof", "quality_failed", "ignored"]
    issue: str | None = None


class IdentifiedPerson(PublicModel):
    employee: EmployeeAttendance
    session_token: str
    expires_at: datetime
    distance: float
    location: Location


class BatchIdentifyResponse(PublicModel):
    mode: Literal["multi", "nearest"]
    status: Literal["identified", "unmatched", "spoof_detected", "no_face"]
    faces: list[BatchRecognizedFace]
    identified: list[IdentifiedPerson]
    total_detected: int


class PersonalSessionProfile(PublicModel):
    employee: EmployeeAttendance
    expires_at: datetime


class PersonalMonthlySummary(PublicModel):
    month: str
    start: date
    end: date
    workday_start: str
    workday_end: str
    saturday_start: str
    saturday_end: str
    recorded_days: int
    completed_days: int
    incomplete_days: int
    sunday_recorded_days: int
    work_units: float
    full_workdays: int
    half_workdays: int
    late_days: int
    late_minutes: int
    late_seconds: int
    early_leave_days: int
    early_leave_minutes: int
    unrecorded_workdays: int
    evaluated_workdays: int
    evaluation_start: date | None
    evaluation_end: date | None
    employee_created_date: date | None
    today_pending_cutoff: bool
    truncated: bool


class PersonalPunchRequest(PublicModel):
    request_id: UUID
    action: Literal["in", "out"]


class BatchPunchItem(PublicModel):
    session_token: str
    request_id: UUID


class BatchPunchRequest(PublicModel):
    action: Literal["in", "out"]
    items: list[BatchPunchItem]


class BatchPunchItemResult(PublicModel):
    employee_id: str | None
    name: str | None
    request_id: str
    status: Literal["confirmed", "skipped", "failed"]
    action: Literal["in", "out"] | None = None
    replayed: bool = False
    attendance: EmployeeAttendance | None = None
    code: str | None = None
    detail: str | None = None


class BatchPunchResponse(PublicModel):
    action: Literal["in", "out"]
    results: list[BatchPunchItemResult]
    succeeded_count: int
    skipped_count: int
    failed_count: int


class LogoutResponse(PublicModel):
    status: Literal["logged_out"]


class Session(PublicModel):
    role: Literal["admin", "kiosk"]
    authentication_required: bool


class QualityPolicy(PublicModel):
    version: Literal["face-quality-v2"]
    crop_size: Literal[128]
    min_sharpness: float
    min_brightness: float
    max_brightness: float
    min_face_pixels: int


class ImageQuality(PublicModel):
    brightness: float
    sharpness: float
    face_pixels: int
    policy_version: Literal["face-quality-v2"]


class EnrollmentValidation(PublicModel):
    valid: Literal[True]
    pose: Literal["front", "left", "right", "up", "down"]
    reference_checked: bool
    quality: ImageQuality | None
