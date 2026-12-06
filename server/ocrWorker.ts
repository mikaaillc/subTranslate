import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'

export interface OcrResult {
  text: string
  lines: Array<{ text: string; confidence: number; y: number }>
  confidence: number
  ms: number
  error?: string | null
}

interface PendingJob {
  resolve: (res: OcrResult) => void
  reject: (err: Error) => void
  timer: NodeJS.Timeout
}

export class NativeVisionOcrWorker {
  private binaryPath: string
  private proc: ChildProcessWithoutNullStreams | null = null
  private nextId = 1
  private pending = new Map<number, PendingJob>()
  private available = false

  constructor() {
    this.binaryPath = path.resolve(process.cwd(), 'ocr/vision-ocr')
    this.available = fs.existsSync(this.binaryPath)
    if (this.available) {
      this.startProcess()
    }
  }

  isAvailable(): boolean {
    if (!this.available) {
      this.available = fs.existsSync(this.binaryPath)
    }
    return this.available
  }

  private startProcess() {
    if (this.proc) return
    if (!fs.existsSync(this.binaryPath)) {
      this.available = false
      return
    }

    const child = spawn(this.binaryPath, [], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const rl = readline.createInterface({ input: child.stdout })
    rl.on('line', (line) => {
      if (!line.trim()) return
      try {
        const parsed = JSON.parse(line) as OcrResult & { id: number }
        const job = this.pending.get(parsed.id)
        if (job) {
          clearTimeout(job.timer)
          this.pending.delete(parsed.id)
          job.resolve({
            text: parsed.text || '',
            lines: parsed.lines || [],
            confidence: parsed.confidence || 0,
            ms: parsed.ms || 0,
            error: parsed.error || null,
          })
        }
      } catch {
        // Ignore non-JSON lines
      }
    })

    child.stderr.on('data', (chunk) => {
      const msg = chunk.toString().trim()
      if (msg) console.error('[VisionOCR stderr]', msg)
    })

    child.on('exit', () => {
      this.proc = null
      for (const [id, job] of this.pending.entries()) {
        clearTimeout(job.timer)
        job.reject(new Error('OCR worker exited unexpectedly'))
        this.pending.delete(id)
      }
    })

    this.proc = child
    this.available = true
  }

  recognize(
    imageBase64: string,
    opts?: { mode?: 'fast' | 'accurate'; boostContrast?: boolean; region?: string }
  ): Promise<OcrResult> {
    if (!this.isAvailable()) {
      return Promise.reject(new Error('macOS Vision OCR binary bulunamadı. `npm run build:ocr` çalıştırın.'))
    }
    if (!this.proc || this.proc.killed) {
      this.startProcess()
    }
    if (!this.proc) {
      return Promise.reject(new Error('Vision OCR başlatılamadı'))
    }

    const id = this.nextId++
    const payload = JSON.stringify({
      id,
      imageBase64,
      mode: opts?.mode ?? 'accurate',
      boostContrast: opts?.boostContrast ?? true,
      region: opts?.region ?? 'subtitle',
    })

    return new Promise<OcrResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error('OCR zaman aşımı'))
      }, 5000)

      this.pending.set(id, { resolve, reject, timer })
      this.proc!.stdin.write(payload + '\n')
    })
  }

  shutdown() {
    if (this.proc) {
      this.proc.kill()
      this.proc = null
    }
  }
}
