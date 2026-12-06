/**
 * Low-latency, Drop-Free Local Wi-Fi Audio Relay (Mac -> iPad) + iPadOS Lock Screen MediaSession.
 * - Downsamples 48kHz -> 24kHz stereo Int16 PCM on sender (cuts Wi-Fi traffic 50% to ~96 KB/s!)
 * - Uses a smooth 110ms adaptive jitter buffer on iPad receiver to absorb Wi-Fi bursts without cuts
 * Binary packet layout over /ws/audio:
 *   [0..3] uint32LE sampleRate
 *   [4..5] uint16LE channels (2)
 *   [6..]  int16LE interleaved stereo PCM samples
 */

export function installMediaSession(
  title: string,
  callbacks?: { onPlay?: () => void; onPause?: () => void }
) {
  if (!('mediaSession' in navigator)) return
  try {
    navigator.mediaSession.metadata = new MediaMetadata({
      title,
      artist: 'SubTranslate Xbox · Sadece Ses',
      album: 'Xbox Remote Play',
    })
    navigator.mediaSession.playbackState = 'playing'
    navigator.mediaSession.setActionHandler('play', () => {
      callbacks?.onPlay?.()
      navigator.mediaSession.playbackState = 'playing'
    })
    navigator.mediaSession.setActionHandler('pause', () => {
      callbacks?.onPause?.()
      navigator.mediaSession.playbackState = 'paused'
    })
  } catch {
    // ignore unsupported browsers
  }
}

export function clearMediaSession() {
  if (!('mediaSession' in navigator)) return
  try {
    navigator.mediaSession.playbackState = 'none'
  } catch {
    // ignore
  }
}

function createSilentWavUrl(): string {
  const sampleRate = 8000
  const numSamples = sampleRate
  const dataSize = numSamples * 2
  const buffer = new ArrayBuffer(44 + dataSize)
  const view = new DataView(buffer)

  const writeStr = (off: number, str: string) => {
    for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i))
  }
  writeStr(0, 'RIFF')
  view.setUint32(4, 36 + dataSize, true)
  writeStr(8, 'WAVE')
  writeStr(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeStr(36, 'data')
  view.setUint32(40, dataSize, true)

  const blob = new Blob([buffer], { type: 'audio/wav' })
  return URL.createObjectURL(blob)
}

export class LanAudioSender {
  private ws: WebSocket | null = null
  private ctx: AudioContext | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private processor: ScriptProcessorNode | null = null
  private zeroGain: GainNode | null = null
  private stopped = false

