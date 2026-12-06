/**
 * Built-in GTA 6 Vice City / Leonida Demo Simulator
 * Generates a real 1280x720 MediaStream with realistic Rockstar-style subtitles
 * (mixing lines from the Starter Pack AND brand-new lines to test live fallback + auto-cache!).
 */

interface DemoBeat {
  subtitle: string
  objective?: string
  durationMs: number
}

const DEMO_SCRIPT: DemoBeat[] = [
  {
    subtitle: 'Lucia: Bad luck, I guess.',
    objective: 'Go to the safehouse.',
    durationMs: 3600,
  },
  {
    subtitle: "Jason: The only way we're gonna get through this is by sticking together.",
    objective: 'Go to the safehouse.',
    durationMs: 4200,
  },
  {
    subtitle: 'Lucia: Trust?',
    objective: 'Press Y to enter vehicle.',
    durationMs: 2800,
  },
  {
    subtitle: 'Jason: Trust.',
    objective: 'Press Y to enter vehicle.',
    durationMs: 2800,
  },
  {
    subtitle: 'Jason: Half the Vice City PD is swarming Ocean Beach right now.',
    objective: 'Lose the cops.',
    durationMs: 4500,
  },
  {
    subtitle: 'Lucia: Keep your head down and take the alley behind the neon motel!',
    objective: 'Lose the cops.',
    durationMs: 4500,
  },
  {
    subtitle: 'We got company.',
    objective: 'Stay out of sight of the cops.',
    durationMs: 3200,
  },
  {
    subtitle: 'Lucia: If we pull off this Leonida Keys job, we never have to look back.',
    objective: 'Stay out of sight of the cops.',
    durationMs: 4600,
  },
]

export class Gta6DemoSimulator {
  private canvas: HTMLCanvasElement
  private ctx: CanvasRenderingContext2D
  private rafId = 0
  private running = false
  private beatIndex = 0
  private beatStartedAt = 0

  constructor() {
    this.canvas = document.createElement('canvas')
    this.canvas.width = 1280
    this.canvas.height = 720
    const ctx = this.canvas.getContext('2d')
    if (!ctx) throw new Error('Demo canvas oluşturulamadı')
    this.ctx = ctx
  }

  start(): MediaStream {
    this.running = true
    this.beatIndex = 0
    this.beatStartedAt = performance.now()
    this.drawLoop()
    return this.canvas.captureStream(15)
  }

  stop() {
    this.running = false
    if (this.rafId) cancelAnimationFrame(this.rafId)
  }

  private drawLoop = () => {
    if (!this.running) return
    const now = performance.now()
    const beat = DEMO_SCRIPT[this.beatIndex]
    if (now - this.beatStartedAt > beat.durationMs) {
      this.beatIndex = (this.beatIndex + 1) % DEMO_SCRIPT.length
      this.beatStartedAt = now
    }

    const active = DEMO_SCRIPT[this.beatIndex]
    const ctx = this.ctx
    const w = 1280
    const h = 720
    const t = now * 0.001

    // Atmospheric Vice City night gradient
    const sky = ctx.createLinearGradient(0, 0, 0, h)
    sky.addColorStop(0, '#090b1a')
    sky.addColorStop(0.55, '#1b1132')
    sky.addColorStop(0.78, '#3b153c')
    sky.addColorStop(1, '#090c12')
    ctx.fillStyle = sky
    ctx.fillRect(0, 0, w, h)

    // Subtle Vice neon horizon glow
    const glowX = w * 0.5 + Math.sin(t * 0.6) * 140
    const glow = ctx.createRadialGradient(glowX, h * 0.52, 20, glowX, h * 0.52, 360)
    glow.addColorStop(0, 'rgba(244, 114, 182, 0.28)')
    glow.addColorStop(0.5, 'rgba(56, 189, 248, 0.14)')
    glow.addColorStop(1, 'rgba(0, 0, 0, 0)')
    ctx.fillStyle = glow
    ctx.fillRect(0, 0, w, h)

    // Stylized silhouette skyline
    ctx.fillStyle = '#0c0f1a'
    const buildings = [
      [40, 290, 90],
      [145, 220, 75],
      [235, 310, 110],
      [360, 250, 85],
      [880, 260, 95],
      [990, 200, 80],
      [1085, 290, 120],
    ]
    for (const [bx, by, bw] of buildings) {
      ctx.fillRect(bx, by, bw, h - by)
    }

    // Road perspective
    ctx.fillStyle = '#11141d'
    ctx.fillRect(0, h * 0.72, w, h * 0.28)
    ctx.strokeStyle = 'rgba(245, 185, 66, 0.35)'
    ctx.lineWidth = 4
    ctx.setLineDash([28, 24])
    ctx.lineDashOffset = -t * 90
    ctx.beginPath()
    ctx.moveTo(w / 2, h * 0.72)
    ctx.lineTo(w / 2, h)
    ctx.stroke()
    ctx.setLineDash([])

    // Watermark badge (top-right)
    ctx.fillStyle = 'rgba(0,0,0,0.55)'
    ctx.fillRect(w - 265, 18, 245, 34)
    ctx.fillStyle = '#94a3b8'
    ctx.font = '600 15px -apple-system, sans-serif'
    ctx.textAlign = 'right'
    ctx.fillText('GTA VI • XBOX DEMO STREAM', w - 32, 41)

    // Top-left Rockstar mission/help box
    if (active.objective) {
      ctx.fillStyle = 'rgba(8, 10, 15, 0.84)'
      ctx.fillRect(32, 30, 420, 56)
      ctx.fillStyle = '#f8fafc'
      ctx.font = '600 22px -apple-system, Helvetica Neue, sans-serif'
      ctx.textAlign = 'left'
      ctx.fillText(active.objective, 48, 66)
    }

    // Bottom-center GTA-style English subtitle (inside default ROI box)
    ctx.font = '700 30px -apple-system, Helvetica Neue, sans-serif'
    ctx.textAlign = 'center'
    const textW = Math.min(w - 180, ctx.measureText(active.subtitle).width + 48)
    ctx.fillStyle = 'rgba(0, 0, 0, 0.65)'
    ctx.fillRect((w - textW) / 2, h - 118, textW, 56)

    ctx.lineWidth = 5
    ctx.strokeStyle = '#000000'
    ctx.strokeText(active.subtitle, w / 2, h - 80, w - 160)
    ctx.fillStyle = '#ffffff'
    ctx.fillText(active.subtitle, w / 2, h - 80, w - 160)

    this.rafId = requestAnimationFrame(this.drawLoop)
  }
}
