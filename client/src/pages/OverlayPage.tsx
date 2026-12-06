import React, { useEffect, useState } from 'react'
import type { SubtitleEvent, WsServerMessage } from '@shared/types'

export const OverlayPage: React.FC = () => {
  const [currentSub, setCurrentSub] = useState<SubtitleEvent | null>(null)
  const [currentObj, setCurrentObj] = useState<SubtitleEvent | null>(null)
  const [styleCfg, setStyleCfg] = useState({
    overlayFontSize: 34,
    overlayBgOpacity: 0.74,
    overlayShowOriginal: true,
    overlayBottomOffset: 48,
  })

  useEffect(() => {
    document.body.classList.add('overlay-mode')
    return () => document.body.classList.remove('overlay-mode')
  }, [])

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
          if (msg.type === 'settings') {
            setStyleCfg(msg.payload)
          } else if (msg.type === 'history') {
            const lastSub = [...msg.payload].reverse().find((x) => x.region === 'subtitle')
            const lastObj = [...msg.payload].reverse().find((x) => x.region === 'objective')
            if (lastSub) setCurrentSub(lastSub)
            if (lastObj) setCurrentObj(lastObj)
          } else if (msg.type === 'subtitle') {
            if (msg.payload.region === 'subtitle') setCurrentSub(msg.payload)
            if (msg.payload.region === 'objective') setCurrentObj(msg.payload)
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
      if (timer) clearTimeout(timer)
      ws?.close()
    }
  }, [])

  return (
    <div
      className="overlay-page"
      style={{ paddingBottom: `${styleCfg.overlayBottomOffset}px` }}
    >
      {currentObj && (
        <div className="overlay-objective">{currentObj.turkish}</div>
      )}

      {currentSub && (
        <div
          className="overlay-subtitle-box"
          style={{
            background: `rgba(8, 10, 14, ${styleCfg.overlayBgOpacity})`,
          }}
        >
          <div
            style={{
              fontSize: `${styleCfg.overlayFontSize}px`,
              fontWeight: 800,
              lineHeight: 1.25,
              color: '#ffffff',
            }}
          >
            {currentSub.speaker && (
              <span
                style={{
                  color: currentSub.speakerColor || '#f5b942',
                  marginRight: 10,
                }}
              >
                {currentSub.speaker}:
              </span>
            )}
            {currentSub.turkish}
          </div>
          {styleCfg.overlayShowOriginal && (
            <div
              style={{
                marginTop: 6,
                fontSize: `${Math.max(14, Math.round(styleCfg.overlayFontSize * 0.45))}px`,
                color: 'rgba(255, 255, 255, 0.72)',
                fontWeight: 500,
              }}
            >
              {currentSub.english}
            </div>
          )}
        </div>
      )}
    </div>
  )
}
