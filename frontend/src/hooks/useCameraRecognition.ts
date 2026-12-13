import { useCallback, useEffect, useRef, useState } from 'react'
import { ApiError, identifyFacesBatch } from '../services/api'
import type {
  BatchIdentifyResponse,
  BatchRecognizedFace,
  CameraState,
  FaceLocation,
  IdentifiedPerson,
  RecognitionMode,
  RecognitionState,
} from '../types/face'
import { configureCamera } from '../enrollment/camera'

interface PresenceBox {
  left: number
  top: number
  right: number
  bottom: number
}

interface UseCameraRecognitionOptions {
  recognitionEnabled: boolean
  autoStart?: boolean
  mode?: RecognitionMode
  maxFaces?: number
  paused?: boolean
  onBatchIdentified: (
    people: IdentifiedPerson[],
    thumbnails: Map<string, string | null>,
    response: BatchIdentifyResponse,
  ) => void
}

interface WakeLockSentinelLike {
  released?: boolean
  release: () => Promise<void>
}

interface NavigatorWithWakeLock {
  wakeLock?: {
    request: (type: 'screen') => Promise<WakeLockSentinelLike>
  }
}

function cropFaceThumbnail(sourceCanvas: HTMLCanvasElement, location: FaceLocation): string | null {
  try {
    const fw = sourceCanvas.width
    const fh = sourceCanvas.height
    if (fw < 16 || fh < 16) return null
    const boxW = Math.max(24, location.right - location.left)
    const boxH = Math.max(24, location.bottom - location.top)
    const side = Math.max(boxW, boxH) * 1.45
    const cx = (location.left + location.right) * 0.5
    const cy = (location.top + location.bottom) * 0.5
    const sx = Math.max(0, Math.min(fw - 16, cx - side * 0.5))
    const sy = Math.max(0, Math.min(fh - 16, cy - side * 0.5))
    const sw = Math.min(fw - sx, side)
    const sh = Math.min(fh - sy, side)
    if (sw < 16 || sh < 16) return null

    const thumb = document.createElement('canvas')
    thumb.width = 128
    thumb.height = 128
    const ctx = thumb.getContext('2d')
    if (!ctx) return null
    // Mirror horizontally to match the live camera preview.
    ctx.translate(128, 0)
    ctx.scale(-1, 1)
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, 128, 128)
    return thumb.toDataURL('image/jpeg', 0.8)
  } catch {
    return null
  }
}

