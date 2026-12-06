import type { RegionId, RoiBox } from '@shared/types'

interface RegionCanvases {
  diffCanvas: HTMLCanvasElement
  diffCtx: CanvasRenderingContext2D
  cropCanvas: HTMLCanvasElement
  cropCtx: CanvasRenderingContext2D
}

/**
 * Per-Region Isolated Diffing + Ultra-Light JPEG Strip Cropper (iPadOS WKWebView Safe)
 * - Gives EVERY region (`subtitle`, `objective`, `phone`) its OWN isolated diffCanvas & cropCanvas
 *   so overlapping captures can NEVER wipe or corrupt another region's canvas!
 * - Uses tiny diff grids (`128x28` for subtitles, `64x36` for secondary boxes) and compact JPEG
 *   crop strips (`<=896px` / `<=768px`, quality `0.85`), minimizing WebKit GPUProcess CVPixelBuffer
 *   readback overhead so live WebRTC `<video>` NEVER freezes and 16ms Frame Acks NEVER stall!
 */
export class FrameCaptureEngine {
  private canvases = new Map<RegionId, RegionCanvases>()
  private prevMasks = new Map<RegionId, Uint8Array>()
  private emptyStreak = new Map<RegionId, number>()
  private lastSentAt = new Map<RegionId, number>()

  private readonly subDiffW = 128
  private readonly subDiffH = 28
  private readonly boxDiffW = 64
  private readonly boxDiffH = 36

  private getCanvases(region: RegionId): RegionCanvases {
    let pair = this.canvases.get(region)
    if (!pair) {
      const diffCanvas = document.createElement('canvas')
      const diffCtx = diffCanvas.getContext('2d', { willReadFrequently: true })
      const cropCanvas = document.createElement('canvas')
      const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true })
      if (!diffCtx || !cropCtx) throw new Error('2D canvas kullanılamıyor')
      pair = { diffCanvas, diffCtx, cropCanvas, cropCtx }
      this.canvases.set(region, pair)
    }
    return pair
  }

  reset() {
    this.prevMasks.clear()
    this.emptyStreak.clear()
    this.lastSentAt.clear()
  }

  captureRegionIfChanged(
    video: HTMLVideoElement,
    roi: RoiBox,
    force = false
  ): { changed: boolean; imageBase64?: string } {
    if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
      return { changed: false }
    }

    const sx = Math.max(0, Math.round(roi.x * video.videoWidth))
    const sy = Math.max(0, Math.round(roi.y * video.videoHeight))
    const sw = Math.max(20, Math.min(video.videoWidth - sx, Math.round(roi.w * video.videoWidth)))
    const sh = Math.max(16, Math.min(video.videoHeight - sy, Math.round(roi.h * video.videoHeight)))
    if (sw < 16 || sh < 12) return { changed: false }

    const { diffCanvas, diffCtx, cropCanvas, cropCtx } = this.getCanvases(roi.id)
    const isSub = roi.id === 'subtitle'
    const now = performance.now()
    const sinceLast = now - (this.lastSentAt.get(roi.id) ?? 0)
    const prevMask = this.prevMasks.get(roi.id)

    if (isSub) {
      if (diffCanvas.width !== this.subDiffW) diffCanvas.width = this.subDiffW
      if (diffCanvas.height !== this.subDiffH) diffCanvas.height = this.subDiffH
      diffCtx.drawImage(video, sx, sy, sw, sh, 0, 0, this.subDiffW, this.subDiffH)
      const imgData = diffCtx.getImageData(0, 0, this.subDiffW, this.subDiffH).data
      const totalPixels = this.subDiffW * this.subDiffH
      const mask = new Uint8Array(totalPixels)

      let textPixelCount = 0
      for (let i = 0, p = 0; i < totalPixels; i++, p += 4) {
        const r = imgData[p]
        const g = imgData[p + 1]
        const b = imgData[p + 2]
        const luma = (r * 77 + g * 150 + b * 29) >> 8
        const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b)
        const minC = r < g ? (r < b ? r : b) : (g < b ? g : b)
        if (luma >= 112 || (maxC >= 135 && maxC - minC >= 28)) {
          mask[i] = 1
          textPixelCount++
        }
      }

      const isNowEmpty = textPixelCount < 1
      const prevStreak = this.emptyStreak.get(roi.id) ?? 0

      if (!force) {
        if (isNowEmpty) {
          if (prevStreak >= 4 && sinceLast < 450) {
            return { changed: false }
          }
        } else if (prevMask && prevMask.length === totalPixels && prevStreak === 0) {
          let diffBits = 0
          for (let i = 0; i < totalPixels; i++) {
            if (mask[i] !== prevMask[i]) diffBits++
          }
          if (diffBits < 2 && sinceLast < 320) {
            return { changed: false }
          }
        }
      }

      this.prevMasks.set(roi.id, mask)
      this.emptyStreak.set(roi.id, isNowEmpty ? Math.min(10, prevStreak + 1) : 0)
      this.lastSentAt.set(roi.id, now)
    } else {
      if (diffCanvas.width !== this.boxDiffW) diffCanvas.width = this.boxDiffW
      if (diffCanvas.height !== this.boxDiffH) diffCanvas.height = this.boxDiffH
      diffCtx.drawImage(video, sx, sy, sw, sh, 0, 0, this.boxDiffW, this.boxDiffH)
      const imgData = diffCtx.getImageData(0, 0, this.boxDiffW, this.boxDiffH).data
      const totalPixels = this.boxDiffW * this.boxDiffH
      const buckets = new Uint8Array(totalPixels)

      for (let i = 0, p = 0; i < totalPixels; i++, p += 4) {
        const luma = (imgData[p] * 77 + imgData[p + 1] * 150 + imgData[p + 2] * 29) >> 8
        buckets[i] = luma >> 4
      }

      if (!force && prevMask && prevMask.length === totalPixels) {
        let changedCells = 0
        for (let i = 0; i < totalPixels; i++) {
          if (Math.abs(buckets[i] - prevMask[i]) >= 2) changedCells++
        }
        const changeRatio = changedCells / totalPixels
        if (changeRatio < 0.015 && sinceLast < 1400) {
          return { changed: false }
        }
      }

      this.prevMasks.set(roi.id, buckets)
      this.lastSentAt.set(roi.id, now)
    }

    // Compact JPEG strip: ~896px wide for subtitles, ~768px for extra boxes (razor-sharp for Apple Vision, <1.5ms encode!)
    const maxW = isSub ? 896 : 768
    const scale = Math.min(1, maxW / sw)
    const outW = Math.max(32, Math.round(sw * scale))
    const outH = Math.max(20, Math.round(sh * scale))
    if (cropCanvas.width !== outW) cropCanvas.width = outW
    if (cropCanvas.height !== outH) cropCanvas.height = outH

    cropCtx.drawImage(video, sx, sy, sw, sh, 0, 0, outW, outH)
    const imageBase64 = cropCanvas.toDataURL('image/jpeg', 0.85)
    return { changed: true, imageBase64 }
  }
}
