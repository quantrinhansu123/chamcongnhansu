import { useCallback, useEffect, useRef, useState } from 'react'
import {
  Button, InlineNotification, Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow, Tag, TextInput,
} from '@carbon/react'
import {
  ApiError, getPersonalAttendanceRecords, getPersonalRequestStatus, submitPersonalPunch,
} from '../services/api'
import {
  calculateEarlyLeaveMinutesForRow,
  calculateLateMinutesForRow,
  DEFAULT_SATURDAY_END,
  DEFAULT_WORKDAY_END,
  describeAttendanceRecordNote,
  formatElapsedHoursVi,
  formatWorkUnitsVi,
} from '../utils/monthlySummary'
import { PersonalMonthlySummary } from './PersonalMonthlySummary'
import type { AttendanceRecord, EmployeeAttendance, PersonalSession, PunchAction, RecognitionResponse } from '../types/face'

const ZONE = 'Asia/Ho_Chi_Minh'
const MAX_DAYS = 93
const FINAL_CODES = ['arrival_required', 'punch_too_soon', 'request_expired', 'request_conflict']

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date())
const dayNumber = (value: string) => Date.UTC(+value.slice(0, 4), +value.slice(5, 7) - 1, +value.slice(8, 10)) / 86_400_000
const shiftDay = (value: string, days: number) => new Date((dayNumber(value) + days) * 86_400_000).toISOString().slice(0, 10)
const validDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dayNumber(value))
const formatDay = (value: string) => value.split('-').reverse().join('/')
const formatTime = (value: string | null) => value
  ? new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: ZONE }).format(new Date(value))
  : '—'
