import { Button } from '@carbon/react'
import { PauseOutline, Video } from '@carbon/icons-react'
import type { RefObject } from 'react'
import type {
  BatchRecognizedFace,
  CameraState,
  RecognitionMode,
  RecognitionState,
} from '../types/face'

interface CameraViewProps {
  videoRef: RefObject<HTMLVideoElement | null>
  cameraState: CameraState
  recognitionState: RecognitionState
  faces: BatchRecognizedFace[]
  frameSize: { width: number; height: number }
  error: string | null
  hasEmployees: boolean
  disabled: boolean
  mode: RecognitionMode
  isPausedByUser: boolean
  onStart: () => void
  onStop: () => void
}

const QUALITY_HINTS: Record<string, string> = {
  face_too_small: 'Lại gần hơn',
  face_dark: 'Thiếu sáng',
  face_bright: 'Ngược sáng',
  face_blurry: 'Giữ rõ mặt',
  face_alignment: 'Nhìn thẳng hơn',
}

function getCameraLabel(cameraState: CameraState, isPausedByUser: boolean) {
  if (cameraState === 'active') {
    return {
      title: 'Camera đang bật 24/24',
      detail: 'Tự động nhận diện ngay khi có người đưa mặt vào khung hình',
    }
  }
  if (cameraState === 'requesting') {
    return {
      title: 'Đang tự động mở camera…',
      detail: 'Đang kết nối thiết bị camera của trạm chấm công',
    }
  }
  if (cameraState === 'permission-denied') {
    return {
      title: 'Chưa có quyền camera',
      detail: 'Chọn “Luôn cho phép” camera trong cài đặt trang web rồi thử lại',
    }
  }
  if (cameraState === 'unavailable') {
    return {
      title: 'Camera tạm gián đoạn',
      detail: 'Hệ thống đang tự động kết nối lại camera',
    }
  }
  if (isPausedByUser) {
    return {
      title: 'Camera đang tạm dừng',
      detail: 'Bấm Bật lại camera để tiếp tục tự động nhận diện',
    }
  }
  return {
    title: 'Đang chuẩn bị camera…',
    detail: 'Camera sẽ tự bật ngay khi trạm sẵn sàng',
  }
}

function recognitionMessage(
  state: RecognitionState,
  faces: BatchRecognizedFace[],
  hasEmployees: boolean,
  error: string | null,
  mode: RecognitionMode,
) {
  if (!hasEmployees) return 'Chưa có nhân viên sẵn sàng để nhận diện.'
  if (state === 'recognizing') return 'Đang nhận diện khuôn mặt…'
  if (state === 'recognized') {
    const names = [...new Set(faces.filter(face => face.status === 'identified' && face.employee_id).map(face => face.name))]
    if (names.length === 1) {
      const suffix = error ? ` (${error})` : ''
      return `Đã nhận diện: ${names[0]}${suffix}`
    }
    if (names.length > 1) {
      const suffix = error ? ` (${error})` : ''
      return `Đã nhận diện (${names.length}): ${names.join(', ')}${suffix}`
    }
    return 'Đã nhận diện. Xác nhận ở bảng bên phải.'
  }
  if (state === 'spoof-detected') {
    return error ?? 'Phát hiện ảnh hoặc màn hình. Hãy dùng khuôn mặt thật để xác thực.'
  }
  if (state === 'unknown') {
    const qualityFace = faces.find(face => face.status === 'quality_failed')
    if (qualityFace?.issue && QUALITY_HINTS[qualityFace.issue]) {
      return `Chưa đủ rõ mặt (${QUALITY_HINTS[qualityFace.issue]}). Hãy đứng gần và nhìn thẳng vào camera.`
    }
    return 'Chưa nhận ra nhân viên. Nhìn thẳng vào camera hoặc liên hệ quản trị viên.'
  }
  if (state === 'no-face') {
    return mode === 'multi'
      ? 'Đang chờ người vào khung hình (hỗ trợ nhiều khuôn mặt cùng lúc).'
      : 'Đang chờ người vào khung hình (ưu tiên khuôn mặt gần camera nhất).'
  }
  if (state === 'backend-error') return error ?? 'Không thể kết nối máy chủ nhận diện.'
  return 'Đưa khuôn mặt vào khung hình để hệ thống tự động nhận diện.'
}

