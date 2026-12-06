import React, { useEffect, useState } from 'react'
import { ArrowLeft, Radio, Sparkles, Wifi, WifiOff } from 'lucide-react'
import type { SubtitleEvent, WsServerMessage } from '@shared/types'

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
      return 'Düzenlendi'
    default:
      return 'Akıllı Ücretsiz'
  }
}

export const CompanionPage: React.FC = () => {
  const [connected, setConnected] = useState(false)
  const [currentSub, setCurrentSub] = useState<SubtitleEvent | null>(null)
  const [currentObj, setCurrentObj] = useState<SubtitleEvent | null>(null)
  const [history, setHistory] = useState<SubtitleEvent[]>([])
  const [showEnglish, setShowEnglish] = useState(true)

  // Keep phone/tablet screen awake while playing
  useEffect(() => {
    let lock: WakeLockSentinel | null = null
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: 'screen') => Promise<WakeLockSentinel> }
    }
    nav.wakeLock?.request('screen').then((sentinel) => {
      lock = sentinel
    }).catch(() => {})
    return () => {
      lock?.release().catch(() => {})
    }
  }, [])

  useEffect(() => {
    let ws: WebSocket | null = null
    let reconnectTimer: number | null = null
    let closed = false

    const connect = () => {
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
      ws = new WebSocket(`${proto}//${window.location.host}/ws`)

      ws.onopen = () => setConnected(true)
      ws.onclose = () => {
        setConnected(false)
        if (!closed) {
          reconnectTimer = window.setTimeout(connect, 1500)
        }
      }
      ws.onmessage = (ev) => {
        try {
          const msg = JSON.parse(ev.data) as WsServerMessage
          if (msg.type === 'history') {
            setHistory(msg.payload.slice().reverse())
            const lastSub = [...msg.payload].reverse().find((x) => x.region === 'subtitle')
            const lastObj = [...msg.payload].reverse().find((x) => x.region === 'objective')
            if (lastSub) setCurrentSub(lastSub)
            if (lastObj) setCurrentObj(lastObj)
          } else if (msg.type === 'subtitle') {
            if (msg.payload.region === 'subtitle') setCurrentSub(msg.payload)
            if (msg.payload.region === 'objective') setCurrentObj(msg.payload)
            setHistory((prev) => [msg.payload, ...prev].slice(0, 60))
          } else if (msg.type === 'clear') {
            if (msg.payload.region === 'subtitle') setCurrentSub(null)
            if (msg.payload.region === 'objective') setCurrentObj(null)
          }
        } catch {
          // ignore
        }
      }
    }

    connect()
    return () => {
      closed = true
      if (reconnectTimer) clearTimeout(reconnectTimer)
      ws?.close()
    }
  }, [])

  return (
    <div className="companion-page">
      <header className="row-between">
        <div className="row-between" style={{ gap: 10 }}>
          <a href="/" className="btn btn-sm" style={{ textDecoration: 'none' }}>
            <ArrowLeft size={14} /> Stüdyo
          </a>
          <span style={{ fontWeight: 700, fontSize: 15 }}>SubTranslate İkinci Ekran</span>
        </div>
        <div className="row-between" style={{ gap: 8 }}>
          <a href="/audio" className="btn btn-sm" style={{ textDecoration: 'none' }}>
            🎧 Sadece Ses
          </a>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => setShowEnglish((s) => !s)}
          >
            {showEnglish ? 'EN Gizle' : 'EN Göster'}
          </button>
          <span className={`pill ${connected ? 'live' : ''}`}>
            {connected ? <Wifi size={13} /> : <WifiOff size={13} />}
            {connected ? 'Canlı' : 'Bağlanıyor'}
          </span>
        </div>
      </header>

      {currentObj && (
        <div
          className="card"
          style={{
            borderColor: 'rgba(56, 189, 248, 0.35)',
            background: 'rgba(56, 189, 248, 0.08)',
            padding: '10px 14px',
          }}
        >
          <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--cyan)' }}>GÖREV / İPUCU</div>
          <div style={{ fontSize: 16, fontWeight: 700, marginTop: 2 }}>{currentObj.turkish}</div>
          {showEnglish && (
            <div style={{ fontSize: 12, color: 'var(--text-muted)', marginTop: 2 }}>
              {currentObj.english}
            </div>
          )}
        </div>
      )}

      <section className="companion-hero" aria-live="polite">
        {currentSub ? (
          <>
            <div className="row-between" style={{ justifyContent: 'center', gap: 8 }}>
              {currentSub.speaker && (
                <span
                  className="pill"
                  style={{
                    color: currentSub.speakerColor || '#fff',
                    borderColor: currentSub.speakerColor || 'var(--border)',
                  }}
                >
                  {currentSub.speaker}
                </span>
              )}
              <span className={`source-badge ${currentSub.source}`}>
                <Sparkles size={11} />
                {sourceLabel(currentSub.source)} · {currentSub.totalMs} ms
              </span>
            </div>
            <div className="companion-tr">{currentSub.turkish}</div>
            {showEnglish && <div className="companion-en">{currentSub.english}</div>}
          </>
        ) : (
          <div style={{ color: 'var(--text-muted)' }}>
            <Radio size={26} style={{ marginBottom: 8, opacity: 0.7 }} />
            <div style={{ fontWeight: 600 }}>Altyazı bekleniyor...</div>
            <div style={{ fontSize: 13, marginTop: 4 }}>
              Ana ekranda Xbox Remote Play veya Demo akışı açıkken çeviriler burada anlık görünür.
            </div>
          </div>
        )}
      </section>

      <section style={{ flex: 1 }}>
        <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-muted)', marginBottom: 8 }}>
          SON DİYALOGLAR ({history.length})
        </div>
        <div className="transcript-list">
          {history.map((item) => (
            <div key={item.id} className="transcript-item">
              <div className="transcript-tr">
                {item.speaker && (
                  <span style={{ color: item.speakerColor || 'var(--amber)', marginRight: 6 }}>
                    {item.speaker}:
                  </span>
                )}
                {item.turkish}
              </div>
              {showEnglish && <div className="transcript-en">{item.english}</div>}
              <div className="transcript-meta">
                <span className={`source-badge ${item.source}`}>{sourceLabel(item.source)}</span>
                <span>{item.totalMs} ms</span>
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  )
}