export function useCameraRecognition({
  recognitionEnabled,
  autoStart = true,
  mode = 'nearest',
  maxFaces = 1,
  paused = false,
  onBatchIdentified,
}: UseCameraRecognitionOptions) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const streamRef = useRef<MediaStream | null>(null)
  const activeRequestRef = useRef<AbortController | null>(null)
  const generationRef = useRef(0)
  const busyRef = useRef(false)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const motionCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const prevLumaRef = useRef<Uint8Array | null>(null)
  const wakeLockRef = useRef<WakeLockSentinelLike | null>(null)
  const userPausedRef = useRef(false)
  const reconnectTimerRef = useRef<number | null>(null)
  const visibilityCheckTimerRef = useRef<number | null>(null)
  const reconnectBackoffRef = useRef(2500)
  const delayRef = useRef(450)
  const lastServerCallRef = useRef(0)
  const lastAllIdentifiedRef = useRef(false)
  const lastFaceCountRef = useRef(0)
  const onBatchIdentifiedRef = useRef(onBatchIdentified)

  const workerRef = useRef<Worker | null>(null)
  const workerStateRef = useRef<'init' | 'ready' | 'unavailable'>('init')
  const workerPendingRef = useRef<{ id: number; resolve: (faces: PresenceBox[] | null) => void } | null>(null)
  const workerSeqRef = useRef(1)

  const [cameraState, setCameraState] = useState<CameraState>('idle')
  const cameraStateRef = useRef<CameraState>('idle')
  useEffect(() => {
    cameraStateRef.current = cameraState
  }, [cameraState])
  const [recognitionState, setRecognitionState] = useState<RecognitionState>('idle')
  const [faces, setFaces] = useState<BatchRecognizedFace[]>([])
  const [frameSize, setFrameSize] = useState({ width: 960, height: 600 })
  const [error, setError] = useState<string | null>(null)
  const [presenceCount, setPresenceCount] = useState(0)
  const [isPausedByUser, setIsPausedByUser] = useState(false)

  useEffect(() => {
    onBatchIdentifiedRef.current = onBatchIdentified
  }, [onBatchIdentified])

  const clearReconnectTimer = useCallback(() => {
    if (reconnectTimerRef.current !== null) {
      window.clearTimeout(reconnectTimerRef.current)
      reconnectTimerRef.current = null
    }
  }, [])

  const releaseWakeLock = useCallback(() => {
    const sentinel = wakeLockRef.current
    wakeLockRef.current = null
    if (sentinel && !sentinel.released) {
      void sentinel.release().catch(() => {})
    }
  }, [])

  const acquireWakeLock = useCallback(async () => {
    if (document.hidden) return
    const nav = navigator as unknown as NavigatorWithWakeLock
    if (!nav.wakeLock?.request || (wakeLockRef.current && !wakeLockRef.current.released)) return
    try {
      wakeLockRef.current = await nav.wakeLock.request('screen')
    } catch {
      // Screen Wake Lock is best-effort and unsupported in some contexts.
    }
  }, [])

  const releaseStream = useCallback(() => {
    const stream = streamRef.current
    streamRef.current = null
    if (stream) {
      stream.getTracks().forEach(track => {
        track.onended = null
        track.stop()
      })
    }
    if (videoRef.current) videoRef.current.srcObject = null
    prevLumaRef.current = null
    releaseWakeLock()
  }, [releaseWakeLock])

  const stopCamera = useCallback((byUser = true) => {
    clearReconnectTimer()
    if (byUser) {
      userPausedRef.current = true
      setIsPausedByUser(true)
    }
    generationRef.current += 1
    activeRequestRef.current?.abort()
    activeRequestRef.current = null
    releaseStream()
    setFaces([])
    setPresenceCount(0)
    setError(null)
    setRecognitionState('idle')
    setCameraState('idle')
  }, [clearReconnectTimer, releaseStream])

  const startCameraRef = useRef<() => Promise<void>>(async () => {})

  const scheduleReconnect = useCallback(() => {
    if (userPausedRef.current || !autoStart || !recognitionEnabled) return
    clearReconnectTimer()
    const wait = reconnectBackoffRef.current
    reconnectBackoffRef.current = Math.min(15_000, Math.round(wait * 1.6))
    reconnectTimerRef.current = window.setTimeout(() => {
      reconnectTimerRef.current = null
      if (!userPausedRef.current && recognitionEnabled) {
        void startCameraRef.current()
      }
    }, wait)
  }, [autoStart, clearReconnectTimer, recognitionEnabled])

  const startCamera = useCallback(async () => {
    clearReconnectTimer()
    userPausedRef.current = false
    setIsPausedByUser(false)
    generationRef.current += 1
    activeRequestRef.current?.abort()
    activeRequestRef.current = null
    releaseStream()

    const generation = generationRef.current
    const controller = new AbortController()
    activeRequestRef.current = controller
    setCameraState('requesting')
    setError(null)

    try {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Camera cần HTTPS hoặc địa chỉ localhost và trình duyệt hỗ trợ camera.')
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: 'user',
          width: { ideal: 1280 },
          height: { ideal: 720 },
        },
        audio: false,
      })
      if (generation !== generationRef.current) {
        stream.getTracks().forEach(track => track.stop())
        return
      }
      streamRef.current = stream
      const track = stream.getVideoTracks()[0]
      if (track) {
        await configureCamera(track, controller.signal)
        if (generation !== generationRef.current) return
        // Watchdog: auto-recover if USB camera disconnects or OS resets the stream.
        track.onended = () => {
          if (generation !== generationRef.current || userPausedRef.current) return
          releaseStream()
          setCameraState('unavailable')
          setError('Camera tạm mất kết nối. Hệ thống đang tự động mở lại…')
          scheduleReconnect()
        }
      }
      if (videoRef.current) {
        videoRef.current.srcObject = stream
        await videoRef.current.play()
        if (generation !== generationRef.current) return
        if (videoRef.current.videoWidth) {
          setFrameSize({ width: videoRef.current.videoWidth, height: videoRef.current.videoHeight })
        }
      }
      delayRef.current = 450
      reconnectBackoffRef.current = 2500
      lastAllIdentifiedRef.current = false
      lastFaceCountRef.current = 0
      setCameraState('active')
      setRecognitionState('no-face')
      void acquireWakeLock()
    } catch (err) {
      if (generation !== generationRef.current) return
      releaseStream()
      const denied = err instanceof DOMException && ['NotAllowedError', 'SecurityError'].includes(err.name)
      setCameraState(denied ? 'permission-denied' : 'unavailable')
      setError(
        denied
          ? 'Quyền camera bị từ chối. Chọn “Luôn cho phép” trong trình duyệt rồi nhấn Mở lại camera.'
          : err instanceof Error
            ? err.message
            : 'Không tìm thấy camera khả dụng.',
      )
      if (!denied) scheduleReconnect()
    } finally {
      if (activeRequestRef.current === controller) activeRequestRef.current = null
    }
  }, [acquireWakeLock, clearReconnectTimer, releaseStream, scheduleReconnect])

  useEffect(() => {
    startCameraRef.current = startCamera
  }, [startCamera])

  // Initialize local MediaPipe presence worker when camera becomes active.
  useEffect(() => {
    if (cameraState !== 'active') return
    if (workerRef.current || workerStateRef.current === 'unavailable') return
    if (typeof Worker === 'undefined' || typeof createImageBitmap === 'undefined') {
      workerStateRef.current = 'unavailable'
      return
    }
    let worker: Worker | null = null
    try {
      worker = new Worker(new URL('../enrollment/presence.worker.ts', import.meta.url), { type: 'module' })
    } catch {
      workerStateRef.current = 'unavailable'
      return
    }
    workerRef.current = worker
    workerStateRef.current = 'init'

    const initTimeout = window.setTimeout(() => {
      if (workerStateRef.current === 'init') {
        workerStateRef.current = 'unavailable'
      }
    }, 8000)

    worker.onmessage = (event: MessageEvent<{ type: string; id?: number; faces?: PresenceBox[] }>) => {
      const msg = event.data
      if (msg.type === 'ready') {
        window.clearTimeout(initTimeout)
        workerStateRef.current = 'ready'
      } else if (msg.type === 'unavailable') {
        window.clearTimeout(initTimeout)
        workerStateRef.current = 'unavailable'
      } else if (msg.type === 'result' || msg.type === 'error') {
        const pending = workerPendingRef.current
        if (pending && pending.id === msg.id) {
          workerPendingRef.current = null
          pending.resolve(msg.type === 'result' ? (msg.faces ?? []) : null)
        }
      }
    }
    worker.onerror = () => {
      window.clearTimeout(initTimeout)
      workerStateRef.current = 'unavailable'
      const pending = workerPendingRef.current
      if (pending) {
        workerPendingRef.current = null
        pending.resolve(null)
      }
    }
    worker.postMessage({ type: 'init', id: workerSeqRef.current++, maxFaces: Math.max(5, maxFaces + 1) })

    return () => {
      window.clearTimeout(initTimeout)
    }
  }, [cameraState, maxFaces])

  useEffect(() => () => {
    if (workerRef.current) {
      workerRef.current.terminate()
      workerRef.current = null
    }
  }, [])

  const measureFrameMotion = useCallback((video: HTMLVideoElement): number => {
    const w = 64
    const h = 48
    const canvas = motionCanvasRef.current ?? (motionCanvasRef.current = document.createElement('canvas'))
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w
      canvas.height = h
    }
    const ctx = canvas.getContext('2d', { willReadFrequently: true })
    if (!ctx) return 10
    ctx.drawImage(video, 0, 0, w, h)
    const pixels = ctx.getImageData(0, 0, w, h).data
    const luma = new Uint8Array(w * h)
    for (let i = 0, p = 0; i < luma.length; i += 1, p += 4) {
      luma[i] = (pixels[p] * 77 + pixels[p + 1] * 150 + pixels[p + 2] * 29) >> 8
    }
    const prev = prevLumaRef.current
    prevLumaRef.current = luma
    if (!prev || prev.length !== luma.length) return 10
    let diff = 0
    for (let i = 0; i < luma.length; i += 1) {
      diff += Math.abs(luma[i] - prev[i])
    }
    return diff / luma.length
  }, [])

  const detectLocalPresence = useCallback(async (video: HTMLVideoElement): Promise<PresenceBox[] | null> => {
    const worker = workerRef.current
    if (!worker || workerStateRef.current !== 'ready') return null
    if (workerPendingRef.current) return null
    try {
      const bitmap = await createImageBitmap(video)
      const id = workerSeqRef.current++
      return await new Promise<PresenceBox[] | null>(resolve => {
        const timer = window.setTimeout(() => {
          if (workerPendingRef.current?.id === id) {
            workerPendingRef.current = null
            resolve(null)
          }
        }, 1200)
        workerPendingRef.current = {
          id,
          resolve: result => {
            window.clearTimeout(timer)
            resolve(result)
          },
        }
        worker.postMessage({ type: 'detect', id, bitmap, timestamp: performance.now() }, [bitmap])
      })
    } catch {
      return null
    }
  }, [])

  const captureAndIdentify = useCallback(async () => {
    const video = videoRef.current
    if (
      !recognitionEnabled ||
      paused ||
      document.hidden ||
      !video ||
      !streamRef.current?.active ||
      busyRef.current ||
      video.readyState < 2 ||
      !video.videoWidth
    ) {
      return
    }

    const now = performance.now()
    const motion = measureFrameMotion(video)
    const localFaces = await detectLocalPresence(video)

    if (localFaces !== null) {
      setPresenceCount(localFaces.length)
      if (localFaces.length === 0) {
        lastAllIdentifiedRef.current = false
        lastFaceCountRef.current = 0
        // Empty stationary room: send 0 requests to backend to keep 24/7 operation lightweight.
        if (motion < 3.5) {
          setFaces([])
          setRecognitionState('no-face')
          delayRef.current = 350
          return
        }
        // Motion without MediaPipe face (e.g., masked/backlit entry): cautious low-rate probe.
        if (now - lastServerCallRef.current < 1800) {
          delayRef.current = 350
          return
        }
      } else if (
        lastAllIdentifiedRef.current &&
        localFaces.length === lastFaceCountRef.current &&
        now - lastServerCallRef.current < (mode === 'nearest' ? 1200 : 2200)
      ) {
        // Everyone visible is already identified; wait briefly before refreshing.
        delayRef.current = 350
        return
      }
    } else if (motion < 1.5 && now - lastServerCallRef.current < 2000 && lastFaceCountRef.current === 0) {
      // Fallback motion gate when local MediaPipe worker is unavailable.
      delayRef.current = 400
      return
    }

    const generation = generationRef.current
    const controller = new AbortController()
    busyRef.current = true
    activeRequestRef.current = controller
    lastServerCallRef.current = performance.now()
    setRecognitionState(prev => (prev === 'recognized' ? prev : 'recognizing'))
    const started = performance.now()

    try {
      const targetMaxWidth = mode === 'multi' ? 960 : 640
      const width = Math.min(video.videoWidth, targetMaxWidth)
      const height = Math.round((width * video.videoHeight) / video.videoWidth)
      const canvas = canvasRef.current ?? (canvasRef.current = document.createElement('canvas'))
      canvas.width = width
      canvas.height = height
      const context = canvas.getContext('2d')
      if (!context) throw new Error('Trình duyệt không thể xử lý ảnh camera.')
      context.drawImage(video, 0, 0, width, height)
      const blob = await new Promise<Blob | null>(resolve =>
        canvas.toBlob(resolve, 'image/jpeg', mode === 'multi' ? 0.82 : 0.85),
      )
      if (!blob) throw new Error('Không tạo được ảnh từ camera.')
      if (generation !== generationRef.current) return

      const result = await identifyFacesBatch(blob, controller.signal)
      if (generation !== generationRef.current) return

      setFrameSize({ width, height })
      setFaces(result.faces)
      setPresenceCount(result.total_detected)
      lastFaceCountRef.current = result.total_detected

      if (result.identified.length > 0) {
        const thumbnails = new Map<string, string | null>()
        for (const person of result.identified) {
          thumbnails.set(person.employee.employee_id, cropFaceThumbnail(canvas, person.location))
        }
        onBatchIdentifiedRef.current(result.identified, thumbnails, result)
      }

      const hasPendingFace = result.faces.some(face => face.status === 'unmatched' || face.status === 'quality_failed')
      const hasSpoof = result.faces.some(face => face.status === 'spoof')
      lastAllIdentifiedRef.current = result.identified.length > 0 && !hasPendingFace && !hasSpoof

      if (result.status === 'spoof_detected') {
        setRecognitionState('spoof-detected')
        setError('Phát hiện ảnh hoặc màn hình. Hãy dùng khuôn mặt thật để xác thực.')
      } else if (result.identified.length > 0) {
        setRecognitionState('recognized')
        setError(hasSpoof ? 'Có 1 khuôn mặt nghi ảnh/màn hình đã bị chặn.' : null)
      } else if (result.total_detected > 0) {
        setRecognitionState('unknown')
        setError(null)
      } else {
        setRecognitionState('no-face')
        setError(null)
      }

      const elapsed = performance.now() - started
      const baseInterval = lastAllIdentifiedRef.current ? 1500 : 550
      delayRef.current = Math.max(250, baseInterval - elapsed)
    } catch (err) {
      if (generation !== generationRef.current || controller.signal.aborted) return
      const api = err instanceof ApiError ? err : null
      setError(
        api && [0, 502, 503, 504].includes(api.status)
          ? 'Máy chủ đang khởi động lại hoặc bận. Camera vẫn bật và sẽ tự thử lại…'
          : err instanceof Error
            ? err.message
            : 'Nhận diện không thành công.',
      )
      setRecognitionState(api?.code === 'spoof_detected' ? 'spoof-detected' : 'backend-error')
      delayRef.current = api && [0, 429, 500, 502, 503, 504].includes(api.status)
        ? Math.min(5000, delayRef.current * 2 + 300)
        : 900
      if (api?.status === 401) {
        stopCamera(false)
      }
    } finally {
      if (activeRequestRef.current === controller) activeRequestRef.current = null
      busyRef.current = false
    }
  }, [detectLocalPresence, measureFrameMotion, mode, paused, recognitionEnabled, stopCamera])

  // Auto-start 24/7 camera when attendance tab is ready and user hasn't paused it.
  useEffect(() => {
    if (!autoStart || !recognitionEnabled || userPausedRef.current) return
    if (cameraState !== 'idle') return
    // oxlint-disable-next-line react/set-state-in-effect
    void startCamera()
  }, [autoStart, cameraState, recognitionEnabled, startCamera])

  // Re-acquire WakeLock and recover stream when tab returns to foreground.
  useEffect(() => {
    const onVisibility = () => {
      if (document.hidden) {
        if (visibilityCheckTimerRef.current !== null) {
          window.clearTimeout(visibilityCheckTimerRef.current)
          visibilityCheckTimerRef.current = null
        }
        return
      }
      if (userPausedRef.current || !recognitionEnabled || !autoStart) return

      const stream = streamRef.current
      if (!stream?.active) {
        if (cameraStateRef.current !== 'permission-denied' && cameraStateRef.current !== 'requesting') {
          void startCameraRef.current()
        }
        return
      }

      void acquireWakeLock()
      if (visibilityCheckTimerRef.current !== null) window.clearTimeout(visibilityCheckTimerRef.current)
      const video = videoRef.current
      const frameAtResume = video?.currentTime ?? 0
      visibilityCheckTimerRef.current = window.setTimeout(() => {
        visibilityCheckTimerRef.current = null
        if (document.hidden || userPausedRef.current || !recognitionEnabled || streamRef.current !== stream) return
        if (cameraStateRef.current === 'requesting') return

        const resumedVideo = videoRef.current
        const track = stream.getVideoTracks()[0]
        const frameAdvanced = Boolean(resumedVideo && resumedVideo.currentTime > frameAtResume)
        const videoReady = Boolean(
          resumedVideo &&
          !resumedVideo.paused &&
          resumedVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA,
        )
        if (!stream.active || track?.readyState !== 'live' || track.muted || !videoReady || !frameAdvanced) {
          void startCameraRef.current()
        }
      }, 1200)
    }
    document.addEventListener('visibilitychange', onVisibility)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      if (visibilityCheckTimerRef.current !== null) {
        window.clearTimeout(visibilityCheckTimerRef.current)
        visibilityCheckTimerRef.current = null
      }
    }
  }, [acquireWakeLock, autoStart, recognitionEnabled])

  // Release camera stream and timers only on component unmount.
  useEffect(() => () => {
    clearReconnectTimer()
    if (visibilityCheckTimerRef.current !== null) window.clearTimeout(visibilityCheckTimerRef.current)
    generationRef.current += 1
    activeRequestRef.current?.abort()
    activeRequestRef.current = null
    releaseStream()
  }, [clearReconnectTimer, releaseStream])

  // Continuous recognition loop while camera is active (stays open 24/7).
  useEffect(() => {
    if (cameraState !== 'active' || !recognitionEnabled || paused) return
    let cancelled = false
    let timeout: number | undefined
    const loop = async () => {
      await captureAndIdentify()
      if (!cancelled && streamRef.current?.active) {
        timeout = window.setTimeout(loop, delayRef.current)
      }
    }
    // oxlint-disable-next-line react/set-state-in-effect
    void loop()
    return () => {
      cancelled = true
      if (timeout !== undefined) window.clearTimeout(timeout)
    }
  }, [cameraState, captureAndIdentify, paused, recognitionEnabled])

  return {
    videoRef,
    cameraState,
    recognitionState,
    faces,
    frameSize,
    error,
    presenceCount,
    isPausedByUser,
    startCamera,
    stopCamera: () => stopCamera(true),
  }
}
