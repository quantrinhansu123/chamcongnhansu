import { useCallback, useEffect, useMemo, useState } from 'react'
import {
  Button, InlineNotification, Table, TableBody, TableCell, TableContainer, TableHead, TableHeader, TableRow, Tag, TextInput,
} from '@carbon/react'
import { getAttendanceRecords } from '../services/api'
import type { AttendanceRecord } from '../types/face'
import {
  calculateEarlyLeaveMinutesForRow, calculateLateMinutesForRow,
  DEFAULT_SATURDAY_END, DEFAULT_SATURDAY_START, DEFAULT_WORKDAY_END, DEFAULT_WORKDAY_START,
} from '../utils/monthlySummary'

const ZONE = 'Asia/Ho_Chi_Minh'
const MAX_DAYS = 93
const REFRESH_MS = 30_000

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date())
const dayNumber = (value: string) => Date.UTC(+value.slice(0, 4), +value.slice(5, 7) - 1, +value.slice(8, 10)) / 86_400_000
const shiftDay = (value: string, days: number) => new Date((dayNumber(value) + days) * 86_400_000).toISOString().slice(0, 10)
const validDay = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(dayNumber(value))
const formatDay = (value: string) => value.split('-').reverse().join('/')
const formatTime = (value: string | null) => value
  ? new Intl.DateTimeFormat('vi-VN', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone: ZONE }).format(new Date(value))
  : '—'

function rangeError(start: string, end: string) {
  if (!validDay(start) || !validDay(end)) return 'Chọn đủ ngày bắt đầu và ngày kết thúc.'
  if (start > end) return 'Ngày bắt đầu không được sau ngày kết thúc.'
  if (dayNumber(end) - dayNumber(start) >= MAX_DAYS) return `Chỉ xem tối đa ${MAX_DAYS} ngày mỗi lần.`
  return ''
}

function StatusTag({ record, current }: { record: AttendanceRecord; current: string }) {
  if (record.status === 'completed') return <Tag type="green" size="md">Đã ra ca</Tag>
  return record.attendance_date === current
    ? <Tag type="cyan" size="md">Đang làm việc</Tag>
    : <Tag type="warm-gray" size="md">Chưa có giờ ra</Tag>
}

function ShiftCells({ record }: { record: AttendanceRecord }) {
  const { attendance_date: date, arrived_at: arrivedAt, departed_at: departedAt } = record
  const weekday = new Date(`${date}T00:00:00Z`).getUTCDay()
  const start = weekday === 6 ? DEFAULT_SATURDAY_START : DEFAULT_WORKDAY_START
  const end = weekday === 6 ? DEFAULT_SATURDAY_END : DEFAULT_WORKDAY_END
  const scheduled = weekday !== 0
  const late = scheduled ? `${calculateLateMinutesForRow(date, arrivedAt, start)} phút` : '—'
  const early = scheduled && departedAt ? `${calculateEarlyLeaveMinutesForRow(date, departedAt, end)} phút` : '—'

  return <>
    <TableCell data-label="Giờ vào chuẩn">{scheduled ? start : '—'}</TableCell>
    <TableCell data-label="Giờ ra chuẩn">{scheduled ? end : '—'}</TableCell>
    <TableCell data-label="Đi muộn">{late}</TableCell>
    <TableCell data-label="Về sớm">{early}</TableCell>
  </>
}

