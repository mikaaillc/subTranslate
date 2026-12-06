import React, { useCallback, useEffect, useRef, useState } from 'react'
import QRCode from 'qrcode'
import {
  Check,
  Copy,
  Database,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  Gamepad2,
  HardDrive,
  Headphones,
  Languages,
  Layers,
  Lock,
  LogOut,
  Maximize2,
  Minimize2,
  Monitor,
  Moon,
  Pause,
  Play,
  Plus,
  QrCode,
  Radio,
  RefreshCw,
  Search,
  Settings as SettingsIcon,
  Sliders,
  Sparkles,
  Square,
  Trash2,
  Unlock,
  Upload,
  Volume2,
  VolumeX,
  Wifi,
  Zap,
} from 'lucide-react'
import type {
  AppSettings,
  PackEntry,
  PackStats,
  RegionId,
  RoiBox,
  RoiConfigState,
  ServerInfo,
  SubtitleEvent,
  WsServerMessage,
  XboxAuthStatus,
  XboxConsoleInfo,
} from '@shared/types'
import { RoiOverlayEditor } from '../components/RoiOverlayEditor'
import { clearMediaSession, installMediaSession, LanAudioSender } from '../lib/audioRelay'
import { Gta6DemoSimulator } from '../lib/demoSimulator'
import { FrameCaptureEngine } from '../lib/frameCapture'
import {
  setWebKitPlaybackAudioSession,
  XboxRemotePlayClient,
  type XboxStreamState,
  type XboxStreamStats,
} from '../lib/xboxWebRTC'

const DEFAULT_ROIS: RoiBox[] = [
  { id: 'subtitle', label: 'Altyazı Kutusu', enabled: true, x: 0.05, y: 0.78, w: 0.90, h: 0.18 },
  { id: 'objective', label: 'Görev / Üst Sol', enabled: false, x: 0.02, y: 0.03, w: 0.38, h: 0.12 },
  { id: 'phone', label: 'GTA 6 Telefon', enabled: false, x: 0.72, y: 0.45, w: 0.25, h: 0.48 },
]

type TabId = 'live' | 'xbox' | 'packs' | 'settings'
type VideoSourceMode = 'none' | 'xbox' | 'screen' | 'demo'

function sourceLabel(source: SubtitleEvent['source']): string {
  switch (source) {
    case 'pack':
      return 'GTA 6 Paketi'
    case 'cache':
      return 'Yerel DB'
    case 'gemini':
      return 'Gemini AI'
    case 'groq':
      return 'Groq AI'
    case 'deepl':
      return 'DeepL'
    case 'ollama':
      return 'Yerel AI'
    case 'manual':
      return 'Elle Kayıt'
    default:
      return 'Akıllı Ücretsiz'
  }
}

function copyTextSafe(text: string) {
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => fallbackCopy(text))
  } else {
    fallbackCopy(text)
  }
}

function fallbackCopy(text: string) {
  const ta = document.createElement('textarea')
  ta.value = text
  ta.style.position = 'fixed'
  ta.style.opacity = '0'
  document.body.appendChild(ta)
  ta.select()
  try {
    document.execCommand('copy')
  } catch {
    // ignore
  }
  document.body.removeChild(ta)
}

