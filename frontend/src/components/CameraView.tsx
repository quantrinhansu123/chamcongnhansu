import { Button } from '@carbon/react'
import type { RefObject } from 'react'
import type {
  CameraState,
  RecognitionState,
  RecognizedFace,
} from '../types/face'

interface CameraViewProps {
  videoRef: RefObject<HTMLVideoElement | null>
  cameraState: CameraState
  recognitionState: RecognitionState
  faces: RecognizedFace[]
  frameSize: { width: number; height: number }
  error: string | null
  hasEmployees: boolean
  disabled: boolean
  onStart: () => void
  onStop: () => void
}

const cameraLabels: Record<CameraState, { title: string; detail: string }> = {
  idle: { title: 'Camera đang tắt', detail: 'Chỉ mở khi bạn nhấn Nhận diện AI' },
  requesting: { title: 'Đang mở camera', detail: 'Chờ bạn cấp quyền trong trình duyệt' },
  active: { title: 'Đang quét khuôn mặt', detail: 'Giữ khuôn mặt rõ trong khung hình để xác thực' },
  'permission-denied': { title: 'Chưa có quyền camera', detail: 'Chọn Luôn cho phép camera trong cài đặt trang web' },
  unavailable: { title: 'Không thể mở camera', detail: 'Kiểm tra kết nối camera' },
}

function recognitionMessage(
  state: RecognitionState,
  faces: RecognizedFace[],
  hasEmployees: boolean,
  error: string | null,
) {
  if (!hasEmployees) return 'Chưa có nhân viên sẵn sàng để nhận diện.'
  if (state === 'recognizing') return 'Đang xác thực khuôn mặt…'
  if (state === 'recognized') {
    const names = [...new Set(faces.filter((face) => face.employee_id).map((face) => face.name))]
    return `Đã xác thực: ${names.join(', ')}`
  }
  if (state === 'unknown') return 'Chưa nhận ra nhân viên. Nhìn thẳng vào camera hoặc liên hệ quản trị viên.'
  if (state === 'no-face') return 'Đưa khuôn mặt vào khung hình để xác thực.'
  if (state === 'spoof-detected') {
    return error ?? 'Phát hiện ảnh hoặc màn hình. Hãy dùng khuôn mặt thật để xác thực.'
  }
  if (state === 'backend-error') return error ?? 'Không thể kết nối máy chủ nhận diện.'
  return 'Nhấn Nhận diện AI để quét khuôn mặt. Hệ thống không tự ghi công khi quét.'
}

export function CameraView({
  videoRef,
  cameraState,
  recognitionState,
  faces,
  frameSize,
  error,
  hasEmployees,
  disabled,
  onStart,
  onStop,
}: CameraViewProps) {
  const cameraLabel = cameraLabels[cameraState]
  const requesting = cameraState === 'requesting'
  const isError = ['permission-denied', 'unavailable'].includes(cameraState)

  return (
    <div className="camera-column">
      <div className="camera-toolbar">
        <div className="camera-status">
          <span
            className={`status-indicator${cameraState === 'active' ? ' active' : ''}${isError ? ' error' : ''}`}
          />
          <span>
            <strong>{cameraLabel.title}</strong>
            <span>{cameraLabel.detail}</span>
          </span>
        </div>
        {cameraState === 'active' ? (
          <Button kind="tertiary" type="button" onClick={onStop}>
            Dừng nhận diện
          </Button>
        ) : (
          <div className="camera-actions">
            <Button
              className="attendance-button"
              type="button"
              disabled={requesting || disabled}
              onClick={onStart}
            >
              {requesting ? 'Đang mở camera…' : 'Nhận diện AI'}
            </Button>
          </div>
        )}
      </div>

      <div
        className={`camera-frame${recognitionState === 'spoof-detected' ? ' spoof-detected' : ''}`}
        style={{ aspectRatio: `${frameSize.width} / ${frameSize.height}` }}
      >
        <video ref={videoRef} muted playsInline aria-label="Camera nhận diện AI trực tiếp" className="mirrored-preview" />
        {cameraState !== 'active' ? (
          <div className="camera-placeholder">
            <div>
              <span className="placeholder-icon" aria-hidden="true">
                <svg viewBox="0 0 24 24">
                  <path d="M4 7.5h11.5v9H4zM15.5 10l4.5-2.5v9L15.5 14" />
                </svg>
              </span>
              <strong>{cameraLabel.title}</strong>
              <p>
                {error ?? 'Nhấn Nhận diện AI, cho phép camera và nhìn thẳng vào ống kính để vào phiên chấm công của bạn.'}
              </p>
            </div>
          </div>
        ) : null}

        {cameraState === 'active' ? (
          <div className="detection-layer" aria-hidden="true">
            {faces.map((face, index) => {
              const top = (face.location.top / frameSize.height) * 100
              // Mirror the overlay with the preview; keep captured frames unchanged.
              const left = ((frameSize.width - face.location.right) / frameSize.width) * 100
              const width =
                ((face.location.right - face.location.left) / frameSize.width) * 100
              const height =
                ((face.location.bottom - face.location.top) / frameSize.height) * 100
              return (
                <div
                  className={`face-box${face.employee_id ? '' : ' unknown'}`}
                  key={`${face.location.left}-${face.location.top}-${index}`}
                  style={{ top: `${top}%`, left: `${left}%`, width: `${width}%`, height: `${height}%` }}
                >
                  <span className="face-label" style={left + width / 2 > 50 ? { left: 'auto', right: '-2px' } : undefined}>
                    {face.employee_id ? face.name : 'Chưa nhận diện'}
                  </span>
                </div>
              )
            })}
          </div>
        ) : null}
        {cameraState === 'active' && recognitionState === 'spoof-detected' ? (
          <div className="spoof-warning" role="alert">
            <strong>Phát hiện ảnh hoặc màn hình</strong>
            <span>Hãy dùng khuôn mặt thật để xác thực.</span>
          </div>
        ) : null}
      </div>

      <div className="recognition-strip" role="status">
        {recognitionState === 'recognizing' ? <span className="spinner" /> : null}
        <strong>Nhận diện AI</strong>
        <span>{recognitionMessage(recognitionState, faces, hasEmployees, error)}</span>
      </div>
      <p>Để trình duyệt nhớ quyền camera, chọn “Luôn cho phép” cho địa chỉ web này.
        Ảnh camera chỉ dùng để xác thực khuôn mặt, không được lưu và không tự động ghi công.</p>
    </div>
  )
}
