/// <reference lib="webworker" />
import { FaceLandmarker, FilesetResolver } from '@mediapipe/tasks-vision'
import { faceBounds } from './quality'

interface PresenceBox {
  left: number
  top: number
  right: number
  bottom: number
}

type PresenceRequest =
  | { type: 'init'; id: number; maxFaces?: number }
  | { type: 'detect'; id: number; bitmap: ImageBitmap; timestamp: number }

type PresenceReply =
  | { type: 'ready'; id: number }
  | { type: 'unavailable'; id: number }
  | { type: 'result'; id: number; faces: PresenceBox[] }
  | { type: 'error'; id: number }

const worker = self as unknown as DedicatedWorkerGlobalScope
let model: FaceLandmarker | null = null

worker.onmessage = async ({ data }: MessageEvent<PresenceRequest>) => {
  try {
    if (data.type === 'init') {
      try {
        const files = await FilesetResolver.forVisionTasks('/vision/tasks-vision-1.2.3', true)
        model = await FaceLandmarker.createFromOptions(files, {
          baseOptions: { modelAssetPath: '/vision/face-landmarker-64184e229b263107.task', delegate: 'CPU' },
          runningMode: 'VIDEO',
          numFaces: Math.max(1, Math.min(8, data.maxFaces ?? 5)),
          outputFacialTransformationMatrixes: false,
          outputFaceBlendshapes: false,
          minFaceDetectionConfidence: 0.5,
          minFacePresenceConfidence: 0.5,
          minTrackingConfidence: 0.5,
        })
        worker.postMessage({ type: 'ready', id: data.id } satisfies PresenceReply)
      } catch {
        model = null
        worker.postMessage({ type: 'unavailable', id: data.id } satisfies PresenceReply)
      }
      return
    }

    if (!model || !data.bitmap) {
      worker.postMessage({ type: 'error', id: data.id } satisfies PresenceReply)
      return
    }

    const detected = model.detectForVideo(data.bitmap, data.timestamp)
    const faces: PresenceBox[] = []
    for (const landmarks of detected.faceLandmarks) {
      const box = faceBounds(landmarks)
      if (!box || box.width <= 0.03 || box.height <= 0.03) continue
      const left = Math.max(0, Math.min(1, box.x))
      const top = Math.max(0, Math.min(1, box.y))
      const right = Math.max(left, Math.min(1, box.x + box.width))
      const bottom = Math.max(top, Math.min(1, box.y + box.height))
      faces.push({ left, top, right, bottom })
    }
    worker.postMessage({ type: 'result', id: data.id, faces } satisfies PresenceReply)
  } catch {
    worker.postMessage({ type: 'error', id: data.id } satisfies PresenceReply)
  } finally {
    if (data.type === 'detect') data.bitmap?.close()
  }
}
