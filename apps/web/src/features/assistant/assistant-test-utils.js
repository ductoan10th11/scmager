// Helpers for the assistant component tests: an SSE body the test feeds chunk
// by chunk, and fake MediaRecorder / getUserMedia.
import { vi } from 'vitest'

export const sseChunk = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`

/** A streaming `Response` plus `push(event, data)` / `end()` to drive it. */
export const controlledSse = () => {
  const encoder = new TextEncoder()
  let controller
  const stream = new ReadableStream({ start(value) { controller = value } })
  return {
    response: new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    push: (event, data) => controller.enqueue(encoder.encode(sseChunk(event, data))),
    end: () => controller.close(),
    fail: (error) => controller.error(error),
  }
}

export const sseResponse = (events) => {
  const body = events.map(([event, data]) => sseChunk(event, data)).join('')
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

/** Installs a fake `MediaRecorder` and `getUserMedia`; returns the spies. */
export const installFakeRecorder = () => {
  const track = { stop: vi.fn() }
  const getUserMedia = vi.fn(async () => ({ getTracks: () => [track] }))
  const instances = []
  class FakeMediaRecorder {
    static isTypeSupported(type) { return type === 'audio/webm;codecs=opus' }
    constructor(stream, options = {}) {
      this.stream = stream
      this.mimeType = options.mimeType ?? 'audio/webm'
      this.state = 'inactive'
      instances.push(this)
    }
    start() { this.state = 'recording' }
    stop() {
      this.state = 'inactive'
      this.ondataavailable?.({ data: new Blob(['fake-audio'], { type: this.mimeType }) })
      this.onstop?.()
    }
  }
  vi.stubGlobal('MediaRecorder', FakeMediaRecorder)
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true })
  return { getUserMedia, track, instances }
}
