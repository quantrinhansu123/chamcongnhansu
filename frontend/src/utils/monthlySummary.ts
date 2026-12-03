import type {
  AttendanceRecord,
  PersonalMonthlyMetric,
  PersonalMonthlySummaryResponse,
} from '../types/face'

export const ZONE = 'Asia/Ho_Chi_Minh'
export const DEFAULT_WORKDAY_START = '08:00'
export const DEFAULT_WORKDAY_END = '17:00'
export const DEFAULT_SATURDAY_START = '08:00'
export const DEFAULT_SATURDAY_END = '12:00'

/** Return current calendar date (YYYY-MM-DD) in Vietnam timezone (UTC+7). */
export function todayInZone(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(now)
}

/** Return current wall-clock time (HH:MM:SS, 24h) in Vietnam timezone (UTC+7). */
export function nowTimeInZone(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(now)
}

/** Return current month key (YYYY-MM) in Vietnam timezone (UTC+7). */
export function currentMonthKey(now: Date = new Date()): string {
  return todayInZone(now).slice(0, 7)
}

/** Format YYYY-MM as Vietnamese month label "Tháng MM/YYYY". */
export function formatMonthLabel(month: string): string {
  const [year, monthPart] = month.split('-')
  return year && monthPart ? `Tháng ${monthPart}/${year}` : month
}

/** Format YYYY-MM-DD as "DD/MM". */
export function formatShortDay(isoDate: string): string {
  const [, month, day] = isoDate.split('-')
  return day && month ? `${day}/${month}` : isoDate
}

/** Format YYYY-MM-DD as "DD/MM/YYYY". */
export function formatFullDay(isoDate: string): string {
  return isoDate.split('-').reverse().join('/')
}

/** Return UTC day-of-week (0 = Sunday, 1 = Monday, ..., 6 = Saturday) for YYYY-MM-DD. */
function dayOfWeekInZone(isoDate: string): number {
  const [year, month, day] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay()
}

/** Shift a YYYY-MM-DD date string by delta days using pure UTC calendar math. */
function shiftIsoDay(isoDate: string, delta: number): string {
  const [year, month, day] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + delta)).toISOString().slice(0, 10)
}

/** Build consecutive selectable months ending at currentMonth (newest first). */
export function listSelectableMonths(
  currentMonth: string,
  count = 12,
): Array<{ value: string; label: string }> {
  const [yearStr, monthStr] = currentMonth.split('-')
  const year = Number(yearStr)
  const month = Number(monthStr)
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return []
  }

  const baseMonths = year * 12 + (month - 1)
  const items: Array<{ value: string; label: string }> = []
  for (let index = 0; index < count; index += 1) {
    const totalMonths = baseMonths - index
    const itemYear = Math.floor(totalMonths / 12)
    const itemMonth = (totalMonths % 12) + 1
    const value = `${String(itemYear).padStart(4, '0')}-${String(itemMonth).padStart(2, '0')}`
    items.push({ value, label: formatMonthLabel(value) })
  }
  return items
}

/** Compute inclusive YYYY-MM-DD query bounds for a month without querying future dates. */
export function monthDateBounds(
  month: string,
  today: string,
): { start: string; end: string; isCurrentMonth: boolean } {
  const currentMonth = today.slice(0, 7)
  if (!/^\d{4}-\d{2}$/.test(month) || month > currentMonth) {
    return { start: today, end: today, isCurrentMonth: true }
  }

  const [yearStr, monthStr] = month.split('-')
  const year = Number(yearStr)
  const monthNumber = Number(monthStr)
  const start = `${yearStr}-${monthStr}-01`

  if (month === currentMonth) {
    return { start, end: today, isCurrentMonth: true }
  }

  const lastDay = new Date(Date.UTC(year, monthNumber, 0)).getUTCDate()
  const end = `${yearStr}-${monthStr}-${String(lastDay).padStart(2, '0')}`
  return { start, end, isCurrentMonth: false }
}

/** Round any positive second delta up to whole minutes (matches backend ceil rule). */
export function ceilMinutesFromSeconds(deltaSeconds: number): number {
  return deltaSeconds > 0 ? Math.floor((deltaSeconds + 59) / 60) : 0
}

