import React, { useRef } from 'react'
import type { RegionId, RoiBox } from '@shared/types'

interface Props {
  rois: RoiBox[]
  visible: boolean
  onChange: (next: RoiBox[]) => void
}

export const RoiOverlayEditor: React.FC<Props> = ({ rois, visible, onChange }) => {
  const containerRef = useRef<HTMLDivElement>(null)

  if (!visible) return null

  const startDrag = (
    e: React.PointerEvent,
    id: RegionId,
    mode: 'move' | 'resize'
  ) => {
    e.preventDefault()
    e.stopPropagation()
    const container = containerRef.current
    if (!container) return

    const rect = container.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    const target = rois.find((r) => r.id === id)
    if (!target) return

    const orig = { ...target }
    const el = e.currentTarget as HTMLElement
    el.setPointerCapture(e.pointerId)

    const onMove = (ev: PointerEvent) => {
      const dx = (ev.clientX - startX) / rect.width
      const dy = (ev.clientY - startY) / rect.height

      const updated = rois.map((box) => {
        if (box.id !== id) return box
        if (mode === 'move') {
          const nx = Math.max(0, Math.min(1 - orig.w, orig.x + dx))
          const ny = Math.max(0, Math.min(1 - orig.h, orig.y + dy))
          return { ...box, x: Number(nx.toFixed(4)), y: Number(ny.toFixed(4)) }
        } else {
          const nw = Math.max(0.12, Math.min(1 - orig.x, orig.w + dx))
          const nh = Math.max(0.05, Math.min(1 - orig.y, orig.h + dy))
          return { ...box, w: Number(nw.toFixed(4)), h: Number(nh.toFixed(4)) }
        }
      })
      onChange(updated)
    }

    const onUp = (ev: PointerEvent) => {
      try {
        el.releasePointerCapture(ev.pointerId)
      } catch {
        // ignore if already released on iPad Safari
      }
      el.removeEventListener('pointermove', onMove)
      el.removeEventListener('pointerup', onUp)
      el.removeEventListener('pointercancel', onUp)
    }

    el.addEventListener('pointermove', onMove)
    el.addEventListener('pointerup', onUp)
    el.addEventListener('pointercancel', onUp)
  }

  return (
    <div ref={containerRef} className="roi-layer">
      {rois
        .filter((r) => r.enabled)
        .map((roi) => (
          <div
            key={roi.id}
            className={`roi-box region-${roi.id}`}
            style={{
              left: `${roi.x * 100}%`,
              top: `${roi.y * 100}%`,
              width: `${roi.w * 100}%`,
              height: `${roi.h * 100}%`,
            }}
            onPointerDown={(e) => startDrag(e, roi.id, 'move')}
          >
            <div className="roi-label">{roi.label}</div>
            <div
              className="roi-handle"
              title="Boyutlandırmak için sürükle"
              onPointerDown={(e) => startDrag(e, roi.id, 'resize')}
            />
          </div>
        ))}
    </div>
  )
}
