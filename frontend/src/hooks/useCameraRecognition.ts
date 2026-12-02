import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, identifyFace } from '../services/api'
import type { CameraState, PersonalSession, RecognitionState, RecognizedFace } from '../types/face'
import { configureCamera } from '../enrollment/camera'

interface UseCameraRecognitionOptions {
  recognitionEnabled: boolean
  onIdentified: (session: PersonalSession) => void
}

export function useCameraRecognition({ recognitionEnabled, onIdentified }: UseCameraRecognitionOptions) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const activeRequestRef = useRef<AbortController | null>(null)
  const generationRef = useRef(0)
  const busyRef = useRef(false)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const delayRef = useRef(250)
  const [cameraState, setCameraState] = useState<CameraState>('idle')
  const [recognitionState, setRecognitionState] = useState<RecognitionState>('idle')
  const [faces, setFaces] = useState<RecognizedFace[]>([])
  const [frameSize, setFrameSize] = useState({ width: 640, height: 480 })
  const [error, setError] = useState<string | null>(null)

  const releaseStream = useCallback(() => {
    streamRef.current?.getTracks().forEach(track => track.stop())
    streamRef.current = null
    if (videoRef.current) videoRef.current.srcObject = null
  }, [])

  const stopCamera = useCallback(() => {
    generationRef.current += 1
    activeRequestRef.current?.abort()
    activeRequestRef.current = null
    releaseStream()
    setFaces([])
    setError(null)
    setRecognitionState('idle')
    setCameraState('idle')
  }, [releaseStream])

  const startCamera = useCallback(async () => {
    stopCamera()
    const generation = generationRef.current
    const controller = new AbortController()
    activeRequestRef.current = controller
    setCameraState('requesting')
    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera cần HTTPS hoặc địa chỉ localhost và trình duyệt hỗ trợ camera.')
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 1280 }, height: { ideal: 960 } },
        audio: false,
      })
      if (generation !== generationRef.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      const track = stream.getVideoTracks()[0]
      if (track) await configureCamera(track, controller.signal)
      if (generation !== generationRef.current) return
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
        if (generation !== generationRef.current) return
        if (videoRef.current.videoWidth) {
          setFrameSize({ width: videoRef.current.videoWidth, height: videoRef.current.videoHeight })
        }
      }
      delayRef.current = 250
      setCameraState('active')
    } catch (err) {
      if (generation !== generationRef.current) return
      releaseStream()
      const denied = err instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(err.name)
      setCameraState(denied ? 'permission-denied' : 'unavailable')
      setError(
        denied
          ? 'Quyền camera bị từ chối. Cho phép truy cập trong cài đặt trình duyệt.'
          : err instanceof Error
            ? err.message
            : 'Không tìm thấy camera khả dụng.',
      )
    } finally {
      if (activeRequestRef.current === controller) activeRequestRef.current = null
    }
  }, [releaseStream, stopCamera])

  const captureAndIdentify = useCallback(async () => {
    const video = videoRef.current
    if (!recognitionEnabled || !video || !streamRef.current?.active || busyRef.current || video.readyState < 2 || !video.videoWidth) {
      return
    }
    const generation = generationRef.current
    const controller = new AbortController()
    busyRef.current = true
    activeRequestRef.current = controller
    setRecognitionState('recognizing')
    const started = performance.now()
    try {
      const width = Math.min(video.videoWidth, 640)
      const height = Math.round((width * video.videoHeight) / video.videoWidth)
      const canvas = canvasRef.current ?? (canvasRef.current = document.createElement('canvas'))
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Trình duyệt không thể xử lý ảnh camera.')
      context.drawImage(video, 0, 0, width, height)
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.85))
      if (!blob) throw new Error('Không tạo được ảnh từ camera.')
      if (generation !== generationRef.current) return
      const result = await identifyFace(blob, controller.signal)
      if (generation !== generationRef.current) return
      setFrameSize({ width, height })
      if (result.status === 'identified' && result.employee && result.session_token && result.expires_at) {
        releaseStream()
        setFaces(result.faces)
        setCameraState('idle')
        setRecognitionState('recognized')
        setError(null)
        onIdentified({ token: result.session_token, employee: result.employee, expiresAt: result.expires_at })
        return
      }
      setFaces(result.faces)
      setRecognitionState(result.faces.length ? 'unknown' : 'no-face')
      setError(null)
      delayRef.current = Math.max(200, 500 - (performance.now() - started))
    } catch (err) {
      if (generation !== generationRef.current || controller.signal.aborted) return
      const api = err instanceof ApiError ? err : null
      setFaces([])
      setError(err instanceof Error ? err.message : 'Nhận diện không thành công.')
      setRecognitionState(api?.code === 'spoof_detected' ? 'spoof-detected' : 'backend-error')
      delayRef.current = api && [0, 429, 500, 502, 503, 504].includes(api.status)
        ? Math.min(5000, delayRef.current * 2 + 250)
        : 750
      if (api?.status === 401) {
        releaseStream()
        setCameraState('idle')
      }
    } finally {
      if (activeRequestRef.current === controller) activeRequestRef.current = null
      busyRef.current = false
    }
  }, [onIdentified, recognitionEnabled, releaseStream])

  useEffect(() => {
    const hidden = () => { if (document.hidden) stopCamera() }
    document.addEventListener('visibilitychange', hidden)
    return () => {
      document.removeEventListener('visibilitychange', hidden)
      stopCamera()
    }
  }, [stopCamera])

  useEffect(() => {
    if (cameraState !== 'active' || !recognitionEnabled) return
    let cancelled = false
    let timeout: number | undefined
    const loop = async () => {
      await captureAndIdentify()
      if (!cancelled && streamRef.current?.active) timeout = window.setTimeout(loop, delayRef.current)
    }
    // oxlint-disable-next-line react/set-state-in-effect
    void loop()
    return () => {
      cancelled = true
      if (timeout !== undefined) window.clearTimeout(timeout)
    }
  }, [cameraState, captureAndIdentify, recognitionEnabled])

  return { videoRef, cameraState, recognitionState, faces, frameSize, error, startCamera, stopCamera }
}