/** Compute late seconds after shiftStart (+07:00) for a single attendance record. */
export function calculateLateSecondsForRow(
  attendanceDate: string,
  arrivedAt: string,
  shiftStart: string = DEFAULT_WORKDAY_START,
): number {
  const startMs = Date.parse(`${attendanceDate}T${shiftStart}:00+07:00`)
  const arrivedMs = Date.parse(arrivedAt)
  if (!Number.isFinite(startMs) || !Number.isFinite(arrivedMs)) {
    return 0
  }
  return Math.max(0, Math.floor(arrivedMs / 1000) - Math.floor(startMs / 1000))
}

/** Compute late minutes (rounded up per interval) after shiftStart (+07:00). */
export function calculateLateMinutesForRow(
  attendanceDate: string,
  arrivedAt: string,
  shiftStart: string = DEFAULT_WORKDAY_START,
): number {
  return ceilMinutesFromSeconds(calculateLateSecondsForRow(attendanceDate, arrivedAt, shiftStart))
}

/** Compute early-departure minutes (rounded up per interval) before shiftEnd (+07:00). */
export function calculateEarlyLeaveMinutesForRow(
  attendanceDate: string,
  departedAt: string | null,
  shiftEnd: string = DEFAULT_WORKDAY_END,
): number {
  if (!departedAt) {
    return 0
  }
  const endMs = Date.parse(`${attendanceDate}T${shiftEnd}:00+07:00`)
  const departedMs = Date.parse(departedAt)
  if (!Number.isFinite(endMs) || !Number.isFinite(departedMs)) {
    return 0
  }
  return ceilMinutesFromSeconds(Math.max(0, Math.floor(endMs / 1000) - Math.floor(departedMs / 1000)))
}

/** Fallback client aggregator when /api/me/attendance/summary returns 404 on an older backend. */
export function summarizeMonthlyRecords(
  month: string,
  bounds: { start: string; end: string },
  records: AttendanceRecord[],
  employeeId: string,
  truncated: boolean,
  workdayStart: string = DEFAULT_WORKDAY_START,
  workdayEnd: string = DEFAULT_WORKDAY_END,
  saturdayStart: string = DEFAULT_SATURDAY_START,
  saturdayEnd: string = DEFAULT_SATURDAY_END,
  now: Date = new Date(),
): PersonalMonthlySummaryResponse {
  const byDay = new Map<string, AttendanceRecord>()
  for (const row of records) {
    if (
      row.employee_id === employeeId &&
      row.attendance_date >= bounds.start &&
      row.attendance_date <= bounds.end
    ) {
      byDay.set(row.attendance_date, row)
    }
  }

  let completedDays = 0
  let sundayRecordedDays = 0
  let fullWorkdays = 0
  let halfWorkdays = 0
  let lateDays = 0
  let lateMinutes = 0
  let earlyLeaveDays = 0
  let earlyLeaveMinutes = 0
  let totalWork480 = 0
  for (const [attendanceDate, row] of byDay.entries()) {
    const completed = row.status === 'completed' && Boolean(row.departed_at)
    if (completed) completedDays += 1
    const dow = dayOfWeekInZone(attendanceDate)
    if (dow === 0) {
      sundayRecordedDays += 1
      continue
    }
    const isSaturday = dow === 6
    const shiftStart = isSaturday ? saturdayStart : workdayStart
    const shiftEnd = isSaturday ? saturdayEnd : workdayEnd
    const dayLateMin = calculateLateMinutesForRow(attendanceDate, row.arrived_at, shiftStart)
    if (dayLateMin > 0) {
      lateDays += 1
      lateMinutes += dayLateMin
    }
    if (completed) {
      if (isSaturday) halfWorkdays += 1
      else fullWorkdays += 1
      const dayEarlyMin = calculateEarlyLeaveMinutesForRow(attendanceDate, row.departed_at, shiftEnd)
      if (dayEarlyMin > 0) {
        earlyLeaveDays += 1
        earlyLeaveMinutes += dayEarlyMin
      }
      const base480 = isSaturday ? 240 : 480
      totalWork480 += Math.max(0, base480 - dayLateMin - dayEarlyMin)
    }
  }
  const lateSeconds = lateMinutes * 60
  const workUnits = Math.round((totalWork480 * 10_000) / 480) / 10_000

  const today = todayInZone(now)
  const nowTime = nowTimeInZone(now)
  let todayPendingCutoff = false
  let candidateEnd = bounds.end
  if (bounds.end === today) {
    const todayDow = dayOfWeekInZone(today)
    if (todayDow === 0) {
      candidateEnd = shiftIsoDay(today, -1)
    } else {
      const cutoff = todayDow === 6 ? `${saturdayEnd}:00` : `${workdayEnd}:00`
      if (nowTime <= cutoff) {
        candidateEnd = shiftIsoDay(today, -1)
        if (!byDay.has(today)) todayPendingCutoff = true
      }
    }
  }

  const evalDays: string[] = []
  let unrecordedWorkdays = 0
  let cursor = bounds.start
  while (cursor <= candidateEnd) {
    if (dayOfWeekInZone(cursor) !== 0) {
      evalDays.push(cursor)
      if (!byDay.has(cursor)) unrecordedWorkdays += 1
    }
    cursor = shiftIsoDay(cursor, 1)
  }

  const recordedDays = byDay.size
  return {
    month,
    start: bounds.start,
    end: bounds.end,
    workday_start: workdayStart,
    workday_end: workdayEnd,
    saturday_start: saturdayStart,
    saturday_end: saturdayEnd,
    recorded_days: recordedDays,
    completed_days: completedDays,
    incomplete_days: recordedDays - completedDays,
    sunday_recorded_days: sundayRecordedDays,
    work_units: workUnits,
    full_workdays: fullWorkdays,
    half_workdays: halfWorkdays,
    late_days: lateDays,
    late_minutes: lateMinutes,
    late_seconds: lateSeconds,
    early_leave_days: earlyLeaveDays,
    early_leave_minutes: earlyLeaveMinutes,
    unrecorded_workdays: unrecordedWorkdays,
    evaluated_workdays: evalDays.length,
    evaluation_start: evalDays[0] ?? null,
    evaluation_end: evalDays.at(-1) ?? null,
    employee_created_date: null,
    today_pending_cutoff: todayPendingCutoff,
    truncated,
  }
}