function faceBoxLabel(face: BatchRecognizedFace): string {
  if (face.status === 'identified') return face.name
  if (face.status === 'spoof') return 'Nghi ảnh / màn hình'
  if (face.status === 'quality_failed') {
    return (face.issue && QUALITY_HINTS[face.issue]) || 'Chưa đủ rõ mặt'
  }
  if (face.status === 'ignored') return ''
  return 'Chưa nhận diện'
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
  mode,
  isPausedByUser,
  onStart,
  onStop,
}: CameraViewProps) {
  const cameraLabel = getCameraLabel(cameraState, isPausedByUser)
  const requesting = cameraState === 'requesting'
  const isError = ['permission-denied', 'unavailable'].includes(cameraState)
  const hasSpoof = faces.some(face => face.status === 'spoof') || recognitionState === 'spoof-detected'
  const videoAspect = frameSize.width > 0 && frameSize.height > 0 ? frameSize.width / frameSize.height : 16 / 10
  const fitByWidth = videoAspect >= 1.6

  return (
    <div className="camera-column">
      <div className="camera-status-header">
        <div className="camera-status">
          <span
            className={`status-indicator${cameraState === 'active' ? ' active' : ''}${isError ? ' error' : ''}`}
            aria-hidden="true"
          />
          <div>
            <strong>{cameraLabel.title}</strong>
            <span>{cameraLabel.detail}</span>
          </div>
        </div>
      </div>

      <div className={`camera-frame kiosk-camera-frame${hasSpoof ? ' spoof-detected' : ''}`}>
        <div
          className={`kiosk-camera-viewport ${fitByWidth ? 'fit-width' : 'fit-height'}`}
          style={{ aspectRatio: `${frameSize.width} / ${frameSize.height}` }}
        >
          <video
            ref={videoRef}
            muted
            playsInline
            aria-label="Camera nhận diện AI trực tiếp 24/24"
            className="mirrored-preview kiosk-camera-video"
          />
          {cameraState === 'active' ? (
            <div className="detection-layer" aria-hidden="true">
              {faces.map((face, index) => {
                const top = (face.location.top / Math.max(1, frameSize.height)) * 100
                // Mirror overlay horizontally to align with mirrored video preview.
                const left = ((frameSize.width - face.location.right) / Math.max(1, frameSize.width)) * 100
                const width = ((face.location.right - face.location.left) / Math.max(1, frameSize.width)) * 100
                const height = ((face.location.bottom - face.location.top) / Math.max(1, frameSize.height)) * 100
                const boxClass = `face-box status-${face.status}${face.employee_id ? '' : ' unknown'}`
                const label = faceBoxLabel(face)
                return (
                  <div
                    className={boxClass}
                    key={`${face.employee_id ?? face.status}-${face.location.left}-${face.location.top}-${index}`}
                    style={{ top: `${top}%`, left: `${left}%`, width: `${width}%`, height: `${height}%` }}
                  >
                    {label ? (
                      <span
                        className="face-label"
                        style={left + width / 2 > 55 ? { left: 'auto', right: '-2px' } : undefined}
                      >
                        {label}
                      </span>
                    ) : null}
                  </div>
                )
              })}
            </div>
          ) : null}
        </div>

        {cameraState !== 'active' ? (
          <div className="camera-placeholder">
            <div>
              <span className="placeholder-icon" aria-hidden="true">
                <Video size={26} />
              </span>
              <strong>{cameraLabel.title}</strong>
              <p>
                {error ?? 'Đưa khuôn mặt vào khung hình khi camera sẵn sàng để tự động nhận diện.'}
              </p>
              {cameraState === 'permission-denied' || cameraState === 'unavailable' || isPausedByUser ? (
                <div className="camera-placeholder-action">
                  <Button
                    kind="primary"
                    size="md"
                    type="button"
                    className="kiosk-btn-green"
                    disabled={requesting || disabled}
                    onClick={onStart}
                  >
                    {cameraState === 'permission-denied' ? 'Cấp quyền & mở camera' : 'Mở lại camera'}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}

        {cameraState === 'active' && hasSpoof ? (
          <div className="spoof-warning" role="alert">
            <strong>Phát hiện ảnh hoặc màn hình</strong>
            <span>Chỉ khuôn mặt thật mới được đưa vào danh sách xác nhận chấm công.</span>
          </div>
        ) : null}
      </div>

      <div className="recognition-strip kiosk-recognition-strip" role="status">
        <div className="recognition-strip-copy">
          {recognitionState === 'recognizing' ? <span className="spinner" aria-hidden="true" /> : null}
          <strong>Nhận diện AI</strong>
          <span>{recognitionMessage(recognitionState, faces, hasEmployees, error, mode)}</span>
        </div>
        <div className="recognition-strip-control">
          {cameraState === 'active' ? (
            <Button
              kind="ghost"
              size="sm"
              type="button"
              renderIcon={PauseOutline}
              onClick={onStop}
            >
              Tạm dừng
            </Button>
          ) : (
            <Button
              kind="tertiary"
              size="sm"
              type="button"
              renderIcon={Video}
              disabled={requesting || disabled}
              onClick={onStart}
            >
              {requesting ? 'Đang mở…' : 'Bật camera'}
            </Button>
          )}
        </div>
      </div>

      <p className="camera-guide">
        Camera hoạt động tự động 24/24 và chỉ gửi ảnh khi phát hiện có người. Ảnh khuôn mặt hiển thị tạm thời để xác nhận, không lưu lên máy chủ và không tự ghi công.
      </p>
    </div>
  )
}