export const StudioPage: React.FC = () => {
  const [tab, setTab] = useState<TabId>('live')
  const [serverInfo, setServerInfo] = useState<ServerInfo | null>(null)
  const [settings, setSettings] = useState<AppSettings | null>(null)
  const [packStats, setPackStats] = useState<PackStats | null>(null)

  // Video, Audio & OCR state
  const stageRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const audioStreamRef = useRef<MediaStream | null>(null)
  const [sourceMode, setSourceMode] = useState<VideoSourceMode>('none')
  const [translating, setTranslating] = useState(true)
  const [showRoiBoxes, setShowRoiBoxes] = useState(true)
  const [showVideoOverlay, setShowVideoOverlay] = useState(true)
  const [isCinemaMode, setIsCinemaMode] = useState(false)
  const [videoFit, setVideoFit] = useState<'cover' | 'contain'>(() => {
    try {
      return localStorage.getItem('subtranslate_video_fit') === 'contain' ? 'contain' : 'cover'
    } catch {
      return 'cover'
    }
  })
  const [isMuted, setIsMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [hasAudioTrack, setHasAudioTrack] = useState(false)
  const [audioBlocked, setAudioBlocked] = useState(false)
  const [audioOnlyMode, setAudioOnlyMode] = useState(false)
  const [audioBlackout, setAudioBlackout] = useState(false)
  const [relayToIpad, setRelayToIpad] = useState(false)
  const [relayReceivers, setRelayReceivers] = useState(0)
  const [audioLevel, setAudioLevel] = useState(0)
  const [gamepadForwarding, setGamepadForwarding] = useState(false)
  const [rois, setRois] = useState<RoiBox[]>(() => {
    try {
      const saved = localStorage.getItem('subtranslate_rois_v1')
      if (saved) return JSON.parse(saved) as RoiBox[]
    } catch {
      // ignore
    }
    return DEFAULT_ROIS
  })

  // Live subtitles state
  const [currentSub, setCurrentSub] = useState<SubtitleEvent | null>(null)
  const [currentObj, setCurrentObj] = useState<SubtitleEvent | null>(null)
  const [currentPhone, setCurrentPhone] = useState<SubtitleEvent | null>(null)
  const [history, setHistory] = useState<SubtitleEvent[]>([])
  const [lastOcrMs, setLastOcrMs] = useState<number>(0)
  const [ocrHealth, setOcrHealth] = useState<'idle' | 'ok' | 'error'>('idle')
  const [ocrErrorCount, setOcrErrorCount] = useState(0)
  const [engineTestBusy, setEngineTestBusy] = useState(false)
  const [engineTestResult, setEngineTestResult] = useState<{
    ok: boolean
    engine?: string
    model?: string
    ms?: number
    sampleTr?: string
    error?: string
  } | null>(null)
  const [manualInput, setManualInput] = useState('')
  const [editingId, setEditingId] = useState<string | null>(null)
  const [editingTr, setEditingTr] = useState('')

  // Xbox Auth & Remote Play state
  const [xboxAuth, setXboxAuth] = useState<XboxAuthStatus | null>(null)
  const [consoles, setConsoles] = useState<XboxConsoleInfo[]>([])
  const [loadingConsoles, setLoadingConsoles] = useState(false)
  const [xboxState, setXboxState] = useState<XboxStreamState>('idle')
  const [xboxDetail, setXboxDetail] = useState('')
  const [xboxStats, setXboxStats] = useState<XboxStreamStats | null>(null)
  const [xboxLogs, setXboxLogs] = useState<string[]>([])
  const [copiedCode, setCopiedCode] = useState(false)

  // Pack / Local DB Manager state
  const [packQuery, setPackQuery] = useState('')
  const [packSort, setPackSort] = useState<'recent' | 'hits'>('recent')
  const [packEntries, setPackEntries] = useState<PackEntry[]>([])
  const [newEn, setNewEn] = useState('')
  const [newTr, setNewTr] = useState('')
  const [importStatus, setImportStatus] = useState<string>('')

  // QR Dialog state
  const qrDialogRef = useRef<HTMLDialogElement>(null)
  const [studioQr, setStudioQr] = useState('')
  const [audioQr, setAudioQr] = useState('')
  const [companionQr, setCompanionQr] = useState('')
  const [overlayQr, setOverlayQr] = useState('')

  // Engine refs
  const captureRef = useRef<FrameCaptureEngine | null>(null)
  const demoRef = useRef<Gta6DemoSimulator | null>(null)
  const xboxClientRef = useRef<XboxRemotePlayClient | null>(null)
  const audioSenderRef = useRef<LanAudioSender | null>(null)
  const mediaStreamRef = useRef<MediaStream | null>(null)
  const ocrBusyRef = useRef(false)
  const ocrBusySinceRef = useRef(0)
  const ocrAbortRef = useRef<AbortController | null>(null)
  const secBusyRef = useRef(false)
  const secBusySinceRef = useRef(0)
  const secAbortRef = useRef<AbortController | null>(null)
  const ocrConsecutiveErrRef = useRef(0)
  const roiSyncTimerRef = useRef<number | null>(null)

  const persistRoiState = useCallback((nextRois: RoiBox[], nextHidden: boolean) => {
    localStorage.setItem('subtranslate_rois_v1', JSON.stringify(nextRois))
    localStorage.setItem('subtranslate_rois_hidden_v1', nextHidden ? '1' : '0')
    if (roiSyncTimerRef.current) clearTimeout(roiSyncTimerRef.current)
    roiSyncTimerRef.current = window.setTimeout(() => {
      fetch('/api/rois', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rois: nextRois, hidden: nextHidden }),
      }).catch(() => { })
    }, 250)
  }, [])

  const updateRois = useCallback(
    (updater: RoiBox[] | ((prev: RoiBox[]) => RoiBox[])) => {
      setRois((prev) => {
        const next = typeof updater === 'function' ? updater(prev) : updater
        persistRoiState(next, !showRoiBoxes)
        // Clear overlays for boxes that were turned off and re-scan newly enabled/moved boxes immediately
        const objBox = next.find((b) => b.id === 'objective')
        const phoneBox = next.find((b) => b.id === 'phone')
        if (objBox && !objBox.enabled) setCurrentObj(null)
        if (phoneBox && !phoneBox.enabled) setCurrentPhone(null)
        captureRef.current?.reset()
        return next
      })
    },
    [persistRoiState, showRoiBoxes]
  )

  const toggleRoiVisibility = useCallback(
    (visible: boolean) => {
      setShowRoiBoxes(visible)
      persistRoiState(rois, !visible)
    },
    [persistRoiState, rois]
  )

  // Initial data load
  const fetchInitial = useCallback(async () => {
    const [infoRes, setRes, statsRes, authRes, roiRes] = await Promise.all([
      fetch('/api/info'),
      fetch('/api/settings'),
      fetch('/api/packs/stats'),
      fetch('/api/xbox/status'),
      fetch('/api/rois'),
    ])
    if (infoRes.ok) setServerInfo((await infoRes.json()) as ServerInfo)
    if (setRes.ok) setSettings((await setRes.json()) as AppSettings)
    if (statsRes.ok) setPackStats((await statsRes.json()) as PackStats)
    if (authRes.ok) setXboxAuth((await authRes.json()) as XboxAuthStatus)
    if (roiRes.ok) {
      const data = (await roiRes.json()) as { state?: RoiConfigState | null }
      if (data.state?.rois?.length) {
        setRois(data.state.rois)
        setShowRoiBoxes(!data.state.hidden)
      } else {
        const localHidden = localStorage.getItem('subtranslate_rois_hidden_v1')
        if (localHidden === '1') setShowRoiBoxes(false)
      }
    }
  }, [])

  useEffect(() => {
    fetchInitial().catch(console.error)
  }, [fetchInitial])

  const applySubtitleEvent = useCallback((ev: SubtitleEvent) => {
    if (ev.region === 'subtitle') setCurrentSub(ev)
    if (ev.region === 'objective') setCurrentObj(ev)
    if (ev.region === 'phone') setCurrentPhone(ev)
    setHistory((prev) => {
      if (prev.some((x) => x.id === ev.id)) return prev
      if (
        prev[0] &&
        prev[0].region === ev.region &&
        prev[0].english === ev.english &&
        prev[0].turkish === ev.turkish
      ) {
        return prev
      }
      return [ev, ...prev].slice(0, 80)
    })
  }, [])

  // WebSocket live feed (used on Mac / Companion; gracefully silent in standalone iPad mode)
  useEffect(() => {
    let ws: WebSocket | null = null
    let timer: number | null = null
    let closed = false
    let failedCount = 0

    const connect = () => {
      if (closed || failedCount >= 3) return
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      ws = new WebSocket(`${proto}//${window.location.host}/ws`)
      ws.onopen = () => {
        failedCount = 0
      }
      ws.onerror = () => {
        failedCount++
      }
      ws.onclose = () => {
        if (!closed && failedCount < 3) {
          timer = window.setTimeout(connect, 2000)
        }
      }
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage
          if (msg.type === 'history') {
            setHistory(msg.payload.slice().reverse())
            const lastS = [...msg.payload].reverse().find((x) => x.region === 'subtitle')
            const lastO = [...msg.payload].reverse().find((x) => x.region === 'objective')
            const lastP = [...msg.payload].reverse().find((x) => x.region === 'phone')
            if (lastS) setCurrentSub(lastS)
            if (lastO) setCurrentObj(lastO)
            if (lastP) setCurrentPhone(lastP)
          } else if (msg.type === 'subtitle') {
            applySubtitleEvent(msg.payload)
          } else if (msg.type === 'clear') {
            if (msg.payload.region === 'subtitle') setCurrentSub(null)
            if (msg.payload.region === 'objective') setCurrentObj(null)
            if (msg.payload.region === 'phone') setCurrentPhone(null)
          } else if (msg.type === 'stats') {
            setPackStats((prev) => (prev ? { ...prev, sessionHits: msg.payload } : prev))
          } else if (msg.type === 'audio_relay') {
            setRelayReceivers(msg.payload.receivers)
          }
        } catch {
          // ignore
        }
      }
    }

    connect()
    return () => {
      closed = true
      if (timer) clearTimeout(timer)
      ws?.close()
    }
  }, [applySubtitleEvent])

  // Poll Xbox auth while device code is pending
  useEffect(() => {
    if (!xboxAuth?.pendingAuth) return
    const id = window.setInterval(async () => {
      const res = await fetch('/api/xbox/status')
      if (res.ok) {
        const st = (await res.json()) as XboxAuthStatus
        setXboxAuth(st)
        if (!st.pendingAuth && st.hasXHomeToken) {
          loadConsoles()
        }
      }
    }, 2500)
    return () => clearInterval(id)
  }, [xboxAuth?.pendingAuth])

  // Load local DB entries when on Packs/DB tab or query/sort changes
  const searchPacks = useCallback(async (q: string, sort: 'recent' | 'hits' = packSort) => {
    const res = await fetch(
      `/api/packs/entries?q=${encodeURIComponent(q)}&limit=80&sort=${sort}`
    )
    if (res.ok) {
      const data = (await res.json()) as { entries: PackEntry[] }
      setPackEntries(data.entries)
    }
  }, [packSort])

  useEffect(() => {
    if (tab === 'packs') {
      searchPacks(packQuery, packSort).catch(console.error)
      fetch('/api/packs/stats')
        .then((r) => (r.ok ? r.json() : null))
        .then((s) => s && setPackStats(s as PackStats))
        .catch(() => { })
    }
  }, [tab, packQuery, packSort, searchPacks])

  // Light-dismiss fallback for <dialog closedby="any"> on browsers without closedBy (e.g. Safari)
  useEffect(() => {
    const dialog = qrDialogRef.current
    if (!dialog || 'closedBy' in HTMLDialogElement.prototype) return
    let pressedOutside = false
    const outside = (e: PointerEvent) => {
      const r = dialog.getBoundingClientRect()
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom
    }
    const onDown = (e: PointerEvent) => {
      pressedOutside = outside(e)
    }
    const onUp = (e: PointerEvent) => {
      if (pressedOutside && outside(e)) dialog.close()
    }
    dialog.addEventListener('pointerdown', onDown)
    dialog.addEventListener('pointerup', onUp)
    return () => {
      dialog.removeEventListener('pointerdown', onDown)
      dialog.removeEventListener('pointerup', onUp)
    }
  }, [])

  const openQrDialog = async () => {
    if (serverInfo) {
      const [sQr, aQr, cQr, oQr] = await Promise.all([
        QRCode.toDataURL(serverInfo.studioUrl, { width: 160, margin: 1 }),
        QRCode.toDataURL(serverInfo.audioUrl, { width: 160, margin: 1 }),
        QRCode.toDataURL(serverInfo.companionUrl, { width: 160, margin: 1 }),
        QRCode.toDataURL(serverInfo.overlayUrl, { width: 160, margin: 1 }),
      ])
      setStudioQr(sQr)
      setAudioQr(aQr)
      setCompanionQr(cQr)
      setOverlayQr(oQr)
    }
    qrDialogRef.current?.showModal()
  }

  // Sync mute & volume directly to the single unified <video> element (zero competing <audio> in iPadOS WKWebView!)
  useEffect(() => {
    const vEl = videoRef.current
    if (!vEl) return
    if (sourceMode === 'xbox') {
      vEl.muted = isMuted
      vEl.volume = volume
    } else {
      vEl.muted = true
    }
  }, [isMuted, volume, sourceMode])

  // Unlock iPad/Safari audio playback inside a user tap/click gesture
  const unlockAudio = useCallback(() => {
    setWebKitPlaybackAudioSession()
    try {
      const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
      if (AudioCtx) {
        const ctx = new AudioCtx()
        if (ctx.state === 'suspended') ctx.resume().catch(() => { })
        setTimeout(() => ctx.close().catch(() => { }), 300)
      }
    } catch {
      // ignore
    }
    const vEl = videoRef.current
    setIsMuted(false)
    if (vEl && vEl.srcObject) {
      vEl.muted = false
      vEl.volume = volume
      vEl
        .play()
        .then(() => setAudioBlocked(false))
        .catch(() => {
          vEl.muted = true
          vEl.play().catch(() => { })
          setAudioBlocked(true)
        })
    } else {
      setAudioBlocked(false)
    }
  }, [volume])

  const startAudioRelay = useCallback((stream: MediaStream) => {
    audioSenderRef.current?.stop()
    const sender = new LanAudioSender()
    sender.start(stream, (lv) => setAudioLevel(lv))
    audioSenderRef.current = sender
  }, [])

  const toggleRelayToIpad = useCallback(() => {
    setRelayToIpad((prev) => {
      const next = !prev
      if (next && audioStreamRef.current) {
        startAudioRelay(audioStreamRef.current)
      } else {
        audioSenderRef.current?.stop()
        audioSenderRef.current = null
        setAudioLevel(0)
      }
      return next
    })
  }, [startAudioRelay])

  const enterAudioOnlyMode = useCallback(() => {
    unlockAudio()
    setAudioOnlyMode(true)
    setAudioBlackout(false)
    xboxClientRef.current?.setAudioOnlyMode(true)
    installMediaSession('Xbox Remote Play · Sadece Ses', {
      onPlay: () => unlockAudio(),
      onPause: () => setIsMuted(true),
    })
  }, [unlockAudio])

  const exitAudioOnlyMode = useCallback(() => {
    setAudioOnlyMode(false)
    setAudioBlackout(false)
    xboxClientRef.current?.setAudioOnlyMode(false)
    clearMediaSession()
  }, [])

  const attachAudioStream = useCallback(
    (stream: MediaStream) => {
      audioStreamRef.current = stream
      setHasAudioTrack(true)
      // Playback uses the single unified <video> element (below) — this audio-only stream feeds optional LAN relay
      if (relayToIpad) {
        startAudioRelay(stream)
      }
    },
    [relayToIpad, startAudioRelay]
  )

  // Stop any active stream cleanly
  const stopVideoSource = useCallback(async () => {
    if (demoRef.current) {
      demoRef.current.stop()
      demoRef.current = null
    }
    if (xboxClientRef.current) {
      await xboxClientRef.current.disconnect()
      xboxClientRef.current = null
    }
    if (audioSenderRef.current) {
      audioSenderRef.current.stop()
      audioSenderRef.current = null
    }
    if (mediaStreamRef.current) {
      mediaStreamRef.current.getTracks().forEach((t) => t.stop())
      mediaStreamRef.current = null
    }
    if (audioStreamRef.current) {
      audioStreamRef.current.getTracks().forEach((t) => t.stop())
      audioStreamRef.current = null
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null
    }
    clearMediaSession()
    captureRef.current?.reset()
    setHasAudioTrack(false)
    setAudioBlocked(false)
    setAudioOnlyMode(false)
    setAudioBlackout(false)
    setAudioLevel(0)
    setXboxStats(null)
    setIsCinemaMode(false)
    if (document.fullscreenElement) {
      document.exitFullscreen?.().catch(() => { })
    }
    setSourceMode('none')
  }, [])

  const attachStream = (stream: MediaStream, mode: VideoSourceMode) => {
    mediaStreamRef.current = stream
    setSourceMode(mode)
    const v = videoRef.current
    if (v) {
      v.playsInline = true
      v.setAttribute('webkit-playsinline', 'true')
      v.autoplay = true
      v.muted = mode === 'xbox' ? isMuted : true
      v.volume = volume
      v.srcObject = stream
      const tryPlay = () => {
        v.play()
          .then(() => {
            if (mode === 'xbox' && !v.muted) setAudioBlocked(false)
          })
          .catch(() => {
            if (mode === 'xbox') {
              v.muted = true
              v.play().catch(() => { })
              setAudioBlocked(true)
            }
          })
      }
      v.onloadedmetadata = tryPlay
      v.oncanplay = tryPlay
      const vTrack = stream.getVideoTracks()[0]
      if (vTrack) {
        vTrack.addEventListener('unmute', tryPlay)
      }
      tryPlay()
    }
    captureRef.current?.reset()
  }

  const refreshXboxVideo = useCallback(() => {
    unlockAudio()
    const client = xboxClientRef.current
    if (!client) return
    if (xboxStats && xboxStats.videoKbps === 0 && xboxStats.videoWidth === 0) {
      void client.forceCleanReconnect('0 kbps video — oturum sıfırlanıp yeniden açılıyor')
    } else {
      client.softUnfreezeVideoElement('kullanıcı yenile')
    }
  }, [unlockAudio, xboxStats])

  const startDemoMode = async () => {
    await stopVideoSource()
    const sim = new Gta6DemoSimulator()
    demoRef.current = sim
    const stream = sim.start()
    attachStream(stream, 'demo')
    setTranslating(true)
  }

  const startScreenCapture = async () => {
    await stopVideoSource()
    try {
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 30 },
        audio: false,
      })
      stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        stopVideoSource()
      })
      attachStream(stream, 'screen')
      setTranslating(true)
    } catch {
      // User cancelled picker
    }
  }

  // Xbox Auth & Consoles
  const startXboxLogin = async () => {
    const res = await fetch('/api/xbox/auth/start', { method: 'POST' })
    if (res.ok) {
      setXboxAuth((await res.json()) as XboxAuthStatus)
    }
  }

  const logoutXbox = async () => {
    await stopVideoSource()
    const res = await fetch('/api/xbox/auth/logout', { method: 'POST' })
    if (res.ok) {
      setXboxAuth((await res.json()) as XboxAuthStatus)
      setConsoles([])
    }
  }

  const enterFullscreen = useCallback(async () => {
    setIsCinemaMode(true)
    const el = stageRef.current as (HTMLDivElement & {
      webkitRequestFullscreen?: () => Promise<void> | void
    }) | null
    if (!el) return
    try {
      if (typeof el.requestFullscreen === 'function') {
        await el.requestFullscreen()
      } else if (typeof el.webkitRequestFullscreen === 'function') {
        await el.webkitRequestFullscreen()
      }
    } catch {
      // iPadOS WKWebView/Safari falls back cleanly to CSS .cinema-mode (100dvw x 100dvh)
    }
  }, [])

  const exitFullscreen = useCallback(async () => {
    setIsCinemaMode(false)
    const doc = document as Document & {
      webkitFullscreenElement?: Element | null
      webkitExitFullscreen?: () => Promise<void> | void
    }
    try {
      if (doc.fullscreenElement && typeof doc.exitFullscreen === 'function') {
        await doc.exitFullscreen()
      } else if (doc.webkitFullscreenElement && typeof doc.webkitExitFullscreen === 'function') {
        await doc.webkitExitFullscreen()
      }
    } catch {
      // ignore
    }
  }, [])

  const toggleVideoFit = useCallback(() => {
    setVideoFit((prev) => {
      const next = prev === 'cover' ? 'contain' : 'cover'
      try {
        localStorage.setItem('subtranslate_video_fit', next)
      } catch {
        // ignore
      }
      return next
    })
  }, [])

  // Keep isCinemaMode in sync with browser OS fullscreen (e.g. ESC key) & prevent page scrollbars
  useEffect(() => {
    const doc = document as Document & { webkitFullscreenElement?: Element | null }
    const onFsChange = () => {
      const active = Boolean(doc.fullscreenElement || doc.webkitFullscreenElement)
      setIsCinemaMode(active)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && isCinemaMode && !(doc.fullscreenElement || doc.webkitFullscreenElement)) {
        setIsCinemaMode(false)
      }
    }
    document.addEventListener('fullscreenchange', onFsChange)
    document.addEventListener('webkitfullscreenchange', onFsChange)
    window.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('fullscreenchange', onFsChange)
      document.removeEventListener('webkitfullscreenchange', onFsChange)
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [isCinemaMode])

  useEffect(() => {
    if (!isCinemaMode) return
    const prev = document.documentElement.style.overflow
    document.documentElement.style.overflow = 'hidden'
    return () => {
      document.documentElement.style.overflow = prev
    }
  }, [isCinemaMode])

  const loadConsoles = async () => {
    setLoadingConsoles(true)
    try {
      const res = await fetch('/api/xbox/consoles')
      const data = (await res.json()) as { consoles?: XboxConsoleInfo[]; error?: string }
      if (!res.ok) throw new Error(data.error || 'Konsollar yüklenemedi')
      setConsoles(data.consoles || [])
      // Refresh auth status so xHome region & region list stay synced on both iPad and Mac
      const stRes = await fetch('/api/xbox/status')
      if (stRes.ok) setXboxAuth((await stRes.json()) as XboxAuthStatus)
    } catch (err) {
      setXboxDetail(err instanceof Error ? err.message : String(err))
    } finally {
      setLoadingConsoles(false)
    }
  }

  const changeXboxRegion = async (baseUri: string) => {
    try {
      const res = await fetch('/api/xbox/region', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUri }),
      })
      if (res.ok) {
        setXboxAuth((await res.json()) as XboxAuthStatus)
        if (consoles.length > 0) void loadConsoles()
      }
    } catch (err) {
      setXboxDetail(err instanceof Error ? err.message : String(err))
    }
  }

  const connectToConsole = async (consoleInfo: XboxConsoleInfo) => {
    // Unlock audio immediately inside the user click gesture (critical for iPadOS/macOS Safari)
    unlockAudio()
    await stopVideoSource()
    setXboxLogs([])
    setSourceMode('xbox')
    const client = new XboxRemotePlayClient({
      onState: (st, detail) => {
        setXboxState(st)
        if (detail) setXboxDetail(detail)
      },
      onVideoStream: (stream) => {
        attachStream(stream, 'xbox')
        client.attachVideoElement(videoRef.current)
        setTranslating(true)
      },
      onAudioStream: (stream) => {
        attachAudioStream(stream)
      },
      onStats: (st) => {
        setXboxStats(st)
      },
      onLog: (msg) => {
        setXboxLogs((prev) => [`[${new Date().toLocaleTimeString()}] ${msg}`, ...prev].slice(0, 60))
      },
    })
    client.setGamepadForwarding(gamepadForwarding)
    client.setMaxVideoBitrate(settings?.videoBitrateKbps ?? 4000)
    xboxClientRef.current = client
    await client.connect(consoleInfo.serverId)
  }

  // Keep screen awake while Xbox Remote Play is active so Safari/iPad does not throttle/sleep
  useEffect(() => {
    if (sourceMode !== 'xbox') return
    let lock: WakeLockSentinel | null = null
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> }
    }
    nav.wakeLock?.request('screen').then((s) => {
      lock = s
    }).catch(() => { })
    return () => {
      lock?.release().catch(() => { })
    }
  }, [sourceMode])

  const toggleGamepadForwarding = () => {
    const next = !gamepadForwarding
    setGamepadForwarding(next)
    xboxClientRef.current?.setGamepadForwarding(next)
  }

  // Decoupled Dual-Lane Real-Time OCR Engine (v3.2 — Zero-Blocking Subtitle VIP Lane!):
  // - Synchronous GPU->CPU drawImage() + JPEG encode (<1.5ms) executes on JS main thread with zero overlap.
  // - Async `/api/ocr/frame` HTTP fetches use SEPARATE locks (`ocrBusyRef` for `subtitle`, `secBusyRef` for
  //   `phone`/`objective`) so a 600–1200ms Groq translation on `phone` NEVER pauses or drops live dialogue!
  // - Waits 1.2s after first Xbox video frame so VideoToolbox stabilizes cleanly.
  // - Skips drawImage() completely if no new video frame arrived since the previous scan.
  useEffect(() => {
    if (sourceMode === 'none' || !translating) {
      ocrAbortRef.current?.abort()
      ocrAbortRef.current = null
      ocrBusyRef.current = false
      ocrBusySinceRef.current = 0
      secAbortRef.current?.abort()
      secAbortRef.current = null
      secBusyRef.current = false
      secBusySinceRef.current = 0
      setOcrHealth('idle')
      return
    }
    if (!captureRef.current) captureRef.current = new FrameCaptureEngine()

    ocrAbortRef.current?.abort()
    ocrAbortRef.current = null
    ocrBusyRef.current = false
    ocrBusySinceRef.current = 0
    secAbortRef.current?.abort()
    secAbortRef.current = null
    secBusyRef.current = false
    secBusySinceRef.current = 0

    let cancelled = false
    let lastSubFrameCount = -1
    let lastSecFrameCount = -1

    const scanRoi = async (
      roi: RoiBox,
      isPrimary: boolean,
      abortSlot: React.MutableRefObject<AbortController | null>
    ): Promise<boolean> => {
      const video = videoRef.current
      const engine = captureRef.current
      if (!video || !engine || video.readyState < 2 || video.videoWidth < 64) return false

      const cap = engine.captureRegionIfChanged(video, roi)
      if (!cap.changed || !cap.imageBase64) return false

      const ac = new AbortController()
      abortSlot.current = ac
      const fetchTimer = window.setTimeout(() => ac.abort(), 7500)

      try {
        const res = await fetch('/api/ocr/frame', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            region: roi.id as RegionId,
            imageBase64: cap.imageBase64,
          }),
          signal: ac.signal,
        })
        if (res.ok) {
          if (isPrimary) {
            ocrConsecutiveErrRef.current = 0
            setOcrHealth('ok')
            setOcrErrorCount(0)
          }
          const data = (await res.json()) as {
            ocrMs?: number
            cleared?: boolean
            event?: SubtitleEvent
          }
          if (isPrimary && typeof data.ocrMs === 'number') setLastOcrMs(data.ocrMs)
          if (data.cleared) {
            if (roi.id === 'subtitle') setCurrentSub(null)
            if (roi.id === 'objective') setCurrentObj(null)
            if (roi.id === 'phone') setCurrentPhone(null)
          }
          const emitted = Boolean(data.event)
          xboxClientRef.current?.recordOcrMetrics(1, emitted ? 1 : 0, 0)
          if (data.event) {
            applySubtitleEvent(data.event)
            return true
          }
        } else {
          xboxClientRef.current?.recordOcrMetrics(1, 0, 1)
          if (isPrimary) {
            ocrConsecutiveErrRef.current++
            setOcrErrorCount(ocrConsecutiveErrRef.current)
            if (ocrConsecutiveErrRef.current >= 3) setOcrHealth('error')
          }
        }
        return false
      } catch {
        xboxClientRef.current?.recordOcrMetrics(1, 0, 1)
        throw new Error('ocr-fetch-failed')
      } finally {
        clearTimeout(fetchTimer)
        if (abortSlot.current === ac) abortSlot.current = null
      }
    }

    const tickSubtitle = async () => {
      if (cancelled) return
      const subRoi = rois.find((r) => r.id === 'subtitle' && r.enabled)
      if (!subRoi) return

      if (ocrBusyRef.current) {
        if (performance.now() - ocrBusySinceRef.current > 8500) {
          ocrAbortRef.current?.abort()
          ocrAbortRef.current = null
          ocrBusyRef.current = false
          ocrBusySinceRef.current = 0
        } else {
          return
        }
      }

      // Give iPadOS VideoToolbox 1.2s warmup after first Xbox frame before starting Canvas readbacks
      if (sourceMode === 'xbox' && xboxClientRef.current) {
        const firstAt = xboxClientRef.current.getFirstFrameTimestamp()
        if (firstAt === 0 || Date.now() - firstAt < 1200) return
        const fc = xboxClientRef.current.getVideoFrameCount()
        if (fc === lastSubFrameCount) return
        lastSubFrameCount = fc
      }

      ocrBusyRef.current = true
      ocrBusySinceRef.current = performance.now()
      let emitted = false
      try {
        emitted = await scanRoi(subRoi, true, ocrAbortRef)
      } catch {
        ocrConsecutiveErrRef.current++
        setOcrErrorCount(ocrConsecutiveErrRef.current)
        if (ocrConsecutiveErrRef.current >= 2) {
          setOcrHealth('error')
          captureRef.current?.reset()
        }
      } finally {
        ocrBusyRef.current = false
        ocrBusySinceRef.current = 0
      }

      // Fast 50ms follow-up right after an emitted subtitle so rapid back-to-back dialogue never slips through
      if (emitted && !cancelled) {
        window.setTimeout(() => void tickSubtitle(), 50)
      }
    }

    const tickSecondary = async () => {
      if (cancelled) return
      const secondaryRois = rois.filter((r) => r.id !== 'subtitle' && r.enabled)
      if (secondaryRois.length === 0) return

      if (secBusyRef.current) {
        if (performance.now() - secBusySinceRef.current > 8500) {
          secAbortRef.current?.abort()
          secAbortRef.current = null
          secBusyRef.current = false
          secBusySinceRef.current = 0
        } else {
          return
        }
      }

      if (sourceMode === 'xbox' && xboxClientRef.current) {
        const firstAt = xboxClientRef.current.getFirstFrameTimestamp()
        if (firstAt === 0 || Date.now() - firstAt < 1200) return
        const fc = xboxClientRef.current.getVideoFrameCount()
        if (fc === lastSecFrameCount) return
        lastSecFrameCount = fc
      }

      secBusyRef.current = true
      secBusySinceRef.current = performance.now()
      try {
        for (const roi of secondaryRois) {
          if (cancelled) break
          try {
            await scanRoi(roi, false, secAbortRef)
          } catch {
            // ignore transient secondary error so subtitle lane stays unaffected
          }
        }
      } finally {
        secBusyRef.current = false
        secBusySinceRef.current = 0
      }
    }

    const subIntervalMs = Math.max(150, Math.min(220, settings?.ocrIntervalMs ?? 170))
    const subTimerId = window.setInterval(tickSubtitle, subIntervalMs)
    const secTimerId = window.setInterval(tickSecondary, 750)
    return () => {
      cancelled = true
      clearInterval(subTimerId)
      clearInterval(secTimerId)
      ocrAbortRef.current?.abort()
      ocrAbortRef.current = null
      ocrBusyRef.current = false
      ocrBusySinceRef.current = 0
      secAbortRef.current?.abort()
      secAbortRef.current = null
      secBusyRef.current = false
      secBusySinceRef.current = 0
    }
  }, [sourceMode, translating, rois, settings?.ocrIntervalMs, applySubtitleEvent])

  // Settings updater
  const patchSettings = async (patch: Partial<AppSettings>) => {
    if (!settings) return
    const next = { ...settings, ...patch }
    setSettings(next)
    setEngineTestResult(null)
    const res = await fetch('/api/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    })
    if (res.ok) setSettings((await res.json()) as AppSettings)
  }

  const testTranslationEngine = async () => {
    if (!settings) return
    setEngineTestBusy(true)
    setEngineTestResult(null)
    try {
      const res = await fetch('/api/settings/test-engine', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(settings),
      })
      const data = await res.json()
      setEngineTestResult(data)
    } catch (err) {
      setEngineTestResult({ ok: false, error: err instanceof Error ? err.message : String(err) })
    } finally {
      setEngineTestBusy(false)
    }
  }

  // Manual text test
  const handleManualTranslate = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!manualInput.trim()) return
    const res = await fetch('/api/translate/text', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ region: 'subtitle', text: manualInput.trim() }),
    })
    if (res.ok) {
      const ev = (await res.json()) as SubtitleEvent
      if (ev?.id) applySubtitleEvent(ev)
    }
    setManualInput('')
    const stRes = await fetch('/api/packs/stats')
    if (stRes.ok) setPackStats((await stRes.json()) as PackStats)
  }

  // Save edited translation to pack
  const saveCorrectedLine = async (english: string, turkish: string) => {
    const res = await fetch('/api/packs/entry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ en: english, tr: turkish }),
    })
    if (res.ok) {
      const data = (await res.json()) as { stats: PackStats }
      setPackStats(data.stats)
      setHistory((prev) =>
        prev.map((h) => (h.english === english ? { ...h, turkish, source: 'manual' } : h))
      )
      if (currentSub?.english === english) {
        setCurrentSub({ ...currentSub, turkish, source: 'manual' })
      }
      setEditingId(null)
    }
  }

  // Pack file upload (.json, .json.gz, .csv, .tsv)
  const handlePackImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (!file) return
    setImportStatus('Paket işleniyor...')
    try {
      const buf = await file.arrayBuffer()
      const bytes = new Uint8Array(buf)
      let bin = ''
      for (let i = 0; i < bytes.length; i += 0x8000) {
        bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
      }
      const contentBase64 = btoa(bin)
      const res = await fetch('/api/packs/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filename: file.name, contentBase64 }),
      })
      const data = (await res.json()) as {
        ok?: boolean
        name?: string
        importedCount?: number
        stats?: PackStats
        error?: string
      }
      if (!res.ok) throw new Error(data.error || 'İçe aktarma başarısız')
      if (data.stats) setPackStats(data.stats)
      setImportStatus(`✅ "${data.name}" eklendi (${data.importedCount?.toLocaleString('tr-TR')} satır)`)
      searchPacks(packQuery)
    } catch (err) {
      setImportStatus(`❌ ${err instanceof Error ? err.message : String(err)}`)
    }
    e.target.value = ''
  }

  const handleAddPackEntry = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!newEn.trim() || !newTr.trim()) return
    const res = await fetch('/api/packs/entry', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ en: newEn.trim(), tr: newTr.trim() }),
    })
    if (res.ok) {
      const data = (await res.json()) as { stats: PackStats }
      setPackStats(data.stats)
      setNewEn('')
      setNewTr('')
      searchPacks(packQuery)
    }
  }

  const applyRoiPreset = (preset: 'gta6' | 'sub-only' | 'full') => {
    const next: RoiBox[] =
      preset === 'gta6'
        ? [
          { id: 'subtitle', label: 'Altyazı Kutusu', enabled: true, x: 0.05, y: 0.78, w: 0.90, h: 0.18 },
          { id: 'objective', label: 'Görev / Üst Sol', enabled: false, x: 0.02, y: 0.03, w: 0.38, h: 0.12 },
          { id: 'phone', label: 'GTA 6 Telefon', enabled: false, x: 0.72, y: 0.45, w: 0.25, h: 0.48 },
        ]
        : preset === 'sub-only'
          ? [
            { id: 'subtitle', label: 'Altyazı Kutusu', enabled: true, x: 0.04, y: 0.77, w: 0.92, h: 0.19 },
            { id: 'objective', label: 'Görev / Üst Sol', enabled: false, x: 0.02, y: 0.03, w: 0.38, h: 0.12 },
            { id: 'phone', label: 'GTA 6 Telefon', enabled: false, x: 0.72, y: 0.45, w: 0.25, h: 0.48 },
          ]
          : [
            { id: 'subtitle', label: 'Altyazı Kutusu', enabled: true, x: 0.05, y: 0.78, w: 0.90, h: 0.18 },
            { id: 'objective', label: 'Görev / Üst Sol', enabled: true, x: 0.02, y: 0.03, w: 0.38, h: 0.12 },
            { id: 'phone', label: 'GTA 6 Telefon', enabled: true, x: 0.73, y: 0.44, w: 0.24, h: 0.48 },
          ]
    setRois(next)
    setShowRoiBoxes(true)
    persistRoiState(next, false)
  }

  return (
    <div className="studio-shell">
      {/* Top Bar */}
      <header className="topbar">
        <div className="brand">
          <div className="brand-icon">
            <Languages size={19} />
          </div>
          <div>
            <div className="brand-title">SubTranslate Xbox · GTA 6</div>
            <div className="brand-sub">
              Xbox Remote Play + Apple Vision OCR + Türkçe Altyazı Paketi
            </div>
          </div>
        </div>

        <div className="topbar-actions">
          <button
            type="button"
            className={`pill ${ocrHealth === 'error' ? 'amber' : serverInfo?.ocrAvailable ? 'live' : ''}`}
            style={{ cursor: 'pointer', border: 'none' }}
            title="OCR tarayıcıyı sıfırla ve ekranı yeniden oku"
            onClick={() => {
              ocrAbortRef.current?.abort()
              ocrBusyRef.current = false
              ocrBusySinceRef.current = 0
              ocrConsecutiveErrRef.current = 0
              setOcrErrorCount(0)
              setOcrHealth('idle')
              captureRef.current?.reset()
              fetch('/api/ocr/reset', { method: 'POST' }).catch(() => { })
            }}
          >
            <Zap size={12} />
            {ocrHealth === 'error'
              ? `OCR Yeniden Deneniyor (${ocrErrorCount}) · Tıkla Sıfırla`
              : serverInfo?.ocrAvailable
                ? `Apple Vision OCR${lastOcrMs ? ` · ${lastOcrMs}ms` : ''}`
                : 'OCR Hazır Değil'}
          </button>

          {sourceMode === 'xbox' && xboxStats && (
            <span className={`pill ${xboxStats.packetLossPct > 2 || xboxStats.videoWidth === 0 ? 'amber' : 'live'}`}>
              <Wifi size={12} />
              {xboxStats.rttMs}ms · {xboxStats.fps}fps · {(xboxStats.videoKbps / 1000).toFixed(1)} Mbps · Ses {xboxStats.audioKbps}k · Ack {xboxStats.acksSent} · Kayıp %{xboxStats.packetLossPct}
            </span>
          )}
          {sourceMode === 'xbox' && !xboxStats && xboxDetail && (
            <span className="pill amber">
              <Wifi size={12} /> {xboxDetail}
            </span>
          )}

          <span className="pill amber">
            <Database size={12} />
            {packStats
              ? `Yerel DB: ${packStats.totalLines.toLocaleString('tr-TR')} satır`
              : 'DB yükleniyor'}
          </span>

          <button type="button" className="btn btn-sm" onClick={openQrDialog}>
            <QrCode size={14} />
            iPad / Telefon / TV
          </button>

          {sourceMode !== 'none' && (
            <button
              type="button"
              className={`btn btn-sm ${translating ? 'btn-primary' : ''}`}
              onClick={() => setTranslating((t) => !t)}
            >
              {translating ? <Pause size={14} /> : <Play size={14} />}
              {translating ? 'Çeviri Aktif' : 'Çeviri Duraklatıldı'}
            </button>
          )}
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="studio-body">
        {/* Left: Video Stage + Subsy ROI Editor */}
        <main className="stage-col">
          <div className={`video-stage ${isCinemaMode ? 'cinema-mode' : ''}`}>
            <div
              ref={stageRef}
              className={`video-stage ${isCinemaMode ? 'cinema-mode' : ''} ${videoFit === 'cover' ? 'fit-cover' : ''} ${showRoiBoxes ? 'editing-rois' : ''}`}
            >
              <video
                ref={videoRef}
                autoPlay
                playsInline
                controls={false}
                muted={sourceMode !== 'xbox' || isMuted}
                onLoadedMetadata={(e) => {
                  const v = e.currentTarget
                  v.play().catch(() => {
                    v.muted = true
                    v.play().catch(() => { })
                  })
                }}
                onCanPlay={(e) => {
                  const v = e.currentTarget
                  if (v.paused) {
                    v.play().catch(() => { })
                  }
                }}
                onPause={(e) => {
                  if (sourceMode === 'xbox' && xboxState === 'connected' && e.currentTarget.srcObject) {
                    window.setTimeout(() => {
                      if (videoRef.current && videoRef.current.paused && videoRef.current.srcObject) {
                        videoRef.current.play().catch(() => { })
                      }
                    }, 200)
                  }
                }}
                onStalled={(e) => {
                  if (sourceMode === 'xbox' && e.currentTarget.srcObject) {
                    e.currentTarget.play().catch(() => { })
                  }
                }}
              />

              {/* Blank-Video One-Tap Recovery Banner (when audio flows but video is blank) */}
              {sourceMode === 'xbox' &&
                xboxState === 'connected' &&
                xboxStats &&
                xboxStats.videoWidth === 0 && (
                  <button
                    type="button"
                    className="audio-unlock-banner"
                    style={{ top: '50%', transform: 'translate(-50%, -50%)' }}
                    onClick={refreshXboxVideo}
                  >
                    <RefreshCw size={16} />
                    {xboxStats.consoleVideoStuck
                      ? `Xbox 0 kbps Görüntü (Ses ${xboxStats.audioKbps}k · ${xboxStats.negotiatedCodec || 'kodek?'}) — Yenilemek İçin Dokun`
                      : `Görüntü Bekleniyor (${xboxStats.videoKbps} kbps · ${xboxStats.negotiatedCodec || '...'}) — Yenilemek İçin Dokun`}
                  </button>
                )}

              {/* Clear Stage Error Banner (e.g. Xbox console encoder lockup or repeated drop) */}
              {sourceMode === 'xbox' && xboxState === 'error' && xboxDetail && (
                <div
                  style={{
                    position: 'absolute',
                    left: '50%',
                    top: '50%',
                    transform: 'translate(-50%, -50%)',
                    maxWidth: '88%',
                    background: 'rgba(15, 20, 29, 0.94)',
                    border: '1px solid rgba(248, 113, 113, 0.55)',
                    borderRadius: 14,
                    padding: '14px 18px',
                    textAlign: 'center',
                    zIndex: 24,
                    boxShadow: '0 10px 30px rgba(0,0,0,0.6)',
                  }}
                >
                  <div style={{ fontSize: 13.5, fontWeight: 700, color: '#fca5a5', marginBottom: 6 }}>
                    Xbox Görüntü Bağlantısı Durduruldu
                  </div>
                  <div style={{ fontSize: 12.5, color: '#e2e8f0', lineHeight: 1.45, marginBottom: 12 }}>
                    {xboxDetail}
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-xbox"
                    onClick={() => xboxClientRef.current?.forceCleanReconnect('Kullanıcı yeniden bağlanıyor')}
                  >
                    <RefreshCw size={14} /> Tekrar Bağlan
                  </button>
                </div>
              )}

              {/* Safari / iPadOS Autoplay Audio Unlock Prompt */}
              {sourceMode === 'xbox' && hasAudioTrack && (audioBlocked || isMuted) && (
                <button
                  type="button"
                  className="audio-unlock-banner"
                  onClick={unlockAudio}
                >
                  <Volume2 size={16} />
                  {audioBlocked ? 'Xbox Sesini Başlatmak İçin Dokun' : 'Ses Kapalı — Açmak İçin Dokun'}
                </button>
              )}

              {/* One-click Lock & Hide ROI Banner while positioning boxes */}
              {sourceMode !== 'none' &&
                showRoiBoxes &&
                !(sourceMode === 'xbox' && hasAudioTrack && (audioBlocked || isMuted)) && (
                  <div className="roi-lock-banner">
                    <span>Altyazı kutusunu hizaladıysanız gizleyebilirsiniz:</span>
                    <button
                      type="button"
                      className="btn btn-sm btn-primary"
                      onClick={() => toggleRoiVisibility(false)}
                    >
                      <Lock size={13} /> Alanı Kilitle &amp; Kutuları Gizle
                    </button>
                  </div>
                )}

              {/* Floating controls when in iPad/Desktop Fullscreen Cinema Mode */}
              {isCinemaMode && (
                <div className="cinema-controls">
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => (audioBlocked ? unlockAudio() : setIsMuted((m) => !m))}
                  >
                    {isMuted || audioBlocked ? <VolumeX size={14} /> : <Volume2 size={14} />}
                    {isMuted || audioBlocked ? 'Ses Aç' : 'Sessiz'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => toggleRoiVisibility(!showRoiBoxes)}
                  >
                    {showRoiBoxes ? <Lock size={14} /> : <Unlock size={14} />}
                    {showRoiBoxes ? 'Kutuları Gizle' : 'Alanı Düzenle'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm"
                    title="Ekranı tamamen doldur (kenar boşluksuz) veya 16:9 sığdır"
                    onClick={toggleVideoFit}
                  >
                    {videoFit === 'cover' ? '16:9 Sığdır' : 'Ekranı Doldur'}
                  </button>
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    onClick={() => setIsCinemaMode(false)}
                    onClick={() => void exitFullscreen()}
                  >
                    <Minimize2 size={14} /> Çık
                  </button>
                </div>
              )}

              {sourceMode === 'none' && (
                <div className="stage-empty">
                  <Gamepad2 size={44} color="#f5b942" />
                  <h2>Xbox Remote Play ile Canlı Türkçe Altyazı</h2>
                  <p>
                    Xbox konsolunuza Remote Play ile bağlanın ya da hemen test etmek için GTA 6 Demo
                    akışını başlatın. Ekrandaki sarı kutuyu oyunun altyazı satırının üstüne sürükleyin;
                    çeviri anında ekranda, telefonunuzda veya TV tarayıcısında görünsün.
                  </p>
                  <div className="toolbar-group" style={{ justifyContent: 'center', marginTop: 4 }}>
                    <button
                      type="button"
                      className="btn btn-xbox"
                      onClick={() => setTab('xbox')}
                    >
                      <Gamepad2 size={15} />
                      Xbox Remote Play Bağla
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary"
                      onClick={startDemoMode}
                    >
                      <Sparkles size={15} />
                      GTA 6 Demo ile Hemen Test Et
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={startScreenCapture}
                    >
                      <Monitor size={15} />
                      Ekran / Capture Card Yakala
                    </button>
                  </div>
                </div>
              )}

              {/* Subsy-style Draggable ROI Boxes */}
              <RoiOverlayEditor
                rois={rois}
                visible={sourceMode !== 'none' && showRoiBoxes}
                onChange={updateRois}
              />

              {/* Live Turkish Overlays for Extra Boxes (anchored directly at each box's position!) */}
              {showVideoOverlay &&
                sourceMode !== 'none' &&
                (() => {
                  const objRoi = rois.find((r) => r.id === 'objective' && r.enabled)
                  if (!objRoi || !currentObj) return null
                  return (
                    <div
                      className="video-obj-overlay"
                      style={{
                        left: `${Math.min(68, Math.max(1, objRoi.x * 100))}%`,
                        top: `${Math.min(78, Math.max(1, objRoi.y * 100))}%`,
                        maxWidth: `${Math.min(96 - objRoi.x * 100, Math.max(30, objRoi.w * 100))}%`,
                      }}
                    >
                      <div className="video-box-tag cyan">GÖREV</div>
                      <div>{currentObj.turkish}</div>
                    </div>
                  )
                })()}

              {showVideoOverlay &&
                sourceMode !== 'none' &&
                (() => {
                  const phoneRoi = rois.find((r) => r.id === 'phone' && r.enabled)
                  if (!phoneRoi || !currentPhone) return null
                  return (
                    <div
                      className="video-phone-overlay"
                      style={{
                        left: `${Math.min(66, Math.max(1, phoneRoi.x * 100))}%`,
                        top: `${Math.min(76, Math.max(1, phoneRoi.y * 100))}%`,
                        maxWidth: `${Math.min(96 - phoneRoi.x * 100, Math.max(28, phoneRoi.w * 100))}%`,
                      }}
                    >
                      <div className="video-box-tag pink">TELEFON / KUTU</div>
                      <div>{currentPhone.turkish}</div>
                    </div>
                  )
                })()}

              {showVideoOverlay && currentSub && sourceMode !== 'none' && (
                <div className="video-sub-overlay">
                  <div
                    className="video-sub-bubble"
                    style={{
                      background: `rgba(8, 10, 14, ${settings?.overlayBgOpacity ?? 0.78})`,
                    }}
                  >
                    <div
                      className="video-sub-tr"
                      style={{
                        fontSize: `${Math.max(15, Math.round((settings?.overlayFontSize ?? 34) * 0.62))}px`,
                      }}
                    >
                      {currentSub.speaker && (
                        <span
                          style={{
                            color: currentSub.speakerColor || '#f5b942',
                            marginRight: 7,
                          }}
                        >
                          {currentSub.speaker}:
                        </span>
                      )}
                      {currentSub.turkish}
                    </div>
                    {(settings?.overlayShowOriginal ?? true) && (
                      <div className="video-sub-en">{currentSub.english}</div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Controls Toolbar */}
            <div className="toolbar-card">
              <div className="toolbar-group">
                <button
                  type="button"
                  className={`btn btn-sm ${sourceMode === 'xbox' ? 'btn-xbox' : ''}`}
                  onClick={() => setTab('xbox')}
                >
                  <Gamepad2 size={14} /> Xbox Remote Play
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${sourceMode === 'screen' ? 'btn-primary' : ''}`}
                  onClick={startScreenCapture}
                >
                  <Monitor size={14} /> Ekran Yakala
                </button>
                <button
                  type="button"
                  className={`btn btn-sm ${sourceMode === 'demo' ? 'btn-primary' : ''}`}
                  onClick={startDemoMode}
                >
                  <Sparkles size={14} /> GTA 6 Demo
                </button>
                {sourceMode !== 'none' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-danger"
                    onClick={stopVideoSource}
                  >
                    <Square size={13} /> Durdur
                  </button>
                )}
              </div>

              <div className="toolbar-group">
                {sourceMode === 'xbox' && (
                  <>
                    <div className="volume-control">
                      <button
                        type="button"
                        className="btn btn-sm"
                        style={{ border: 'none', padding: '4px 6px', background: 'transparent' }}
                        title={isMuted ? 'Sesi Aç' : 'Sessize Al'}
                        onClick={() => {
                          if (audioBlocked || isMuted) unlockAudio()
                          else setIsMuted(true)
                        }}
                      >
                        {isMuted || audioBlocked ? (
                          <VolumeX size={15} color="#f87171" />
                        ) : (
                          <Volume2 size={15} color="#4ade80" />
                        )}
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.05}
                        aria-label="Ses Seviyesi"
                        value={isMuted ? 0 : volume}
                        onChange={(e) => {
                          const v = Number(e.target.value)
                          setVolume(v)
                          if (v > 0 && (isMuted || audioBlocked)) unlockAudio()
                          if (v === 0) setIsMuted(true)
                        }}
                      />
                    </div>
                    <button
                      type="button"
                      className={`btn btn-sm ${relayToIpad ? 'btn-xbox' : ''}`}
                      title="Xbox sesini aynı Wi-Fi'deki iPad (/audio) sayfasına canlı aktar"
                      onClick={toggleRelayToIpad}
                    >
                      <Radio size={14} />
                      {relayToIpad
                        ? `iPad Ses Yayını Açık${relayReceivers ? ` (${relayReceivers})` : ''}`
                        : "iPad'e Ses Aktar"}
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="Xbox konsoldan yeni video karesi (keyframe) iste ve görüntüyü yenile"
                      onClick={refreshXboxVideo}
                    >
                      <RefreshCw size={14} />
                      Görüntü Yenile
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      title="Saf siyah ekranlı Sadece Ses Modu (iPad/PC ekranı karartma & kilit ekranı)"
                      onClick={enterAudioOnlyMode}
                    >
                      <Headphones size={14} />
                      Sadece Ses Modu
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${gamepadForwarding ? 'btn-xbox' : ''}`}
                      title="iPad veya Mac'e bağlı Bluetooth Xbox kolunu konsola aktar"
                      onClick={toggleGamepadForwarding}
                    >
                      <Gamepad2 size={14} />
                      {gamepadForwarding ? 'Kol Aktarımı: Açık' : 'Kol: TV Kolu'}
                    </button>
                  </>
                )}

                <button
                  type="button"
                  className={`btn btn-sm ${showRoiBoxes ? 'btn-primary' : ''}`}
                  onClick={() => toggleRoiVisibility(!showRoiBoxes)}
                >
                  {showRoiBoxes ? <Lock size={14} /> : <Eye size={14} />}
                  {showRoiBoxes ? 'Alanı Kilitle & Gizle' : 'Alan Kilitli (Düzenle)'}
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => setShowVideoOverlay((v) => !v)}
                >
                  <Layers size={14} />
                  {showVideoOverlay ? 'Video Üstü TR: Açık' : 'Video Üstü TR: Kapalı'}
                </button>
                {sourceMode !== 'none' && (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    title="iPad & Masaüstü Tam Ekran Sinema Modu"
                    onClick={() => setIsCinemaMode((v) => !v)}
                    title="Gerçek Tam Ekran Modu (ESC ile çıkış)"
                    onClick={() => void (isCinemaMode ? exitFullscreen() : enterFullscreen())}
                  >
                    <Maximize2 size={14} /> Tam Ekran
                  </button>
                )}
              </div>
            </div>

            {/* ROI Zone Toggles & Presets (Subsy-style) */}
            <div className="toolbar-card">
              <div className="toolbar-group">
                <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)' }}>
                  Tarama Bölgeleri:
                </span>
                {rois.map((r) => (
                  <label
                    key={r.id}
                    style={{
                      display: 'inline-flex',
                      alignItems: 'center',
                      gap: 5,
                      fontSize: 12,
                      cursor: 'pointer',
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={r.enabled}
                      onChange={(e) =>
                        updateRois((prev) =>
                          prev.map((box) =>
                            box.id === r.id ? { ...box, enabled: e.target.checked } : box
                          )
                        )
                      }
                    />
                    {r.label}
                  </label>
                ))}
              </div>

              <div className="toolbar-group">
                <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>Hazır Düzen:</span>
                <button type="button" className="btn btn-sm" onClick={() => applyRoiPreset('gta6')}>
                  GTA 6 Standart
                </button>
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => applyRoiPreset('sub-only')}
                >
                  Sadece Altyazı
                </button>
                <button type="button" className="btn btn-sm" onClick={() => applyRoiPreset('full')}>
                  + Telefon
                </button>
              </div>
            </div>
        </main>

        {/* Right: Tabbed Panel */}
        <aside className="side-col">
          <nav className="tabs" aria-label="Kontrol Sekmeleri">
            <button
              type="button"
              className={`tab-btn ${tab === 'live' ? 'active' : ''}`}
              onClick={() => setTab('live')}
            >
              <Languages size={16} />
              Canlı Akış
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'xbox' ? 'active' : ''}`}
              onClick={() => setTab('xbox')}
            >
              <Gamepad2 size={16} />
              Xbox Bağla
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'packs' ? 'active' : ''}`}
              onClick={() => setTab('packs')}
            >
              <Database size={16} />
              Yerel DB
            </button>
            <button
              type="button"
              className={`tab-btn ${tab === 'settings' ? 'active' : ''}`}
              onClick={() => setTab('settings')}
            >
              <SettingsIcon size={16} />
              Ayarlar
            </button>
          </nav>

          <div className="tab-body">
            {/* TAB 1: LIVE TRANSCRIPT (CouchSubs-style) */}
            {tab === 'live' && (
              <>
                <div className="now-card">
                  <div className="now-label">
                    <span>ŞİMDİ</span>
                    {currentSub && (
                      <span className={`source-badge ${currentSub.source}`}>
                        {sourceLabel(currentSub.source)} · {currentSub.totalMs} ms
                      </span>
                    )}
                  </div>
                  <div className="now-tr">
                    {currentSub ? (
                      <>
                        {currentSub.speaker && (
                          <span
                            style={{
                              color: currentSub.speakerColor || 'var(--amber)',
                              marginRight: 6,
                            }}
                          >
                            {currentSub.speaker}:
                          </span>
                        )}
                        {currentSub.turkish}
                      </>
                    ) : (
                      <span style={{ color: 'var(--text-dim)', fontSize: 15, fontWeight: 500 }}>
                        Altyazı bekleniyor... Xbox bağlayın veya GTA 6 Demo başlatın.
                      </span>
                    )}
                  </div>
                  {currentSub && <div className="now-en">{currentSub.english}</div>}
                </div>

                {currentObj && (
                  <div className="card" style={{ borderLeft: '3px solid var(--cyan)', padding: '10px 12px' }}>
                    <div className="now-label" style={{ color: 'var(--cyan)', marginBottom: 4 }}>
                      <span>GÖREV / ÜST KUTU</span>
                      <span className={`source-badge ${currentObj.source}`}>
                        {sourceLabel(currentObj.source)} · {currentObj.totalMs} ms
                      </span>
                    </div>
                    <div style={{ fontSize: 13.5, fontWeight: 700, whiteSpace: 'pre-line', color: '#e0f2fe' }}>
                      {currentObj.turkish}
                    </div>
                  </div>
                )}

                {currentPhone && (
                  <div className="card" style={{ borderLeft: '3px solid var(--pink)', padding: '10px 12px' }}>
                    <div className="now-label" style={{ color: 'var(--pink)', marginBottom: 4 }}>
                      <span>TELEFON / EKSTRA KUTU</span>
                      <span className={`source-badge ${currentPhone.source}`}>
                        {sourceLabel(currentPhone.source)} · {currentPhone.totalMs} ms
                      </span>
                    </div>
                    <div style={{ fontSize: 13.5, fontWeight: 700, whiteSpace: 'pre-line', color: '#fce7f3' }}>
                      {currentPhone.turkish}
                    </div>
                  </div>
                )}

                {settings?.engine === 'free' && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    style={{
                      width: '100%',
                      justifyContent: 'space-between',
                      background: 'rgba(244, 114, 182, 0.1)',
                      borderColor: 'rgba(244, 114, 182, 0.3)',
                      color: '#f9a8d4',
                    }}
                    onClick={() => setTab('settings')}
                  >
                    <span>✨ Sinema kalitesi (sahne bağlamlı Türkçe) için ücretsiz Gemini / Groq aç</span>
                    <span>Ayarlar →</span>
                  </button>
                )}

                {/* Quick manual test bar */}
                <form onSubmit={handleManualTranslate} className="row-between" style={{ gap: 6 }}>
                  <input
                    className="input"
                    placeholder="İngilizce satır test et (örn. Lose the cops.)"
                    value={manualInput}
                    onChange={(e) => setManualInput(e.target.value)}
                  />
                  <button type="submit" className="btn btn-primary btn-sm">
                    Çevir
                  </button>
                </form>

                {/* Session Hit Counters */}
                {packStats && (
                  <div className="stat-grid">
                    <div className="stat-box">
                      <div className="stat-val" style={{ color: '#4ade80' }}>
                        {packStats.sessionHits.pack}
                      </div>
                      <div className="stat-lbl">Paketten Anında</div>
                    </div>
                    <div className="stat-box">
                      <div className="stat-val" style={{ color: '#38bdf8' }}>
                        {packStats.sessionHits.cache}
                      </div>
                      <div className="stat-lbl">Önbellekten</div>
                    </div>
                    <div className="stat-box">
                      <div className="stat-val">{packStats.sessionHits.live}</div>
                      <div className="stat-lbl">Canlı Çeviri</div>
                    </div>
                  </div>
                )}

                <div className="row-between">
                  <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)' }}>
                    GEÇMİŞ ({history.length})
                  </span>
                  {history.length > 0 && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={async () => {
                        await fetch('/api/history/clear', { method: 'POST' })
                        setHistory([])
                        setCurrentSub(null)
                        setCurrentObj(null)
                        setCurrentPhone(null)
                      }}
                    >
                      Temizle
                    </button>
                  )}
                </div>

                <div className="transcript-list">
                  {history.map((item) => (
                    <div key={item.id} className="transcript-item">
                      {editingId === item.id ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div className="transcript-en">{item.english}</div>
                          <input
                            className="input"
                            value={editingTr}
                            onChange={(e) => setEditingTr(e.target.value)}
                            autoFocus
                          />
                          <div className="row-between">
                            <button
                              type="button"
                              className="btn btn-sm"
                              onClick={() => setEditingId(null)}
                            >
                              İptal
                            </button>
                            <button
                              type="button"
                              className="btn btn-sm btn-primary"
                              onClick={() => saveCorrectedLine(item.english, editingTr)}
                            >
                              Pakete Kaydet
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <div className="transcript-tr">
                            {item.region === 'objective' && (
                              <span
                                className="source-badge"
                                style={{
                                  marginRight: 6,
                                  color: 'var(--cyan)',
                                  background: 'rgba(56, 189, 248, 0.14)',
                                }}
                              >
                                GÖREV
                              </span>
                            )}
                            {item.region === 'phone' && (
                              <span
                                className="source-badge"
                                style={{
                                  marginRight: 6,
                                  color: 'var(--pink)',
                                  background: 'rgba(244, 114, 182, 0.16)',
                                }}
                              >
                                TELEFON / KUTU
                              </span>
                            )}
                            {item.speaker && (
                              <span
                                style={{
                                  color: item.speakerColor || 'var(--amber)',
                                  marginRight: 5,
                                }}
                              >
                                {item.speaker}:
                              </span>
                            )}
                            {item.turkish}
                          </div>
                          <div className="transcript-en">{item.english}</div>
                          <div className="transcript-meta">
                            <span className={`source-badge ${item.source}`}>
                              {sourceLabel(item.source)}
                              {item.matchType === 'fuzzy' && item.similarity
                                ? ` %${Math.round(item.similarity * 100)}`
                                : ''}
                            </span>
                            <div className="row-between" style={{ gap: 8 }}>
                              <span>{item.totalMs} ms</span>
                              <button
                                type="button"
                                className="btn btn-sm"
                                style={{ padding: '2px 6px' }}
                                title="Çeviriyi düzelt ve GTA 6 paketine kaydet"
                                onClick={() => {
                                  setEditingId(item.id)
                                  setEditingTr(item.turkish)
                                }}
                              >
                                <Edit3 size={11} />
                              </button>
                            </div>
                          </div>
                        </>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}

            {/* TAB 2: XBOX REMOTE PLAY */}
            {tab === 'xbox' && (
              <>
                <div className="card">
                  <h3 className="card-title">
                    <span>1. Microsoft / Xbox Hesabı</span>
                    <span className={`pill ${xboxAuth?.hasXHomeToken ? 'live' : ''}`}>
                      {xboxAuth?.hasXHomeToken ? 'Bağlı' : 'Giriş Gerekli'}
                    </span>
                  </h3>

                  {!xboxAuth?.authenticated && !xboxAuth?.pendingAuth && (
                    <>
                      <p style={{ fontSize: 12.5, color: 'var(--text-muted)', marginTop: 0 }}>
                        Xbox Remote Play (xHome) yayını almak için Microsoft hesabınızla cihaz kodu
                        üzerinden güvenli giriş yapın. Şifreniz bu uygulamaya girilmez.
                      </p>
                      <button type="button" className="btn btn-xbox" onClick={startXboxLogin}>
                        <Gamepad2 size={15} /> Microsoft ile Xbox Girişi Başlat
                      </button>
                    </>
                  )}

                  {xboxAuth?.pendingAuth && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: 0 }}>
                        Aşağıdaki kodu kopyalayın ve Microsoft doğrulama sayfasına girin:
                      </p>
                      <div className="code-pill">{xboxAuth.pendingAuth.userCode}</div>
                      <div className="row-between">
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => {
                            if (xboxAuth.pendingAuth?.userCode) {
                              copyTextSafe(xboxAuth.pendingAuth.userCode)
                              setCopiedCode(true)
                              setTimeout(() => setCopiedCode(false), 2000)
                            }
                          }}
                        >
                          {copiedCode ? <Check size={14} /> : <Copy size={14} />}
                          {copiedCode ? 'Kopyalandı' : 'Kodu Kopyala'}
                        </button>
                        <a
                          href={xboxAuth.pendingAuth.url}
                          target="_blank"
                          rel="noreferrer"
                          className="btn btn-sm btn-primary"
                          style={{ textDecoration: 'none' }}
                        >
                          <ExternalLink size={14} /> microsoft.com/link Aç
                        </a>
                      </div>
                      <div style={{ fontSize: 11.5, color: 'var(--amber)' }}>
                        Giriş onayınız bekleniyor... (Otomatik algılanır)
                      </div>
                    </div>
                  )}

                  {xboxAuth?.authenticated && (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                      <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                        xHome Bölge: <strong style={{ color: 'var(--text)' }}>{xboxAuth.regionHost || 'Hazır'}</strong>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <div style={{ fontSize: 12.5, color: 'var(--text-muted)' }}>
                            xHome Bölge:{' '}
                            <strong style={{ color: 'var(--text)' }}>
                              {xboxAuth.regionName ? `${xboxAuth.regionName} · ` : ''}
                              {xboxAuth.regionHost
                                ? xboxAuth.regionHost.replace(/^https?:\/\//, '')
                                : 'Hazır'}
                            </strong>
                          </div>
                          {xboxAuth.regions && xboxAuth.regions.length > 0 && (
                            <select
                              className="input"
                              aria-label="xHome Bölgesi"
                              style={{ fontSize: 12, padding: '6px 10px' }}
                              value={xboxAuth.preferredRegionUri || ''}
                              onChange={(e) => void changeXboxRegion(e.target.value)}
                            >
                              <option value="">
                                Otomatik (Varsayılan:{' '}
                                {xboxAuth.regions.find((r) => r.isDefault)?.name ||
                                  xboxAuth.regionName ||
                                  'En yakın'}
                                )
                              </option>
                              {xboxAuth.regions.map((r) => (
                                <option key={r.baseUri} value={r.baseUri}>
                                  {r.name}
                                  {r.isDefault ? ' (Varsayılan)' : ''} —{' '}
                                  {r.baseUri.replace(/^https?:\/\//, '')}
                                </option>
                              ))}
                            </select>
                          )}
                        </div>
                        <div className="row-between">
                          <button
                            type="button"
                            className="btn btn-sm btn-xbox"
                            onClick={loadConsoles}
                            disabled={loadingConsoles}
                          >
                            <RefreshCw size={13} />
                            {loadingConsoles ? 'Taranıyor...' : 'Xbox Konsollarını Listele'}
                          </button>
                          <button type="button" className="btn btn-sm btn-danger" onClick={logoutXbox}>
                            <LogOut size={13} /> Çıkış
                          </button>
                        </div>
                      </div>
                  )}

                      {xboxAuth?.error && (
                        <div style={{ marginTop: 8, fontSize: 12, color: '#f87171' }}>
                          Hata: {xboxAuth.error}
                        </div>
                      )}
                    </div>

                {/* Consoles list */}
                  <div className="card">
                    <h3 className="card-title">
                      <span>2. Xbox Konsollarım</span>
                      <span className="pill">{consoles.length} konsol</span>
                    </h3>
                    {consoles.length === 0 ? (
                      <p style={{ fontSize: 12.5, color: 'var(--text-muted)', margin: 0 }}>
                        Henüz konsol listelenmedi. Giriş yaptıktan sonra{' '}
                        <strong>Xbox Konsollarını Listele</strong> butonuna tıklayın.
                        <br />
                        <br />
                        <em>
                          Xbox konsolda: Ayarlar → Cihazlar ve bağlantılar → Uzaktan özellikler →
                          Uzaktan özellikleri etkinleştir açık olmalıdır.
                        </em>
                      </p>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {consoles.map((c) => (
                          <div
                            key={c.serverId}
                            style={{
                              padding: 10,
                              borderRadius: 10,
                              background: '#0e121a',
                              border: '1px solid var(--border)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'space-between',
                              gap: 10,
                            }}
                          >
                            <div>
                              <div style={{ fontWeight: 700, fontSize: 13.5 }}>{c.deviceName}</div>
                              <div style={{ fontSize: 11.5, color: 'var(--text-muted)' }}>
                                {c.consoleType} · Durum: {c.powerState}
                              </div>
                            </div>
                            <button
                              type="button"
                              className="btn btn-sm btn-xbox"
                              onClick={() => connectToConsole(c)}
                            >
                              <Wifi size={13} /> Bağlan
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>

                  {/* Live Connection Log */}
                  {(xboxState !== 'idle' || xboxLogs.length > 0) && (
                    <div className="card">
                      <h3 className="card-title">
                        <span>Remote Play Durumu</span>
                        <span className={`pill ${xboxState === 'connected' ? 'live' : 'amber'}`}>
                          {xboxState}
                        </span>
                      </h3>
                      {xboxDetail && (
                        <div style={{ fontSize: 12.5, marginBottom: 8, color: 'var(--text)' }}>
                          {xboxDetail}
                        </div>
                      )}
                      {xboxStats && (
                        <div
                          style={{
                            fontSize: 11,
                            fontFamily: 'ui-monospace, monospace',
                            color: '#93c5fd',
                            background: 'rgba(30, 58, 138, 0.25)',
                            padding: '6px 8px',
                            borderRadius: 6,
                            marginBottom: 8,
                          }}
                        >
                          Kodek: {xboxStats.negotiatedCodec || '?'} · Rota: {xboxStats.iceRoute || xboxStats.candidateType} · Video: {xboxStats.videoKbps}k ({xboxStats.videoWidth}×{xboxStats.videoHeight}, {xboxStats.framesDecoded} kare) · Ses: {xboxStats.audioKbps}k
                        </div>
                      )}
                      <div
                        style={{
                          maxHeight: 190,
                          overflowY: 'auto',
                          fontSize: 11,
                          fontFamily: 'ui-monospace, monospace',
                          color: 'var(--text-muted)',
                          background: '#0b0e14',
                          padding: 8,
                          borderRadius: 8,
                        }}
                      >
                        {xboxLogs.map((line, i) => (
                          <div key={i}>{line}</div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
            )}

                {/* TAB 3: LOCAL GROWING SQLITE DB & GTA 6 PACK MANAGER */}
                {tab === 'packs' && (
                  <>
                    <div className="card">
                      <h3 className="card-title">
                        <span className="row-between" style={{ gap: 6 }}>
                          <HardDrive size={14} color="#4ade80" />
                          Yerel SQLite Veritabanı
                        </span>
                        <span className="pill live" style={{ fontSize: 11 }}>
                          {packStats
                            ? packStats.dbSizeBytes >= 1024 * 1024
                              ? `${(packStats.dbSizeBytes / (1024 * 1024)).toFixed(2)} MB`
                              : `${Math.max(1, Math.round(packStats.dbSizeBytes / 1024))} KB`
                            : '...'}
                        </span>
                      </h3>

                      <p style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 0 }}>
                        Tüm çeviriler çevrimdışı olarak <code>{packStats?.dbPath || 'data/subtranslate.db'}</code>{' '}
                        dosyasında tutulur. Oynadıkça yeni çevrilen her satır otomatik kaydedilir ve bir
                        sonraki seferde &lt;1 ms&apos;de doğrudan yerel DB&apos;den gelir.
                      </p>

                      {packStats && (
                        <div className="stat-grid" style={{ marginBottom: 10 }}>
                          <div className="stat-box">
                            <div className="stat-val">
                              {packStats.totalLines.toLocaleString('tr-TR')}
                            </div>
                            <div className="stat-lbl">Toplam Satır</div>
                          </div>
                          <div className="stat-box">
                            <div className="stat-val" style={{ color: '#38bdf8' }}>
                              {packStats.learnedCount.toLocaleString('tr-TR')}
                            </div>
                            <div className="stat-lbl">Öğrenilen</div>
                          </div>
                          <div className="stat-box">
                            <div className="stat-val" style={{ color: '#4ade80' }}>
                              {packStats.totalReuseHits.toLocaleString('tr-TR')}
                            </div>
                            <div className="stat-lbl">DB Tekrarı</div>
                          </div>
                        </div>
                      )}

                      {packStats?.packs.map((p) => (
                        <div
                          key={p.id}
                          className="row-between"
                          style={{
                            padding: '8px 10px',
                            borderRadius: 9,
                            background: '#0e121a',
                            border: '1px solid var(--border)',
                            marginBottom: 6,
                            fontSize: 12,
                          }}
                        >
                          <span style={{ fontWeight: 600 }}>{p.name}</span>
                          <span className="pill amber">{p.count.toLocaleString('tr-TR')} satır</span>
                        </div>
                      ))}

                      <div className="row-between" style={{ gap: 6, marginTop: 8 }}>
                        <a
                          href="/api/packs/export-db"
                          className="btn btn-sm"
                          style={{ flex: 1, textDecoration: 'none' }}
                        >
                          <Download size={13} /> .db Yedeği
                        </a>
                        <a
                          href="/api/packs/export"
                          className="btn btn-sm"
                          style={{ flex: 1, textDecoration: 'none' }}
                        >
                          <Download size={13} /> JSON İndir
                        </a>
                      </div>

                      <label
                        className="btn btn-primary"
                        style={{ width: '100%', marginTop: 8, justifyContent: 'center' }}
                      >
                        <Upload size={14} />
                        Paket İçe Aktar (.json / .json.gz / .csv / .tsv)
                        <input
                          type="file"
                          accept=".json,.gz,.csv,.tsv"
                          style={{ display: 'none' }}
                          onChange={handlePackImport}
                        />
                      </label>
                      {importStatus && (
                        <div style={{ marginTop: 8, fontSize: 12, color: 'var(--cyan)' }}>
                          {importStatus}
                        </div>
                      )}
                    </div>

                    {/* Add custom line */}
                    <form className="card" onSubmit={handleAddPackEntry}>
                      <h3 className="card-title">Yerel DB&apos;ye Satır Ekle / Düzelt</h3>
                      <div className="field">
                        <label>İngilizce (EN)</label>
                        <input
                          className="input"
                          placeholder="Örn: We need to get out of Vice City."
                          value={newEn}
                          onChange={(e) => setNewEn(e.target.value)}
                        />
                      </div>
                      <div className="field">
                        <label>Türkçe (TR)</label>
                        <input
                          className="input"
                          placeholder="Örn: Vice City'den çıkmamız lazım."
                          value={newTr}
                          onChange={(e) => setNewTr(e.target.value)}
                        />
                      </div>
                      <button type="submit" className="btn btn-sm btn-primary">
                        <Plus size={14} /> Yerel DB&apos;ye Kaydet
                      </button>
                    </form>

                    {/* Search loaded entries */}
                    <div className="card">
                      <div className="row-between" style={{ marginBottom: 8, gap: 6 }}>
                        <div style={{ position: 'relative', flex: 1 }}>
                          <Search
                            size={14}
                            style={{
                              position: 'absolute',
                              left: 10,
                              top: '50%',
                              transform: 'translateY(-50%)',
                              color: 'var(--text-dim)',
                            }}
                          />
                          <input
                            className="input"
                            style={{ paddingLeft: 32 }}
                            placeholder="Yerel DB'de ara (EN veya TR)..."
                            value={packQuery}
                            onChange={(e) => setPackQuery(e.target.value)}
                          />
                        </div>
                      </div>
                      <div className="row-between" style={{ gap: 6, marginBottom: 8 }}>
                        <button
                          type="button"
                          className={`btn btn-sm ${packSort === 'recent' ? 'btn-primary' : ''}`}
                          style={{ flex: 1 }}
                          onClick={() => setPackSort('recent')}
                        >
                          En Yeni Kayıtlar
                        </button>
                        <button
                          type="button"
                          className={`btn btn-sm ${packSort === 'hits' ? 'btn-primary' : ''}`}
                          style={{ flex: 1 }}
                          onClick={() => setPackSort('hits')}
                        >
                          En Çok Kullanılanlar
                        </button>
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 280, overflowY: 'auto' }}>
                        {packEntries.map((entry, idx) => (
                          <div
                            key={`${entry.en}-${idx}`}
                            style={{
                              padding: '7px 9px',
                              background: '#0e121a',
                              borderRadius: 8,
                              border: '1px solid var(--border)',
                              fontSize: 12,
                            }}
                          >
                            <div className="row-between">
                              <strong style={{ color: '#fff' }}>{entry.tr}</strong>
                              <div className="row-between" style={{ gap: 5 }}>
                                {typeof entry.hitCount === 'number' && entry.hitCount > 0 && (
                                  <span className="source-badge pack">×{entry.hitCount}</span>
                                )}
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  style={{ padding: '2px 5px' }}
                                  title="Yerel DB'den sil"
                                  onClick={async () => {
                                    await fetch('/api/packs/entry', {
                                      method: 'DELETE',
                                      headers: { 'Content-Type': 'application/json' },
                                      body: JSON.stringify({ en: entry.en }),
                                    })
                                    searchPacks(packQuery, packSort)
                                    fetchInitial()
                                  }}
                                >
                                  <Trash2 size={11} />
                                </button>
                              </div>
                            </div>
                            <div style={{ color: 'var(--text-muted)', marginTop: 2 }}>{entry.en}</div>
                          </div>
                        ))}
                      </div>
                    </div>
                  </>
                )}

                {/* TAB 4: SETTINGS */}
                {tab === 'settings' && settings && (
                  <>
                    <div className="card">
                      <h3 className="card-title">
                        <span>Pakette Olmayan Satırlar İçin Çeviri Motoru</span>
                        <Sliders size={14} />
                      </h3>

                      <div className="field">
                        <label>Yedek Çeviri Motoru (Yerel DB&apos;de yoksa devreye girer)</label>
                        <select
                          className="select"
                          value={settings.engine}
                          onChange={(e) =>
                            patchSettings({ engine: e.target.value as AppSettings['engine'] })
                          }
                        >
                          <option value="free">
                            Akıllı Ücretsiz (API Anahtarsız + GTA 6 Argo/İsim Korumalı)
                          </option>
                          <option value="gemini">
                            Google Gemini 2.5 Flash (EN İYİ KALİTE · ~300ms · Ücretsiz API Key)
                          </option>
                          <option value="groq">
                            Groq AI (Qwen 3.8 + GPT-OSS Otomatik 3’lü Yedekli · ~240ms · Ücretsiz Key)
                          </option>
                          <option value="deepl">DeepL API (Yüksek Doğruluk)</option>
                          <option value="ollama">Ollama Yerel AI (%100 Çevrimdışı)</option>
                        </select>
                      </div>

                      {settings.engine === 'gemini' && (
                        <>
                          <div className="field">
                            <label>Gemini API Anahtarı (aistudio.google.com&apos;dan ücretsiz)</label>
                            <input
                              type="password"
                              className="input"
                              placeholder="AIza..."
                              value={settings.geminiApiKey}
                              onChange={(e) => patchSettings({ geminiApiKey: e.target.value })}
                            />
                          </div>
                          <div className="field">
                            <label>Gemini Modeli (Düşünme kapalı · ultra hızlı mod)</label>
                            <input
                              className="input"
                              value={settings.geminiModel}
                              onChange={(e) => patchSettings({ geminiModel: e.target.value })}
                            />
                          </div>
                        </>
                      )}

                      {settings.engine === 'groq' && (
                        <>
                          <div className="field">
                            <label>Groq API Anahtarı (console.groq.com&apos;dan ücretsiz)</label>
                            <input
                              type="password"
                              className="input"
                              placeholder="gsk_..."
                              value={settings.groqApiKey}
                              onChange={(e) => patchSettings({ groqApiKey: e.target.value })}
                            />
                          </div>
                          <div className="field">
                            <label>Groq Modeli (Hız limitinde diğer 2 modele otomatik geçer)</label>
                            <select
                              className="select"
                              value={
                                ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b'].includes(
                                  settings.groqModel
                                )
                                  ? settings.groqModel
                                  : 'qwen/qwen3.8-27b'
                              }
                              onChange={(e) => patchSettings({ groqModel: e.target.value })}
                            >
                              <option value="qwen/qwen3.8-27b">
                                Qwen 3.8 27B (Önerilen · En Hızlı &amp; Doğal Türkçe · ~250ms)
                              </option>
                              <option value="openai/gpt-oss-120b">
                                GPT-OSS 120B (En Yüksek Zeka · ~500ms)
                              </option>
                              <option value="openai/gpt-oss-20b">
                                GPT-OSS 20B (Ultra Hızlı Yedek · ~200ms)
                              </option>
                            </select>
                          </div>
                        </>
                      )}

                      {settings.engine === 'deepl' && (
                        <div className="field">
                          <label>DeepL API Anahtarı</label>
                          <input
                            type="password"
                            className="input"
                            value={settings.deeplApiKey}
                            onChange={(e) => patchSettings({ deeplApiKey: e.target.value })}
                          />
                        </div>
                      )}

                      {settings.engine === 'ollama' && (
                        <>
                          <div className="field">
                            <label>Ollama URL</label>
                            <input
                              className="input"
                              value={settings.ollamaUrl}
                              onChange={(e) => patchSettings({ ollamaUrl: e.target.value })}
                            />
                          </div>
                          <div className="field">
                            <label>Ollama Modeli</label>
                            <input
                              className="input"
                              value={settings.ollamaModel}
                              onChange={(e) => patchSettings({ ollamaModel: e.target.value })}
                            />
                          </div>
                        </>
                      )}

                      <div style={{ marginTop: 10, display: 'flex', flexDirection: 'column', gap: 8 }}>
                        <button
                          type="button"
                          className="btn btn-sm btn-primary"
                          disabled={engineTestBusy}
                          onClick={testTranslationEngine}
                        >
                          <Zap size={13} />
                          {engineTestBusy ? 'Motor test ediliyor...' : 'Seçili Motoru Canlı Test Et'}
                        </button>
                        {engineTestResult && (
                          <div
                            style={{
                              padding: '8px 10px',
                              borderRadius: 9,
                              fontSize: 12,
                              background: engineTestResult.ok
                                ? 'rgba(34, 197, 94, 0.14)'
                                : 'rgba(239, 68, 68, 0.14)',
                              border: `1px solid ${engineTestResult.ok
                                  ? 'rgba(34, 197, 94, 0.35)'
                                  : 'rgba(239, 68, 68, 0.35)'
                                }`,
                              color: engineTestResult.ok ? '#86efac' : '#fca5a5',
                            }}
                          >
                            {engineTestResult.ok ? (
                              <>
                                <strong>
                                  ✅ {engineTestResult.engine?.toUpperCase()} ({engineTestResult.model}) aktif · {engineTestResult.ms} ms
                                </strong>
                                {engineTestResult.sampleTr && (
                                  <div style={{ marginTop: 3, color: '#e5e7eb' }}>
                                    Test çevirisi: “{engineTestResult.sampleTr}”
                                  </div>
                                )}
                              </>
                            ) : (
                              <strong>❌ Bağlantı hatası: {engineTestResult.error}</strong>
                            )}
                          </div>
                        )}
                      </div>

                      <label className="row-between" style={{ fontSize: 12.5, cursor: 'pointer', marginTop: 10 }}>
                        <span>Çevrilen yeni satırları GTA 6 paketine otomatik kaydet</span>
                        <input
                          type="checkbox"
                          checked={settings.autoSaveToPack}
                          onChange={(e) => patchSettings({ autoSaveToPack: e.target.checked })}
                        />
                      </label>
                    </div>

                    <div className="card">
                      <h3 className="card-title">Xbox Yayın &amp; Ses Kararlılığı</h3>

                      <div className="field">
                        <label>Yayın Kalitesi &amp; Bant Genişliği (720p = En Stabil Görüntü, Ses &amp; Altyazı)</label>
                        <select
                          className="select"
                          value={settings.videoBitrateKbps ?? 4000}
                          onChange={(e) => patchSettings({ videoBitrateKbps: Number(e.target.value) })}
                        >
                          <option value={4000}>720p · 4 Mbps (Ultra Stabil · Altyazı &amp; Ses Öncelikli · Önerilen)</option>
                          <option value={6000}>720p · 6 Mbps (Dengeli)</option>
                          <option value={8000}>1080p · 8 Mbps (Yüksek Kalite)</option>
                          <option value={0}>1080p · Sınırsız (Xbox Otomatik · Güçlü Wi-Fi Gerekir)</option>
                        </select>
                      </div>
                    </div>

                    <div className="card">
                      <h3 className="card-title">Apple Vision OCR &amp; Eşleşme</h3>

                      <div className="field">
                        <label>OCR Hassasiyeti</label>
                        <select
                          className="select"
                          value={settings.ocrMode}
                          onChange={(e) =>
                            patchSettings({ ocrMode: e.target.value as 'fast' | 'accurate' })
                          }
                        >
                          <option value="accurate">Yüksek Doğruluk (Önerilen · ~18 ms)</option>
                          <option value="fast">Ultra Hızlı (~8 ms)</option>
                        </select>
                      </div>

                      <div className="field">
                        <label>Tarama Aralığı: {settings.ocrIntervalMs} ms</label>
                        <input
                          type="range"
                          min={150}
                          max={800}
                          step={50}
                          value={settings.ocrIntervalMs}
                          onChange={(e) => patchSettings({ ocrIntervalMs: Number(e.target.value) })}
                        />
                      </div>

                      <div className="field">
                        <label>
                          Bulanık Paket Eşleşme Eşiği: %{Math.round(settings.fuzzyThreshold * 100)}
                        </label>
                        <input
                          type="range"
                          min={0.75}
                          max={0.99}
                          step={0.01}
                          value={settings.fuzzyThreshold}
                          onChange={(e) => patchSettings({ fuzzyThreshold: Number(e.target.value) })}
                        />
                      </div>
                    </div>

                    <div className="card">
                      <h3 className="card-title">TV / Video Katmanı Görünümü</h3>

                      <div className="field">
                        <label>Altyazı Yazı Boyutu: {settings.overlayFontSize} px</label>
                        <input
                          type="range"
                          min={20}
                          max={56}
                          value={settings.overlayFontSize}
                          onChange={(e) => patchSettings({ overlayFontSize: Number(e.target.value) })}
                        />
                      </div>

                      <div className="field">
                        <label>Arka Plan Opaklığı: %{Math.round(settings.overlayBgOpacity * 100)}</label>
                        <input
                          type="range"
                          min={0.2}
                          max={0.95}
                          step={0.05}
                          value={settings.overlayBgOpacity}
                          onChange={(e) => patchSettings({ overlayBgOpacity: Number(e.target.value) })}
                        />
                      </div>

                      <label className="row-between" style={{ fontSize: 12.5, cursor: 'pointer' }}>
                        <span>Altta orijinal İngilizce metni de göster</span>
                        <input
                          type="checkbox"
                          checked={settings.overlayShowOriginal}
                          onChange={(e) => patchSettings({ overlayShowOriginal: e.target.checked })}
                        />
                      </label>
                    </div>
                  </>
                )}
              </div>
        </aside>
      </div>

      {/* Native Modal Dialog for iPad, Companion Phone & TV Overlay QR */}
      <dialog
        ref={qrDialogRef}
        className="app-dialog qr-dialog"
        aria-labelledby="qr-dialog-title"
        {...({ closedby: 'any' } as Record<string, string>)}
      >
        <div className="row-between" style={{ marginBottom: 14 }}>
          <h1 id="qr-dialog-title" style={{ margin: 0, fontSize: 18 }}>
            iPad, Telefon & TV Bağlantısı
          </h1>
          <form method="dialog">
            <button type="submit" className="btn btn-sm" autoFocus>
              Kapat
            </button>
          </form>
        </div>

        <p style={{ fontSize: 13, color: 'var(--text-muted)', marginTop: 0 }}>
          Aynı Wi-Fi ağındaki <strong>iPad</strong>, iPhone veya akıllı TV&apos;den QR kodu
          okutun. iPad Safari&apos;de <strong>Paylaş → Ana Ekrana Ekle</strong> yaparsanız tam
          ekran yerel uygulama gibi açılır.
        </p>

        <div className="qr-grid">
          <div className="card" style={{ textAlign: 'center' }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>
              📱 iPad Tam Uygulama
            </div>
            {studioQr && (
              <img
                src={studioQr}
                alt="iPad Studio QR"
                style={{ width: 145, height: 145, borderRadius: 10 }}
              />
            )}
            <div style={{ fontSize: 11, color: '#4ade80', wordBreak: 'break-all', marginTop: 8 }}>
              {serverInfo?.studioUrl}
            </div>
            <div style={{ fontSize: 11, color: 'var(--text-muted)', marginTop: 6 }}>
              Remote Play + Ses + Altyazı (Doğrudan iPad&apos;den oyna)
            </div>
          </div>

          <div className="card" style={{ textAlign: 'center' }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>
              🎧 iPad Sadece Ses
            </div>
            {audioQr && (
              <img
                src={audioQr}
                alt="iPad Audio Only QR"
                style={{ width: 145, height: 145, borderRadius: 10 }}
              />
            )}
            <div style={{ fontSize: 11, color: '#f472b6', wordBreak: 'break-all', marginTop: 8 }}>
              {serverInfo?.audioUrl}
            </div>
            <a
              href="/audio"
              target="_blank"
              rel="noreferrer"
              className="btn btn-sm"
              style={{ marginTop: 8, textDecoration: 'none' }}
            >
              Ses Sayfasını Aç
            </a>
          </div>

          <div className="card" style={{ textAlign: 'center' }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>
              💬 İkinci Ekran Altyazı
            </div>
            {companionQr && (
              <img
                src={companionQr}
                alt="Companion QR"
                style={{ width: 145, height: 145, borderRadius: 10 }}
              />
            )}
            <div style={{ fontSize: 11, color: 'var(--cyan)', wordBreak: 'break-all', marginTop: 8 }}>
              {serverInfo?.companionUrl}
            </div>
            <a
              href="/companion"
              target="_blank"
              rel="noreferrer"
              className="btn btn-sm"
              style={{ marginTop: 8, textDecoration: 'none' }}
            >
              Yeni Sekmede Aç
            </a>
          </div>

          <div className="card" style={{ textAlign: 'center' }}>
            <div style={{ fontWeight: 700, fontSize: 13.5, marginBottom: 8 }}>
              📺 Şeffaf TV / OBS Katmanı
            </div>
            {overlayQr && (
              <img
                src={overlayQr}
                alt="Overlay QR"
                style={{ width: 145, height: 145, borderRadius: 10 }}
              />
            )}
            <div style={{ fontSize: 11, color: 'var(--amber)', wordBreak: 'break-all', marginTop: 8 }}>
              {serverInfo?.overlayUrl}
            </div>
            <a
              href="/overlay"
              target="_blank"
              rel="noreferrer"
              className="btn btn-sm"
              style={{ marginTop: 8, textDecoration: 'none' }}
            >
              Katmanı Aç
            </a>
          </div>
        </div>
      </dialog>

      {/* Pure Black OLED Audio-Only Mode Overlay (works on both iPad and Mac) */}
      {audioOnlyMode && !audioBlackout && (
        <div className="audio-only-overlay">
          <header className="row-between" style={{ width: '100%', maxWidth: 520 }}>
            <span className="pill live">
              <Headphones size={13} /> Sadece Ses Modu Aktif
            </span>
            <button type="button" className="btn btn-sm" onClick={exitAudioOnlyMode}>
              Normal Moda Dön
            </button>
          </header>

          <div className="audio-only-center">
            <div
              className={`audio-ring ${!isMuted || relayToIpad ? 'active' : ''}`}
              style={{ transform: `scale(${1 + audioLevel * 0.14})` }}
            >
              <Headphones size={48} color="#4ade80" />
            </div>

            <h2 style={{ margin: '18px 0 6px', fontSize: 21 }}>Xbox Sadece Ses Aktarımı</h2>
            <p
              style={{
                margin: 0,
                maxWidth: 400,
                textAlign: 'center',
                fontSize: 13,
                color: 'var(--text-muted)',
                lineHeight: 1.5,
              }}
            >
              Arka plan kalp atışı ve kilit ekranı medya oturumu aktif. Ekranı tam karartabilir veya
              sesi Wi-Fi üzerinden iPad&apos;deki <code>/audio</code> sayfasına aktarabilirsiniz.
            </p>

            <div className="audio-controls-panel">
              <div className="row-between" style={{ gap: 10 }}>
                <button
                  type="button"
                  className="btn"
                  onClick={() => (isMuted || audioBlocked ? unlockAudio() : setIsMuted(true))}
                >
                  {isMuted || audioBlocked ? (
                    <VolumeX size={16} color="#f87171" />
                  ) : (
                    <Volume2 size={16} color="#4ade80" />
                  )}
                  {isMuted || audioBlocked ? 'Bu Cihaz: Sessiz' : 'Bu Cihaz: Sesli'}
                </button>
                <input
                  type="range"
                  min={0}
                  max={1}
                  step={0.05}
                  value={isMuted ? 0 : volume}
                  aria-label="Ses Seviyesi"
                  style={{ flex: 1 }}
                  onChange={(e) => {
                    const v = Number(e.target.value)
                    setVolume(v)
                    if (v > 0 && isMuted) unlockAudio()
                    if (v === 0) setIsMuted(true)
                  }}
                />
              </div>

              <div className="row-between" style={{ gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className={`btn ${relayToIpad ? 'btn-xbox' : ''}`}
                  style={{ flex: 1 }}
                  onClick={toggleRelayToIpad}
                >
                  <Radio size={15} />
                  {relayToIpad
                    ? `iPad Yayını Açık (${relayReceivers})`
                    : "iPad'e Ses Aktar (Wi-Fi)"}
                </button>
                {relayToIpad && !isMuted && (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setIsMuted(true)}
                  >
                    Sadece iPad Çalsın
                  </button>
                )}
              </div>

              <div className="row-between" style={{ gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ flex: 1 }}
                  onClick={() => setAudioBlackout(true)}
                >
                  <Moon size={15} /> Ekranı Tam Karart
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => setTranslating((t) => !t)}
                >
                  {translating ? <Pause size={14} /> : <Play size={14} />}
                  {translating ? 'OCR: Aktif' : 'OCR: Durdu'}
                </button>
              </div>
            </div>
          </div>

          <div style={{ fontSize: 12, color: 'var(--text-dim)' }}>
            iPad ses adresi: {serverInfo?.audioUrl || '/audio'}
          </div>
        </div>
      )}

      {audioOnlyMode && audioBlackout && (
        <div
          className="audio-blackout"
          onClick={() => setAudioBlackout(false)}
          role="button"
          tabIndex={0}
          aria-label="Ekranı uyandırmak için dokun"
        >
          {translating && currentSub && (
            <div className="audio-blackout-sub">{currentSub.turkish}</div>
          )}
          <div className="audio-blackout-hint">
            🎧 Sadece Ses Modu · Kontroller için ekrana dokun
          </div>
        </div>
      )}
    </div>
  )
}