/** Format work units in Vietnamese locale up to 4 decimals (e.g. 2.4375 -> "2,4375"). */
export function formatWorkUnitsVi(units: number): string {
  return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 4 }).format(units)
}

/** Format whole late minutes into Vietnamese decimal hours up to 2 decimals. */
export function formatLateHoursFromMinutes(lateMinutes: number): string {
  if (lateMinutes <= 0) return '0'
  return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(lateMinutes / 60)
}

/** Format late seconds into Vietnamese decimal hours without losing tiny non-zero lateness. */
export function formatLateHoursValue(lateSeconds: number): string {
  if (lateSeconds <= 0) return '0'
  if (lateSeconds < 18) return '< 0,01'
  return new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 }).format(lateSeconds / 3600)
}

export interface AttendanceRowNoteTag {
  label: string
  type: 'green' | 'cyan' | 'warm-gray' | 'red' | 'gray'
}

/** Format positive whole minutes as concise Vietnamese hours/minutes text. */
function formatMinutesVi(totalMinutes: number): string {
  if (totalMinutes <= 0) return '0 phút'
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours > 0 && minutes > 0) return `${hours} giờ ${minutes} phút`
  if (hours > 0) return `${hours} giờ`
  return `${minutes} phút`
}

/** Format late duration into human-readable Vietnamese hours and minutes. */
export function formatLateDurationVi(lateSeconds: number): string {
  if (lateSeconds <= 0) return '0 phút'
  if (lateSeconds < 60) return '< 1 phút'
  return formatMinutesVi(Math.floor(lateSeconds / 60))
}

/** Format elapsed hours between arrivedAt and departedAt; returns '—' when incomplete or invalid. */
export function formatElapsedHoursVi(arrivedAt: string, departedAt: string | null): string {
  if (!departedAt) return '—'
  const arrivedMs = Date.parse(arrivedAt)
  const departedMs = Date.parse(departedAt)
  if (!Number.isFinite(arrivedMs) || !Number.isFinite(departedMs)) return '—'
  const diffSeconds = Math.floor(departedMs / 1000) - Math.floor(arrivedMs / 1000)
  if (diffSeconds < 0) return '—'
  if (diffSeconds === 0) return '0 phút'
  if (diffSeconds < 60) return '< 1 phút'
  return formatMinutesVi(Math.floor(diffSeconds / 60))
}

