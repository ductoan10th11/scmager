import { onBeforeUnmount, ref } from 'vue'

// Press to start, press again to stop (or auto-stop at the limit). Returns the
// recording as a Blob; the caller sends it to /api/assistant/transcribe.

export const MAX_RECORDING_MS = 120_000
const PREFERRED_TYPES = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']

export const isVoiceSupported = () =>
  typeof window !== 'undefined'
  && typeof window.MediaRecorder !== 'undefined'
  && Boolean(navigator?.mediaDevices?.getUserMedia)

const pickMimeType = () => {
  const Recorder = window.MediaRecorder
  if (typeof Recorder?.isTypeSupported !== 'function') return ''
  return PREFERRED_TYPES.find((type) => Recorder.isTypeSupported(type)) ?? ''
}

export function useVoiceRecorder({ onRecorded, onError } = {}) {
  const recording = ref(false)
  const elapsedMs = ref(0)
  let recorder = null
  let stream = null
  let chunks = []
  let startedAt = 0
  let timer = null
  let ticker = null

  const release = () => {
    clearTimeout(timer)
    clearInterval(ticker)
    timer = null
    ticker = null
    stream?.getTracks?.().forEach((track) => track.stop())
    stream = null
    recorder = null
    recording.value = false
  }

  const start = async () => {
    if (recording.value) return
    if (!isVoiceSupported()) {
      onError?.('Trình duyệt không hỗ trợ ghi âm.')
      return
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    } catch {
      onError?.('Không truy cập được micro. Hãy cho phép eWork dùng micro trong trình duyệt.')
      return
    }
    const mimeType = pickMimeType()
    try {
      recorder = mimeType ? new window.MediaRecorder(stream, { mimeType }) : new window.MediaRecorder(stream)
    } catch {
      release()
      onError?.('Không bắt đầu ghi âm được.')
      return
    }
    chunks = []
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size) chunks.push(event.data)
    }
    recorder.onstop = () => {
      const durationMs = Date.now() - startedAt
      const type = recorder?.mimeType || mimeType || 'audio/webm'
      const blob = new Blob(chunks, { type })
      chunks = []
      release()
      if (blob.size) onRecorded?.(blob, durationMs)
      else onError?.('Không thu được âm thanh. Hãy thử lại.')
    }
    startedAt = Date.now()
    elapsedMs.value = 0
    recorder.start()
    recording.value = true
    ticker = setInterval(() => { elapsedMs.value = Date.now() - startedAt }, 250)
    timer = setTimeout(() => stop(), MAX_RECORDING_MS)
  }

  const stop = () => {
    if (!recorder || recorder.state === 'inactive') {
      release()
      return
    }
    recorder.stop()
  }

  const toggle = () => (recording.value ? stop() : start())

  onBeforeUnmount(() => {
    if (recorder && recorder.state !== 'inactive') {
      recorder.onstop = null
      try { recorder.stop() } catch { /* already stopped */ }
    }
    release()
  })

  return { recording, elapsedMs, start, stop, toggle }
}
