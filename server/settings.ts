import fs from 'node:fs'
import path from 'node:path'
import type { AppSettings } from '../shared/types.js'

const DATA_DIR = path.resolve(process.cwd(), 'data')
const SETTINGS_PATH = path.join(DATA_DIR, 'settings.json')

export const DEFAULT_SETTINGS: AppSettings = {
  engine: 'free',
  geminiApiKey: process.env.GEMINI_API_KEY || '',
  geminiModel: 'gemini-2.5-flash',
  groqApiKey: process.env.GROQ_API_KEY || '',
  groqModel: 'qwen/qwen3.8-27b',
  deeplApiKey: process.env.DEEPL_API_KEY || '',
  deeplPro: false,
  ollamaUrl: 'http://127.0.0.1:11434',
  ollamaModel: 'gemma3:4b',
  ocrMode: 'accurate',
  ocrIntervalMs: 350,
  videoBitrateKbps: 4000,
  boostContrast: true,
  autoSaveToPack: true,
  fuzzyThreshold: 0.87,
  overlayFontSize: 34,
  overlayBgOpacity: 0.72,
  overlayShowOriginal: true,
  overlayBottomOffset: 48,
}

export class SettingsManager {
  private settings: AppSettings

  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    this.settings = this.load()
  }

  private load(): AppSettings {
    try {
      if (fs.existsSync(SETTINGS_PATH)) {
        const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8'))
        const merged = { ...DEFAULT_SETTINGS, ...raw }
        if (merged.groqModel === 'llama-3.3-70b-versatile' || merged.groqModel === 'llama-3.1-70b-versatile') {
          merged.groqModel = 'qwen/qwen3.8-27b'
        }
        if (typeof merged.videoBitrateKbps === 'number' && merged.videoBitrateKbps > 0 && merged.videoBitrateKbps <= 3000) {
          merged.videoBitrateKbps = 4000
        }
        return merged
      }
    } catch {
      // Fallback to defaults
    }
    return { ...DEFAULT_SETTINGS }
  }

  get(): AppSettings {
    return { ...this.settings }
  }

  update(patch: Partial<AppSettings>): AppSettings {
    this.settings = { ...this.settings, ...patch }
    const tmp = SETTINGS_PATH + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2), 'utf8')
    fs.renameSync(tmp, SETTINGS_PATH)
    return this.get()
  }
}
