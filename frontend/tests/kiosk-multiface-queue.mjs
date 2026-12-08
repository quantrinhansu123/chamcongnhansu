import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { chromium } from 'playwright'

const ZONE = 'Asia/Ho_Chi_Minh'
const PREVIEW_PORT = 4181
const PREVIEW_URL = process.env.FRONTEND_URL || `http://127.0.0.1:${PREVIEW_PORT}`
let previewServer = null

before(async () => {
  previewServer = await startPreviewServer()
})

after(() => {
  previewServer?.kill()
  previewServer = null
})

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
      // Wait for Vite preview server.
    }
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  child.kill()
  throw new Error('Vite preview server did not become ready in time.')
}

test('24/7 always-on camera prioritizes single nearest face, replaces when a closer person steps up, supports Check-in/Check-out/Xem, and keeps responsive Carbon layout', async () => {
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  })

  try {
    const today = new Intl.DateTimeFormat('en-CA', { timeZone: ZONE }).format(new Date())
    const currentMonth = today.slice(0, 7)
    const expiresAt = new Date(Date.now() + 300_000).toISOString()

    let mode = 'nearest'
    let nearestTarget = 'NV01'
    let batchIdentifyCalls = 0
    const batchPunchPayloads = []
    const pageErrors = []

    const employeesState = {
      NV01: {
        employee_id: 'NV01',
        name: 'Nguyễn Văn An',
        is_arrive: false,
        arrived_at: null,
        departed_at: null,
        requires_reenrollment: false,
      },
      NV02: {
        employee_id: 'NV02',
        name: 'Trần Thị Bình',
        is_arrive: false,
        arrived_at: null,
        departed_at: null,
        requires_reenrollment: false,
      },
      NV03: {
        employee_id: 'NV03',
        name: 'Phạm Thị Chi',
        is_arrive: true,
        arrived_at: `${today}T01:05:00Z`,
        departed_at: null,
        requires_reenrollment: false,
      },
    }

    const tokenToId = {
      'tok-nv01-live-session': 'NV01',
      'tok-nv02-live-session': 'NV02',
      'tok-nv03-live-session': 'NV03',
    }

    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } })
    page.on('pageerror', err => pageErrors.push(err.message))

    await page.route('**/api/session', route =>
      route.fulfill({ json: { role: 'kiosk', authentication_required: false } }),
    )
    await page.route('**/api/identify/status', route =>
      route.fulfill({
        json: {
          has_employees: true,
          has_compatible_employees: true,
          recognition_mode: mode,
          max_identify_faces: mode === 'multi' ? 4 : 1,
        },
      }),
    )
    await page.route('**/api/identify/batch', route => {
      batchIdentifyCalls += 1
      if (mode === 'nearest') {
        const emp = employeesState[nearestTarget]
        const tok = nearestTarget === 'NV01' ? 'tok-nv01-live-session' : 'tok-nv03-live-session'
        return route.fulfill({
          json: {
            mode: 'nearest',
            status: 'identified',
            total_detected: 2,
            faces: [
              {
                employee_id: emp.employee_id,
                name: emp.name,
                distance: 0.14,
                location: { top: 60, left: 140, right: 340, bottom: 270 },
                status: 'identified',
                issue: null,
              },
              {
                employee_id: null,
                name: 'Đang ưu tiên người gần nhất',
                distance: null,
                location: { top: 90, left: 420, right: 540, bottom: 210 },
                status: 'ignored',
                issue: 'background_face',
              },
            ],
            identified: [
              {
                employee: emp,
                session_token: tok,
                expires_at: expiresAt,
                distance: 0.14,
                location: { top: 60, left: 140, right: 340, bottom: 270 },
              },
            ],
          },
        })
      }

      return route.fulfill({
        json: {
          mode: 'multi',
          status: 'identified',
          total_detected: 3,
          faces: [
            {
              employee_id: 'NV01',
              name: employeesState.NV01.name,
              distance: 0.16,
              location: { top: 40, left: 40, right: 200, bottom: 210 },
              status: 'identified',
              issue: null,
            },
            {
              employee_id: 'NV02',
              name: employeesState.NV02.name,
              distance: 0.18,
              location: { top: 45, left: 220, right: 380, bottom: 215 },
              status: 'identified',
              issue: null,
            },
            {
              employee_id: 'NV03',
              name: employeesState.NV03.name,
              distance: 0.15,
              location: { top: 50, left: 400, right: 560, bottom: 220 },
              status: 'identified',
              issue: null,
            },
          ],
          identified: [
            {
              employee: employeesState.NV01,
              session_token: 'tok-nv01-live-session',
              expires_at: expiresAt,
              distance: 0.16,
              location: { top: 40, left: 40, right: 200, bottom: 210 },
            },
            {
              employee: employeesState.NV02,
              session_token: 'tok-nv02-live-session',
              expires_at: expiresAt,
              distance: 0.18,
              location: { top: 45, left: 220, right: 380, bottom: 215 },
            },
            {
              employee: employeesState.NV03,
              session_token: 'tok-nv03-live-session',
              expires_at: expiresAt,
              distance: 0.15,
              location: { top: 50, left: 400, right: 560, bottom: 220 },
            },
          ],
        },
      })
    })

    await page.route('**/api/me/punch/batch', route => {
      const body = route.request().postDataJSON()
      batchPunchPayloads.push(body)
      const results = body.items.map(item => {
        const empId = tokenToId[item.session_token]
        const emp = employeesState[empId]
        if (body.action === 'in') {
          emp.is_arrive = true
          emp.arrived_at = `${today}T01:10:00Z`
        } else {
          emp.departed_at = `${today}T10:15:00Z`
        }
        return {
          employee_id: emp.employee_id,
          name: emp.name,
          request_id: item.request_id,
          status: 'confirmed',
          action: body.action,
          replayed: false,
          attendance: { ...emp },
          code: null,
          detail: null,
        }
      })
      return route.fulfill({
        json: {
          action: body.action,
          results,
          succeeded_count: results.length,
          skipped_count: 0,
          failed_count: 0,
        },
      })
    })

    await page.route('**/api/me/attendance/summary**', route => {
      const token = route.request().headers()['x-employee-session']
      assert.equal(token, 'tok-nv03-live-session')
      return route.fulfill({
        json: {
          month: currentMonth,
          start: `${currentMonth}-01`,
          end: today,
          workday_start: '08:00',
          workday_end: '17:00',
          saturday_start: '08:00',
          saturday_end: '12:00',
          recorded_days: 1,
          completed_days: 0,
          incomplete_days: 1,
          sunday_recorded_days: 0,
          work_units: 0,
          full_workdays: 0,
          half_workdays: 0,
          late_days: 1,
          late_minutes: 5,
          late_seconds: 300,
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
      })
    })

    await page.route('**/api/me/attendance/records**', route => {
      const token = route.request().headers()['x-employee-session']
      assert.equal(token, 'tok-nv03-live-session')
      return route.fulfill({
        json: {
          start: today,
          end: today,
          truncated: false,
          records: [
            {
              attendance_date: today,
              employee_id: 'NV03',
              name: employeesState.NV03.name,
              arrived_at: employeesState.NV03.arrived_at,
              departed_at: employeesState.NV03.departed_at,
              status: employeesState.NV03.departed_at ? 'completed' : 'working',
            },
          ],
        },
      })
    })

    await page.route('**/api/me/logout', route => route.fulfill({ json: { status: 'logged_out' } }))

    await mkdir('node_modules/.cache/kiosk-preview', { recursive: true })
    await page.goto(PREVIEW_URL)

    // 1. Default nearest mode: camera auto-starts 24/24, recognizes ONLY the 1 closest face (NV01), no checkboxes or multi-person batch UI.
    await page.locator('.face-queue-card').first().waitFor({ timeout: 15_000 })
    assert.ok(batchIdentifyCalls >= 1)
    assert.equal(await page.locator('.camera-status strong').innerText(), 'Camera đang bật 24/24')
    assert.equal(await page.locator('.camera-mode-tag').count(), 0)
    assert.equal(await page.locator('video').evaluate(video => video.srcObject !== null), true)
    assert.equal(await page.locator('.face-queue-card').count(), 1)
    assert.equal(await page.locator('.face-queue-check').count(), 0, 'single nearest mode must not show multi-select checkboxes')
    assert.equal(await page.locator('.face-queue-clear-btn').count(), 0)
    assert.equal(await page.locator('.face-queue-name').innerText(), 'Nguyễn Văn An')
    assert.match(await page.locator('.face-queue-avatar').getAttribute('src') || '', /^data:image\/jpeg;base64,/)
    assert.equal(await page.locator('.kiosk-action-in').innerText(), 'Chấm công vào')
    assert.equal(await page.locator('.kiosk-action-view').isDisabled(), false)

    await page.screenshot({ path: 'node_modules/.cache/kiosk-preview/nearest-1440.png', fullPage: true })

    // 2. When a closer person (NV03) steps in front of the camera, NV03 replaces NV01 (still only 1 person allowed).
    nearestTarget = 'NV03'
    await page.locator('.face-queue-name', { hasText: 'Phạm Thị Chi' }).waitFor({ timeout: 15_000 })
    assert.equal(await page.locator('.face-queue-card').count(), 1)

    // 3. Click 'Xem' opens personal detail modal for Phạm Thị Chi ONLY, Escape closes while camera stays active.
    await page.locator('.kiosk-action-view').click()
    await page.locator('.personal-detail-modal #personal-name').waitFor()
    assert.equal(await page.locator('.personal-detail-modal #personal-name').innerText(), 'Xin chào, Phạm Thị Chi')
    await page.locator('.personal-detail-modal .personal-summary-card').waitFor()
    await page.keyboard.press('Escape')
    await page.locator('.personal-detail-modal #personal-name').waitFor({ state: 'hidden' })
    assert.equal(await page.locator('video').evaluate(video => video.srcObject !== null), true)

    // 4. Single check-out punches ONLY NV03 with singular confirmation notice.
    await page.locator('.kiosk-action-out').click()
    await page.getByText('Đã ghi giờ ra', { exact: true }).waitFor()
    assert.equal(batchPunchPayloads.length, 1)
    assert.equal(batchPunchPayloads[0].action, 'out')
    assert.equal(batchPunchPayloads[0].items.length, 1)

    // 5. Typography & responsive zero overflow across desktop/tablet/mobile.
    await page.evaluate(() => document.fonts.ready)
    const fontCheck = await page.evaluate(() => {
      const h = document.querySelector('.face-queue-title-row h2')
      const s = h ? getComputedStyle(h) : null
      return {
        family: s?.fontFamily ?? '',
        size: s?.fontSize ?? '',
        weight: s?.fontWeight ?? '',
        interLoaded: [...document.fonts].some(f => f.family.includes('Inter') && f.status === 'loaded'),
      }
    })
    assert.equal(fontCheck.interLoaded, true)
    assert.match(fontCheck.family, /^"?Inter/)
    assert.equal(fontCheck.size, '20px')
    assert.equal(fontCheck.weight, '600')

    for (const width of [1440, 1024, 768, 390, 320]) {
      await page.setViewportSize({ width, height: 900 })
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
        true,
        `horizontal overflow at ${width}px`,
      )
    }
    await page.setViewportSize({ width: 390, height: 844 })
    await page.screenshot({ path: 'node_modules/.cache/kiosk-preview/nearest-390.png', fullPage: true })

    assert.deepEqual(pageErrors, [])
  } finally {
    await browser.close()
  }
})
