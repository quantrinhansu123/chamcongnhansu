export interface EmployeeCreated {
  employee_id: string
  name: string
  image_filename: string
  template_count: number
}

export interface EmployeeAttendance {
  employee_id: string
  name: string
  is_arrive: boolean
  arrived_at: string | null
  departed_at: string | null
  requires_reenrollment?: boolean
}

export type PunchAction = 'in' | 'out'

export interface AttendanceRecord {
  attendance_date: string
  employee_id: string
  name: string
  arrived_at: string
  departed_at: string | null
  status: 'working' | 'completed'
}

export interface AttendanceRecords {
  start: string
  end: string
  truncated: boolean
  records: AttendanceRecord[]
}

export interface IdentifyStatus {
  has_employees: boolean
  has_compatible_employees: boolean
}

export interface IdentifyResponse {
  status: 'identified' | 'unmatched'
  faces: RecognizedFace[]
  employee: EmployeeAttendance | null
  session_token: string | null
  expires_at: string | null
}

export interface PersonalSession {
  token: string
  employee: EmployeeAttendance
  expiresAt: string
}

export interface PersonalSessionProfile {
  employee: EmployeeAttendance
  expires_at: string
}

export interface FaceLocation {
  top: number
  right: number
  bottom: number
  left: number
}

export interface RecognizedFace {
  employee_id: string | null
  name: string
  distance: number | null
  location: FaceLocation
}

export interface RecognitionResponse {
  faces: RecognizedFace[]
  attendance_updated: string[]
  attendance: EmployeeAttendance[]
  request_id: string
  status: 'confirmed' | 'unmatched'
  action: 'in' | 'out' | null
  replayed: boolean
}

export type RequestStatus = RecognitionResponse | { request_id: string; status: 'pending' | 'abandoned' | 'not_found' }
export interface Session { role: 'admin' | 'kiosk'; authentication_required: boolean }

export type CameraState =
  | 'idle'
  | 'requesting'
  | 'active'
  | 'permission-denied'
  | 'unavailable'

export type RecognitionState =
  | 'idle'
  | 'recognizing'
  | 'recognized'
  | 'unknown'
  | 'no-face'
  | 'spoof-detected'
  | 'backend-error'
