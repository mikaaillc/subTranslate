/**
 * Xbox Remote Play (xHome) WebRTC Client — v3.1 Ultra-Stable 720p/4Mbps + Unified A/V Edition
 *
 * Root-cause fixes:
 * 1. Native 720p / 4 Mbps default (`osName: 'android'`, `1280x720`, CRLF `b=AS:4000`) — stops Xbox from
 *    blasting 17.8 Mbps 1080p60 over Wi-Fi (eliminates 1026ms GPUProcess stalls, 134 dropped frames & audio loss!).
 * 2. Unified single MediaStream (video + audio together on ONE `<video>` element) + explicit
 *    `navigator.audioSession.type = 'playback'` — eliminates competing `<video>` vs `<audio>` pipelines
 *    and keeps iPadOS WKWebView audio/video hardware-synchronized.
 * 3. Live Visual Freeze Watchdog: samples a tiny 16x9 pixel checksum + `getVideoPlaybackQuality()` +
 *    `paused/readyState` every 4s and auto-recovers frozen WebKit `<video>` compositor layers WITHOUT
 *    disconnecting the Xbox session!
 * 4. Full xHome protocol discipline: exact HandshakeAck order, `WarningForBeingIdle` deadzone stick pulse,
 *    `CloseGate` 3-retry DELETE, clean `a=` stripping on remote/Teredo/`/configuration` ICE candidates,
 *    and persistent `Documents/xbox-debug.log` telemetry including OCR metrics!
 */

export type XboxStreamState =
  | 'idle'
  | 'starting'
  | 'waiting_console'
  | 'authenticating'
  | 'negotiating'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error'

function safeUUID(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID()
  }
  const bytes = new Uint8Array(16)
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

function isSafariOrWebKit(): boolean {
  if (typeof navigator === 'undefined') return false
  const ua = navigator.userAgent || ''
  return /AppleWebKit/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(ua)
}

export function setWebKitPlaybackAudioSession() {
  try {
    const nav = navigator as Navigator & { audioSession?: { type: string } }
    if (nav.audioSession && 'type' in nav.audioSession) {
      nav.audioSession.type = 'playback'
    }
  } catch {
    // ignore on non-WebKit browsers
  }
}

function decodeTeredo(address: string): { ip: string; port: number } | null {
  try {
    let text = address.trim()
    if (text.startsWith('[')) text = text.slice(1)
    if (text.endsWith(']')) text = text.slice(0, -1)
    const pct = text.indexOf('%')
    if (pct >= 0) text = text.slice(0, pct)
    const halves = text.split('::')
    if (halves.length > 2) return null
    const parsePart = (p: string): number[] | null => {
      if (!p) return []
      const arr: number[] = []
      for (const g of p.split(':')) {
        if (!g || g.length > 4) return null
        const v = parseInt(g, 16)
        if (Number.isNaN(v)) return null
        arr.push(v)
      }
      return arr
    }
    const head = parsePart(halves[0])
    const tail = halves.length === 2 ? parsePart(halves[1]) : []
    if (!head || !tail) return null
    const missing = 8 - head.length - tail.length
    if (halves.length === 1 && missing !== 0) return null
    if (halves.length === 2 && missing < 1) return null
    const groups = [...head, ...Array(Math.max(0, missing)).fill(0), ...tail]
    const port = ~groups[5] & 0xffff
    const ipv4 = ~(((groups[6] << 16) | groups[7]) >>> 0) >>> 0
    const ip = `${(ipv4 >>> 24) & 0xff}.${(ipv4 >>> 16) & 0xff}.${(ipv4 >>> 8) & 0xff}.${ipv4 & 0xff}`
    return { ip, port }
  } catch {
    return null
  }
}

function cleanIceCandidateLine(raw: string | undefined | null): string | null {
  if (!raw) return null
  let line = raw.trim()
  if (line.startsWith('a=')) line = line.slice(2).trim()
  if (!line.startsWith('candidate:')) return null
  return line
}

function parseSdpVideoCodecs(sdp: string): string[] {
  const skipped = new Set(['rtx', 'red', 'ulpfec', 'flexfec-03'])
  const lines = sdp.split('\n').map((l) => l.replace(/\r$/, ''))
  const start = lines.findIndex((l) => l.startsWith('m=video '))
  if (start === -1) return []
  const media = lines[start].split(' ')
  if (media.length > 1 && media[1] === '0') return []

  const names = new Map<string, string>()
  const formats = new Map<string, string>()
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('m=')) break
    if (line.startsWith('a=rtpmap:')) {
      const rest = line.slice('a=rtpmap:'.length)
      const sp = rest.indexOf(' ')
      if (sp > 0) {
        names.set(rest.slice(0, sp), rest.slice(sp + 1).split('/')[0] || '')
      }
    } else if (line.startsWith('a=fmtp:')) {
      const rest = line.slice('a=fmtp:'.length)
      const sp = rest.indexOf(' ')
      if (sp > 0) formats.set(rest.slice(0, sp), rest.slice(sp + 1))
    }
  }

  const out: string[] = []
  for (const pt of media.slice(3)) {
    const name = names.get(pt)
    if (!name || skipped.has(name.toLowerCase())) continue
    let entry = name
    if (name.toUpperCase() === 'H264') {
      const fmtp = formats.get(pt) || ''
      const m = fmtp.match(/profile-level-id=([0-9a-fA-F]{6})/i)
      if (m) entry = `H264 ${m[1].toLowerCase()}`
    }
    if (!out.includes(entry)) out.push(entry)
  }
  return out
}

function getPreferredVideoCodecs(): RTCRtpCodec[] {
  if (isSafariOrWebKit()) return []
  const caps = RTCRtpReceiver.getCapabilities?.('video')?.codecs
  if (!caps || caps.length === 0) return []
  if (caps[0]?.mimeType.toLowerCase().includes('h264')) return []

  const t1: RTCRtpCodec[] = []
  const t2: RTCRtpCodec[] = []
  const t3: RTCRtpCodec[] = []
  const t4: RTCRtpCodec[] = []
  for (const c of caps) {
    const mime = c.mimeType.toLowerCase()
    if (mime.includes('h264')) {
      const fmtp = (c.sdpFmtpLine || '').toLowerCase()
      if (fmtp.includes('profile-level-id=4d')) t1.push(c)
      else if (fmtp.includes('profile-level-id=42e')) t2.push(c)
      else t3.push(c)
    } else if (mime.includes('ulpfec') || mime.includes('flexfec') || mime.includes('vp9') || mime.includes('vp8')) {
      t4.push(c)
    }
  }
  const ordered = [...t1, ...t2, ...t3, ...t4]
  return ordered.length > 0 ? ordered : []
}

function patchLocalOfferSdp(sdp: string, maxVideoBitrateKbps: number): string {
  let out = sdp
  if (out.includes('useinbandfec=1') && !out.includes('stereo=1')) {
    out = out.replace('useinbandfec=1', 'useinbandfec=1; stereo=1')
  }
  if (maxVideoBitrateKbps >= 3000 && maxVideoBitrateKbps < 15000) {
    const sep = out.includes('\r\n') ? '\r\n' : '\n'
    const lines = out.split(sep)
    const mIdx = lines.findIndex((l) => l.startsWith('m=video'))
    if (mIdx !== -1) {
      let i = mIdx + 1
      while (i < lines.length && (lines[i].startsWith('i=') || lines[i].startsWith('c='))) {
        i++
      }
      const bLine = `b=AS:${Math.round(maxVideoBitrateKbps)}`
      if (i < lines.length && lines[i].startsWith('b=AS:')) {
        lines[i] = bLine
      } else {
        lines.splice(i, 0, bLine)
      }
      out = lines.join(sep)
    }
  }
  return out
}

interface FrameAck {
  serverDataKey: number
  arrivalMs: number
  submittedMs: number
  decodedMs: number
  renderedMs: number
}

const MAX_FRAME_ACKS_PER_PACKET = 29

function buildClientMetadataPacket(
  sequence: number,
  sessionMs: number,
  maxTouchpoints = 2
): ArrayBuffer {
  const buf = new ArrayBuffer(15)
  const view = new DataView(buf)
  view.setUint16(0, 8, true)
  view.setUint32(2, sequence >>> 0, true)
  view.setFloat64(6, sessionMs, true)
  view.setUint8(14, maxTouchpoints)
  return buf
}

function buildFrameAckPacket(
  sequence: number,
  sessionMs: number,
  frames: FrameAck[]
): ArrayBuffer {
  const count = Math.min(MAX_FRAME_ACKS_PER_PACKET, frames.length)
  const totalSize = 14 + 1 + count * 28
  const buf = new ArrayBuffer(totalSize)
  const view = new DataView(buf)

  view.setUint16(0, 1, true)
  view.setUint32(2, sequence >>> 0, true)
  view.setFloat64(6, sessionMs, true)
  view.setUint8(14, count)

  let offset = 15
  const nowU32 = Math.max(0, Math.floor(sessionMs)) >>> 0
  for (let i = 0; i < count; i++) {
    const f = frames[i]
    view.setUint32(offset, f.serverDataKey >>> 0, true)
    view.setUint32(offset + 4, Math.max(0, Math.floor(f.arrivalMs)) >>> 0, true)
    view.setUint32(offset + 8, Math.max(0, Math.floor(f.submittedMs)) >>> 0, true)
    view.setUint32(offset + 12, Math.max(0, Math.floor(f.decodedMs)) >>> 0, true)
    view.setUint32(offset + 16, Math.max(0, Math.floor(f.renderedMs)) >>> 0, true)
    view.setUint32(offset + 20, nowU32, true)
    view.setUint32(offset + 24, nowU32, true)
    offset += 28
  }
  return buf
}