/** Derive factual attendance note tags for a single history row without inventing reasons. */
export function describeAttendanceRecordNote(
  record: AttendanceRecord,
  currentDate: string,
  workdayStart: string = DEFAULT_WORKDAY_START,
  workdayEnd: string = DEFAULT_WORKDAY_END,
  saturdayStart: string = DEFAULT_SATURDAY_START,
  saturdayEnd: string = DEFAULT_SATURDAY_END,
): AttendanceRowNoteTag[] {
  const dow = dayOfWeekInZone(record.attendance_date)
  const completed = record.status === 'completed' && Boolean(record.departed_at)
  if (dow === 0) {
    if (completed) return [{ label: 'Chủ nhật · Đã ra ca', type: 'gray' }]
    return [
      record.attendance_date === currentDate
        ? { label: 'Chủ nhật · Đang làm việc', type: 'cyan' }
        : { label: 'Chủ nhật · Chưa có giờ ra', type: 'warm-gray' },
    ]
  }

  const isSat = dow === 6
  const lateMin = calculateLateMinutesForRow(
    record.attendance_date,
    record.arrived_at,
    isSat ? saturdayStart : workdayStart,
  )
  if (!completed) {
    const tags: AttendanceRowNoteTag[] = [
      record.attendance_date === currentDate
        ? { label: 'Đang làm việc', type: 'cyan' }
        : { label: 'Chưa có giờ ra', type: 'warm-gray' },
    ]
    if (lateMin > 0) {
      tags.push({ label: `Đi muộn ${formatMinutesVi(lateMin)}`, type: 'red' })
    }
    return tags
  }

  const earlyMin = calculateEarlyLeaveMinutesForRow(
    record.attendance_date,
    record.departed_at,
    isSat ? saturdayEnd : workdayEnd,
  )
  if (lateMin === 0 && earlyMin === 0) {
    return [{ label: 'Đúng giờ', type: 'green' }]
  }
  const tags: AttendanceRowNoteTag[] = []
  if (lateMin > 0) tags.push({ label: `Đi muộn ${formatMinutesVi(lateMin)}`, type: 'red' })
  if (earlyMin > 0) tags.push({ label: `Về sớm ${formatMinutesVi(earlyMin)}`, type: 'red' })
  return tags
}

