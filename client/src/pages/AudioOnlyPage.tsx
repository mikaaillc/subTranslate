import React, { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  Headphones,
  Moon,
  Subtitles,
  Volume2,
  VolumeX,
  Wifi,
  WifiOff,
} from 'lucide-react'
import type { SubtitleEvent, WsServerMessage } from '@shared/types'
import { LanAudioReceiver } from '../lib/audioRelay'

export const AudioOnlyPage: React.FC = () => {
  const receiverRef = useRef<LanAudioReceiver | null>(null)
  const [listening, setListening] = useState(false)
  const [wsConnected, setWsConnected] = useState(false)
  const [senderActive, setSenderActive] = useState(false)
  const [muted, setMuted] = useState(false)
  const [volume, setVolume] = useState(1)
  const [level, setLevel] = useState(0)
  const [blackout, setBlackout] = useState(false)
  const [showSub, setShowSub] = useState(false)
  const [currentSub, setCurrentSub] = useState<SubtitleEvent | null>(null)

  // Keep screen awake while open (user can also tap Tam Karart or lock screen with MediaSession)
  useEffect(() => {
    if (!listening) return
    let lock: WakeLockSentinel | null = null
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> }
    }
    nav.wakeLock?.request('screen').then((s) => {
      lock = s
    }).catch(() => {})
    return () => {
      lock?.release().catch(() => {})
    }
  }, [listening])

  // Subscribe to /ws for sender status + optional live Turkish subtitle
  useEffect(() => {
    let ws: WebSocket | null = null
    let timer: number | null = null
    let closed = false

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      ws = new WebSocket(`${proto}//${window.location.host}/ws`)
      ws.onclose = () => {
        if (!closed) timer = window.setTimeout(connect, 1500)
      }
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage
          if (msg.type === 'audio_relay') {
            setSenderActive(msg.payload.active)
          } else if (msg.type === 'subtitle' && msg.payload.region === 'subtitle') {
            setCurrentSub(msg.payload)
          } else if (msg.type === 'clear' && msg.payload.region === 'subtitle') {
            setCurrentSub(null)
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
  }, [])

  useEffect(() => {
    return () => {
      receiverRef.current?.stop()
    }
  }, [])

  const startListening = () => {
    const rec = new LanAudioReceiver()
    rec.setVolume(volume)
    rec.setMuted(muted)
    rec.start({
      onConnected: (ok) => setWsConnected(ok),
      onLevel: (lv) => setLevel(lv),
    })
    receiverRef.current = rec
    setListening(true)
  }

  const stopListening = () => {
    receiverRef.current?.stop()
    receiverRef.current = null
    setListening(false)
    setWsConnected(false)
    setLevel(0)
    setBlackout(false)
  }

  const toggleMute = () => {
    const next = !muted
    setMuted(next)
    receiverRef.current?.setMuted(next)
  }

  const changeVolume = (v: number) => {
    setVolume(v)
    receiverRef.current?.setVolume(v)
    if (v > 0 && muted) {
      setMuted(false)
      receiverRef.current?.setMuted(false)
    }
  }

  if (blackout) {
    return (
      <div
        className="audio-blackout"
        onClick={() => setBlackout(false)}
        role="button"
        tabIndex={0}
        aria-label="Ekranı uyandırmak için dokun"
      >
        {showSub && currentSub && (
          <div className="audio-blackout-sub">{currentSub.turkish}</div>
        )}
        <div className="audio-blackout-hint">
          🎧 Sadece Ses Aktif · Kontroller için dokun
        </div>
      </div>
    )
  }

  return (
    <div className="audio-only-page">
      <header className="row-between" style={{ width: '100%', maxWidth: 520 }}>
        <a href="/" className="btn btn-sm" style={{ textDecoration: 'none' }}>
          <ArrowLeft size={14} /> Stüdyo
        </a>
        <span className={`pill ${wsConnected && senderActive ? 'live' : 'amber'}`}>
          {wsConnected ? <Wifi size={12} /> : <WifiOff size={12} />}
          {!listening
            ? 'Hazır'
            : senderActive
              ? 'Xbox Sesi Akıyor'
              : 'PC Ses Aktarımı Bekleniyor'}
        </span>
      </header>

      <main className="audio-only-center">
        <div
          className={`audio-ring ${listening && senderActive && !muted ? 'active' : ''}`}
          style={{
            transform: `scale(${1 + level * 0.14})`,
          }}
        >
          <Headphones size={48} color={listening ? '#4ade80' : '#f5b942'} />
        </div>

        <h1 style={{ margin: '18px 0 6px', fontSize: 22 }}>iPad Sadece Ses Modu</h1>
        <p style={{ margin: 0, maxWidth: 380, textAlign: 'center', fontSize: 13.5, color: 'var(--text-muted)', lineHeight: 1.5 }}>
          Mac&apos;te Xbox Remote Play açıkken <strong>iPad&apos;e Ses Aktar</strong> butonunu
          açın; bilgisayar veya iPad ekranını karartıp kilitleyerek sadece kulaklıktan/iPad&apos;den
          oyun sesini dinleyin.
        </p>

        {!listening ? (
          <button
            type="button"
            className="btn btn-primary"
            style={{ marginTop: 22, padding: '14px 28px', fontSize: 15, borderRadius: 14 }}
            onClick={startListening}
          >
            <Headphones size={18} /> Xbox Sesini Başlat
          </button>
        ) : (
          <div className="audio-controls-panel">
            <div className="row-between" style={{ gap: 10 }}>
              <button type="button" className="btn" onClick={toggleMute}>
                {muted ? <VolumeX size={16} color="#f87171" /> : <Volume2 size={16} color="#4ade80" />}
                {muted ? 'Sesi Aç' : 'Sessiz'}
              </button>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={muted ? 0 : volume}
                aria-label="Ses Seviyesi"
                style={{ flex: 1 }}
                onChange={(e) => changeVolume(Number(e.target.value))}
              />
            </div>

            <div className="row-between" style={{ gap: 8, marginTop: 12, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-primary"
                style={{ flex: 1 }}
                onClick={() => setBlackout(true)}
              >
                <Moon size={15} /> Ekranı Tam Karart
              </button>
              <button
                type="button"
                className={`btn ${showSub ? 'btn-xbox' : ''}`}
                onClick={() => setShowSub((s) => !s)}
              >
                <Subtitles size={15} />
                {showSub ? 'Altyazı: Açık' : 'Altyazı: Kapalı'}
              </button>
            </div>

            <button
              type="button"
              className="btn btn-danger"
              style={{ width: '100%', marginTop: 10 }}
              onClick={stopListening}
            >
              Ses Dinlemeyi Durdur
            </button>
          </div>
        )}

        {showSub && currentSub && (
          <div
            className="card"
            style={{
              marginTop: 18,
              width: '100%',
              maxWidth: 520,
              textAlign: 'center',
              background: 'rgba(18, 22, 32, 0.85)',
            }}
          >
            <div style={{ fontSize: 18, fontWeight: 700 }}>{currentSub.turkish}</div>
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 4 }}>
              {currentSub.english}
            </div>
          </div>
        )}
      </main>
    </div>
  )
}