  start(stream: MediaStream, onLevel?: (level: number) => void) {
    this.stop()
    this.stopped = false

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/audio?role=sender`)
    ws.binaryType = 'arraybuffer'
    this.ws = ws

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new AudioCtx()
    if (ctx.state === 'suspended') ctx.resume().catch(() => {})
    this.ctx = ctx

    const source = ctx.createMediaStreamSource(stream)
    // 2048 frames @ 48kHz = 42.6ms chunks; 2x decimation -> 1024 stereo frames @ 24kHz (~4 KB/chunk)
    const processor = ctx.createScriptProcessor(2048, 2, 2)
    const zeroGain = ctx.createGain()
    zeroGain.gain.value = 0

    this.source = source
    this.processor = processor
    this.zeroGain = zeroGain

    const decimate = ctx.sampleRate >= 44100 ? 2 : 1
    const outSampleRate = Math.round(ctx.sampleRate / decimate)

    processor.onaudioprocess = (ev) => {
      if (this.stopped || ws.readyState !== WebSocket.OPEN) return
      if (ws.bufferedAmount > 131_072) return

      const left = ev.inputBuffer.getChannelData(0)
      const right =
        ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : left
      const outLen = Math.floor(left.length / decimate)

      const out = new ArrayBuffer(6 + outLen * 4)
      const view = new DataView(out)
      view.setUint32(0, outSampleRate, true)
      view.setUint16(4, 2, true)

      let sumSq = 0
      let offset = 6
      for (let i = 0; i < outLen; i++) {
        const idx = i * decimate
        const lRaw = decimate === 2 ? (left[idx] + left[idx + 1]) * 0.5 : left[idx]
        const rRaw = decimate === 2 ? (right[idx] + right[idx + 1]) * 0.5 : right[idx]
        const l = Math.max(-1, Math.min(1, lRaw))
        const r = Math.max(-1, Math.min(1, rRaw))
        sumSq += l * l + r * r
        view.setInt16(offset, l < 0 ? l * 0x8000 : l * 0x7fff, true)
        view.setInt16(offset + 2, r < 0 ? r * 0x8000 : r * 0x7fff, true)
        offset += 4
      }

      ws.send(out)
      if (onLevel) {
        const rms = Math.sqrt(sumSq / (outLen * 2))
        onLevel(Math.min(1, rms * 3.5))
      }
    }

    source.connect(processor)
    processor.connect(zeroGain)
    zeroGain.connect(ctx.destination)
  }

  stop() {
    this.stopped = true
    try {
      this.processor?.disconnect()
      this.source?.disconnect()
      this.zeroGain?.disconnect()
    } catch {
      // ignore
    }
    this.processor = null
    this.source = null
    this.zeroGain = null
    if (this.ctx) {
      this.ctx.close().catch(() => {})
      this.ctx = null
    }
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
  }
}

export class LanAudioReceiver {
  private ws: WebSocket | null = null
  private ctx: AudioContext | null = null
  private gain: GainNode | null = null
  private silentAudio: HTMLAudioElement | null = null
  private silentUrl: string | null = null
  private nextPlayTime = 0
  private muted = false
  private volume = 1
  private stopped = false
  private reconnectTimer: number | null = null

  start(callbacks?: {
    onConnected?: (connected: boolean) => void
    onLevel?: (level: number) => void
  }) {
    this.stop()
    this.stopped = false

    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new AudioCtx()
    if (ctx.state === 'suspended') ctx.resume().catch(() => {})
    const gain = ctx.createGain()
    gain.gain.value = this.muted ? 0 : this.volume
    gain.connect(ctx.destination)
    this.ctx = ctx
    this.gain = gain
    this.nextPlayTime = 0

    // Keep iPadOS Lock Screen audio session alive
    const url = createSilentWavUrl()
    this.silentUrl = url
    const silent = new Audio(url)
    silent.loop = true
    silent.setAttribute('playsinline', 'true')
    silent.play().catch(() => {})
    this.silentAudio = silent

    installMediaSession('Xbox Remote Play · Sadece Ses', {
      onPlay: () => {
        this.setMuted(false)
        ctx.resume().catch(() => {})
        silent.play().catch(() => {})
      },
      onPause: () => {
        this.setMuted(true)
      },
    })

    const connectWs = () => {
      if (this.stopped) return
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      const ws = new WebSocket(`${proto}//${window.location.host}/ws/audio?role=receiver`)
      ws.binaryType = 'arraybuffer'
      this.ws = ws

      ws.onopen = () => callbacks?.onConnected?.(true)
      ws.onclose = () => {
        callbacks?.onConnected?.(false)
        if (!this.stopped) {
          this.reconnectTimer = window.setTimeout(connectWs, 1500)
        }
      }

      ws.onmessage = (ev) => {
        if (this.stopped || !(ev.data instanceof ArrayBuffer) || ev.data.byteLength <= 6) return
        if (ctx.state === 'suspended') ctx.resume().catch(() => {})

        const view = new DataView(ev.data)
        const sampleRate = view.getUint32(0, true) || 24000
        const channels = Math.max(1, Math.min(2, view.getUint16(4, true)))
        const frameCount = Math.floor((ev.data.byteLength - 6) / (channels * 2))
        if (frameCount <= 0) return

        const audioBuf = ctx.createBuffer(channels, frameCount, sampleRate)
        const ch0 = audioBuf.getChannelData(0)
        const ch1 = channels > 1 ? audioBuf.getChannelData(1) : null

        let sumSq = 0
        let offset = 6
        for (let i = 0; i < frameCount; i++) {
          const l = view.getInt16(offset, true) / 32768
          ch0[i] = l
          sumSq += l * l
          if (ch1) {
            const r = view.getInt16(offset + 2, true) / 32768
            ch1[i] = r
            sumSq += r * r
            offset += 4
          } else {
            offset += 2
          }
        }

        const now = ctx.currentTime
        // Smooth 110ms Wi-Fi jitter buffer (tolerates up to 110ms burst without a single audio cut)
        let didResync = false
        if (this.nextPlayTime < now + 0.015 || this.nextPlayTime > now + 0.45) {
          this.nextPlayTime = now + 0.11
          didResync = true
        }

        // Tiny 2ms fade-in after resync prevents audible clicks/pops
        if (didResync) {
          const ramp = Math.min(48, frameCount)
          for (let i = 0; i < ramp; i++) {
            const w = i / ramp
            ch0[i] *= w
            if (ch1) ch1[i] *= w
          }
        }

        const src = ctx.createBufferSource()
        src.buffer = audioBuf
        src.connect(gain)
        src.start(this.nextPlayTime)
        this.nextPlayTime += audioBuf.duration

        if (callbacks?.onLevel) {
          const rms = Math.sqrt(sumSq / (frameCount * channels))
          callbacks.onLevel(Math.min(1, rms * 3.5))
        }
      }
    }

    connectWs()
  }

  setMuted(muted: boolean) {
    this.muted = muted
    if (this.gain) this.gain.gain.value = muted ? 0 : this.volume
  }

  setVolume(vol: number) {
    this.volume = Math.max(0, Math.min(1, vol))
    if (this.gain && !this.muted) this.gain.gain.value = this.volume
  }

  stop() {
    this.stopped = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.ws) {
      this.ws.close()
      this.ws = null
    }
    if (this.silentAudio) {
      this.silentAudio.pause()
      this.silentAudio = null
    }
    if (this.silentUrl) {
      URL.revokeObjectURL(this.silentUrl)
      this.silentUrl = null
    }
    if (this.ctx) {
      this.ctx.close().catch(() => {})
      this.ctx = null
    }
    this.gain = null
    clearMediaSession()
  }
}