/** Build the 3 monthly KPI display models strictly aligned with confirmed rules and data limits. */
export function buildMonthlyMetrics(
  summary: PersonalMonthlySummaryResponse | null,
): PersonalMonthlyMetric[] {
  if (!summary) {
    return [
      {
        key: 'work_units',
        label: 'Tổng số công tháng',
        value: null,
        detail: 'Chưa tải được dữ liệu chấm công tháng.',
        status: 'pending_rules',
        badgeText: 'Chưa có dữ liệu',
        badgeType: 'gray',
      },
      {
        key: 'late_hours',
        label: 'Số giờ đi muộn',
        value: null,
        detail: 'Chưa tải được dữ liệu chấm công tháng.',
        status: 'pending_rules',
        badgeText: 'Chưa có dữ liệu',
        badgeType: 'gray',
      },
      {
        key: 'absent_days',
        label: 'Số ngày không chấm công',
        value: null,
        detail: 'Chưa tải được dữ liệu chấm công tháng.',
        status: 'pending_rules',
        badgeText: 'Chưa có dữ liệu',
        badgeType: 'gray',
      },
    ]
  }

  const {
    workday_start: workdayStart,
    workday_end: workdayEnd,
    saturday_start: saturdayStart,
    saturday_end: saturdayEnd,
    recorded_days: recordedDays,
    sunday_recorded_days: sundayRecordedDays,
    work_units: workUnits,
    full_workdays: fullWorkdays,
    half_workdays: halfWorkdays,
    late_days: lateDays,
    late_minutes: lateMinutes,
    late_seconds: lateSeconds,
    unrecorded_workdays: unrecordedWorkdays,
    evaluated_workdays: evaluatedWorkdays,
    evaluation_start: evaluationStart,
    evaluation_end: evaluationEnd,
    employee_created_date: employeeCreatedDate,
    today_pending_cutoff: todayPendingCutoff,
  } = summary

  const effectiveLateMinutes = Number.isFinite(lateMinutes)
    ? lateMinutes
    : ceilMinutesFromSeconds(lateSeconds)

  const recordedMonSat = Math.max(0, recordedDays - sundayRecordedDays)
  const completedMonSat = fullWorkdays + halfWorkdays
  const incompleteMonSat = Math.max(0, recordedMonSat - completedMonSat)

  const workBadgeText =
    incompleteMonSat > 0
      ? `${incompleteMonSat} thiếu giờ ra`
      : workUnits > 0
        ? 'Đủ vào/ra'
        : 'Chưa có công'
  const workBadgeType: PersonalMonthlyMetric['badgeType'] =
    incompleteMonSat > 0 ? 'warm-gray' : workUnits > 0 ? 'cool-gray' : 'gray'
  const workDetail =
    fullWorkdays > 0 || halfWorkdays > 0
      ? `${fullWorkdays} ngày T2–T6 (1 công) · ${halfWorkdays} ngày T7 (0,5 công). Thiếu giờ ra chưa tính công.`
      : `T2–T6 (${workdayStart}–${workdayEnd}): 1 công; T7 (${saturdayStart}–${saturdayEnd}): 0,5 công khi đủ vào/ra.`

  const lateBadgeText =
    lateDays > 0 ? `${lateDays} ngày muộn` : recordedMonSat > 0 ? 'Đúng giờ' : 'Chưa có lượt'
  const lateBadgeType: PersonalMonthlyMetric['badgeType'] =
    lateDays > 0 ? 'red' : recordedMonSat > 0 ? 'cool-gray' : 'gray'
  const lateDetail =
    recordedMonSat === 0
      ? `Chưa có lượt vào T2–T7 trong tháng · tính sau ${workdayStart} (UTC+7).`
      : effectiveLateMinutes === 0
        ? `Tất cả ${recordedMonSat} ngày T2–T7 đã chấm công vào trước hoặc đúng ${workdayStart} (UTC+7).`
        : `${formatLateDurationVi(effectiveLateMinutes * 60)} tính từ sau ${workdayStart} (UTC+7) trên ${lateDays}/${recordedMonSat} ngày T2–T7.`

  const beforeCreation =
    evaluatedWorkdays === 0 && Boolean(employeeCreatedDate) && employeeCreatedDate! > summary.end
  const unrecordedBadgeText = beforeCreation
    ? 'Trước ngày tạo hồ sơ'
    : evaluatedWorkdays === 0
      ? 'Chưa qua giờ hết ca'
      : unrecordedWorkdays > 0
        ? `${unrecordedWorkdays}/${evaluatedWorkdays} ngày T2–T7`
        : 'Đủ lượt trong kỳ'
  const unrecordedBadgeType: PersonalMonthlyMetric['badgeType'] =
    evaluatedWorkdays === 0 ? 'gray' : unrecordedWorkdays > 0 ? 'warm-gray' : 'cool-gray'
  const evalRangeLabel =
    evaluationStart && evaluationEnd
      ? `${formatShortDay(evaluationStart)}–${formatFullDay(evaluationEnd)}`
      : `${formatShortDay(summary.start)}–${formatFullDay(summary.end)}`
  const unrecordedDetail = beforeCreation
    ? `Hồ sơ tạo ngày ${formatFullDay(employeeCreatedDate!)}, sau kỳ đang xem; không tính ngày thiếu trước khi tồn tại hồ sơ.`
    : evaluatedWorkdays === 0
      ? `Chưa có ngày T2–T7 hoàn tất giờ hết ca (${workdayEnd} T2–T6, ${saturdayEnd} T7) để kết luận.`
      : `Xét ${evaluatedWorkdays} ngày T2–T7 (${evalRangeLabel})${todayPendingCutoff ? ' (hôm nay chỉ xét sau giờ hết ca)' : ''}; trừ Chủ nhật, chưa trừ lễ/phép.`

  return [
    {
      key: 'work_units',
      label: 'Tổng số công tháng',
      value: formatWorkUnitsVi(workUnits),
      unit: 'công',
      detail: workDetail,
      status: 'ready',
      badgeText: workBadgeText,
      badgeType: workBadgeType,
    },
    {
      key: 'late_hours',
      label: 'Số giờ đi muộn',
      value: formatLateHoursFromMinutes(effectiveLateMinutes),
      unit: 'giờ',
      detail: lateDetail,
      status: 'ready',
      badgeText: lateBadgeText,
      badgeType: lateBadgeType,
    },
    {
      key: 'absent_days',
      label: 'Số ngày không chấm công',
      value: String(unrecordedWorkdays),
      unit: 'ngày',
      detail: unrecordedDetail,
      status: 'ready',
      badgeText: unrecordedBadgeText,
      badgeType: unrecordedBadgeType,
    },
  ]
}
