import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, InlineNotification } from '@carbon/react'
import { getIdentifyStatus, logoutPersonalSession } from '../services/api'
import type { EmployeeAttendance, IdentifyStatus, PersonalSession } from '../types/face'
import { useCameraRecognition } from '../hooks/useCameraRecognition'
import { CameraView } from './CameraView'
import { PersonalAttendanceWorkspace } from './PersonalAttendanceWorkspace'

export function AttendanceTab({ onEnroll }: { onEnroll?: () => void }) {
  const [status, setStatus] = useState<IdentifyStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [statusError, setStatusError] = useState<string | null>(null)
  const [personalSession, setPersonalSession] = useState<PersonalSession | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const sessionTokenRef = useRef<string | null>(null)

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

  const handleIdentified = useCallback((session: PersonalSession) => {
    sessionTokenRef.current = session.token
    setNotice(null)
    setPersonalSession(session)
  }, [])

  const handleSessionUpdated = useCallback((employee: EmployeeAttendance) => {
    setPersonalSession(previous => (previous ? { ...previous, employee } : null))
  }, [])

  const compatible = !!status?.has_compatible_employees
  const hasEmployees = !!status?.has_employees
  const camera = useCameraRecognition({ recognitionEnabled: compatible && !personalSession, onIdentified: handleIdentified })
  const { stopCamera } = camera

  const endPersonalSession = useCallback((message?: string) => {
    const token = sessionTokenRef.current
    sessionTokenRef.current = null
    setPersonalSession(null)
    setNotice(message ?? null)
    stopCamera()
    if (token) void logoutPersonalSession(token)
  }, [stopCamera])

  useEffect(() => {
    const expired = () => endPersonalSession('Phiên nhận diện đã hết hạn. Vui lòng quét khuôn mặt lại.')
    window.addEventListener('attendly:personal-session-expired', expired)
    return () => {
      window.removeEventListener('attendly:personal-session-expired', expired)
      const token = sessionTokenRef.current
      sessionTokenRef.current = null
      if (token) void logoutPersonalSession(token)
    }
  }, [endPersonalSession])

  return (
    <section className="panel attendance-panel" aria-labelledby="page-title">
      {!personalSession && notice ? (
        <InlineNotification kind="info" role="status" title="Phiên cá nhân đã kết thúc" subtitle={notice} hideCloseButton lowContrast />
      ) : null}
      {statusError ? (
        <InlineNotification kind="error" role="alert" title="Chưa kết nối được hệ thống nhận diện" subtitle={statusError} hideCloseButton lowContrast />
      ) : null}
      {!loading && !statusError && !compatible ? (
        <div role="status" className="identify-empty-notice">
          <InlineNotification
            kind="info"
            title={hasEmployees ? 'Cần cập nhật khuôn mặt' : 'Chưa có nhân viên'}
            subtitle={hasEmployees ? 'Quản trị viên cần cập nhật ảnh khuôn mặt trước khi chấm công.' : 'Đăng ký nhân viên trước khi chấm công.'}
            hideCloseButton
            lowContrast
          />
          {!hasEmployees && onEnroll ? <Button kind="secondary" onClick={onEnroll}>Đăng ký nhân viên</Button> : null}
        </div>
      ) : null}

      <div className={`identify-layout${personalSession ? ' has-session' : ''}`}>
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
            sessionActive={!!personalSession}
            onStart={() => { setNotice(null); void camera.startCamera() }}
            onStop={camera.stopCamera}
          />
        </div>
        <aside className="identify-detail" aria-label="Chi tiết chấm công cá nhân">
          {personalSession ? (
            <PersonalAttendanceWorkspace
              key={personalSession.token}
              session={personalSession}
              onSessionUpdated={handleSessionUpdated}
              onEndSession={endPersonalSession}
            />
          ) : (
            <div className="identify-detail-empty">
              <h2>Thông tin chấm công cá nhân</h2>
              <p>
                Nhấn Nhận diện AI ở khung camera bên trái để xác thực khuôn mặt. Sau khi xác thực,
                lời chào, nút chấm công vào/ra, nút Thoát, tổng hợp công tháng và lịch sử cá nhân sẽ hiển thị tại đây.
              </p>
              <p>Hệ thống chỉ mở phiên cho đúng nhân viên đã xác thực và không hiển thị dữ liệu của người khác.</p>
            </div>
          )}
        </aside>
      </div>
    </section>
  )
}