function normalizeAxis(v: number): number {
  const clamped = Math.max(-1, Math.min(1, v))
  return Math.round(clamped * 32767)
}

function normalizeTrigger(v: number): number {
  const clamped = Math.max(0, Math.min(1, v))
  return Math.round(clamped * 65535)
}

function buildIdlePulseGamepadPacket(
  sequence: number,
  sessionMs: number,
  leftThumbX: number
): ArrayBuffer {
  const buf = new ArrayBuffer(38)
  const view = new DataView(buf)
  view.setUint16(0, 2, true)
  view.setUint32(2, sequence >>> 0, true)
  view.setFloat64(6, sessionMs, true)
  view.setUint8(14, 1)
  view.setUint8(15, 0)
  view.setUint16(16, 0, true)
  view.setInt16(18, leftThumbX, true)
  view.setUint32(30, 1, true)
  view.setUint32(34, 1, false)
  return buf
}

function buildGamepadPacket(sequence: number, sessionMs: number, gp: Gamepad): ArrayBuffer {
  const buf = new ArrayBuffer(38)
  const view = new DataView(buf)
  view.setUint16(0, 2, true)
  view.setUint32(2, sequence >>> 0, true)
  view.setFloat64(6, sessionMs, true)
  view.setUint8(14, 1)
  view.setUint8(15, 0)

  const btn = (idx: number) =>
    gp.buttons[idx]?.pressed || (gp.buttons[idx]?.value ?? 0) > 0.5 ? 1 : 0
  let mask = 0
  if (btn(16)) mask |= 2
  if (btn(9)) mask |= 4
  if (btn(8)) mask |= 8
  if (btn(0)) mask |= 16
  if (btn(1)) mask |= 32
  if (btn(2)) mask |= 64
  if (btn(3)) mask |= 128
  if (btn(12)) mask |= 256
  if (btn(13)) mask |= 512
  if (btn(14)) mask |= 1024
  if (btn(15)) mask |= 2048
  if (btn(4)) mask |= 4096
  if (btn(5)) mask |= 8192
  if (btn(10)) mask |= 16384
  if (btn(11)) mask |= 32768

  view.setUint16(16, mask, true)
  view.setInt16(18, normalizeAxis(gp.axes[0] ?? 0), true)
  view.setInt16(20, normalizeAxis(-(gp.axes[1] ?? 0)), true)
  view.setInt16(22, normalizeAxis(gp.axes[2] ?? 0), true)
  view.setInt16(24, normalizeAxis(-(gp.axes[3] ?? 0)), true)
  view.setUint16(26, normalizeTrigger(gp.buttons[6]?.value ?? 0), true)
  view.setUint16(28, normalizeTrigger(gp.buttons[7]?.value ?? 0), true)
  view.setUint32(30, 1, true)
  view.setUint32(34, 1, false)
  return buf
}

export interface XboxStreamStats {
  rttMs: number
  videoKbps: number
  audioKbps: number
  packetLossPct: number
  fps: number
  acksSent: number
  candidateType: string
  framesDecoded: number
  videoWidth: number
  videoHeight: number
  negotiatedCodec?: string
  videoPackets?: number
  audioPackets?: number
  iceRoute?: string
  consoleVideoStuck?: boolean
}

export interface XboxClientCallbacks {
  onState: (state: XboxStreamState, detail?: string) => void
  onVideoStream: (stream: MediaStream) => void
  onAudioStream: (stream: MediaStream) => void
  onStats?: (stats: XboxStreamStats) => void
  onLog?: (msg: string) => void
}

class XboxCloseGate {
  private pending: Promise<void> = Promise.resolve()
  private stalePaths = new Set<string>()

  enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.pending.then(work, work)
    this.pending = next.catch(() => {})
    return next
  }

  async waitForPending(): Promise<void> {
    await this.pending
  }

  addStale(path: string) {
    if (path) this.stalePaths.add(path)
  }

  takeStale(): string[] {
    const items = Array.from(this.stalePaths)
    this.stalePaths.clear()
    return items
  }
}

const globalCloseGate = new XboxCloseGate()

export class XboxRemotePlayClient {
  private pc: RTCPeerConnection | null = null
  private serverId = ''
  private sessionPath = ''
  private localCandidates: RTCIceCandidate[] = []
  private controlChannel: RTCDataChannel | null = null
  private messageChannel: RTCDataChannel | null = null
  private inputChannel: RTCDataChannel | null = null

  private keyframeTimer: number | null = null
  private ackFlushTimer: number | null = null
  private gamepadTimer: number | null = null
  private statsTimer: number | null = null
  private reconnectTimer: number | null = null
  private disconnectGraceTimer: number | null = null
  private debugFlushTimer: number | null = null

  private prevVideoBytes = 0
  private prevAudioBytes = 0
  private prevStatsAt = 0

  private inputSequence = 0
  private sessionClockStart = performance.now()
  private handshakeAcked = false
  private authSent = false
  private inputStarted = false
  private gamepadForwarding = false
  private audioOnlyMode = false
  /** Default 4000 kbps = 720p Ultra-Stable mode (sharp subtitles + rock-solid zero-drop audio!) */
  private maxVideoBitrateKbps = 4000
  private autoReconnect = true
  private userStopped = false

  private dropRetryTimestamps: number[] = []
  private noPictureAttempts = 0
  private consecutiveAudioOnlyCount = 0
  private firstFrameAt = 0
  private lastDiagLogAt = 0
  private negotiatedCodec = ''

  private pendingFrameAcks: FrameAck[] = []
  private framesReceived = 0
  private acksSent = 0
  private lastFrameAt = 0
  private lastAckSentAt = 0
  private ackMaxGapMs = 0
  private lastInputSentAt = 0
  private lastRealRtpTimestamp = 0
  private connectedAt = 0
  private inputOpenedAt = 0
  private stallWarned = false

  // Unified A/V stream + live visual freeze detector
  private unifiedStream: MediaStream | null = null
  private unifiedDelivered = false
  private videoReceiver: RTCRtpReceiver | null = null
  private videoTrack: MediaStreamTrack | null = null
  private audioTrack: MediaStreamTrack | null = null
  private attachedVideo: HTMLVideoElement | null = null
  private vfcHandle: number | null = null
  private probeCanvas: HTMLCanvasElement | null = null
  private probeCtx: CanvasRenderingContext2D | null = null
  private lastPixelHash = 0
  private lastPxChanged = false
  private frozenVisualTicks = 0
  private lastRenderedCount = 0
  private lastSoftResetAt = 0
  private ocrMetrics = { sent: 0, hits: 0, err: 0 }
  private debugQueue: string[] = []

  constructor(private callbacks: XboxClientCallbacks) {}

  private prefer720p(): boolean {
    return this.maxVideoBitrateKbps > 0 && this.maxVideoBitrateKbps <= 6000
  }

  private sessionMs(): number {
    return Math.max(0, performance.now() - this.sessionClockStart)
  }

  /** Exposed so OCR loop knows whether a brand-new video frame arrived since its last capture */
  getVideoFrameCount(): number {
    return this.framesReceived
  }

  getFirstFrameTimestamp(): number {
    return this.firstFrameAt
  }

  recordOcrMetrics(sentDelta: number, hitDelta: number, errDelta: number) {
    this.ocrMetrics.sent += sentDelta
    this.ocrMetrics.hits += hitDelta
    this.ocrMetrics.err += errDelta
  }

  private log(msg: string, flushNow = false) {
    this.callbacks.onLog?.(msg)
    const ts = new Date().toISOString().slice(11, 23)
    this.debugQueue.push(`[${ts}] ${msg}`)
    if (this.debugQueue.length > 80) {
      this.debugQueue.splice(0, this.debugQueue.length - 80)
    }
    if (flushNow || this.debugQueue.length >= 12) {
      this.flushDebugLog()
    } else if (!this.debugFlushTimer) {
      this.debugFlushTimer = window.setTimeout(() => {
        this.debugFlushTimer = null
        this.flushDebugLog()
      }, 1800)
    }
  }

