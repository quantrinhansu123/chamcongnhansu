import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, ComposedModal, InlineNotification, ModalBody, ModalHeader } from '@carbon/react'
import { getIdentifyStatus, logoutPersonalSession, submitBatchPunch } from '../services/api'
import type {
  EmployeeAttendance,
  IdentifiedPerson,
  IdentifyStatus,
  PersonalSession,
  PunchAction,
  RecognitionMode,
  RecognizedQueueItem,
} from '../types/face'
import { useCameraRecognition } from '../hooks/useCameraRecognition'
import { CameraView } from './CameraView'
import { PersonalAttendanceWorkspace } from './PersonalAttendanceWorkspace'
import { RecognizedFaceQueue, type BatchNotice } from './RecognizedFaceQueue'

const ZONE = 'Asia/Ho_Chi_Minh'
const MAX_QUEUE_SIZE = 6
const POST_PUNCH_COOLDOWN_MS = 25_000
const POST_PUNCH_DISMISS_MS = 8_000
const VIEW_MODAL_IDLE_CLOSE_MS = 45_000

const formatTime = (value: string | null) =>
  value
    ? new Intl.DateTimeFormat('vi-VN', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      timeZone: ZONE,
    }).format(new Date(value))
    : '—'

export function AttendanceTab({ onEnroll }: { onEnroll?: () => void }) {
  const [status, setStatus] = useState<IdentifyStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [queue, setQueue] = useState<RecognizedQueueItem[]>([])
  const [selectedEmployeeId, setSelectedEmployeeId] = useState<string | null>(null)
  const [viewingEmployeeId, setViewingEmployeeId] = useState<string | null>(null)
  const [punchingAction, setPunchingAction] = useState<PunchAction | null>(null)
  const [batchNotice, setBatchNotice] = useState<BatchNotice | null>(null)

  const queueRef = useRef<RecognizedQueueItem[]>([])
  const viewingIdRef = useRef<string | null>(null)
  const cooldownUntilRef = useRef<Map<string, number>>(new Map())
  const dismissTimersRef = useRef<Map<string, number>>(new Map())
  const pendingIntentRef = useRef<Map<string, { id: string; action: PunchAction }>>(new Map())
  const punchAbortRef = useRef<AbortController | null>(null)

  useEffect(() => { queueRef.current = queue }, [queue])
  useEffect(() => { viewingIdRef.current = viewingEmployeeId }, [viewingEmployeeId])

  useEffect(() => {
    const controller = new AbortController()
    const load = async () => {
      try {
        const result = await getIdentifyStatus(controller.signal)
        if (!controller.signal.aborted) {
          setStatus(result)
          setStatusError(null)
        }
      } catch (err) {
        if (!controller.signal.aborted) {
          setStatusError(err instanceof Error ? err.message : 'Không kiểm tra được trạng thái nhận diện.')
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    }
    void load()
    return () => controller.abort()
  }, [])

  const clearDismissTimer = useCallback((employeeId: string) => {
    const timer = dismissTimersRef.current.get(employeeId)
    if (timer !== undefined) {
      window.clearTimeout(timer)
      dismissTimersRef.current.delete(employeeId)
    }
  }, [])

  const removeQueueItem = useCallback((employeeId: string, revokeToken = true) => {
    clearDismissTimer(employeeId)
    pendingIntentRef.current.delete(employeeId)
    const target = queueRef.current.find(item => item.employeeId === employeeId)
    setQueue(prev => {
      const next = prev.filter(item => item.employeeId !== employeeId)
      setSelectedEmployeeId(currentSelected => {
        if (currentSelected === employeeId) {
          return next.length === 1 ? next[0].employeeId : null
        }
        return currentSelected
      })
      return next
    })
    if (viewingIdRef.current === employeeId) {
      setViewingEmployeeId(null)
    }
    if (revokeToken && target?.sessionToken) {
      void logoutPersonalSession(target.sessionToken)
    }
  }, [clearDismissTimer])

  const scheduleAutoDismiss = useCallback((employeeId: string) => {
    clearDismissTimer(employeeId)
    const timer = window.setTimeout(() => {
      dismissTimersRef.current.delete(employeeId)
      if (viewingIdRef.current === employeeId) return
      removeQueueItem(employeeId, true)
    }, POST_PUNCH_DISMISS_MS)
    dismissTimersRef.current.set(employeeId, timer)
  }, [clearDismissTimer, removeQueueItem])

  const compatible = !!status?.has_compatible_employees
  const hasEmployees = !!status?.has_employees
  const mode: RecognitionMode = status?.recognition_mode ?? 'nearest'
  const singleMode = mode === 'nearest'
  const maxFaces = singleMode ? 1 : (status?.max_identify_faces ?? 4)

  const handleBatchIdentified = useCallback((
    people: IdentifiedPerson[],
    thumbnails: Map<string, string | null>,
  ) => {
    if (viewingIdRef.current !== null) return
    const now = Date.now()
    setQueue(prev => {
      if (singleMode) {
        const nearest = people[0]
        if (!nearest) return prev
        const empId = nearest.employee.employee_id
        const current = prev[0]
        const freshThumb = thumbnails.get(empId) ?? null
        if (current && current.employeeId === empId) {
          setSelectedEmployeeId(empId)
          return [
            {
              ...current,
              employee: nearest.employee,
              sessionToken: nearest.session_token,
              expiresAt: nearest.expires_at,
              thumbnail: freshThumb ?? current.thumbnail,
              distance: nearest.distance,
              detectedAt: now,
            },
          ]
        }
        const cooldownUntil = cooldownUntilRef.current.get(empId) ?? 0
        if (now < cooldownUntil) return prev
        if (current) {
          clearDismissTimer(current.employeeId)
          pendingIntentRef.current.delete(current.employeeId)
          void logoutPersonalSession(current.sessionToken)
        }
        setBatchNotice(null)
        setSelectedEmployeeId(empId)
        return [
          {
            employeeId: empId,
            employee: nearest.employee,
            sessionToken: nearest.session_token,
            expiresAt: nearest.expires_at,
            thumbnail: freshThumb,
            distance: nearest.distance,
            detectedAt: now,
            checked: true,
          },
        ]
      }

      const byId = new Map(prev.map(item => [item.employeeId, item]))
      const additions: RecognizedQueueItem[] = []

      for (const person of people) {
        const empId = person.employee.employee_id
        const existing = byId.get(empId)
        const freshThumb = thumbnails.get(empId) ?? null
        if (existing) {
          byId.set(empId, {
            ...existing,
            employee: person.employee,
            sessionToken: person.session_token,
            expiresAt: person.expires_at,
            thumbnail: freshThumb ?? existing.thumbnail,
            distance: person.distance,
            detectedAt: now,
          })
          continue
        }
        const cooldownUntil = cooldownUntilRef.current.get(empId) ?? 0
        if (now < cooldownUntil) continue

        additions.push({
          employeeId: empId,
          employee: person.employee,
          sessionToken: person.session_token,
          expiresAt: person.expires_at,
          thumbnail: freshThumb,
          distance: person.distance,
          detectedAt: now,
          checked: true,
        })
      }

      if (additions.length === 0 && people.every(p => !byId.has(p.employee.employee_id))) {
        return prev
      }

      const preservedOrder = prev.map(item => byId.get(item.employeeId) ?? item)
      const merged = [...additions, ...preservedOrder]
      const kept = merged.slice(0, MAX_QUEUE_SIZE)
      const evicted = merged.slice(MAX_QUEUE_SIZE)
      for (const dropped of evicted) {
        clearDismissTimer(dropped.employeeId)
        pendingIntentRef.current.delete(dropped.employeeId)
        void logoutPersonalSession(dropped.sessionToken)
      }

      setSelectedEmployeeId(currentSelected => {
        if (currentSelected && kept.some(item => item.employeeId === currentSelected)) {
          return currentSelected
        }
        return kept.length === 1 ? kept[0].employeeId : null
      })

      return kept
    })
  }, [clearDismissTimer, singleMode])

  const camera = useCameraRecognition({
    recognitionEnabled: compatible,
    autoStart: true,
    mode,
    maxFaces,
    paused: viewingEmployeeId !== null,
    onBatchIdentified: handleBatchIdentified,
  })

  // Periodically prune expired personal sessions from the right-hand queue.
  useEffect(() => {
    const interval = window.setInterval(() => {
      const now = Date.now()
      const expired = queueRef.current.filter(item => Date.parse(item.expiresAt) <= now)
      if (expired.length === 0) return
      for (const item of expired) {
        removeQueueItem(item.employeeId, false)
      }
    }, 5000)
    return () => window.clearInterval(interval)
  }, [removeQueueItem])

  // Global personal-session expiry handler from API interceptor.
  useEffect(() => {
    const timers = dismissTimersRef.current
    const onExpired = () => {
      const activeView = viewingIdRef.current
      if (activeView) {
        setViewingEmployeeId(null)
        removeQueueItem(activeView, false)
        setBatchNotice({
          kind: 'info',
          title: 'Phiên cá nhân đã hết hạn',
          subtitle: 'Đưa khuôn mặt vào camera để nhận diện lại.',
        })
      }
    }
    window.addEventListener('attendly:personal-session-expired', onExpired)
    return () => {
      window.removeEventListener('attendly:personal-session-expired', onExpired)
      punchAbortRef.current?.abort()
      for (const timer of timers.values()) {
        window.clearTimeout(timer)
      }
      timers.clear()
      for (const item of queueRef.current) {
        void logoutPersonalSession(item.sessionToken)
      }
    }
  }, [removeQueueItem])

  // Auto-close the personal detail ("Xem") modal after 45s of inactivity for shared kiosk privacy,
  // and always support Escape to close cleanly regardless of inner focus target.
  useEffect(() => {
    if (!viewingEmployeeId) return
    let timer = window.setTimeout(() => setViewingEmployeeId(null), VIEW_MODAL_IDLE_CLOSE_MS)
    const resetTimer = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setViewingEmployeeId(null), VIEW_MODAL_IDLE_CLOSE_MS)
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setViewingEmployeeId(null)
        return
      }
      resetTimer()
    }
    const pointerEvents: Array<keyof WindowEventMap> = ['pointerdown', 'scroll', 'touchstart']
    pointerEvents.forEach(eventName => window.addEventListener(eventName, resetTimer, { passive: true }))
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.clearTimeout(timer)
      pointerEvents.forEach(eventName => window.removeEventListener(eventName, resetTimer))
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [viewingEmployeeId])

  const handleToggleCheck = useCallback((employeeId: string) => {
    setQueue(prev => prev.map(item => (item.employeeId === employeeId ? { ...item, checked: !item.checked } : item)))
  }, [])

  const handleClearAll = useCallback(() => {
    for (const timer of dismissTimersRef.current.values()) {
      window.clearTimeout(timer)
    }
    dismissTimersRef.current.clear()
    pendingIntentRef.current.clear()
    for (const item of queueRef.current) {
      void logoutPersonalSession(item.sessionToken)
    }
    setQueue([])
    setSelectedEmployeeId(null)
    setViewingEmployeeId(null)
    setBatchNotice(null)
  }, [])

  const handleBatchPunch = useCallback(async (action: PunchAction) => {
    if (punchingAction !== null) return
    const candidates = queueRef.current.filter(item => {
      if (!singleMode && !item.checked) return false
      return action === 'in'
        ? !item.employee.is_arrive
        : item.employee.is_arrive && !item.employee.departed_at
    })
    if (candidates.length === 0) return

    setPunchingAction(action)
    setBatchNotice(null)
    const controller = new AbortController()
    punchAbortRef.current = controller

    try {
      const payloadItems = candidates.map(item => {
        let intent = pendingIntentRef.current.get(item.employeeId)
        if (!intent || intent.action !== action) {
          intent = { id: crypto.randomUUID(), action }
          pendingIntentRef.current.set(item.employeeId, intent)
        }
        return { session_token: item.sessionToken, request_id: intent.id }
      })

      const response = await submitBatchPunch(action, payloadItems, controller.signal)
      if (controller.signal.aborted) return

      const now = Date.now()
      const byRequestId = new Map(response.results.map(result => [result.request_id, result]))
      const requestToEmployee = new Map(payloadItems.map((entry, idx) => [entry.request_id, candidates[idx].employeeId]))
      const confirmedIds: string[] = []
      const expiredIds: string[] = []

      setQueue(prev =>
        prev.map(item => {
          const matchedEntry = payloadItems.find(entry => requestToEmployee.get(entry.request_id) === item.employeeId)
          if (!matchedEntry) return item
          const res = byRequestId.get(matchedEntry.request_id)
          if (!res) return item

          if (res.status === 'confirmed') {
            pendingIntentRef.current.delete(item.employeeId)
            cooldownUntilRef.current.set(item.employeeId, now + POST_PUNCH_COOLDOWN_MS)
            confirmedIds.push(item.employeeId)
            const updatedEmployee = res.attendance ?? item.employee
            const stamp = action === 'out' ? updatedEmployee.departed_at : updatedEmployee.arrived_at
            return {
              ...item,
              employee: updatedEmployee,
              checked: false,
              lastPunch: {
                status: 'confirmed',
                action,
                message: `${action === 'out' ? 'Đã ghi giờ ra' : 'Đã ghi giờ vào'}: ${formatTime(stamp)}`,
                at: now,
              },
            }
          }

          if (res.status === 'skipped') {
            pendingIntentRef.current.delete(item.employeeId)
            return {
              ...item,
              employee: res.attendance ?? item.employee,
              checked: false,
              lastPunch: {
                status: 'skipped',
                action,
                message: res.detail ?? 'Giữ nguyên trạng thái chấm công hiện tại.',
                at: now,
              },
            }
          }

          if (res.code === 'personal_session_expired') {
            pendingIntentRef.current.delete(item.employeeId)
            expiredIds.push(item.employeeId)
          } else if (res.code && ['arrival_required', 'punch_too_soon', 'request_expired', 'request_conflict'].includes(res.code)) {
            pendingIntentRef.current.delete(item.employeeId)
          }

          return {
            ...item,
            lastPunch: {
              status: 'failed',
              action,
              message: res.detail ?? 'Không thể ghi nhận chấm công.',
              at: now,
            },
          }
        }),
      )

      for (const empId of confirmedIds) {
        scheduleAutoDismiss(empId)
      }
      for (const empId of expiredIds) {
        removeQueueItem(empId, false)
      }

      const verb = action === 'out' ? 'giờ ra' : 'giờ vào'
      if (response.succeeded_count > 0 && response.failed_count === 0) {
        const firstConfirmed = response.results.find(r => r.status === 'confirmed')
        setBatchNotice({
          kind: 'success',
          title: singleMode
            ? `Đã ghi ${verb}`
            : `Đã ghi ${verb} cho ${response.succeeded_count} nhân viên`,
          subtitle: singleMode && firstConfirmed?.name
            ? `${firstConfirmed.name} — giờ chấm công đã được lưu trên máy chủ.`
            : response.skipped_count > 0
              ? `Đã giữ nguyên ${response.skipped_count} nhân viên không cần ghi lại.`
              : 'Giờ chấm công đã được lưu trên máy chủ.',
        })
      } else if (response.succeeded_count > 0 && response.failed_count > 0) {
        setBatchNotice({
          kind: 'warning',
          title: `Thành công ${response.succeeded_count} · Chưa ghi được ${response.failed_count}`,
          subtitle: 'Kiểm tra chi tiết trên từng thẻ nhân viên phía trên.',
        })
      } else if (response.failed_count > 0) {
        const firstFailure = response.results.find(r => r.status === 'failed')
        setBatchNotice({
          kind: 'error',
          title: `Chưa ghi nhận được ${verb}`,
          subtitle: firstFailure?.detail ?? 'Vui lòng thử lại hoặc quét khuôn mặt lại.',
        })
      } else if (response.skipped_count > 0) {
        setBatchNotice({
          kind: 'info',
          title: 'Không có lượt mới cần lưu',
          subtitle: 'Các nhân viên được chọn đã ở trạng thái tương ứng.',
        })
      }
    } catch (err) {
      if (controller.signal.aborted) return
      setBatchNotice({
        kind: 'error',
        title: 'Chưa kết nối được để lưu chấm công',
        subtitle: err instanceof Error ? err.message : 'Vui lòng thử lại.',
      })
    } finally {
      if (punchAbortRef.current === controller) punchAbortRef.current = null
      setPunchingAction(null)
    }
  }, [punchingAction, removeQueueItem, scheduleAutoDismiss, singleMode])

  const handleViewSelected = useCallback(() => {
    if (!selectedEmployeeId) return
    const exists = queueRef.current.some(item => item.employeeId === selectedEmployeeId)
    if (!exists) return
    clearDismissTimer(selectedEmployeeId)
    setViewingEmployeeId(selectedEmployeeId)
  }, [clearDismissTimer, selectedEmployeeId])

  const viewingItem = viewingEmployeeId
    ? queue.find(item => item.employeeId === viewingEmployeeId) ?? null
    : null
  const viewingSession: PersonalSession | null = viewingItem
    ? {
      token: viewingItem.sessionToken,
      employee: viewingItem.employee,
      expiresAt: viewingItem.expiresAt,
    }
    : null

  const handleViewingSessionUpdated = useCallback((updatedEmployee: EmployeeAttendance) => {
    const now = Date.now()
    cooldownUntilRef.current.set(updatedEmployee.employee_id, now + POST_PUNCH_COOLDOWN_MS)
    setQueue(prev =>
      prev.map(item =>
        item.employeeId === updatedEmployee.employee_id
          ? {
            ...item,
            employee: updatedEmployee,
            checked: false,
          }
          : item,
      ),
    )
  }, [])

  const closeViewingModal = useCallback((message?: string) => {
    const activeId = viewingIdRef.current
    setViewingEmployeeId(null)
    if (message && activeId) {
      removeQueueItem(activeId, false)
      setBatchNotice({
        kind: 'info',
        title: 'Phiên cá nhân đã kết thúc',
        subtitle: message,
      })
    }
  }, [removeQueueItem])

  return (
    <section className="panel attendance-panel" aria-labelledby="page-title">
      {statusError ? (
        <InlineNotification
          kind="error"
          role="alert"
          title="Chưa kết nối được hệ thống nhận diện"
          subtitle={statusError}
          hideCloseButton
          lowContrast
        />
      ) : null}

      {!loading && !statusError && !compatible ? (
        <div role="status" className="identify-empty-notice">
          <InlineNotification
            kind="info"
            title={hasEmployees ? 'Cần cập nhật khuôn mặt' : 'Chưa có nhân viên'}
            subtitle={
              hasEmployees
                ? 'Quản trị viên cần cập nhật ảnh khuôn mặt trước khi chấm công.'
                : 'Đăng ký nhân viên trước khi chấm công.'
            }
            hideCloseButton
            lowContrast
          />
          {!hasEmployees && onEnroll ? (
            <Button kind="secondary" onClick={onEnroll}>
              Đăng ký nhân viên
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="identify-layout kiosk-identify-layout">
        <div className="identify-camera">
          <CameraView
            videoRef={camera.videoRef}
            cameraState={camera.cameraState}
            recognitionState={camera.recognitionState}
            faces={camera.faces}
            frameSize={camera.frameSize}
            error={camera.error}
            hasEmployees={compatible}
            disabled={loading || !compatible}
            mode={mode}
            isPausedByUser={camera.isPausedByUser}
            onStart={() => {
              setBatchNotice(null)
              void camera.startCamera()
            }}
            onStop={camera.stopCamera}
          />
        </div>

        <aside className="identify-detail kiosk-queue-aside" aria-label="Danh sách khuôn mặt vừa nhận diện">
          <RecognizedFaceQueue
            items={queue}
            selectedEmployeeId={selectedEmployeeId}
            punchingAction={punchingAction}
            batchNotice={batchNotice}
            singleMode={singleMode}
            onSelectCard={setSelectedEmployeeId}
            onToggleCheck={handleToggleCheck}
            onRemoveItem={empId => {
              cooldownUntilRef.current.delete(empId)
              removeQueueItem(empId, true)
            }}
            onClearAll={handleClearAll}
            onPunchIn={() => void handleBatchPunch('in')}
            onPunchOut={() => void handleBatchPunch('out')}
            onViewSelected={handleViewSelected}
          />
        </aside>
      </div>

      <ComposedModal
        open={viewingSession !== null}
        size="lg"
        className="personal-detail-modal"
        selectorPrimaryFocus="#personal-name"
        onClose={() => closeViewingModal()}
        preventCloseOnClickOutside={false}
      >
        <ModalHeader
          label={viewingSession ? `Mã nhân viên: ${viewingSession.employee.employee_id}` : ''}
          title={viewingSession ? `Chi tiết chấm công — ${viewingSession.employee.name}` : 'Chi tiết chấm công'}
          iconDescription="Đóng cửa sổ chi tiết"
        />
        <ModalBody>
          {viewingSession ? (
            <PersonalAttendanceWorkspace
              key={viewingSession.token}
              session={viewingSession}
              onSessionUpdated={handleViewingSessionUpdated}
              onEndSession={closeViewingModal}
            />
          ) : null}
        </ModalBody>
      </ComposedModal>
    </section>
  )
}
