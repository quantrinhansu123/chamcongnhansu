import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright'

const ZONE = 'Asia/Ho_Chi_Minh'
const PREVIEW_PORT = 4179
const PREVIEW_URL = process.env.FRONTEND_URL || `http://127.0.0.1:${PREVIEW_PORT}`
let previewServer = null

before(async () => {
  previewServer = await startPreviewServer()
})

after(() => {
  previewServer?.kill()
  previewServer = null
})

function shiftMonth(monthKey, delta) {
  const [year, month] = monthKey.split('-').map(Number)
  const total = year * 12 + (month - 1) + delta
  const nextYear = Math.floor(total / 12)
  const nextMonth = (total % 12) + 1
  return `${String(nextYear).padStart(4, '0')}-${String(nextMonth).padStart(2, '0')}`
}

function monthBounds(monthKey, today) {
  const [year, month] = monthKey.split('-').map(Number)
  const mm = String(month).padStart(2, '0')
  const start = `${year}-${mm}-01`
  if (monthKey === today.slice(0, 7)) return { start, end: today }
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate()
  return { start, end: `${year}-${mm}-${String(lastDay).padStart(2, '0')}` }
}

function dayOfWeek(isoDate) {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay()
}

function shiftIsoDay(isoDate, delta) {
  const [y, m, d] = isoDate.split('-').map(Number)
  return new Date(Date.UTC(y, m - 1, d + delta)).toISOString().slice(0, 10)
}

function listMonthDays(monthKey) {
  const [y, m] = monthKey.split('-').map(Number)
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate()
  const days = []
  for (let d = 1; d <= last; d += 1) {
    days.push(`${monthKey}-${String(d).padStart(2, '0')}`)
  }
  return days
}

function nowTimeInZone() {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: ZONE,
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).format(new Date())
}

async function startPreviewServer() {
  if (process.env.FRONTEND_URL) return null
  const viteBin = path.resolve(process.cwd(), 'node_modules/vite/bin/vite.js')
  const child = spawn(
    process.execPath,
    [viteBin, 'preview', '--host', '127.0.0.1', '--port', String(PREVIEW_PORT), '--strictPort'],
    { cwd: process.cwd(), stdio: 'pipe' },
  )
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(PREVIEW_URL)
      if (response.ok) return child
    } catch {
      // Wait for Vite preview to bind.
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  child.kill()
  throw new Error('Vite preview server did not become ready in time.')
}