  private flushDebugLog() {
    if (this.debugQueue.length === 0) return
    const lines = this.debugQueue.splice(0, this.debugQueue.length)
    fetch('/api/xbox/debug-log', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ lines }),
    }).catch(() => {})
  }

  attachVideoElement(video: HTMLVideoElement | null) {
    this.detachVideoElement()
    this.attachedVideo = video
    if (!video) return

    const v = video as HTMLVideoElement & {
      requestVideoFrameCallback?: (
        cb: (
          now: number,
          meta: {
            rtpTimestamp?: number
            receiveTime?: number
            expectedDisplayTime?: number
            presentationTime?: number
            width?: number
            height?: number
          }
        ) => void
      ) => number
      cancelVideoFrameCallback?: (id: number) => void
    }

    if (typeof v.requestVideoFrameCallback === 'function') {
      const onFrame = (
        now: number,
        meta: {
          rtpTimestamp?: number
          receiveTime?: number
          expectedDisplayTime?: number
          presentationTime?: number
          width?: number
          height?: number
        }
      ) => {
        if (this.userStopped || this.attachedVideo !== video) return
        const w = meta.width || video.videoWidth || 0
        const h = meta.height || video.videoHeight || 0
        if (w >= 64 && h >= 64) {
          this.framesReceived++
          this.lastFrameAt = Date.now()
          if (this.framesReceived === 1) {
            this.firstFrameAt = Date.now()
            this.noPictureAttempts = 0
            this.consecutiveAudioOnlyCount = 0
            if (this.keyframeTimer) {
              clearInterval(this.keyframeTimer)
              this.keyframeTimer = null
            }
            const waitedSec =
              this.connectedAt > 0 ? ((Date.now() - this.connectedAt) / 1000).toFixed(1) : '0.0'
            this.log(
              `İlk video karesi geldi (${w}×${h}, ${waitedSec} sn, kodek=${this.negotiatedCodec || '?'}) — Frame Ack aktif`,
              true
            )
          }
        }

        let rtpTs =
          typeof meta.rtpTimestamp === 'number' && meta.rtpTimestamp > 0 ? meta.rtpTimestamp : 0
        if (rtpTs === 0 && this.videoReceiver?.getSynchronizationSources) {
          try {
            const sources = this.videoReceiver.getSynchronizationSources()
            if (sources.length > 0 && typeof sources[0].rtpTimestamp === 'number') {
              rtpTs = sources[0].rtpTimestamp
            }
          } catch {
            // ignore
          }
        }

        if (rtpTs > 0 && rtpTs !== this.lastRealRtpTimestamp) {
          this.lastRealRtpTimestamp = rtpTs
          const relNow = Math.max(0, now - this.sessionClockStart)
          const arrival = meta.receiveTime
            ? Math.max(0, meta.receiveTime - this.sessionClockStart)
            : relNow
          const display =
            meta.expectedDisplayTime || meta.presentationTime
              ? Math.max(
                  0,
                  (meta.expectedDisplayTime ?? meta.presentationTime ?? now) -
                    this.sessionClockStart
                )
              : relNow
          this.pendingFrameAcks.push({
            serverDataKey: rtpTs >>> 0,
            arrivalMs: arrival,
            submittedMs: arrival,
            decodedMs: display,
            renderedMs: display,
          })
          if (this.pendingFrameAcks.length > 60) {
            this.pendingFrameAcks.splice(0, this.pendingFrameAcks.length - 60)
          }
        }

        this.vfcHandle = v.requestVideoFrameCallback!(onFrame)
      }
      this.vfcHandle = v.requestVideoFrameCallback(onFrame)
    }
  }

  private detachVideoElement() {
    if (this.attachedVideo && this.vfcHandle !== null) {
      const v = this.attachedVideo as HTMLVideoElement & {
        cancelVideoFrameCallback?: (id: number) => void
      }
      try {
        v.cancelVideoFrameCallback?.(this.vfcHandle)
      } catch {
        // ignore
      }
    }
    this.vfcHandle = null
    this.attachedVideo = null
  }

  /** Samples a tiny 16x9 patch from <video> (<0.1ms) to detect real visual compositor freezes */
  private sampleVisualHash(vEl: HTMLVideoElement): number {
    if (!vEl || vEl.videoWidth < 64 || vEl.readyState < 2) return 0
    try {
      if (!this.probeCanvas) {
        this.probeCanvas = document.createElement('canvas')
        this.probeCanvas.width = 16
        this.probeCanvas.height = 9
        this.probeCtx = this.probeCanvas.getContext('2d', { willReadFrequently: true })
      }
      if (!this.probeCtx) return 0
      this.probeCtx.drawImage(vEl, 0, 0, vEl.videoWidth, vEl.videoHeight, 0, 0, 16, 9)
      const data = this.probeCtx.getImageData(0, 0, 16, 9).data
      let h = 2166136261
      for (let i = 0; i < data.length; i += 4) {
        // Quantize to 16 levels so tiny H.264 compression noise doesn't mask a frozen frame
        const y = ((data[i] * 77 + data[i + 1] * 150 + data[i + 2] * 29) >> 12) & 0x0f
        h ^= y
        h = Math.imul(h, 16777619)
      }
      return h >>> 0
    } catch {
      return 0
    }
  }

  /** Softly unfreezes a stuck iPadOS WKWebView <video> compositor WITHOUT disconnecting Xbox */
  softUnfreezeVideoElement(reason = 'görsel donma') {
    const vEl = this.attachedVideo
    const stream = this.unifiedStream
    if (!vEl || !stream) return
    const now = Date.now()
    if (now - this.lastSoftResetAt < 6000) return
    this.lastSoftResetAt = now
    this.log(`WebKit <video> yumuşak yenileme tetiklendi (${reason}) — oturum kesilmeden çözülüyor`, true)
    const wasMuted = vEl.muted
    const prevVol = vEl.volume
    try {
      vEl.pause()
      vEl.srcObject = null
    } catch {
      // ignore
    }
    window.setTimeout(() => {
      if (this.userStopped || this.attachedVideo !== vEl || !this.unifiedStream) return
      vEl.srcObject = this.unifiedStream
      vEl.muted = wasMuted
      vEl.volume = prevVol
      vEl.play().catch(() => {
        vEl.muted = true
        vEl.play().catch(() => {})
      })
      this.requestKeyframe()
    }, 60)
  }

  setMaxVideoBitrate(kbps: number) {
    const clean = Number.isFinite(kbps) ? Math.round(kbps) : 4000
    this.maxVideoBitrateKbps = clean <= 0 ? 0 : Math.max(3000, Math.min(20000, clean))
    this.log(
      this.prefer720p()
        ? `Yayın profili: 720p · ${this.maxVideoBitrateKbps} kbps (Ultra Stabil — Altyazı & Ses Öncelikli)`
        : this.maxVideoBitrateKbps > 0
          ? `Yayın profili: 1080p · ${this.maxVideoBitrateKbps} kbps`
          : 'Yayın profili: 1080p · Otomatik (Sınırsız)'
    )
  }

  setAudioOnlyMode(enabled: boolean) {
    this.audioOnlyMode = enabled
    this.log(
      enabled
        ? '🎧 Sadece Ses Modu aktif — arka plan/kilitli ekran kalp atışı devrede'
        : '📺 Normal video + ses moduna dönüldü'
    )
  }

  setGamepadForwarding(enabled: boolean) {
    this.gamepadForwarding = enabled
    if (this.controlChannel?.readyState === 'open') {
      this.controlChannel.send(
        JSON.stringify({
          message: 'gamepadChanged',
          gamepadIndex: 0,
          wasAdded: true,
        })
      )
      this.log(
        enabled
          ? '🎮 Kol aktarımı açıldı (iPad/Mac kolu aktif)'
          : '🎮 Kol aktarımı kapatıldı (TV kolu serbest)'
      )
    }
  }

  private async proxyFetch<T = unknown>(
    path: string,
    method: 'GET' | 'POST' | 'DELETE' = 'GET',
    body?: unknown
  ): Promise<{ status: number; data: T }> {
    const res = await fetch(`/api/xbox/proxy${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-SubTranslate-Resolution': this.prefer720p() ? '720p' : '1080p',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    })
    if (res.status === 204) {
      return { status: 204, data: undefined as T }
    }
    const text = await res.text()
    let data: unknown = text
    try {
      data = text ? JSON.parse(text) : undefined
    } catch {
      // plain text
    }
    if (!res.ok) {
      throw new Error(`Xbox xHome HTTP ${res.status}: ${text || res.statusText}`)
    }
    return { status: res.status, data: data as T }
  }

  private async closeRemoteSession(path: string): Promise<void> {
    if (!path) return
    const delays = [0, 1000, 2000]
    let lastErr = ''
    for (const d of delays) {
      if (d > 0) await new Promise((r) => setTimeout(r, d))
      try {
        await this.proxyFetch(path, 'DELETE')
        this.log(`Xbox oturumu kapatıldı: ${path.split('/').pop()?.slice(0, 8) || ''}`)
        return
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('HTTP 404') || msg.includes('HTTP 410')) return
        lastErr = msg
      }
    }
    globalCloseGate.addStale(path)
    this.log(`Xbox oturumu kapatılamadı (sonra denenecek): ${lastErr.slice(0, 100)}`)
  }

  async connect(serverId: string): Promise<void> {
    setWebKitPlaybackAudioSession()
    this.serverId = serverId
    this.userStopped = false
    this.dropRetryTimestamps = []
    this.noPictureAttempts = 0
    this.consecutiveAudioOnlyCount = 0
    await this.openSession()
  }

  private async openSession(): Promise<void> {
    await this.cleanupConnectionOnly()
    await globalCloseGate.waitForPending()
    for (const stale of globalCloseGate.takeStale()) {
      this.log(`Açık kalmış eski oturum temizleniyor: ${stale.split('/').pop()?.slice(0, 8) || ''}`)
      await this.closeRemoteSession(stale)
    }
    if (this.userStopped) return

    this.localCandidates = []
    this.pendingFrameAcks = []
    this.framesReceived = 0
    this.acksSent = 0
    this.lastFrameAt = 0
    this.lastAckSentAt = 0
    this.ackMaxGapMs = 0
    this.lastRealRtpTimestamp = 0
    this.connectedAt = 0
    this.inputOpenedAt = 0
    this.firstFrameAt = 0
    this.lastDiagLogAt = 0
    this.stallWarned = false
    this.negotiatedCodec = ''
    this.unifiedStream = null
    this.unifiedDelivered = false
    this.videoReceiver = null
    this.videoTrack = null
    this.audioTrack = null
    this.lastPixelHash = 0
    this.frozenVisualTicks = 0
    this.lastRenderedCount = 0
    this.ocrMetrics = { sent: 0, hits: 0, err: 0 }
    this.inputSequence = 0
    this.sessionClockStart = performance.now()
    this.handshakeAcked = false
    this.authSent = false
    this.inputStarted = false

    const use720p = this.prefer720p()
    const isRetry = this.noPictureAttempts > 0 || this.dropRetryTimestamps.length > 0
    this.callbacks.onState(
      isRetry ? 'reconnecting' : 'starting',
      isRetry
        ? 'Xbox Remote Play bağlantısı temiz yenileniyor...'
        : 'Xbox Remote Play oturumu başlatılıyor...'
    )
    this.log(
      `=== Yeni xHome oturumu (Konsol: ${this.serverId}, Profil: ${use720p ? '720p' : '1080p'}/${this.maxVideoBitrateKbps || 'auto'}k, UA=${isSafariOrWebKit() ? 'WebKit/iPad' : 'Chromium'}) ===`,
      true
    )

    try {
      const startRes = await this.proxyFetch<{ sessionId: string; sessionPath: string }>(
        '/v5/sessions/home/play',
        'POST',
        {
          clientSessionId: '',
          titleId: '',
          systemUpdateGroup: '',
          settings: {
            nanoVersion: 'V3;WebrtcTransport.dll',
            enableOptionalDataCollection: false,
            enableTextToSpeech: false,
            highContrast: 0,
            locale: 'en-US',
            useIceConnection: false,
            timezoneOffsetMinutes: -new Date().getTimezoneOffset(),
            sdkType: 'web',
            osName: use720p ? 'android' : 'windows',
          },
          serverId: this.serverId,
          fallbackRegionNames: [],
        }
      )

      this.sessionPath = `/${startRes.data.sessionPath.replace(/^\//, '')}`
      this.log(`Oturum açıldı: ${this.sessionPath}`)
      this.callbacks.onState('waiting_console', 'Konsol hazırlanıyor...')

      let sentMsal = false
      let provisioned = false
      for (let attempt = 0; attempt < 90; attempt++) {
        if (this.userStopped) return
        const stateRes = await this.proxyFetch<{
          state: string
          errorDetails?: { code?: string; message?: string } | string
        }>(`${this.sessionPath}/state`, 'GET')
        const state = stateRes.data?.state
        if (state !== 'Provisioning' || attempt === 0 || attempt % 5 === 0) {
          this.log(`Oturum durumu: ${state}`)
        }

        if (state === 'ReadyToConnect' && !sentMsal) {
          sentMsal = true
          this.callbacks.onState('authenticating', 'Xbox hesap transfer tokeni gönderiliyor...')
          const msalRes = await fetch('/api/xbox/msal')
          const msalJson = (await msalRes.json()) as { token?: string; error?: string }
          if (!msalRes.ok || !msalJson.token) {
            throw new Error(msalJson.error || 'MSAL transfer token alınamadı')
          }
          await this.proxyFetch(`${this.sessionPath}/connect`, 'POST', {
            userToken: msalJson.token,
          })
          this.log('MSAL /connect doğrulaması gönderildi')
        } else if (state === 'Provisioned') {
          provisioned = true
          break
        } else if (state === 'Failed' || state === 'Error') {
          const detail =
            typeof stateRes.data?.errorDetails === 'string'
              ? stateRes.data.errorDetails
              : stateRes.data?.errorDetails?.message || JSON.stringify(stateRes.data?.errorDetails || {})
          if (/0x8007139F|-2147019873|Cloud Streaming Service/i.test(detail)) {
            this.callbacks.onState(
              'error',
              'Xbox uzaktan oynatma hizmeti yanıt vermedi (0x8007139F). Konsolu yeniden başlatın (güç tuşuna 10 sn basılı tutup açın).'
            )
            this.log(`Kalıcı konsol hatası: ${detail}`, true)
            await this.cleanupConnectionOnly()
            return
          }
          throw new Error(detail || 'Xbox oturumu başarısız oldu. Konsolda Uzak Özellikler açık mı?')
        }

        await new Promise((r) => setTimeout(r, 800))
      }

      if (!provisioned) {
        throw new Error('Xbox konsolu hazır olmayı beklerken zaman aşımına uğradı')
      }
      if (this.userStopped) return

      const consoleAddrs = await this.fetchConsoleAddresses()
      await this.negotiateWebRTC(consoleAddrs)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      this.log(`Oturum hatası: ${msg}`, true)
      this.handleRecoverableFailure(msg, false)
    }
  }

  private async fetchConsoleAddresses(): Promise<Array<{ ip: string; port: number }>> {
    const out: Array<{ ip: string; port: number }> = []
    try {
      const res = await this.proxyFetch<{
        serverDetails?: {
          ipAddress?: string
          port?: number
          ipV4Address?: string
          ipV4Port?: number
          ipV6Address?: string
          ipV6Port?: number
        }
      }>(`${this.sessionPath}/configuration`, 'GET')
      const sd = res.data?.serverDetails
      if (sd) {
        const pairs: Array<[string | undefined, number | undefined]> = [
          [sd.ipV4Address, sd.ipV4Port],
          [sd.ipAddress, sd.port],
          [sd.ipV6Address, sd.ipV6Port],
        ]
        const seen = new Set<string>()
        for (const [ip, port] of pairs) {
          if (!ip || ip === '10.0.0.1') continue
          const ports = new Set<number>([9002])
          if (port && port > 0) ports.add(port)
          for (const p of ports) {
            const key = `${ip}:${p}`
            if (!seen.has(key)) {
              seen.add(key)
              out.push({ ip, port: p })
            }
          }
        }
        if (out.length > 0) {
          this.log(`Konsol doğrudan adresleri: ${out.map((a) => `${a.ip}:${a.port}`).join(', ')}`)
        }
      }
    } catch {
      // non-fatal
    }
    return out
  }

  private handleRecoverableFailure(reason: string, isNoFirstFrame: boolean, audioOnlyZeroVideo = false) {
    if (this.userStopped) return

    if (isNoFirstFrame && audioOnlyZeroVideo) {
      this.consecutiveAudioOnlyCount++
      if (this.consecutiveAudioOnlyCount >= 2) {
        const msg =
          'Xbox ses gönderiyor ama görüntü kodlamıyor (0 bayt video — konsol görüntü yayını takılı). Önce Xbox’ta oyunu kapatıp açın (Xbox tuşu › Menü › Çık), düzelmezse Xbox güç tuşuna 10 sn basılı tutarak tam kapatıp açın.'
        this.log(msg, true)
        this.callbacks.onState('error', msg)
        void this.cleanupConnectionOnly()
        return
      }
      this.scheduleReconnect('Xbox 0 bayt görüntü — temiz sıfırlama (1/1)', 5000)
      return
    }

    if (isNoFirstFrame) {
      this.noPictureAttempts++
      if (this.noPictureAttempts >= 2) {
        const msg = `Xbox görüntü göndermedi (${reason}). Konsol ağını kontrol edip tekrar bağlanın.`
        this.log(msg, true)
        this.callbacks.onState('error', msg)
        void this.cleanupConnectionOnly()
        return
      }
      this.scheduleReconnect('İlk kare gelmedi — yeniden deneniyor (1/1)', 5000)
      return
    }

    if (!this.autoReconnect) {
      this.callbacks.onState('disconnected', reason)
      void this.cleanupConnectionOnly()
      return
    }

    const now = Date.now()
    this.dropRetryTimestamps = this.dropRetryTimestamps.filter((t) => now - t < 10 * 60_000)
    if (this.dropRetryTimestamps.length >= 3) {
      const msg = `Xbox bağlantısı sık koptu (${reason}). Tekrar bağlanmak için Bağlan düğmesine dokunun.`
      this.log(msg, true)
      this.callbacks.onState('error', msg)
      void this.cleanupConnectionOnly()
      return
    }

    const delays = [5000, 12000, 20000]
    const delayMs = delays[Math.min(this.dropRetryTimestamps.length, delays.length - 1)]
    this.dropRetryTimestamps.push(now)
    this.scheduleReconnect(reason, delayMs)
  }

  async forceCleanReconnect(reason = 'Oturum temiz sıfırlanıyor') {
    if (this.userStopped || !this.serverId) return
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.noPictureAttempts = 0
    this.consecutiveAudioOnlyCount = 0
    this.log(`Kullanıcı temiz oturum sıfırlama başlattı: ${reason}`, true)
    this.callbacks.onState('reconnecting', `${reason}...`)
    await this.cleanupConnectionOnly()
    await new Promise((r) => setTimeout(r, 3500))
    if (!this.userStopped) {
      await this.openSession()
    }
  }

  private scheduleReconnect(reason: string, delayMs: number) {
    if (this.userStopped || this.reconnectTimer) return
    this.log(
      `Otomatik yeniden bağlanılacak (${Math.round(delayMs / 1000)} sn) — Neden: ${reason}`,
      true
    )
    this.callbacks.onState('reconnecting', `Bağlantı yenileniyor (${reason})...`)
    void (async () => {
      await this.cleanupConnectionOnly()
      if (this.userStopped) return
      this.reconnectTimer = window.setTimeout(() => {
        this.reconnectTimer = null
        if (!this.userStopped) {
          void this.openSession()
        }
      }, delayMs)
    })()
  }

  private async negotiateWebRTC(consoleAddrs: Array<{ ip: string; port: number }>) {
    setWebKitPlaybackAudioSession()
    this.callbacks.onState('negotiating', 'WebRTC video + ses akışı kuruluyor...')
    const pc = new RTCPeerConnection({
      iceServers: [
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
      ],
    })
    this.pc = pc

    // Exact official xHome channel creation order: input -> chat -> control -> message
    this.inputChannel = pc.createDataChannel('input', { protocol: '1.0', ordered: true })
    pc.createDataChannel('chat', { protocol: 'chatV1', ordered: true })
    this.controlChannel = pc.createDataChannel('control', { protocol: 'controlV1', ordered: true })
    this.messageChannel = pc.createDataChannel('message', { protocol: 'messageV1', ordered: true })

    pc.addTransceiver('audio', { direction: 'sendrecv' })
    const videoTransceiver = pc.addTransceiver('video', { direction: 'recvonly' })
    this.videoReceiver = videoTransceiver.receiver

    const codecs = getPreferredVideoCodecs()
    if (codecs.length > 0 && 'setCodecPreferences' in videoTransceiver) {
      try {
        videoTransceiver.setCodecPreferences(codecs)
      } catch {
        // safe fallback
      }
    }

    // Build ONE unified MediaStream containing BOTH audio & video tracks so iPadOS WKWebView runs
    // a single hardware-synchronized MediaPlayerPrivateMediaStreamAVFObjC pipeline (zero A/V fighting!)
    this.unifiedStream = new MediaStream()
    this.unifiedDelivered = false

    pc.ontrack = (event) => {
      const track = event.track
      this.log(`WebRTC izi alındı: ${track.kind} (readyState=${track.readyState}, muted=${track.muted})`)

      if (!this.unifiedStream) this.unifiedStream = new MediaStream()
      if (!this.unifiedStream.getTracks().some((t) => t.id === track.id)) {
        this.unifiedStream.addTrack(track)
      }

      if (track.kind === 'audio') {
        this.audioTrack = track
        track.onunmute = () => {
          this.log('Ses izi aktifleşti (unmuted)')
          this.nudgeVideoPlayback()
        }
        // Provide audio-only MediaStream strictly for optional Mac->iPad LAN relay (NOT a competing <audio>!)
        this.callbacks.onAudioStream(new MediaStream([track]))
      } else if (track.kind === 'video') {
        this.videoReceiver = event.receiver
        this.videoTrack = track
        track.onunmute = () => {
          this.log('Video izi aktifleşti (unmuted) — oynatma tetikleniyor')
          this.nudgeVideoPlayback()
        }
      }

      // Deliver unified A/V stream to <video> as soon as video track is present
      if (this.videoTrack && !this.unifiedDelivered) {
        this.unifiedDelivered = true
        this.callbacks.onVideoStream(this.unifiedStream)
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.localCandidates.push(event.candidate)
      }
    }

    pc.oniceconnectionstatechange = () => {
      this.log(`ICE durumu: ${pc.iceConnectionState}`)
    }

    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return
      const st = pc.connectionState
      this.log(`WebRTC bağlantı durumu: ${st}`, st === 'connected' || st === 'failed' || st === 'closed')
      if (st === 'connected') {
        if (this.disconnectGraceTimer) {
          clearTimeout(this.disconnectGraceTimer)
          this.disconnectGraceTimer = null
        }
        if (this.connectedAt === 0) this.connectedAt = Date.now()
        this.stallWarned = false
        this.callbacks.onState('connected', 'Xbox Remote Play bağlı')
        this.nudgeVideoPlayback()
        this.requestKeyframe()
      } else if (st === 'disconnected') {
        if (!this.userStopped && !this.disconnectGraceTimer) {
          this.log('Geçici Wi-Fi dalgalanması algılandı — 12 sn toparlanma bekleniyor...')
          window.setTimeout(() => {
            if (this.pc === pc && pc.connectionState === 'disconnected' && !this.userStopped) {
              this.requestKeyframe()
            }
          }, 3000)
          window.setTimeout(() => {
            if (this.pc === pc && pc.connectionState === 'disconnected' && !this.userStopped) {
              this.requestKeyframe()
            }
          }, 7000)
          this.disconnectGraceTimer = window.setTimeout(() => {
            this.disconnectGraceTimer = null
            if (this.pc === pc && pc.connectionState !== 'connected' && !this.userStopped) {
              void this.logFullDiagnostics('disconnect-timeout')
              this.handleRecoverableFailure('Wi-Fi/ICE bağlantısı koptu', false)
            }
          }, 12_000)
        }
      } else if (st === 'failed' || st === 'closed') {
        if (!this.userStopped) {
          void this.logFullDiagnostics(`pc-${st}`)
          this.handleRecoverableFailure(`WebRTC ${st}`, false)
        }
      }
    }

    this.controlChannel.onopen = () => {
      this.log('Kanal control: open')
      if (this.handshakeAcked) this.sendControlAuthorization()
    }
    this.controlChannel.onmessage = (ev) => {
      if (typeof ev.data === 'string') {
        this.log(`Kanal control: ${ev.data.slice(0, 220)}`)
      }
    }

    this.inputChannel.onopen = () => {
      this.inputOpenedAt = Date.now()
      this.log('Kanal input: open')
      if (this.handshakeAcked) this.startInputChannel()
    }
    this.inputChannel.onmessage = async (ev) => {
      try {
        if (typeof ev.data === 'string') return
        const buf: ArrayBuffer | null =
          ev.data instanceof ArrayBuffer
            ? ev.data
            : typeof ev.data?.arrayBuffer === 'function'
              ? await ev.data.arrayBuffer()
              : null
        if (!buf || buf.byteLength === 0) return
        const view = new DataView(buf)
        const reportType = view.getUint8(0)
        if (reportType === 128) return
        if (reportType === 16 && buf.byteLength >= 10) {
          const srvH = view.getUint32(2, true)
          const srvW = view.getUint32(6, true)
          this.log(`Kanal input: ServerMetadata (konsol akış boyutu ${srvW}×${srvH})`, true)
        }
      } catch {
        // telemetry only
      }
    }
    this.inputChannel.onclose = () => {
      if (!this.userStopped && this.pc === pc) {
        const ackAgo = this.lastAckSentAt > 0 ? `${Math.round(Date.now() - this.lastAckSentAt)}ms` : 'yok'
        const frameAgo = this.lastFrameAt > 0 ? `${Math.round(Date.now() - this.lastFrameAt)}ms` : 'yok'
        this.log(
          `Kanal input kapandı (sonKare=${frameAgo}, sonAck=${ackAgo}, acks=${this.acksSent}, maxGap=${Math.round(this.ackMaxGapMs)}ms)`,
          true
        )
        void this.logFullDiagnostics('input-closed')
        this.handleRecoverableFailure('Xbox görüntü kanalını kapattı', this.framesReceived === 0)
      }
    }

    this.messageChannel.onopen = () => {
      this.log('Kanal message: open — Handshake gönderiliyor')
      this.messageChannel?.send(
        JSON.stringify({
          type: 'Handshake',
          version: 'messageV1',
          id: safeUUID(),
          cv: '',
        })
      )
    }

    this.messageChannel.onmessage = (ev) => {
      const raw = String(ev.data ?? '')
      try {
        const msg = JSON.parse(raw) as {
          type?: string
          target?: string
          id?: string
          content?: string
        }
        if (msg.type === 'HandshakeAck') {
          this.handshakeAcked = true
          this.log('Kanal message: HandshakeAck — yetkilendirme, Input v8 ve ekran yapılandırması başlıyor', true)
          this.sendControlAuthorization()
          this.startInputChannel()
          this.sendClientMessageConfig()
          return
        }

        if (msg.target?.endsWith('/serverInitiatedDisconnect')) {
          let contentObj: { reason?: string; secondsUntilKick?: number } = {}
          try {
            contentObj = msg.content ? JSON.parse(msg.content) : {}
          } catch {
            // ignore
          }
          const reason = contentObj.reason || 'unknown'
          if (msg.id) {
            this.messageChannel?.send(
              JSON.stringify({
                type: 'TransactionComplete',
                content: '""',
                id: msg.id,
                cv: '',
              })
            )
          }
          if (reason === 'WarningForBeingIdle') {
            this.log(
              `Xbox boşta kalma uyarısı (${contentObj.secondsUntilKick ?? 0} sn) — otomatik dokunuş gönderildi, oturum korunuyor!`,
              true
            )
            this.sendIdlePulseGamepad()
            return
          }
          this.log(`Xbox serverInitiatedDisconnect: reason=${reason}`, true)
          if (!this.userStopped) {
            this.handleRecoverableFailure(`Xbox kapattı (${reason})`, false)
          }
          return
        }

        if (msg.target === '/streaming/systemUi/messages/ShowMessageDialog' && msg.id) {
          this.log(`Xbox sistem diyaloğu onaylandı: ${raw.slice(0, 160)}`)
          this.messageChannel?.send(
            JSON.stringify({
              type: 'TransactionComplete',
              content: JSON.stringify({ Result: 0 }),
              id: msg.id,
              cv: '',
            })
          )
          return
        }

        if (msg.target !== '/streaming/touchcontrols/showlayoutv2') {
          this.log(`Kanal message (${msg.type || '?'} ${msg.target || ''}): ${raw.slice(0, 160)}`)
        }
      } catch {
        // ignore non-json
      }
    }

    const offer = await pc.createOffer({
      offerToReceiveAudio: true,
      offerToReceiveVideo: true,
    })

    const offeredCodecs = offer.sdp ? parseSdpVideoCodecs(offer.sdp) : []
    const mungedSdp = offer.sdp ? patchLocalOfferSdp(offer.sdp, this.maxVideoBitrateKbps) : ''
    let appliedOfferSdp = offer.sdp || ''

    if (mungedSdp) {
      try {
        await pc.setLocalDescription({ type: 'offer', sdp: mungedSdp })
        appliedOfferSdp = mungedSdp
      } catch (err) {
        this.log(
          `SDP munge reddedildi, ham teklife dönülüyor: ${err instanceof Error ? err.message : String(err)}`
        )
        await pc.setLocalDescription(offer)
        appliedOfferSdp = offer.sdp || ''
      }
    } else {
      await pc.setLocalDescription(offer)
    }

    this.log(
      `SDP teklifi gönderiliyor (kodek: ${offeredCodecs.join(', ') || 'yok'}, tavan: ${this.maxVideoBitrateKbps ? `b=AS:${this.maxVideoBitrateKbps}` : 'otomatik'})`
    )

    await this.proxyFetch(`${this.sessionPath}/sdp`, 'POST', {
      messageType: 'offer',
      sdp: appliedOfferSdp,
      requestId: '1',
      configuration: {
        chatConfiguration: {
          bytesPerSample: 2,
          expectedClipDurationMs: 20,
          format: { codec: 'opus', container: 'webm' },
          numChannels: 1,
          sampleFrequencyHz: 24000,
        },
        chat: { minVersion: 1, maxVersion: 1 },
        control: { minVersion: 1, maxVersion: 3 },
        input: { minVersion: 1, maxVersion: 8 },
        message: { minVersion: 1, maxVersion: 1 },
      },
    })

    let sdpAnswer = ''
    for (let i = 0; i < 45; i++) {
      if (this.userStopped) return
      const res = await this.proxyFetch<{ exchangeResponse?: string }>(
        `${this.sessionPath}/sdp`,
        'GET'
      )
      if (res.status !== 204 && res.data?.exchangeResponse) {
        const parsed = JSON.parse(res.data.exchangeResponse) as { sdp?: string }
        if (parsed.sdp) {
          sdpAnswer = parsed.sdp
          break
        }
      }
      await new Promise((r) => setTimeout(r, i < 20 ? 300 : 800))
    }

    if (!sdpAnswer) {
      throw new Error('Xbox konsoldan WebRTC SDP yanıtı alınamadı')
    }

    const answerCodecs = parseSdpVideoCodecs(sdpAnswer)
    this.negotiatedCodec = answerCodecs[0] || ''
    this.log(
      `SDP kodek eşleşmesi — teklif: [${offeredCodecs.join(', ') || 'yok'}] → Xbox yanıtı: [${answerCodecs.join(', ') || 'GÖRÜNTÜ YOK!'}]`,
      true
    )

    await pc.setRemoteDescription({ type: 'answer', sdp: sdpAnswer })

    const gatherStart = Date.now()
    while (pc.iceGatheringState !== 'complete' && Date.now() - gatherStart < 4500) {
      if (this.userStopped) return
      await new Promise((r) => setTimeout(r, 100))
    }

    this.log(
      `${this.localCandidates.length} yerel ICE adayı toplandı (${Date.now() - gatherStart} ms)`
    )

    const serializedCandidates = this.localCandidates.map((c) =>
      JSON.stringify({
        candidate: c.candidate,
        sdpMid: c.sdpMid,
        sdpMLineIndex: c.sdpMLineIndex,
        usernameFragment: c.usernameFragment,
      })
    )

    await this.proxyFetch(`${this.sessionPath}/ice`, 'POST', {
      candidates: serializedCandidates,
    })

    let remoteAdded = 0
    let remoteFailed = 0
    for (let i = 0; i < 45; i++) {
      if (this.userStopped) return
      const res = await this.proxyFetch<{ exchangeResponse?: string }>(
        `${this.sessionPath}/ice`,
        'GET'
      )
      if (res.status !== 204 && res.data?.exchangeResponse) {
        const remoteCands = JSON.parse(res.data.exchangeResponse) as Array<{
          candidate: string
          sdpMid?: string
          sdpMLineIndex?: number
        }>

        const toAdd: Array<{ candidate: string; sdpMid: string; sdpMLineIndex: number }> = []
        const defaultMid = remoteCands[0]?.sdpMid ?? '0'
        const defaultMLine = remoteCands[0]?.sdpMLineIndex ?? 0

        let idx = 100
        for (const addr of consoleAddrs) {
          toAdd.push({
            candidate: `candidate:${idx++} 1 UDP 2130706431 ${addr.ip} ${addr.port} typ host`,
            sdpMid: defaultMid,
            sdpMLineIndex: defaultMLine,
          })
        }

        for (const cand of remoteCands) {
          const clean = cleanIceCandidateLine(cand.candidate)
          if (!clean) continue
          const parts = clean.split(' ')
          if (parts.length > 4 && parts[4].startsWith('2001')) {
            const teredo = decodeTeredo(parts[4])
            if (teredo) {
              toAdd.push({
                candidate: `candidate:10 1 UDP 1 ${teredo.ip} 9002 typ host`,
                sdpMid: cand.sdpMid ?? defaultMid,
                sdpMLineIndex: cand.sdpMLineIndex ?? defaultMLine,
              })
              toAdd.push({
                candidate: `candidate:11 1 UDP 1 ${teredo.ip} ${teredo.port} typ host`,
                sdpMid: cand.sdpMid ?? defaultMid,
                sdpMLineIndex: cand.sdpMLineIndex ?? defaultMLine,
              })
            }
          }
          toAdd.push({
            candidate: clean,
            sdpMid: cand.sdpMid ?? defaultMid,
            sdpMLineIndex: cand.sdpMLineIndex ?? defaultMLine,
          })
        }

        for (const item of toAdd) {
          try {
            await pc.addIceCandidate(item)
            remoteAdded++
          } catch {
            remoteFailed++
          }
        }
        this.log(
          `Uzak ICE: ${remoteCands.length} Xbox + ${consoleAddrs.length} LAN → ${remoteAdded} eklendi${remoteFailed ? `, ${remoteFailed} red` : ''}`,
          true
        )
        break
      }
      await new Promise((r) => setTimeout(r, i < 20 ? 300 : 800))
    }

    fetch('/api/xbox/keepalive/start', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionPath: this.sessionPath }),
    }).catch(() => {})

    this.startStatsAndHealthLoop(pc)
  }

  private startStatsAndHealthLoop(pc: RTCPeerConnection) {
    this.prevVideoBytes = 0
    this.prevAudioBytes = 0
    this.prevStatsAt = performance.now()
    if (this.statsTimer) clearInterval(this.statsTimer)

    let tickNum = 0
    this.statsTimer = window.setInterval(async () => {
      if (this.pc !== pc || this.userStopped) return
      if (pc.connectionState !== 'connected') return
      tickNum++

      try {
        const snap = await this.collectStatsSnapshot(pc)
        const now = performance.now()
        const dtSec = Math.max(0.5, (now - this.prevStatsAt) / 1000)

        const videoKbps =
          this.prevVideoBytes > 0
            ? Math.max(0, Math.round(((snap.vBytes - this.prevVideoBytes) * 8) / dtSec / 1000))
            : 0
        const audioKbps =
          this.prevAudioBytes > 0
            ? Math.max(0, Math.round(((snap.aBytes - this.prevAudioBytes) * 8) / dtSec / 1000))
            : 0
        this.prevVideoBytes = snap.vBytes
        this.prevAudioBytes = snap.aBytes
        this.prevStatsAt = now

        const totalPkts = snap.packetsRec + snap.packetsLost
        const packetLossPct =
          totalPkts > 0 ? Number(((snap.packetsLost / totalPkts) * 100).toFixed(2)) : 0

        const vEl = this.attachedVideo
        const videoWidth = vEl?.videoWidth || 0
        const videoHeight = vEl?.videoHeight || 0
        const vQuality = vEl?.getVideoPlaybackQuality?.()
        const vRendered = vQuality?.totalVideoFrames ?? 0
        const vPaused = vEl ? vEl.paused : false
        const vReady = vEl ? vEl.readyState : -1

        // Visual freeze check every 2nd tick (4s): detect if WebKit <video> compositor froze while framesDecoded climbs!
        if (tickNum % 2 === 0 && vEl && videoWidth >= 64 && !this.audioOnlyMode) {
          const hash = this.sampleVisualHash(vEl)
          const pxChanged = hash !== 0 && hash !== this.lastPixelHash
          this.lastPxChanged = pxChanged
          this.lastPixelHash = hash

          const renderStalled = vRendered > 0 && vRendered === this.lastRenderedCount
          this.lastRenderedCount = vRendered

          if (vPaused && this.firstFrameAt > 0) {
            this.log('WebKit <video> duraklamış (paused=true) — oynatma sürdürülüyor', true)
            vEl.play().catch(() => {})
          } else if (videoKbps >= 1500 && snap.framesDecoded > 120 && (renderStalled || !pxChanged)) {
            this.frozenVisualTicks++
            if (this.frozenVisualTicks >= 2) {
              this.frozenVisualTicks = 0
              this.softUnfreezeVideoElement(
                renderStalled ? `render sabit (${vRendered})` : `piksel 8 sn değişmedi (${videoKbps}k)`
              )
            }
          } else {
            this.frozenVisualTicks = 0
          }
        }

        const baseTime = this.inputOpenedAt || this.connectedAt || Date.now()
        const sinceConnectedMs = Date.now() - baseTime
        const hasVideoPicture =
          videoWidth >= 64 || snap.framesDecoded > 0 || this.framesReceived > 0

        const diagInterval = hasVideoPicture ? 20_000 : 7000
        if (Date.now() - this.lastDiagLogAt >= diagInterval) {
          this.lastDiagLogAt = Date.now()
          this.log(
            `Tanı (${Math.round(sinceConnectedMs / 1000)}sn): ` +
              `vid[pkt=${snap.vPackets}, ${videoKbps}kbps, dec=${snap.framesDecoded}, drop=${snap.framesDropped}, kf=${snap.keyFramesDecoded}, ${videoWidth}x${videoHeight}, ${snap.codecLabel || this.negotiatedCodec || '?'}] ` +
              `vEl[rs=${vReady},p=${vPaused ? 1 : 0},m=${vEl?.muted ? 1 : 0},rnd=${vRendered},pxΔ=${this.lastPxChanged ? 1 : 0}] ` +
              `ses[${audioKbps}kbps, lost=${snap.aLost}, jit=${snap.aJitterMs}ms] ` +
              `ice[${snap.iceRoute}, rtt=${snap.rttMs}ms] ack[${this.acksSent}, gap=${Math.round(this.ackMaxGapMs)}ms] ` +
              `ocr[s=${this.ocrMetrics.sent},h=${this.ocrMetrics.hits},e=${this.ocrMetrics.err}]`,
            !hasVideoPicture
          )
          this.ackMaxGapMs = 0
        }

        // FIRST-FRAME WATCH (25s)
        if (!this.audioOnlyMode && !hasVideoPicture) {
          if (sinceConnectedMs >= 25_000) {
            const audioOnlyZeroVideo = snap.aBytes > 0 && snap.vBytes === 0
            this.log(
              `25 sn içinde ilk kare gelmedi (audioOnlyZeroVideo=${audioOnlyZeroVideo}, vBytes=${snap.vBytes}, vPkts=${snap.vPackets}, aBytes=${snap.aBytes}, vState=${vReady})`,
              true
            )
            this.handleRecoverableFailure(
              audioOnlyZeroVideo
                ? 'ses geliyor, görüntü 0 bayt'
                : `ilk kare gelmedi (vBytes=${snap.vBytes}, dec=${snap.framesDecoded})`,
              true,
              audioOnlyZeroVideo
            )
            return
          } else if (sinceConnectedMs >= 4000 && snap.vBytes > 0 && videoWidth === 0) {
            this.nudgeVideoPlayback()
          }
        }

        // MID-STREAM PICTURE WATCHDOG
        if (!this.audioOnlyMode && this.firstFrameAt > 0 && this.lastFrameAt > 0) {
          const sinceFirstMs = Date.now() - this.firstFrameAt
          const frameGapMs = Date.now() - this.lastFrameAt
          if (frameGapMs >= 4500 && !this.stallWarned) {
            this.stallWarned = true
            this.log(`Görüntü ${Math.round(frameGapMs / 1000)} sn duraksadı — anahtar kare & yumuşak yenileme`, true)
            this.requestKeyframe()
            this.softUnfreezeVideoElement('frame-callback durdu')
          } else if (frameGapMs < 3000 && this.stallWarned) {
            this.stallWarned = false
            this.log('Görüntü akışı yeniden toparlandı')
          }
          if (sinceFirstMs >= 20_000 && frameGapMs >= 13_000) {
            this.log(`Görüntü ${Math.round(frameGapMs / 1000)} sn boyunca dondu — temiz yeniden bağlanılıyor`, true)
            this.handleRecoverableFailure('Görüntü akışı dondu', false)
            return
          }
        }

        this.callbacks.onStats?.({
          rttMs: snap.rttMs,
          videoKbps,
          audioKbps,
          packetLossPct,
          fps: snap.fps,
          acksSent: this.acksSent,
          candidateType: snap.candidateType,
          framesDecoded: snap.framesDecoded,
          videoWidth,
          videoHeight,
          negotiatedCodec: snap.codecLabel || this.negotiatedCodec || undefined,
          videoPackets: snap.vPackets,
          audioPackets: snap.aPackets,
          iceRoute: snap.iceRoute,
          consoleVideoStuck: sinceConnectedMs >= 10_000 && snap.aBytes > 0 && snap.vBytes === 0,
        })
      } catch {
        // ignore transient getStats error
      }
    }, 2000)
  }

  private async collectStatsSnapshot(pc: RTCPeerConnection) {
    const report = await pc.getStats()
    const byId = new Map<string, Record<string, unknown>>()
    report.forEach((stat: Record<string, unknown>) => {
      if (typeof stat.id === 'string') byId.set(stat.id, stat)
    })

    let vBytes = 0
    let vPackets = 0
    let framesDecoded = 0
    let framesDropped = 0
    let keyFramesDecoded = 0
    let pliCount = 0
    let fps = 0
    let aBytes = 0
    let aPackets = 0
    let aLost = 0
    let aJitterMs = 0
    let packetsLost = 0
    let packetsRec = 0
    let rttMs = 0
    let candidateType = 'direct'
    let iceRoute = '?'
    let codecLabel = ''
    let selectedPair: Record<string, unknown> | undefined

    report.forEach((stat: Record<string, unknown>) => {
      const kind = stat.kind ?? stat.mediaType
      if (stat.type === 'inbound-rtp' && kind === 'video') {
        vBytes = Number(stat.bytesReceived || 0)
        vPackets = Number(stat.packetsReceived || 0)
        fps = Math.round(Number(stat.framesPerSecond || 0))
        framesDecoded = Number(stat.framesDecoded || 0)
        framesDropped = Number(stat.framesDropped || 0)
        keyFramesDecoded = Number(stat.keyFramesDecoded || 0)
        pliCount = Number(stat.pliCount || 0)
        packetsLost += Number(stat.packetsLost || 0)
        packetsRec += vPackets
        if (typeof stat.codecId === 'string') {
          const c = byId.get(stat.codecId)
          if (c && typeof c.mimeType === 'string') {
            codecLabel = `${c.mimeType.replace(/^video\//i, '')} ${String(c.sdpFmtpLine || '').match(/profile-level-id=([0-9a-f]{6})/i)?.[1] || ''}`.trim()
          }
        }
      } else if (stat.type === 'inbound-rtp' && kind === 'audio') {
        aBytes = Number(stat.bytesReceived || 0)
        aPackets = Number(stat.packetsReceived || 0)
        aLost = Number(stat.packetsLost || 0)
        aJitterMs = Math.round(Number(stat.jitter || 0) * 1000)
        packetsLost += aLost
        packetsRec += aPackets
      } else if (stat.type === 'transport' && typeof stat.selectedCandidatePairId === 'string') {
        selectedPair = byId.get(stat.selectedCandidatePairId)
      }
    })

    if (!selectedPair) {
      report.forEach((stat: Record<string, unknown>) => {
        if (
          stat.type === 'candidate-pair' &&
          (stat.selected === true || (stat.nominated === true && stat.state === 'succeeded'))
        ) {
          selectedPair = stat
        }
      })
    }

    if (selectedPair) {
      if (typeof selectedPair.currentRoundTripTime === 'number') {
        rttMs = Math.round(selectedPair.currentRoundTripTime * 1000)
      }
      const loc =
        typeof selectedPair.localCandidateId === 'string'
          ? byId.get(selectedPair.localCandidateId)
          : undefined
      const rem =
        typeof selectedPair.remoteCandidateId === 'string'
          ? byId.get(selectedPair.remoteCandidateId)
          : undefined
      const lType = String(loc?.candidateType || '?')
      const rType = String(rem?.candidateType || '?')
      const lProto = String(loc?.protocol || '?')
      candidateType = rType
      iceRoute = `${lType}/${lProto}->${rType}`
    }

    return {
      vBytes,
      vPackets,
      framesDecoded,
      framesDropped,
      keyFramesDecoded,
      pliCount,
      fps,
      aBytes,
      aPackets,
      aLost,
      aJitterMs,
      packetsLost,
      packetsRec,
      rttMs,
      candidateType,
      iceRoute,
      codecLabel,
    }
  }

  private async logFullDiagnostics(tag: string) {
    const pc = this.pc
    if (!pc) return
    try {
      const s = await this.collectStatsSnapshot(pc)
      const vEl = this.attachedVideo
      this.log(
        `[Snapshot:${tag}] vid(pkt=${s.vPackets}, B=${s.vBytes}, dec=${s.framesDecoded}, kf=${s.keyFramesDecoded}, ${vEl?.videoWidth || 0}x${vEl?.videoHeight || 0}) ses(pkt=${s.aPackets}, B=${s.aBytes}, lost=${s.aLost}) ice(${s.iceRoute}, rtt=${s.rttMs}ms)`,
        true
      )
    } catch {
      // ignore
    }
  }

  requestKeyframe() {
    if (this.controlChannel?.readyState === 'open') {
      try {
        this.controlChannel.send(
          JSON.stringify({ message: 'videoKeyframeRequested', ifrRequested: true })
        )
      } catch {
        // ignore
      }
    }
  }

  nudgeVideoPlayback() {
    const vEl = this.attachedVideo
    if (!vEl) return
    vEl.playsInline = true
    vEl.play().catch(() => {
      vEl.muted = true
      vEl.play().catch(() => {})
    })
  }

  private sendControlAuthorization() {
    if (this.authSent || this.controlChannel?.readyState !== 'open') return
    this.authSent = true
    this.controlChannel.send(
      JSON.stringify({
        message: 'authorizationRequest',
        accessKey: '4BDB3609-C1F1-4195-9B37-FEFF45DA8B8E',
      })
    )
    this.controlChannel.send(
      JSON.stringify({
        message: 'gamepadChanged',
        gamepadIndex: 0,
        wasAdded: true,
      })
    )
    this.controlChannel.send(
      JSON.stringify({ message: 'videoKeyframeRequested', ifrRequested: true })
    )

    let startupChecks = 0
    if (this.keyframeTimer) clearInterval(this.keyframeTimer)
    this.keyframeTimer = window.setInterval(() => {
      startupChecks++
      if (this.framesReceived > 0 || startupChecks >= 8) {
        if (this.keyframeTimer) clearInterval(this.keyframeTimer)
        this.keyframeTimer = null
        return
      }
      this.requestKeyframe()
    }, 2500)
  }

  private sendIdlePulseGamepad() {
    if (this.inputChannel?.readyState !== 'open') return
    try {
      this.inputSequence++
      this.inputChannel.send(buildIdlePulseGamepadPacket(this.inputSequence, this.sessionMs(), 4096))
      this.lastInputSentAt = performance.now()
      window.setTimeout(() => {
        if (this.inputChannel?.readyState !== 'open') return
        try {
          this.inputSequence++
          this.inputChannel.send(buildIdlePulseGamepadPacket(this.inputSequence, this.sessionMs(), 0))
          this.lastInputSentAt = performance.now()
        } catch {
          // ignore
        }
      }, 32)
    } catch {
      // ignore
    }
  }

  private startInputChannel() {
    if (this.inputStarted || this.inputChannel?.readyState !== 'open') return
    this.inputStarted = true
    const maxTouch = Math.max(2, navigator.maxTouchPoints || 2)
    this.inputChannel.send(buildClientMetadataPacket(0, this.sessionMs(), maxTouch))
    this.lastInputSentAt = performance.now()
    this.log('Input v8 kanalı başlatıldı (ClientMetadata seq=0 + 16ms Frame Ack)')

    if (this.ackFlushTimer) clearInterval(this.ackFlushTimer)
    let prevTickAt = performance.now()
    this.ackFlushTimer = window.setInterval(() => {
      if (this.inputChannel?.readyState !== 'open') return
      const now = performance.now()
      const gap = now - prevTickAt
      prevTickAt = now
      if (gap > this.ackMaxGapMs) this.ackMaxGapMs = gap
      const relMs = this.sessionMs()

      if (this.pendingFrameAcks.length === 0 && this.videoReceiver?.getSynchronizationSources) {
        try {
          const sources = this.videoReceiver.getSynchronizationSources()
          if (sources.length > 0 && typeof sources[0].rtpTimestamp === 'number') {
            const rtpTs = sources[0].rtpTimestamp >>> 0
            if (rtpTs > 0 && rtpTs !== this.lastRealRtpTimestamp) {
              this.lastRealRtpTimestamp = rtpTs
              this.pendingFrameAcks.push({
                serverDataKey: rtpTs,
                arrivalMs: relMs,
                submittedMs: relMs,
                decodedMs: relMs,
                renderedMs: relMs,
              })
            }
          }
        } catch {
          // ignore
        }
      }

      if (this.pendingFrameAcks.length > 0) {
        const batch = this.pendingFrameAcks.splice(0, MAX_FRAME_ACKS_PER_PACKET)
        this.inputSequence++
        this.acksSent += batch.length
        this.inputChannel.send(buildFrameAckPacket(this.inputSequence, relMs, batch))
        this.lastAckSentAt = Date.now()
        this.lastInputSentAt = now
      } else if (now - this.lastInputSentAt > 12_000) {
        this.inputSequence++
        this.inputChannel.send(buildClientMetadataPacket(this.inputSequence, relMs, maxTouch))
        this.lastInputSentAt = now
      }
    }, 16)

    if (this.gamepadTimer) clearInterval(this.gamepadTimer)
    this.gamepadTimer = window.setInterval(() => {
      if (!this.gamepadForwarding || this.inputChannel?.readyState !== 'open') return
      const pads = navigator.getGamepads?.() || []
      const gp = pads.find((p): p is Gamepad => Boolean(p && p.connected))
      if (!gp) return
      this.inputSequence++
      this.inputChannel.send(buildGamepadPacket(this.inputSequence, this.sessionMs(), gp))
      this.lastInputSentAt = performance.now()
    }, 16)
  }

  private sendClientMessageConfig() {
    if (this.messageChannel?.readyState !== 'open') return
    const sendMsg = (target: string, content: unknown) => {
      this.messageChannel?.send(
        JSON.stringify({
          type: 'Message',
          content: JSON.stringify(content),
          id: safeUUID(),
          target,
          cv: '',
        })
      )
    }

    const use720p = this.prefer720p()
    const width = use720p ? 1280 : 1920
    const height = use720p ? 720 : 1080

    sendMsg('/streaming/systemUi/configuration', { version: [0, 1, 0], systemUis: [] })
    sendMsg('/streaming/properties/clientappinstallidchanged', {
      clientAppInstallId: safeUUID(),
    })
    sendMsg('/streaming/characteristics/orientationchanged', { orientation: 0 })
    sendMsg('/streaming/characteristics/touchinputenabledchanged', { touchInputEnabled: false })
    sendMsg('/streaming/characteristics/clientdevicecapabilities', {})
    sendMsg('/streaming/characteristics/dimensionschanged', {
      horizontal: width,
      vertical: height,
      preferredWidth: width,
      preferredHeight: height,
      safeAreaLeft: 0,
      safeAreaTop: 0,
      safeAreaRight: width,
      safeAreaBottom: height,
      supportsCustomResolution: true,
    })
    this.log(`Xbox ekran yapılandırması bildirildi: ${width}×${height}`)
  }

  private async cleanupConnectionOnly() {
    if (this.disconnectGraceTimer) {
      clearTimeout(this.disconnectGraceTimer)
      this.disconnectGraceTimer = null
    }
    if (this.statsTimer) {
      clearInterval(this.statsTimer)
      this.statsTimer = null
    }
    if (this.keyframeTimer) {
      clearInterval(this.keyframeTimer)
      this.keyframeTimer = null
    }
    if (this.ackFlushTimer) {
      clearInterval(this.ackFlushTimer)
      this.ackFlushTimer = null
    }
    if (this.gamepadTimer) {
      clearInterval(this.gamepadTimer)
      this.gamepadTimer = null
    }
    fetch('/api/xbox/keepalive/stop', { method: 'POST' }).catch(() => {})

    if (this.pc) {
      this.pc.onconnectionstatechange = null
      this.pc.oniceconnectionstatechange = null
      this.pc.ontrack = null
      this.pc.onicecandidate = null
      try {
        if (this.inputChannel) this.inputChannel.onclose = null
        this.pc.close()
      } catch {
        // ignore
      }
      this.pc = null
    }
    this.controlChannel = null
    this.messageChannel = null
    this.inputChannel = null
    this.unifiedStream = null
    this.unifiedDelivered = false

    if (this.sessionPath) {
      const p = this.sessionPath
      this.sessionPath = ''
      await globalCloseGate.enqueue(() => this.closeRemoteSession(p))
    }
    this.flushDebugLog()
  }

  async disconnect(silent = false): Promise<void> {
    this.userStopped = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    this.detachVideoElement()
    await this.cleanupConnectionOnly()
    if (!silent) {
      this.callbacks.onState('idle', 'Bağlantı kapatıldı')
    }
  }
}
