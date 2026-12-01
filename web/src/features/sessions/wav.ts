// The recording as the control plane takes it (engines/speech/contract.ts): 16 kHz mono 16-bit PCM WAV with the
// canonical 44-byte header. MediaRecorder gives WebM/Opus or MP4/AAC depending on the browser; decoding and resampling
// here means the server needs no decoder and every provider gets the same container.

export const SAMPLE_RATE = 16_000
// The server refuses longer recordings (MAX_SECONDS); the recorder stops at this length too.
export const MAX_SECONDS = 300

/** The recording decoded, mixed down to mono and resampled to 16 kHz, as a WAV Blob. */
export async function toWav(recording: Blob): Promise<Blob> {
  const context = new AudioContext()
  let decoded: AudioBuffer
  try {
    decoded = await context.decodeAudioData(await recording.arrayBuffer())
  } finally {
    void context.close()
  }
  const frames = Math.min(Math.ceil(decoded.duration * SAMPLE_RATE), MAX_SECONDS * SAMPLE_RATE)
  // One output channel: the destination mixes the source's channels down.
  const offline = new OfflineAudioContext(1, Math.max(frames, 1), SAMPLE_RATE)
  const source = offline.createBufferSource()
  source.buffer = decoded
  source.connect(offline.destination)
  source.start()
  const rendered = await offline.startRendering()
  return encodeWav(rendered.getChannelData(0))
}

function encodeWav(samples: Float32Array): Blob {
  const data = samples.length * 2
  const view = new DataView(new ArrayBuffer(44 + data))
  const ascii = (at: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(at + i, text.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + data, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true) // PCM
  view.setUint16(22, 1, true) // mono
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true) // bytes per second
  view.setUint16(32, 2, true) // bytes per frame
  view.setUint16(34, 16, true) // bits per sample
  ascii(36, 'data')
  view.setUint32(40, data, true)
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]))
    view.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true)
  }
  return new Blob([view.buffer], { type: 'audio/wav' })
}