export function AttendanceRecordsList({ canChooseDates }: { canChooseDates: boolean }) {
  const [start, setStart] = useState(today)
  const [end, setEnd] = useState(today)
  const [records, setRecords] = useState<AttendanceRecord[]>([])
  const [truncated, setTruncated] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const [reload, setReload] = useState(0)
  const invalid = rangeError(start, end)
  const busy = loading && !invalid
  const current = today()

  useEffect(() => {
    if (invalid) return
    const controller = new AbortController()
    let timeout: number | undefined
    const load = async (silent: boolean) => {
      if (!silent) { setLoading(true); setError('') }
      try {
        if (!silent || !document.hidden) {
          const result = await getAttendanceRecords(start, end, controller.signal)
          if (controller.signal.aborted) return
          setRecords(result.records)
          setTruncated(result.truncated)
          setError('')
          setLoading(false)
        }
      } catch (err) {
        if (controller.signal.aborted) return
        if (!silent) { setRecords([]); setTruncated(false) }
        setError(err instanceof Error ? err.message : 'Không tải được danh sách chấm công.')
      } finally {
        if (!controller.signal.aborted) {
          setLoading(false)
          if (end >= today()) timeout = window.setTimeout(() => void load(true), REFRESH_MS)
        }
      }
    }
    void load(false)
    return () => { controller.abort(); if (timeout !== undefined) window.clearTimeout(timeout) }
  }, [start, end, invalid, reload])

  const search = query.trim().toLocaleLowerCase('vi-VN')
  const visible = useMemo(() => records.filter(row =>
    `${row.name} ${row.employee_id}`.toLocaleLowerCase('vi-VN').includes(search)), [records, search])
  const quick = useCallback((days: number) => { setStart(shiftDay(today(), -days)); setEnd(today()) }, [])
  const description = canChooseDates
    ? 'Các lượt vào/ra đã lưu, mới nhất ở trên.'
    : 'Các lượt vào/ra đã lưu trong ngày hôm nay.'

  return <section className="panel" aria-labelledby="records-title">
    <div className="panel-header">
      <div><h2 id="records-title">Danh sách chấm công</h2><p>{description}</p></div>
      <span className="step-pill">Giờ Việt Nam · UTC+7</span>
    </div>

    <form className="records-filters" onSubmit={event => { event.preventDefault(); setReload(value => value + 1) }}>
      {canChooseDates ? <>
        <TextInput id="records-start" type="date" labelText="Từ ngày" value={start} max={end || undefined}
          invalid={!!invalid} invalidText={invalid} onChange={event => setStart(event.target.value)} />
        <TextInput id="records-end" type="date" labelText="Đến ngày" value={end} min={start || undefined}
          invalid={!!invalid} invalidText={invalid} onChange={event => setEnd(event.target.value)} />
      </> : null}
      <TextInput id="records-search" type="search" labelText="Tìm nhân viên" placeholder="Nhập tên hoặc mã nhân viên"
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className="records-actions">
        {canChooseDates ? <>
          <Button kind="tertiary" size="md" type="button" onClick={() => quick(0)}>Hôm nay</Button>
          <Button kind="tertiary" size="md" type="button" onClick={() => quick(6)}>7 ngày gần nhất</Button>
        </> : null}
        <Button kind="primary" size="md" type="submit" disabled={!!invalid || busy}>Làm mới</Button>
      </div>
    </form>

    <div role="status" aria-live="polite">
      {busy ? <p className="records-note">Đang tải danh sách chấm công…</p> : null}
      {!busy && !error && !invalid ? <p className="records-note">
        {records.length ? `${visible.length} / ${records.length} lượt chấm công` : ''}
      </p> : null}
      {!busy && !error && !invalid && !records.length
        ? <p className="records-note records-empty">Chưa có lượt chấm công nào trong khoảng ngày này.</p> : null}
      {!busy && !error && records.length > 0 && !visible.length
        ? <p className="records-note records-empty">Không tìm thấy nhân viên phù hợp.</p> : null}
    </div>
    {error ? <InlineNotification kind="error" role="alert" title="Không tải được danh sách chấm công" subtitle={error}
      hideCloseButton lowContrast /> : null}
    {truncated ? <InlineNotification kind="warning" title="Danh sách đã được rút gọn"
      subtitle="Chỉ hiển thị 500 lượt mới nhất. Hãy thu hẹp khoảng ngày." hideCloseButton lowContrast /> : null}

    {visible.length > 0 && !invalid ? <TableContainer className="records-table admin-attendance-table" role="region" aria-labelledby="records-title" tabIndex={0}>
      <Table size="lg" aria-label="Danh sách chấm công">
        <TableHead><TableRow>
          <TableHeader>Mã NV</TableHeader><TableHeader>Họ và tên</TableHeader><TableHeader>Ngày</TableHeader>
          <TableHeader>Giờ vào</TableHeader><TableHeader>Giờ ra</TableHeader>
          <TableHeader>Giờ vào chuẩn</TableHeader><TableHeader>Giờ ra chuẩn</TableHeader>
          <TableHeader>Đi muộn</TableHeader><TableHeader>Về sớm</TableHeader><TableHeader>Trạng thái</TableHeader>
        </TableRow></TableHead>
        <TableBody>
          {visible.map(row => <TableRow key={`${row.attendance_date}:${row.employee_id}`}>
            <TableCell data-label="Mã NV">{row.employee_id}</TableCell>
            <TableCell data-label="Họ và tên">{row.name}</TableCell>
            <TableCell data-label="Ngày"><time dateTime={row.attendance_date}>{formatDay(row.attendance_date)}</time></TableCell>
            <TableCell data-label="Giờ vào"><time dateTime={row.arrived_at}>{formatTime(row.arrived_at)}</time></TableCell>
            <TableCell data-label="Giờ ra">{row.departed_at ? <time dateTime={row.departed_at}>{formatTime(row.departed_at)}</time> : '—'}</TableCell>
            <ShiftCells record={row} />
            <TableCell data-label="Trạng thái"><StatusTag record={row} current={current} /></TableCell>
          </TableRow>)}
        </TableBody>
      </Table>
    </TableContainer> : null}
  </section>
}