async function checkSummaryTypography(page) {
  await page.evaluate(() => document.fonts.ready)
  const expected = [
    ['.personal-name-row h2', '28px', '600'],
    ['.camera-guide', '12px', '400'],
    ['.personal-summary-heading h4', '16px', '600'],
    ['.personal-metric-label', '12px', '600'],
    ['.personal-metric-value', '28px', '600'],
    ['.personal-metric-unit', '12px', '400'],
  ]
  for (const [selector, size, weight] of expected) {
    const style = await page.locator(selector).first().evaluate(element => {
      const computed = getComputedStyle(element)
      return { family: computed.fontFamily, size: computed.fontSize, weight: computed.fontWeight }
    })
    assert.match(style.family, /^"?Inter/, selector)
    assert.equal(style.size, size, selector)
    assert.equal(style.weight, weight, selector)
  }
  assert.equal(await page.evaluate(() => [...document.fonts].some(font => font.status === 'error')), false)
  assert.equal(
    await page.evaluate(() => [...document.fonts].some(font => font.family.includes('Inter') && font.status === 'loaded')),
    true,
  )
}

test('personal monthly summary implements Mon-Fri/Sat work units, late hours, unrecorded cutoff, privacy, 404 fallback, keyboard, and responsive layout', async () => {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })

  try {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date())
    const currentMonth = today.slice(0, 7)
    const prevMonth = shiftMonth(currentMonth, -1)
    const twoMonthsAgo = shiftMonth(currentMonth, -2)
    const threeMonthsAgo = shiftMonth(currentMonth, -3)
    const fourMonthsAgo = shiftMonth(currentMonth, -4)
    const currentFirst = `${currentMonth}-01`
    const currentDow = dayOfWeek(today)
    const firstDow = dayOfWeek(currentFirst)
    const firstWorkUnit = firstDow === 6 ? 0.5 : firstDow === 0 ? 0 : 1

    const twoAgoDays = listMonthDays(twoMonthsAgo)
    const twoAgoWeekdays = twoAgoDays.filter(d => dayOfWeek(d) >= 1 && dayOfWeek(d) <= 5)
    const twoAgoSaturdays = twoAgoDays.filter(d => dayOfWeek(d) === 6)
    const twoAgoSundays = twoAgoDays.filter(d => dayOfWeek(d) === 0)
    const twoAgoMonSatCount = twoAgoDays.filter(d => dayOfWeek(d) !== 0).length
    const twoAgoExpectedUnrecorded = twoAgoMonSatCount - 6 // 5 weekdays + 1 Saturday recorded

    const threeAgoDays = listMonthDays(threeMonthsAgo)
    const threeAgoMonSat = threeAgoDays.filter(d => dayOfWeek(d) !== 0)
    const threeAgoExpectedUnits = threeAgoMonSat.reduce((acc, d) => acc + (dayOfWeek(d) === 6 ? 0.5 : 1), 0)

    const fourAgoDays = listMonthDays(fourMonthsAgo)
    const fourAgoWeekdays = fourAgoDays.filter(d => dayOfWeek(d) >= 1 && dayOfWeek(d) <= 5)
    const fourAgoExpectedUnrecorded = fourAgoDays.filter(d => dayOfWeek(d) !== 0).length - 1

    let allowIdentify = false
    let checkedOutToday = false
    let activeToken = 'tok-emp-001'
    let forceSummary404 = false
    let forceSummaryError = false
    let forceExpiredSession = false
    const forbiddenEndpoints = []
    const summaryRequests = []
    const recordRequests = []
    const pageErrors = []

    const buildEmpRecords = () => [
      // Current month: day 01 on time + today 30m late (incomplete until punch out)
      ...(today !== currentFirst && firstDow !== 0
        ? [
            {
              attendance_date: currentFirst,
              employee_id: 'EMP001',
              name: 'Nguyễn Thị Minh Anh',
              arrived_at: `${currentFirst}T00:55:00Z`,
              departed_at: `${currentFirst}T10:05:00Z`,
              status: 'completed',
            },
          ]
        : []),
      {
        attendance_date: today,
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${today}T01:30:00Z`,
        departed_at: checkedOutToday ? `${today}T10:30:00Z` : null,
        status: checkedOutToday ? 'completed' : 'working',
      },
      // Two months ago: on-time + overtime no-bonus, 15m late + overtime, incomplete 75m late, 1s late + 1m40s early, past-shift-end clamp (0), Sat 10m1s late + 9m40s early, Sun excluded.
      {
        attendance_date: twoAgoWeekdays[0],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoWeekdays[0]}T00:55:00Z`,
        departed_at: `${twoAgoWeekdays[0]}T10:00:00Z`,
        status: 'completed',
      },
      {
        attendance_date: twoAgoWeekdays[1],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoWeekdays[1]}T01:15:00Z`,
        departed_at: `${twoAgoWeekdays[1]}T10:10:00Z`,
        status: 'completed',
      },
      {
        attendance_date: twoAgoWeekdays[2],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoWeekdays[2]}T02:15:00Z`,
        departed_at: null,
        status: 'working',
      },
      {
        attendance_date: twoAgoWeekdays[3],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoWeekdays[3]}T01:00:01Z`,
        departed_at: `${twoAgoWeekdays[3]}T09:58:20Z`,
        status: 'completed',
      },
      {
        attendance_date: twoAgoWeekdays[4],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoWeekdays[4]}T10:10:00Z`,
        departed_at: `${twoAgoWeekdays[4]}T10:30:00Z`,
        status: 'completed',
      },
      {
        attendance_date: twoAgoSaturdays[0],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoSaturdays[0]}T01:10:01Z`,
        departed_at: `${twoAgoSaturdays[0]}T04:50:20Z`,
        status: 'completed',
      },
      {
        attendance_date: twoAgoSundays[0],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${twoAgoSundays[0]}T02:00:00Z`,
        departed_at: `${twoAgoSundays[0]}T04:00:00Z`,
        status: 'completed',
      },
      // Three months ago: every Mon-Sat workday completed strictly on time
      ...threeAgoMonSat.map(day => ({
        attendance_date: day,
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${day}T00:55:00Z`,
        departed_at: dayOfWeek(day) === 6 ? `${day}T05:05:00Z` : `${day}T10:05:00Z`,
        status: 'completed',
      })),
      // Four months ago: single weekday arriving 08:00:01 (+07:00) -> 1m late => 479/480 (0,9979 công; 0,02 giờ)
      {
        attendance_date: fourAgoWeekdays[0],
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        arrived_at: `${fourAgoWeekdays[0]}T01:00:01Z`,
        departed_at: `${fourAgoWeekdays[0]}T10:00:00Z`,
        status: 'completed',
      },
    ]

    const ceilMin = deltaSeconds => (deltaSeconds > 0 ? Math.floor((deltaSeconds + 59) / 60) : 0)

    const buildSummaryPayload = month => {
      const bounds = monthBounds(month, today)
      const rows = buildEmpRecords().filter(
        row => row.attendance_date >= bounds.start && row.attendance_date <= bounds.end,
      )
      const byDay = new Map(rows.map(r => [r.attendance_date, r]))

      let completedDays = 0
      let sundayRecordedDays = 0
      let fullWorkdays = 0
      let halfWorkdays = 0
      let lateDays = 0
      let lateMinutes = 0
      let earlyLeaveDays = 0
      let earlyLeaveMinutes = 0
      let totalWork480 = 0

      for (const [day, row] of byDay.entries()) {
        if (row.departed_at) completedDays += 1
        const dow = dayOfWeek(day)
        if (dow === 0) {
          sundayRecordedDays += 1
          continue
        }
        const isSat = dow === 6
        const shiftEnd = isSat ? '12:00' : '17:00'
        const startSec = Math.floor(Date.parse(`${day}T08:00:00+07:00`) / 1000)
        const arrivedSec = Math.floor(Date.parse(row.arrived_at) / 1000)
        const dayLateMin = ceilMin(arrivedSec - startSec)
        if (dayLateMin > 0) {
          lateDays += 1
          lateMinutes += dayLateMin
        }
        if (row.departed_at) {
          if (isSat) halfWorkdays += 1
          else fullWorkdays += 1
          const endSec = Math.floor(Date.parse(`${day}T${shiftEnd}:00+07:00`) / 1000)
          const departedSec = Math.floor(Date.parse(row.departed_at) / 1000)
          const dayEarlyMin = ceilMin(endSec - departedSec)
          if (dayEarlyMin > 0) {
            earlyLeaveDays += 1
            earlyLeaveMinutes += dayEarlyMin
          }
          const base480 = isSat ? 240 : 480
          totalWork480 += Math.max(0, base480 - dayLateMin - dayEarlyMin)
        }
      }

      // Simulate employee created on currentMonth-01 for prevMonth ("before creation") vs full month for older test cases.
      const employeeCreatedDate = month === prevMonth ? currentFirst : fourAgoDays[0]
      let candidateEnd = bounds.end
      let todayPendingCutoff = false
      if (bounds.end === today) {
        const dow = dayOfWeek(today)
        if (dow === 0) {
          candidateEnd = shiftIsoDay(today, -1)
        } else {
          const cutoff = dow === 6 ? '12:00:00' : '17:00:00'
          if (nowTimeInZone() <= cutoff) {
            candidateEnd = shiftIsoDay(today, -1)
            if (!byDay.has(today)) todayPendingCutoff = true
          }
        }
      }
      const candidateStart = bounds.start > employeeCreatedDate ? bounds.start : employeeCreatedDate
      const evalDays = []
      let unrecordedWorkdays = 0
      let cursor = candidateStart
      while (cursor <= candidateEnd) {
        if (dayOfWeek(cursor) !== 0) {
          evalDays.push(cursor)
          if (!byDay.has(cursor)) unrecordedWorkdays += 1
        }
        cursor = shiftIsoDay(cursor, 1)
      }

      return {
        month,
        start: bounds.start,
        end: bounds.end,
        workday_start: '08:00',
        workday_end: '17:00',
        saturday_start: '08:00',
        saturday_end: '12:00',
        recorded_days: byDay.size,
        completed_days: completedDays,
        incomplete_days: byDay.size - completedDays,
        sunday_recorded_days: sundayRecordedDays,
        work_units: Math.round((totalWork480 * 10_000) / 480) / 10_000,
        full_workdays: fullWorkdays,
        half_workdays: halfWorkdays,
        late_days: lateDays,
        late_minutes: lateMinutes,
        late_seconds: lateMinutes * 60,
        early_leave_days: earlyLeaveDays,
        early_leave_minutes: earlyLeaveMinutes,
        unrecorded_workdays: unrecordedWorkdays,
        evaluated_workdays: evalDays.length,
        evaluation_start: evalDays[0] ?? null,
        evaluation_end: evalDays.at(-1) ?? null,
        employee_created_date: employeeCreatedDate,
        today_pending_cutoff: todayPendingCutoff,
        truncated: false,
      }
    }

    const formatUnitsVi = value => new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 4 }).format(value)

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
    page.on('pageerror', error => pageErrors.push(error.message))

    await page.route('**/api/session', route => route.fulfill({ json: { role: 'kiosk', authentication_required: false } }))
    await page.route('**/api/identify/status', route =>
      route.fulfill({ json: { has_employees: true, has_compatible_employees: true } }),
    )
    await page.route('**/api/employees', route => {
      forbiddenEndpoints.push('/api/employees')
      return route.fulfill({ status: 403, json: { code: 'admin_required', detail: 'Forbidden' } })
    })
    await page.route('**/api/attendance/records**', route => {
      forbiddenEndpoints.push('/api/attendance/records')
      return route.fulfill({ status: 403, json: { code: 'admin_required', detail: 'Forbidden' } })
    })

    await page.route('**/api/identify/batch', route => {
      if (!allowIdentify) {
        return route.fulfill({
          json: { mode: 'multi', status: 'no_face', total_detected: 0, faces: [], identified: [] },
        })
      }
      const emp = {
        employee_id: 'EMP001',
        name: 'Nguyễn Thị Minh Anh',
        is_arrive: true,
        arrived_at: `${today}T01:30:00Z`,
        departed_at: checkedOutToday ? `${today}T10:30:00Z` : null,
        requires_reenrollment: false,
      }
      return route.fulfill({
        json: {
          mode: 'multi',
          status: 'identified',
          total_detected: 1,
          faces: [
            {
              employee_id: 'EMP001',
              name: 'Nguyễn Thị Minh Anh',
              distance: 0.21,
              location: { top: 60, left: 60, right: 200, bottom: 200 },
              status: 'identified',
              issue: null,
            },
          ],
          identified: [
            {
              employee: emp,
              session_token: activeToken,
              expires_at: new Date(Date.now() + 300_000).toISOString(),
              distance: 0.21,
              location: { top: 60, left: 60, right: 200, bottom: 200 },
            },
          ],
        },
      })
    })

    await page.route('**/api/me/logout', route => route.fulfill({ json: { status: 'logged_out' } }))
    await page.route('**/api/me/punch-requests/*', route =>
      route.fulfill({ json: { request_id: 'req-1', status: 'not_found' } }),
    )
    await page.route('**/api/me/punch', route => {
      assert.equal(route.request().headers()['x-employee-session'], activeToken)
      checkedOutToday = true
      return route.fulfill({
        json: {
          faces: [],
          attendance_updated: ['EMP001'],
          attendance: [
            {
              employee_id: 'EMP001',
              name: 'Nguyễn Thị Minh Anh',
              is_arrive: true,
              arrived_at: `${today}T01:30:00Z`,
              departed_at: `${today}T10:30:00Z`,
              requires_reenrollment: false,
            },
          ],
          request_id: 'req-out-1',
          status: 'confirmed',
          action: 'out',
          replayed: false,
        },
      })
    })

    await page.route('**/api/me/attendance/summary**', route => {
      const url = new URL(route.request().url())
      const month = url.searchParams.get('month') ?? currentMonth
      const tokenHeader = route.request().headers()['x-employee-session']
      summaryRequests.push({ month, token: tokenHeader })
      assert.equal(tokenHeader, activeToken)

      if (forceExpiredSession) {
        return route.fulfill({
          status: 401,
          json: { code: 'personal_session_expired', detail: 'Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.' },
        })
      }
      if (forceSummary404) {
        return route.fulfill({ status: 404, json: { detail: 'Not Found' } })
      }
      if (forceSummaryError && month === currentMonth) {
        return route.fulfill({
          status: 503,
          json: { code: 'storage_unavailable', detail: 'Máy chủ tạm thời quá tải.' },
        })
      }
      return route.fulfill({ json: buildSummaryPayload(month) })
    })

    await page.route('**/api/me/attendance/records**', route => {
      const url = new URL(route.request().url())
      const start = url.searchParams.get('start') ?? ''
      const end = url.searchParams.get('end') ?? ''
      const tokenHeader = route.request().headers()['x-employee-session']
      recordRequests.push({ start, end, token: tokenHeader })
      assert.equal(tokenHeader, activeToken)

      const records = [
        ...buildEmpRecords(),
        // Foreign employee late completed row injected to verify fallback defense-in-depth filtering.
        {
          attendance_date: today,
          employee_id: 'EMP999',
          name: 'Nhân sự khác',
          arrived_at: `${today}T03:00:00Z`,
          departed_at: `${today}T10:00:00Z`,
          status: 'completed',
        },
      ].filter(row => row.attendance_date >= start && row.attendance_date <= end)

      return route.fulfill({ json: { start, end, truncated: false, records } })
    })

    const formatDayVi = iso => iso.split('-').reverse().join('/')

    // 1. Pre-identification state: 24/24 live camera left, empty right face queue with 3 action buttons.
    await mkdir('node_modules/.cache/personal-summary-preview', { recursive: true })
    await page.goto(PREVIEW_URL)
    await page.locator('.identify-detail-empty').waitFor()
    assert.equal(summaryRequests.length, 0)
    assert.equal(recordRequests.length, 0)
    assert.deepEqual(forbiddenEndpoints, [])
    assert.equal(await page.locator('.personal-summary-card').count(), 0)
    assert.equal(await page.locator('.app-header .header-logo').isVisible(), true)

    const idleGeometry = await page.evaluate(() => {
      const camera = document.querySelector('.identify-camera')?.getBoundingClientRect()
      const detail = document.querySelector('.identify-detail')?.getBoundingClientRect()
      const frame = document.querySelector('.identify-camera .camera-frame')?.getBoundingClientRect()
      const waiting = document.querySelector('.kiosk-waiting-panel')?.getBoundingClientRect()
      const guide = document.querySelector('.camera-guide')?.getBoundingClientRect()
      return { camera, detail, frame, waiting, guide }
    })
    assert.ok(idleGeometry.camera && idleGeometry.detail && idleGeometry.frame && idleGeometry.waiting && idleGeometry.guide)
    assert.ok(idleGeometry.camera.right <= idleGeometry.detail.left + 1, 'camera column should sit left of right panel on 1440px')
    assert.ok(idleGeometry.guide.top >= idleGeometry.frame.bottom - 1, 'camera guide should appear below camera frame')
    await page.screenshot({ path: 'node_modules/.cache/personal-summary-preview/attendance-idle-1440.png', fullPage: true })
    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await page.screenshot({ path: 'node_modules/.cache/personal-summary-preview/attendance-idle-390.png', fullPage: true })
    await page.setViewportSize({ width: 1440, height: 1000 })

    // 2. Identify employee automatically via 24/24 camera; personal workspace appears inline on the right.
    const expectedInitialUnits = today !== currentFirst ? firstWorkUnit : 0
    const expectedCurrentSummary = buildSummaryPayload(currentMonth)
    allowIdentify = true
    await page.locator('#personal-name').waitFor({ timeout: 15_000 })
    await page.locator('.personal-summary-card').waitFor()
    await page.locator('.personal-metric-value').first().waitFor()
    await page.getByText(`${formatUnitsVi(expectedInitialUnits)} công`, { exact: true }).waitFor()

    assert.equal(await page.locator('#personal-name').innerText(), 'Xin chào, Nguyễn Thị Minh Anh')
    assert.equal(await page.getByText('Thêm công thiếu', { exact: false }).count(), 0)
    assert.equal(await page.locator('.personal-action-bar .attendance-button').getByText('Chấm công vào', { exact: true }).count(), 1)
    assert.equal(await page.locator('.personal-action-bar .attendance-button').getByText('Chấm công ra', { exact: true }).count(), 1)
    assert.equal(await page.locator('.personal-action-bar').getByRole('button', { name: 'Thoát', exact: true }).count(), 1)

    await page.locator('.personal-records-table tbody tr').first().waitFor()
    const historyHeaders = await page.locator('.personal-records-table thead th').allInnerTexts()
    assert.deepEqual(historyHeaders, ['Ngày', 'Giờ vào', 'Giờ ra', 'Tổng giờ', 'Đi muộn', 'Về sớm', 'Số công', 'Ghi chú'])

    const todayRowInitial = page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(today) })
    assert.equal(await todayRowInitial.locator('.history-duration').innerText(), '—')
    const todayTagsInitial = await todayRowInitial.locator('.history-note-tags .cds--tag').allInnerTexts()
    assert.deepEqual(
      todayTagsInitial,
      currentDow === 0 ? ['Chủ nhật · Đang làm việc'] : ['Đang làm việc', 'Đi muộn 30 phút'],
    )

    assert.equal(await page.locator('.personal-summary-observed').count(), 0)
    assert.equal(await page.locator('.personal-summary-subtitle').count(), 0)
    assert.equal(await page.locator('.personal-metric-note').count(), 0)
    assert.equal(await page.locator('.personal-summary-card .cds--tag').count(), 0)
    assert.equal(await page.locator('.personal-summary-card .cds--inline-notification--info').count(), 0)
    assert.equal(await page.getByText('Từ 01/', { exact: false }).count(), 0)
    assert.equal(await page.getByText('Quy tắc tổng hợp', { exact: false }).count(), 0)

    assert.equal(await page.evaluate(() => document.activeElement?.id), 'personal-name')
    assert.deepEqual(forbiddenEndpoints, [])
    assert.ok(summaryRequests.some(req => req.month === currentMonth && req.token === activeToken))

    const storageSnapshot = await page.evaluate(() => ({
      localKeys: Object.keys(localStorage),
      sessionValues: Object.entries(sessionStorage),
    }))
    assert.equal(storageSnapshot.localKeys.length, 0)
    for (const [, value] of storageSnapshot.sessionValues) {
      assert.equal(value.includes('EMP001'), false)
      assert.equal(value.includes('EMP999'), false)
    }

    const tileTitles = await page.locator('.personal-metric-label').allInnerTexts()
    assert.deepEqual(tileTitles, ['Tổng số công tháng', 'Số giờ đi muộn', 'Số ngày không chấm công'])
    const tileValues = await page.locator('.personal-metric-value').allInnerTexts()
    assert.deepEqual(tileValues, [
      `${formatUnitsVi(expectedInitialUnits)} công`,
      currentDow === 0 ? '0 giờ' : '0,5 giờ',
      `${expectedCurrentSummary.unrecorded_workdays} ngày`,
    ])

    // 3. Typography check before month switches.
    await checkSummaryTypography(page)

    // 4. Keyboard navigation to month selector + "before creation" month + multi-rule month (Sat 0.5 + Sunday excluded) + full on-time month.
    let reachedSelect = false
    for (let step = 0; step < 12; step += 1) {
      await page.keyboard.press('Shift+Tab')
      if ((await page.evaluate(() => document.activeElement?.id)) === 'personal-summary-month') {
        reachedSelect = true
        break
      }
    }
    assert.equal(reachedSelect, true, 'keyboard Shift+Tab should reach #personal-summary-month')

    await page.keyboard.press('ArrowDown')
    assert.equal(await page.locator('#personal-summary-month').inputValue(), prevMonth)
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.personal-metric-value')].map(el => el.textContent?.trim()).join('|') === '0 công|0 giờ|0 ngày',
    )

    await page.locator('#personal-summary-month').selectOption(twoMonthsAgo)
    await page.getByText('3,4188 công', { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      '3,4188 công',
      '10,87 giờ',
      `${twoAgoExpectedUnrecorded} ngày`,
    ])

    await page.locator('#personal-summary-month').selectOption(threeMonthsAgo)
    await page.getByText(`${formatUnitsVi(threeAgoExpectedUnits)} công`, { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      `${formatUnitsVi(threeAgoExpectedUnits)} công`,
      '0 giờ',
      '0 ngày',
    ])

    await page.locator('#personal-summary-month').selectOption(fourMonthsAgo)
    await page.getByText('0,9979 công', { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      '0,9979 công',
      '0,02 giờ',
      `${fourAgoExpectedUnrecorded} ngày`,
    ])

    // 5. 404 fallback computes identical minute-deducted work_units & late_hours across months and filters out EMP999.
    const recordCountBefore404 = recordRequests.length
    forceSummary404 = true
    await page.locator('#personal-summary-month').selectOption(twoMonthsAgo)
    await page.getByText('3,4188 công', { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      '3,4188 công',
      '10,87 giờ',
      `${twoAgoExpectedUnrecorded} ngày`,
    ])

    await page.locator('#personal-summary-month').selectOption(fourMonthsAgo)
    await page.getByText('0,9979 công', { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      '0,9979 công',
      '0,02 giờ',
      `${fourAgoExpectedUnrecorded} ngày`,
    ])

    await page.locator('#personal-summary-month').selectOption(currentMonth)
    await page.getByText(`${formatUnitsVi(expectedInitialUnits)} công`, { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      `${formatUnitsVi(expectedInitialUnits)} công`,
      currentDow === 0 ? '0 giờ' : '0,5 giờ',
      `${expectedCurrentSummary.unrecorded_workdays} ngày`,
    ])
    assert.ok(
      recordRequests.slice(recordCountBefore404).some(req => req.start === currentFirst && req.end === today),
      '404 summary should fall back to /api/me/attendance/records with month bounds',
    )
    forceSummary404 = false

    // 6. 503 error recovery (must NOT fall back to /api/me/attendance/records).
    await page.locator('#personal-summary-month').selectOption(prevMonth)
    await page.waitForFunction(() =>
      [...document.querySelectorAll('.personal-metric-value')].map(el => el.textContent?.trim()).join('|') === '0 công|0 giờ|0 ngày',
    )
    const recordCountBefore503 = recordRequests.length
    forceSummaryError = true
    await page.locator('#personal-summary-month').selectOption(currentMonth)
    await page.getByText('Không tải được dữ liệu chấm công tháng', { exact: true }).waitFor()
    assert.equal(await page.locator('.personal-summary-observed').count(), 0)
    assert.equal(recordRequests.length, recordCountBefore503, '503 summary must not fall back to /records')
    forceSummaryError = false
    await page.getByRole('button', { name: 'Thử tải lại', exact: true }).click()
    await page.getByText(`${formatUnitsVi(expectedInitialUnits)} công`, { exact: true }).waitFor()

    // 7. Checkout punch refreshes both monthly summary and 5-column history row live.
    const first480 = today !== currentFirst && firstDow !== 0 ? firstWorkUnit * 480 : 0
    const today480AfterPunch = currentDow === 0 ? 0 : Math.max(0, (currentDow === 6 ? 240 : 480) - 30)
    const expectedUnitsAfterPunch = Math.round(((first480 + today480AfterPunch) * 10_000) / 480) / 10_000
    await page.locator('.personal-action-bar').getByRole('button', { name: 'Chấm công ra', exact: true }).click()
    await page.getByText(`${formatUnitsVi(expectedUnitsAfterPunch)} công`, { exact: true }).waitFor()
    assert.deepEqual(await page.locator('.personal-metric-value').allInnerTexts(), [
      `${formatUnitsVi(expectedUnitsAfterPunch)} công`,
      currentDow === 0 ? '0 giờ' : '0,5 giờ',
      `${expectedCurrentSummary.unrecorded_workdays} ngày`,
    ])

    const todayRowCompleted = page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(today) })
    await todayRowCompleted.locator('.history-duration').getByText('9 giờ', { exact: true }).waitFor()
    const todayTagsCompleted = await todayRowCompleted.locator('.history-note-tags .cds--tag').allInnerTexts()
    assert.deepEqual(
      todayTagsCompleted,
      currentDow === 0 ? ['Chủ nhật · Đã ra ca'] : ['Đi muộn 30 phút'],
    )

    // Verify factual history durations and notes across early-leave, incomplete past row, Saturday, and Sunday rows.
    await page.locator('#personal-records-start').fill(twoAgoDays[0])
    await page.locator('#personal-records-end').fill(twoAgoDays.at(-1))
    await page.getByRole('button', { name: 'Làm mới', exact: true }).click()
    const onTimeRow = page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(twoAgoWeekdays[0]) })
    await onTimeRow.waitFor()
    assert.equal(await onTimeRow.locator('.history-duration').innerText(), '9 giờ 5 phút')
    assert.deepEqual(await onTimeRow.locator('.history-note-tags .cds--tag').allInnerTexts(), ['Đúng giờ'])

    const incompletePastRow = page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(twoAgoWeekdays[2]) })
    assert.equal(await incompletePastRow.locator('.history-duration').innerText(), '—')
    assert.deepEqual(
      await incompletePastRow.locator('.history-note-tags .cds--tag').allInnerTexts(),
      ['Chưa có giờ ra', 'Đi muộn 1 giờ 15 phút'],
    )

    const earlyLeaveRow = page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(twoAgoWeekdays[3]) })
    assert.equal(await earlyLeaveRow.locator('.history-duration').innerText(), '8 giờ 58 phút')
    assert.deepEqual(
      await earlyLeaveRow.locator('.history-note-tags .cds--tag').allInnerTexts(),
      ['Đi muộn 1 phút', 'Về sớm 2 phút'],
    )

    const sundayRow = page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(twoAgoSundays[0]) })
    assert.equal(await sundayRow.locator('.history-duration').innerText(), '2 giờ')
    assert.deepEqual(await sundayRow.locator('.history-note-tags .cds--tag').allInnerTexts(), ['Chủ nhật · Đã ra ca'])

    assert.equal(await page.getByRole('button', { name: '7 ngày gần nhất', exact: true }).count(), 0)
    await page.getByRole('button', { name: '30 ngày gần nhất', exact: true }).click()
    await page.locator('.personal-records-table tbody tr', { hasText: formatDayVi(today) }).waitFor()

    // 8. Responsive desktop, tablet, and mobile layout checks + screenshots.
    for (const width of [1440, 1200, 1180, 1024, 768, 390, 320]) {
      const height = width <= 390 ? 844 : 1000
      await page.setViewportSize({ width, height })
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
        `page overflows horizontally at ${width}px`,
      )
      const tileMetrics = await page.locator('.personal-metric-tile').evaluateAll(elements =>
        elements.map(el => {
          const rect = el.getBoundingClientRect()
          return { top: rect.top, overflow: el.scrollWidth > el.clientWidth + 1 }
        }),
      )
      assert.equal(tileMetrics.length, 3)
      for (const tile of tileMetrics) {
        assert.equal(tile.overflow, false, `tile overflows at ${width}px`)
      }
      if (width >= 768) {
        assert.ok(Math.abs(tileMetrics[0].top - tileMetrics[1].top) <= 2)
        assert.ok(Math.abs(tileMetrics[1].top - tileMetrics[2].top) <= 2)
        for (const selector of ['.personal-action-bar > button', '.personal-records-filters .records-actions > button', '.personal-meta > span']) {
          const tops = await page.locator(selector).evaluateAll(elements => elements.map(el => el.getBoundingClientRect().top))
          assert.ok(Math.max(...tops) - Math.min(...tops) <= 2, `${selector} wraps at ${width}px`)
        }
        const cellsStayOnOneLine = await page.locator('.personal-records-table :is(th, td)').evaluateAll(cells =>
          cells.every(cell => getComputedStyle(cell).whiteSpace === 'nowrap'),
        )
        assert.equal(cellsStayOnOneLine, true)
      }
      if (width === 1440) {
        const twoCol = await page.evaluate(() => {
          const cam = document.querySelector('.identify-camera')?.getBoundingClientRect()
          const detail = document.querySelector('.identify-detail')?.getBoundingClientRect()
          return { cam, detail }
        })
        assert.ok(twoCol.cam && twoCol.detail && twoCol.cam.right <= twoCol.detail.left + 1)
      }
      if (width <= 390) {
        assert.ok(tileMetrics[0].top < tileMetrics[1].top && tileMetrics[1].top < tileMetrics[2].top, `tiles should stack vertically at ${width}px`)
      }
      if (width === 1440 || width <= 390) {
        const order = await page.evaluate(() => {
          const header = document.querySelector('.personal-summary-header')?.getBoundingClientRect()
          const grid = document.querySelector('.personal-summary-grid')?.getBoundingClientRect()
          const card = document.querySelector('.personal-summary-card')?.getBoundingClientRect()
          const camera = document.querySelector('.identify-camera .camera-column')?.getBoundingClientRect()
          const summaryUnderCamera = Boolean(document.querySelector('.identify-camera > .personal-summary-card'))
          return { header, grid, card, camera, summaryUnderCamera }
        })
        assert.ok(order.header && order.grid && order.card && order.camera && order.summaryUnderCamera)
        assert.ok(order.header.bottom <= order.grid.top + 1, `header should appear above grid at ${width}px`)
        assert.ok(order.camera.bottom <= order.card.top + 1, `summary card should appear below camera at ${width}px`)
      }
      await page.screenshot({
        path: `node_modules/.cache/personal-summary-preview/summary-${width}.png`,
        fullPage: true,
      })
    }

    // 9. Explicit Thoát button closes personal detail panel cleanly.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.evaluate(() => {
      const panel = document.querySelector('.kiosk-personal-aside')
      if (panel) panel.scrollTop = 0
    })
    const thoatBtn = page.locator('.kiosk-personal-aside').getByRole('button', { name: 'Thoát', exact: true })
    await thoatBtn.click()
    await page.locator('#personal-name').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('.personal-summary-card').count(), 0)

    // 10. Reload to clear the previous punch cooldown and check a fresh expired session.
    activeToken = 'tok-emp-002'
    forceExpiredSession = true
    await page.reload()
    await page.getByText('Phiên cá nhân đã kết thúc', { exact: true }).waitFor({ timeout: 15_000 })
    await page.getByText('Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.', { exact: true }).waitFor()
    assert.equal(await page.locator('.personal-summary-card').count(), 0)

    assert.deepEqual(forbiddenEndpoints, [])
    assert.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
  }
})

test('anti-spoofing stops identification cleanly and top admin header + mobile drawer keyboard navigation work without overflow', async () => {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
    const pageErrors = []
    page.on('pageerror', error => pageErrors.push(error.message))

    // 1. Anti-spoofing blocks login on 24/24 camera, keeps camera active until Tạm dừng, then releases media tracks.
    await page.route('**/api/session', route => route.fulfill({ json: { role: 'kiosk', authentication_required: false } }))
    await page.route('**/api/identify/status', route =>
      route.fulfill({ json: { has_employees: true, has_compatible_employees: true, recognition_mode: 'multi', max_identify_faces: 4 } }),
    )
    await page.route('**/api/identify/batch', route =>
      route.fulfill({
        json: {
          mode: 'multi',
          status: 'spoof_detected',
          total_detected: 1,
          faces: [
            {
              employee_id: null,
              name: 'Nghi ảnh hoặc màn hình',
              distance: null,
              location: { top: 60, left: 60, right: 200, bottom: 200 },
              status: 'spoof',
              issue: 'spoof_detected',
            },
          ],
          identified: [],
        },
      }),
    )

    await page.goto(PREVIEW_URL)
    await page.locator('.spoof-warning').getByText('Phát hiện ảnh hoặc màn hình', { exact: true }).waitFor({ timeout: 15_000 })
    assert.equal(await page.locator('.personal-summary-card').count(), 0)
    assert.equal(await page.locator('.face-queue-card').count(), 0)
    assert.equal(await page.locator('video').evaluate(video => Boolean(video.srcObject)), true)

    await page.getByRole('button', { name: 'Tạm dừng', exact: true }).click()
    await page.getByRole('button', { name: 'Bật camera', exact: true }).waitFor()
    assert.equal(await page.locator('video').evaluate(video => video.srcObject), null)

    // 2. Admin header navigation, SkipToContent focus target, and mobile drawer Escape behavior.
    const adminPage = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
    adminPage.on('pageerror', error => pageErrors.push(error.message))
    await adminPage.route('**/api/session', route => route.fulfill({ json: { role: 'admin', authentication_required: true } }))
    await adminPage.route('**/api/identify/status', route =>
      route.fulfill({ json: { has_employees: true, has_compatible_employees: true } }),
    )
    await adminPage.route('**/api/attendance/records**', route =>
      route.fulfill({ json: { start: '2026-12-01', end: '2026-12-02', truncated: false, records: [] } }),
    )
    await adminPage.route('**/api/employees', route => route.fulfill({ json: [] }))

    await adminPage.goto(PREVIEW_URL)
    await adminPage.getByRole('heading', { name: 'Chấm công', exact: true }).waitFor()
    await adminPage.keyboard.press('Tab')
    assert.equal(await adminPage.locator(':focus').innerText(), 'Đến nội dung chính')
    await adminPage.keyboard.press('Enter')
    assert.equal(await adminPage.evaluate(() => document.activeElement?.id), 'main-content')

    const headerNav = adminPage.locator('.app-header nav.cds--header__nav')
    const tabs = [
      ['Danh sách chấm công', '/danh_sach_cham_cong'],
      ['Đăng ký nhân viên', '/dang_ky_nhan_vien'],
      ['Danh sách nhân sự', '/danh_sach_nhan_su'],
      ['Chấm công', '/cham_cong'],
    ]
    for (const [label, path] of tabs) {
      await adminPage.getByRole('button', { name: 'Khu vực quản trị', exact: true }).click()
      await headerNav.getByText(label, { exact: true }).click()
      await adminPage.getByRole('heading', { name: label, exact: true, level: 1 }).waitFor()
      assert.equal(new URL(adminPage.url()).pathname, path)
      assert.deepEqual(await headerNav.getByRole('link').allInnerTexts(), [label])
      assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    }

    await adminPage.goto(new URL('/danh_sach_nhan_su', PREVIEW_URL).href)
    await adminPage.getByRole('heading', { name: 'Danh sách nhân sự', exact: true, level: 1 }).waitFor()
    await adminPage.reload()
    await adminPage.getByRole('heading', { name: 'Danh sách nhân sự', exact: true, level: 1 }).waitFor()
    assert.deepEqual(await headerNav.getByRole('link').allInnerTexts(), ['Danh sách nhân sự'])

    await adminPage.setViewportSize({ width: 390, height: 844 })
    assert.equal(await adminPage.locator('.app-header nav.cds--header__nav').isVisible(), false)
    await adminPage.getByRole('button', { name: 'Khu vực quản trị', exact: true }).click()
    await adminPage.getByRole('button', { name: 'Mở menu', exact: true }).click()
    await adminPage.locator('.app-sidebar.cds--side-nav--expanded').waitFor()
    await adminPage.keyboard.press('Escape')
    await adminPage.waitForFunction(() => document.querySelectorAll('.app-sidebar.cds--side-nav--expanded').length === 0)
    assert.equal(await adminPage.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)

    assert.deepEqual(pageErrors, [])
    await adminPage.close()
  } finally {
    await browser.close()
  }
})

test('opens directly into kiosk view without login, enforces small admin auth flow, logout, and post-logout attendance on desktop and mobile', async () => {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })

  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 }, reducedMotion: 'reduce' })
    const adminKey = 'admin-secret-key'
    const pageErrors = []
    const employeeForbiddenCalls = []
    const recordsForbiddenCalls = []
    const employeeAuthCalls = []
    page.on('pageerror', error => pageErrors.push(error.message))

    const today = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date())
    const currentMonth = today.slice(0, 7)

    await page.route('**/api/session', route => {
      const auth = route.request().headers().authorization ?? ''
      if (!auth) {
        return route.fulfill({ json: { role: 'kiosk', authentication_required: true } })
      }
      if (auth === `Bearer ${adminKey}`) {
        return route.fulfill({ json: { role: 'admin', authentication_required: true } })
      }
      return route.fulfill({
        status: 401,
        json: { code: 'authentication_required', detail: 'Mã truy cập không đúng. Vui lòng kiểm tra lại.' },
      })
    })
    await page.route('**/api/identify/status', route =>
      route.fulfill({ json: { has_employees: true, has_compatible_employees: true } }),
    )
    await page.route('**/api/employees', route => {
      const auth = route.request().headers().authorization ?? ''
      if (auth !== `Bearer ${adminKey}`) {
        employeeForbiddenCalls.push(auth)
        return route.fulfill({
          status: 403,
          json: { code: 'admin_required', detail: 'Chỉ quản trị viên được thực hiện thao tác này.' },
        })
      }
      employeeAuthCalls.push(auth)
      return route.fulfill({
        json: [{ employee_id: 'EMP001', name: 'Nguyễn Thị Minh Anh', is_arrive: false, arrived_at: null, departed_at: null }],
      })
    })
    await page.route('**/api/attendance/records**', route => {
      const auth = route.request().headers().authorization ?? ''
      if (auth !== `Bearer ${adminKey}`) {
        recordsForbiddenCalls.push(auth)
        return route.fulfill({
          status: 403,
          json: { code: 'admin_required', detail: 'Chỉ quản trị viên được thực hiện thao tác này.' },
        })
      }
      return route.fulfill({ json: { start: today, end: today, truncated: false, records: [] } })
    })
    await page.route('**/api/identify/batch', route =>
      route.fulfill({
        json: {
          mode: 'multi',
          status: 'identified',
          total_detected: 1,
          faces: [
            {
              employee_id: 'EMP001',
              name: 'Nguyễn Thị Minh Anh',
              distance: 0.19,
              location: { top: 60, left: 60, right: 200, bottom: 200 },
              status: 'identified',
              issue: null,
            },
          ],
          identified: [
            {
              employee: { employee_id: 'EMP001', name: 'Nguyễn Thị Minh Anh', is_arrive: false, arrived_at: null, departed_at: null, requires_reenrollment: false },
              session_token: 'tok-kiosk-after-logout',
              expires_at: new Date(Date.now() + 300_000).toISOString(),
              distance: 0.19,
              location: { top: 60, left: 60, right: 200, bottom: 200 },
            },
          ],
        },
      }),
    )
    await page.route('**/api/me/attendance/summary**', route =>
      route.fulfill({
        json: {
          month: currentMonth,
          start: `${currentMonth}-01`,
          end: today,
          workday_start: '08:00',
          workday_end: '17:00',
          saturday_start: '08:00',
          saturday_end: '12:00',
          recorded_days: 0,
          completed_days: 0,
          incomplete_days: 0,
          sunday_recorded_days: 0,
          work_units: 0,
          full_workdays: 0,
          half_workdays: 0,
          late_days: 0,
          late_minutes: 0,
          late_seconds: 0,
          early_leave_days: 0,
          early_leave_minutes: 0,
          unrecorded_workdays: 0,
          evaluated_workdays: 0,
          evaluation_start: null,
          evaluation_end: null,
          employee_created_date: today,
          today_pending_cutoff: true,
          truncated: false,
        },
      }),
    )
    await page.route('**/api/me/attendance/records**', route =>
      route.fulfill({ json: { start: today, end: today, truncated: false, records: [] } }),
    )
    await page.route('**/api/me/logout', route => route.fulfill({ json: { status: 'logged_out' } }))

    await mkdir('node_modules/.cache/personal-summary-preview', { recursive: true })

    // Step A: Unauthenticated kiosk main view opens immediately on desktop & mobile without login gate or sidebar menu.
    await page.goto(PREVIEW_URL)
    await page.getByRole('heading', { name: 'Chấm công', exact: true, level: 1 }).waitFor()
    await page.locator('.identify-camera .camera-frame').waitFor()
    await page.locator('.kiosk-waiting-panel').waitFor()
    assert.equal(await page.locator('.session-gate').count(), 0)
    assert.equal(await page.getByRole('button', { name: 'Mở menu', exact: true }).count(), 0)
    assert.equal(await page.locator('.app-header nav.cds--header__nav').count(), 0)
    assert.equal(await page.locator('.app-sidebar').count(), 0)
    assert.equal(await page.locator('.header-admin-button').isVisible(), true)
    assert.deepEqual(employeeForbiddenCalls, [])
    assert.deepEqual(recordsForbiddenCalls, [])

    for (const [width, height] of [[1440, 1000], [390, 844], [320, 844]]) {
      await page.setViewportSize({ width, height })
      assert.equal(await page.locator('.header-admin-button').isVisible(), true, `admin trigger should remain visible at ${width}px`)
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
        `kiosk main view overflows horizontally at ${width}px`,
      )
      await page.screenshot({ path: `node_modules/.cache/personal-summary-preview/kiosk-main-${width}.png`, fullPage: true })
    }

    // Step B: Keyboard access to small admin button, Escape closes + restores focus, wrong key shows error & keeps kiosk mode.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.goto(PREVIEW_URL)
    await page.locator('.kiosk-waiting-panel').waitFor()
    await page.keyboard.press('Tab')
    assert.equal(await page.locator(':focus').innerText(), 'Đến nội dung chính')
    await page.keyboard.press('Tab')
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('header-admin-button')), true)
    await page.keyboard.press('Enter')
    await page.locator('#admin-access-key').waitFor()
    assert.equal(await page.evaluate(() => document.activeElement?.id), 'admin-access-key')
    await page.screenshot({ path: 'node_modules/.cache/personal-summary-preview/admin-modal-1440.png', fullPage: true })

    await page.keyboard.press('Escape')
    await page.waitForFunction(() => document.querySelectorAll('.cds--modal.is-visible').length === 0)
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains('header-admin-button')), true)

    await page.keyboard.press('Enter')
    await page.locator('#admin-access-key').waitFor()
    await page.locator('#admin-access-key').fill('wrong-key')
    await page.keyboard.press('Enter')
    await page.getByText('Mã truy cập không đúng. Vui lòng kiểm tra lại.', { exact: true }).waitFor()
    assert.equal(await page.locator('.cds--modal.is-visible').count(), 1)
    assert.equal(await page.locator('.app-header nav.cds--header__nav').count(), 0)
    assert.deepEqual(employeeForbiddenCalls, [])
    assert.equal(await page.evaluate(() => sessionStorage.getItem('attendly.access-key')), null)

    // Step C: Valid admin key opens admin area cleanly, allows navigation & return to attendance on desktop + mobile.
    await page.locator('#admin-access-key').fill(adminKey)
    await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click()
    await page.getByRole('heading', { name: 'Danh sách chấm công', exact: true, level: 1 }).waitFor()
    await page.locator('.app-header nav.cds--header__nav').waitFor()
    await page.getByRole('button', { name: 'Trở lại chấm công', exact: true }).waitFor()
    assert.equal(await page.locator('.header-logout-button').isVisible(), true)
    assert.equal(await page.locator('.header-admin-button').count(), 0)
    await page.screenshot({ path: 'node_modules/.cache/personal-summary-preview/admin-records-1440.png', fullPage: true })

    await page.locator('.app-header nav.cds--header__nav').getByText('Danh sách nhân sự', { exact: true }).click()
    await page.getByRole('cell', { name: 'Nguyễn Thị Minh Anh', exact: true }).waitFor()
    assert.ok(employeeAuthCalls.length >= 1)

    await page.getByRole('button', { name: 'Trở lại chấm công', exact: true }).click()
    await page.getByRole('heading', { name: 'Chấm công', exact: true, level: 1 }).waitFor()
    assert.equal(await page.locator('.identify-camera .camera-frame').isVisible(), true)
    assert.equal(await page.locator('.app-header nav.cds--header__nav').isVisible(), true)
    assert.equal(await page.locator('.header-logout-button').isVisible(), true)

    await page.setViewportSize({ width: 390, height: 844 })
    assert.equal(await page.getByRole('button', { name: 'Mở menu', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: 'Khu vực quản trị', exact: true }).isVisible(), true)
    assert.equal(await page.locator('.header-logout-button').isVisible(), true)
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await page.getByRole('button', { name: 'Khu vực quản trị', exact: true }).click()
    await page.getByRole('heading', { name: 'Danh sách chấm công', exact: true, level: 1 }).waitFor()
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true)
    await page.screenshot({ path: 'node_modules/.cache/personal-summary-preview/admin-records-390.png', fullPage: true })

    await page.setViewportSize({ width: 320, height: 844 })
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      'admin records view overflows horizontally at 320px',
    )
    await page.getByRole('button', { name: 'Trở lại chấm công', exact: true }).click()
    await page.getByRole('heading', { name: 'Chấm công', exact: true, level: 1 }).waitFor()
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      true,
      'admin attendance view overflows horizontally at 320px',
    )

    // Step D: Logout clears admin navigation, returns directly to kiosk mode, and kiosk identification works cleanly.
    await page.setViewportSize({ width: 1440, height: 1000 })
    await page.locator('.header-logout-button').click()
    await page.getByRole('heading', { name: 'Chấm công', exact: true, level: 1 }).waitFor()
    await page.locator('.header-admin-button').waitFor()
    assert.equal(await page.getByRole('button', { name: 'Mở menu', exact: true }).count(), 0)
    assert.equal(await page.locator('.app-header nav.cds--header__nav').count(), 0)
    assert.equal(await page.locator('.app-sidebar').count(), 0)
    assert.equal(await page.evaluate(() => sessionStorage.getItem('attendly.access-key')), null)

    const employeeCallsBeforeKioskIdentify = employeeAuthCalls.length
    await page.locator('#personal-name').waitFor({ timeout: 15_000 })
    assert.equal(await page.locator('#personal-name').innerText(), 'Xin chào, Nguyễn Thị Minh Anh')
    await page.locator('.kiosk-personal-aside').getByRole('button', { name: 'Thoát', exact: true }).click()
    await page.locator('#personal-name').waitFor({ state: 'hidden' })

    assert.equal(employeeAuthCalls.length, employeeCallsBeforeKioskIdentify)
    assert.deepEqual(employeeForbiddenCalls, [])
    assert.deepEqual(recordsForbiddenCalls, [])
    assert.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
  }
})
