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


class IdentifyResponse(PublicModel):
    status: Literal["identified", "unmatched"]
    faces: list[RecognizedFace]
    employee: EmployeeAttendance | None
    session_token: str | None
    expires_at: datetime | None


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