const formatCountdown = (seconds: number) => `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
const dayOfWeek = (value: string) => new Date(`${value}T00:00:00Z`).getUTCDay()
const formatMinutes = (minutes: number) => minutes > 0 ? `${minutes} phút` : '0 phút'

function dailyWorkUnits(row: AttendanceRecord): number {
  const weekday = dayOfWeek(row.attendance_date)
  if (weekday === 0 || row.status !== 'completed' || !row.departed_at) return 0
  const saturday = weekday === 6
  const late = calculateLateMinutesForRow(row.attendance_date, row.arrived_at)
  const early = calculateEarlyLeaveMinutesForRow(
    row.attendance_date,
    row.departed_at,
    saturday ? DEFAULT_SATURDAY_END : DEFAULT_WORKDAY_END,
  )
  return Math.max(0, (saturday ? 240 : 480) - late - early) / 480
}

function rangeError(start: string, end: string) {
  if (!validDay(start) || !validDay(end)) return 'Chọn đủ ngày bắt đầu và ngày kết thúc.'
  if (start > end) return 'Ngày bắt đầu không được sau ngày kết thúc.'
  if (dayNumber(end) - dayNumber(start) >= MAX_DAYS) return `Chỉ xem tối đa ${MAX_DAYS} ngày mỗi lần.`
  return ''
}

interface PersonalAttendanceWorkspaceProps {
  session: PersonalSession
  onSessionUpdated: (employee: EmployeeAttendance) => void
  onEndSession: (message?: string) => void
}

export function PersonalAttendanceWorkspace({
  session,
  onSessionUpdated,
  onEndSession,
}: PersonalAttendanceWorkspaceProps) {
  const { employee, token, expiresAt } = session
  const [punchingAction, setPunchingAction] = useState<PunchAction | null>(null)
  const [punchError, setPunchError] = useState('')
  const [receipt, setReceipt] = useState<RecognitionResponse | null>(null)
  const pendingIntentRef = useRef<{ id: string; action: PunchAction } | null>(null)
  const punchControllerRef = useRef<AbortController | null>(null)
  const headingRef = useRef<HTMLHeadingElement>(null)
  const checkedIn = employee.is_arrive
  const checkedOut = !!employee.departed_at
  const punching = punchingAction !== null

  const [remainingSeconds, setRemainingSeconds] = useState(() =>
    Math.max(0, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000)),
  )

  const [start, setStart] = useState(() => shiftDay(today(), -6))
  const [end, setEnd] = useState(today)
  const [records, setRecords] = useState<AttendanceRecord[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [historyError, setHistoryError] = useState('')
  const [reload, setReload] = useState(0)
  const invalid = rangeError(start, end)
  const busy = loading && !invalid
  const current = today()

  useEffect(() => {
    const expiryMs = Date.parse(expiresAt)
    const tick = () => {
      const left = Math.max(0, Math.ceil((expiryMs - Date.now()) / 1000))
      setRemainingSeconds(left)
      if (left <= 0) onEndSession('Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.')
    }
    const timer = window.setInterval(tick, 1000)
    return () => window.clearInterval(timer)
  }, [expiresAt, onEndSession])

  useEffect(() => () => { punchControllerRef.current?.abort() }, [])

  // Move keyboard/screen-reader focus to the personal detail once identification succeeds.
  useEffect(() => { headingRef.current?.focus({ preventScroll: false }) }, [])

  useEffect(() => {
    if (invalid) return
    const controller = new AbortController()
    const load = async () => {
      setLoading(true)
      setHistoryError('')
      try {
        const result = await getPersonalAttendanceRecords(token, start, end, controller.signal)
        if (controller.signal.aborted) return
        setRecords(result.records.filter(row => row.employee_id === employee.employee_id))
        setTruncated(result.truncated)
      } catch (err) {
        if (controller.signal.aborted) return
        if (err instanceof ApiError && err.code === 'personal_session_expired') {
          onEndSession(err.message)
          return
        }
        setRecords([])
        setTruncated(false)
        setHistoryError(err instanceof Error ? err.message : 'Không tải được lịch sử chấm công cá nhân.')
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
    return () => controller.abort()
  }, [token, employee.employee_id, start, end, invalid, reload, onEndSession])

  const handlePunch = useCallback(async (action: PunchAction) => {
    if (punching) return
    if (action === 'in' && checkedIn) return
    if (action === 'out' && (!checkedIn || checkedOut)) return
    setPunchingAction(action)
    setPunchError('')
    const controller = new AbortController()
    punchControllerRef.current = controller
    try {
      let intent = pendingIntentRef.current
      if (intent && intent.action !== action) intent = null
      if (intent) {
        const previous = await getPersonalRequestStatus(token, intent.id, controller.signal)
        if (controller.signal.aborted) return
        if (previous.status === 'confirmed' && previous.attendance.length > 0) {
          pendingIntentRef.current = null
          setReceipt(previous)
          onSessionUpdated(previous.attendance[0])
          setReload(value => value + 1)
          return
        }
        if (previous.status === 'abandoned') intent = null
      }
      if (!intent) {
        intent = { id: crypto.randomUUID(), action }
        pendingIntentRef.current = intent
      }
      const result = await submitPersonalPunch(token, intent.id, action, controller.signal)
      if (controller.signal.aborted) return
      pendingIntentRef.current = null
      setReceipt(result)
      if (result.attendance.length > 0) onSessionUpdated(result.attendance[0])
      setReload(value => value + 1)
    } catch (err) {
      if (controller.signal.aborted) return
      const api = err instanceof ApiError ? err : null
      if (api?.code === 'personal_session_expired') {
        pendingIntentRef.current = null
        onEndSession(api.message)
        return
      }
      if (api && FINAL_CODES.includes(api.code)) pendingIntentRef.current = null
      setPunchError(err instanceof Error ? err.message : 'Không thể ghi nhận chấm công. Vui lòng thử lại.')
    } finally {
      if (punchControllerRef.current === controller) punchControllerRef.current = null
      setPunchingAction(null)
    }
  }, [checkedIn, checkedOut, onEndSession, onSessionUpdated, punching, token])

  const quick = useCallback((days: number) => {
    setStart(shiftDay(today(), -days))
    setEnd(today())
  }, [])

  const punchHint = checkedOut
    ? 'Đã hoàn tất 1 lượt vào và 1 lượt ra hôm nay; không thể chấm công thêm.'
    : checkedIn
      ? 'Đã ghi giờ vào hôm nay; nút Chấm công vào đã khóa để tránh ghi trùng.'
      : 'Cần chấm công vào trước khi mở nút Chấm công ra (mỗi ngày 1 lượt vào và 1 lượt ra).'

  return (
    <div className="personal-workspace">
      <section className="personal-hero-card" aria-labelledby="personal-name">
        <div className="personal-greeting-row">
          <div className="personal-identity">
            <div className="personal-name-row">
              <h2 id="personal-name" ref={headingRef} tabIndex={-1} title={`Xin chào, ${employee.name}`}>Xin chào, {employee.name}</h2>
              {checkedOut ? <Tag type="green" size="md">Đã ra ca</Tag>
                : checkedIn ? <Tag type="cyan" size="md">Đang làm việc</Tag>
                  : <Tag type="gray" size="md">Chưa vào ca</Tag>}
            </div>
            <p className="personal-meta">
              <span>Mã nhân viên: <strong>{employee.employee_id}</strong></span>
              <span>Phiên còn <strong>{formatCountdown(remainingSeconds)}</strong> (hết hạn lúc {formatTime(expiresAt)})</span>
            </p>
          </div>
          <div className="personal-today-box">
            <span className="personal-today-date">Hôm nay ({formatDay(current)})</span>
            <dl className="personal-times" aria-label={`Giờ chấm công hôm nay ${formatDay(current)}`}>
              <div>
                <dt>Giờ vào</dt>
                <dd>{employee.arrived_at ? <time dateTime={employee.arrived_at}>{formatTime(employee.arrived_at)}</time> : '—'}</dd>
              </div>
              <div>
                <dt>Giờ ra</dt>
                <dd>{employee.departed_at ? <time dateTime={employee.departed_at}>{formatTime(employee.departed_at)}</time> : '—'}</dd>
              </div>
            </dl>
          </div>
        </div>

        <div className="personal-action-bar" aria-describedby="personal-punch-hint">
          <Button
            className="attendance-button"
            size="md"
            kind={!checkedIn ? 'primary' : 'secondary'}
            type="button"
            disabled={punching || checkedIn}
            onClick={() => void handlePunch('in')}
          >
            {punchingAction === 'in' ? 'Đang ghi giờ vào…' : 'Chấm công vào'}
          </Button>
          <Button
            className="attendance-button"
            size="md"
            kind={checkedIn && !checkedOut ? 'primary' : 'secondary'}
            type="button"
            disabled={punching || !checkedIn || checkedOut}
            onClick={() => void handlePunch('out')}
          >
            {punchingAction === 'out' ? 'Đang ghi giờ ra…' : 'Chấm công ra'}
          </Button>
          <Button
            className="personal-exit-button"
            kind="tertiary"
            size="md"
            type="button"
            onClick={() => onEndSession()}
          >
            Thoát
          </Button>
        </div>
        <p id="personal-punch-hint" className="personal-punch-hint" role="status">{punchHint}</p>

        {punchError ? (
          <InlineNotification kind="error" role="alert" title="Chưa ghi nhận được chấm công" subtitle={punchError} hideCloseButton lowContrast />
        ) : null}

        {receipt && receipt.attendance.length > 0 ? (
          <div className="attendance-confirmations" aria-live="polite">
            {receipt.attendance.map(item => {
              const at = receipt.action === 'out' ? item.departed_at : item.arrived_at
              return (
                <div className="attendance-confirmation" key={item.employee_id}>
                  <span className="attendance-confirmation-check" aria-hidden="true">
                    <svg viewBox="0 0 24 24"><path d="m6.5 12.5 3.5 3.5 7.5-8" /></svg>
                  </span>
                  <div className="attendance-confirmation-copy">
                    <strong>{item.name}</strong>
                    <span>{at ? `${receipt.action === 'out' ? 'Đã ghi giờ ra' : 'Đã ghi giờ vào'}: ${formatTime(at)}` : 'Chưa có giờ chấm công'}</span>
                    {receipt.replayed ? <small>Giữ nguyên thời gian đã lưu của lượt chấm công.</small> : null}
                  </div>
                  <span className="attendance-confirmation-badge">Đã lưu</span>
                </div>
              )
            })}
          </div>
        ) : null}
      </section>

      <PersonalMonthlySummary
        token={token}
        employeeId={employee.employee_id}
        refreshKey={reload}
        onSessionExpired={onEndSession}
      />

      <section className="personal-history" aria-labelledby="personal-history-title">
        <div className="personal-history-header">
          <div>
            <h4 id="personal-history-title">Lịch sử chấm công</h4>
            <p>Chỉ hiển thị dữ liệu chấm công của {employee.name} ({employee.employee_id}).</p>
          </div>
        </div>

        <form className="personal-records-filters" onSubmit={event => { event.preventDefault(); setReload(value => value + 1) }}>
          <TextInput id="personal-records-start" type="date" labelText="Từ ngày" value={start} max={end || undefined}
            invalid={!!invalid} invalidText={invalid} onChange={event => setStart(event.target.value)} />
          <TextInput id="personal-records-end" type="date" labelText="Đến ngày" value={end} min={start || undefined}
            invalid={!!invalid} invalidText={invalid} onChange={event => setEnd(event.target.value)} />
          <div className="records-actions">
            <Button kind="tertiary" size="md" type="button" onClick={() => quick(0)}>Hôm nay</Button>
            <Button kind="tertiary" size="md" type="button" onClick={() => quick(29)}>30 ngày gần nhất</Button>
            <Button kind="primary" size="md" type="submit" disabled={!!invalid || busy}>Làm mới</Button>
          </div>
        </form>

        <div role="status" aria-live="polite">
          {busy ? <p className="records-note">Đang tải lịch sử chấm công…</p> : null}
          {!busy && !historyError && !invalid && records.length > 0 ? (
            <p className="records-note">{records.length} lượt chấm công</p>
          ) : null}
          {!busy && !historyError && !invalid && records.length === 0 ? (
            <p className="records-note records-empty">Chưa có lượt chấm công nào trong khoảng ngày này.</p>
          ) : null}
        </div>
        {historyError ? (
          <InlineNotification kind="error" role="alert" title="Không tải được lịch sử chấm công" subtitle={historyError} hideCloseButton lowContrast />
        ) : null}
        {truncated ? (
          <InlineNotification kind="warning" title="Danh sách đã được rút gọn" subtitle="Chỉ hiển thị 500 lượt mới nhất. Hãy thu hẹp khoảng ngày." hideCloseButton lowContrast />
        ) : null}

        {records.length > 0 && !invalid ? (
          <TableContainer className="personal-records-table" role="region" aria-labelledby="personal-history-title" tabIndex={0}>
            <Table size="lg" aria-label="Lịch sử chấm công cá nhân">
              <TableHead>
                <TableRow>
                  <TableHeader>Ngày</TableHeader>
                  <TableHeader>Giờ vào</TableHeader>
                  <TableHeader>Giờ ra</TableHeader>
                  <TableHeader>Tổng giờ</TableHeader>
                  <TableHeader>Đi muộn</TableHeader>
                  <TableHeader>Về sớm</TableHeader>
                  <TableHeader>Số công</TableHeader>
                  <TableHeader>Ghi chú</TableHeader>
                </TableRow>
              </TableHead>
              <TableBody>
                {records.map(row => (
                  <TableRow key={row.attendance_date}>
                    <TableCell data-label="Ngày"><time dateTime={row.attendance_date}>{formatDay(row.attendance_date)}</time></TableCell>
                    <TableCell data-label="Giờ vào"><time dateTime={row.arrived_at}>{formatTime(row.arrived_at)}</time></TableCell>
                    <TableCell data-label="Giờ ra">{row.departed_at ? <time dateTime={row.departed_at}>{formatTime(row.departed_at)}</time> : '—'}</TableCell>
                    <TableCell data-label="Tổng giờ"><span className="history-duration">{formatElapsedHoursVi(row.arrived_at, row.departed_at)}</span></TableCell>
                    <TableCell data-label="Đi muộn">{dayOfWeek(row.attendance_date) === 0 ? '—' : formatMinutes(calculateLateMinutesForRow(row.attendance_date, row.arrived_at))}</TableCell>
                    <TableCell data-label="Về sớm">{dayOfWeek(row.attendance_date) === 0 || !row.departed_at ? '—' : formatMinutes(calculateEarlyLeaveMinutesForRow(row.attendance_date, row.departed_at, dayOfWeek(row.attendance_date) === 6 ? DEFAULT_SATURDAY_END : DEFAULT_WORKDAY_END))}</TableCell>
                    <TableCell data-label="Số công">{formatWorkUnitsVi(dailyWorkUnits(row))}</TableCell>
                    <TableCell data-label="Ghi chú">
                      <div className="history-note-tags">
                        {describeAttendanceRecordNote(row, current).map(tag => (
                          <Tag key={tag.label} type={tag.type} size="md">{tag.label}</Tag>
                        ))}
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </TableContainer>
        ) : null}
      </section>
    </div>
  )
}
