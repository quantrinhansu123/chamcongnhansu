import { useEffect, useMemo, useState } from 'react'
import { Button, InlineNotification, Select, SelectItem, SkeletonText, Tile } from '@carbon/react'
import { Calendar, EventSchedule, Time } from '@carbon/icons-react'
import { ApiError, getPersonalAttendanceRecords, getPersonalAttendanceSummary } from '../services/api'
import type { MonthlySummaryMetricKey, PersonalMonthlySummaryResponse } from '../types/face'
import {
  buildMonthlyMetrics,
  currentMonthKey,
  formatMonthLabel,
  listSelectableMonths,
  monthDateBounds,
  summarizeMonthlyRecords,
  todayInZone,
} from '../utils/monthlySummary'

interface PersonalMonthlySummaryProps {
  token: string
  employeeId: string
  refreshKey: number
  onSessionExpired: (message: string) => void
}

const METRIC_ICONS = {
  work_units: Calendar,
  late_hours: Time,
  absent_days: EventSchedule,
} as const satisfies Record<MonthlySummaryMetricKey, typeof Calendar>

export function PersonalMonthlySummary({
  token,
  employeeId,
  refreshKey,
  onSessionExpired,
}: PersonalMonthlySummaryProps) {
  const initialMonth = useMemo(() => currentMonthKey(), [])
  const [selectedMonth, setSelectedMonth] = useState(initialMonth)
  const [summary, setSummary] = useState<PersonalMonthlySummaryResponse | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [manualReload, setManualReload] = useState(0)

  const months = useMemo(() => listSelectableMonths(initialMonth, 12), [initialMonth])
  const metrics = useMemo(() => buildMonthlyMetrics(summary), [summary])

  useEffect(() => {
    const controller = new AbortController()
    const fetchSummary = async () => {
      try {
        return await getPersonalAttendanceSummary(token, selectedMonth, controller.signal)
      } catch (err) {
        // Fall back only when an older running backend has not registered the summary route yet.
        if (err instanceof ApiError && err.status === 404 && !controller.signal.aborted) {
          const bounds = monthDateBounds(selectedMonth, todayInZone())
          const recordsResult = await getPersonalAttendanceRecords(
            token,
            bounds.start,
            bounds.end,
            controller.signal,
          )
          return summarizeMonthlyRecords(
            selectedMonth,
            bounds,
            recordsResult.records,
            employeeId,
            recordsResult.truncated,
          )
        }
        throw err
      }
    }

    const load = async () => {
      setLoading(true)
      setError('')
      try {
        const result = await fetchSummary()
        if (controller.signal.aborted) return
        setSummary(result)
      } catch (err) {
        if (controller.signal.aborted) return
        setSummary(null)
        if (err instanceof ApiError && err.code === 'personal_session_expired') {
          setError('')
          onSessionExpired(err.message)
          return
        }
        setError(
          err instanceof Error ? err.message : 'Không tải được dữ liệu chấm công tháng.',
        )
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    // oxlint-disable-next-line react/set-state-in-effect
    void load()
    return () => controller.abort()
  }, [token, employeeId, selectedMonth, refreshKey, manualReload, onSessionExpired])

  const monthLabel = formatMonthLabel(selectedMonth)

  return (
    <section
      className="personal-summary-card"
      aria-labelledby="personal-summary-title"
      aria-busy={loading}
    >
      <div className="personal-summary-header">
        <div className="personal-summary-heading">
          <h4 id="personal-summary-title">Tổng hợp công tháng</h4>
        </div>
        <div className="personal-summary-controls">
          <Select
            id="personal-summary-month"
            labelText="Chọn tháng"
            size="md"
            value={selectedMonth}
            onChange={event => setSelectedMonth(event.target.value)}
          >
            {months.map(option => (
              <SelectItem key={option.value} value={option.value} text={option.label} />
            ))}
          </Select>
        </div>
      </div>

      {error ? (
        <div className="personal-summary-error">
          <InlineNotification
            kind="error"
            role="alert"
            title="Không tải được dữ liệu chấm công tháng"
            subtitle={error}
            hideCloseButton
            lowContrast
          />
          <Button
            kind="tertiary"
            size="sm"
            type="button"
            onClick={() => setManualReload(value => value + 1)}
          >
            Thử tải lại
          </Button>
        </div>
      ) : null}

      {!error && summary?.truncated ? (
        <InlineNotification
          kind="warning"
          title="Dữ liệu tháng đã được rút gọn"
          subtitle="Máy chủ chỉ trả tối đa 500 lượt mỗi lần truy vấn."
          hideCloseButton
          lowContrast
        />
      ) : null}

      <ul className="personal-summary-grid" aria-label={`Các chỉ số tổng hợp ${monthLabel}`}>
        {metrics.map(metric => {
          const Icon = METRIC_ICONS[metric.key]
          return (
            <li key={metric.key} className="personal-summary-item">
              <Tile className="personal-metric-tile">
                <div className="personal-metric-head">
                  <span className="personal-metric-label">{metric.label}</span>
                  <Icon size={20} className="personal-metric-icon" aria-hidden="true" />
                </div>
                <div className="personal-metric-body">
                  {loading ? (
                    <SkeletonText heading width="45%" />
                  ) : (
                    <p
                      className="personal-metric-value"
                      aria-label={
                        metric.value !== null
                          ? `${metric.label}: ${metric.value}${metric.unit ? ` ${metric.unit}` : ''}`
                          : `${metric.label}: —`
                      }
                    >
                      {metric.value ?? '—'}
                      {metric.value !== null && metric.unit ? (
                        <span className="personal-metric-unit"> {metric.unit}</span>
                      ) : null}
                    </p>
                  )}
                </div>
              </Tile>
            </li>
          )
        })}
      </ul>
    </section>
  )
}
