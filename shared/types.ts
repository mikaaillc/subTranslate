export type RegionId = 'subtitle' | 'objective' | 'phone'

export interface RoiBox {
  id: RegionId
  label: string
  enabled: boolean
  /** Normalized 0..1 coordinates relative to video frame */
  x: number
  y: number
  w: number
  h: number
}

export type TranslationEngine = 'free' | 'gemini' | 'groq' | 'deepl' | 'ollama'

export type SubtitleSource = 'pack' | 'cache' | 'free' | 'gemini' | 'groq' | 'deepl' | 'ollama' | 'manual'

export interface SubtitleEvent {
  id: string
  region: RegionId
  english: string
  turkish: string
  speaker?: string
  speakerColor?: string
  source: SubtitleSource
  packName?: string
  matchType?: 'exact' | 'fuzzy' | 'live'
  similarity?: number
  ocrMs: number
  translateMs: number
  totalMs: number
  timestamp: number
}

export interface ClearRegionEvent {
  region: RegionId
  timestamp: number
}

export interface XboxConsoleInfo {
  deviceName: string
  serverId: string
  powerState: string
  consoleType: string
  playPath: string
  outOfHomeWarning?: boolean
  wirelessWarning?: boolean
}

export interface XboxRegionInfo {
  name: string
  baseUri: string
  isDefault: boolean
}

export interface XboxAuthStatus {
  authenticated: boolean
  hasXHomeToken: boolean
  regionName?: string
  regionHost?: string
  preferredRegionUri?: string
  regions?: XboxRegionInfo[]
  method?: string
  error?: string
  pendingAuth?: {
    type: 'device_code' | 'redirect'
    url: string
    userCode?: string
    message: string
  }
}

export interface AppSettings {
  engine: TranslationEngine
  geminiApiKey: string
  geminiModel: string
  groqApiKey: string
  groqModel: string
  deeplApiKey: string
  deeplPro: boolean
  ollamaUrl: string
  ollamaModel: string
  ocrMode: 'fast' | 'accurate'
  ocrIntervalMs: number
  videoBitrateKbps: number
  boostContrast: boolean
  autoSaveToPack: boolean
  fuzzyThreshold: number
  overlayFontSize: number
  overlayBgOpacity: number
  overlayShowOriginal: boolean
  overlayBottomOffset: number
}

export interface RoiConfigState {
  rois: RoiBox[]
  hidden: boolean
}

export interface PackEntry {
  en: string
  tr: string
  pack: string
  source?: string
  hitCount?: number
  updatedAt?: number
}

export interface PackStats {
  totalLines: number
  learnedCount: number
  totalReuseHits: number
  dbPath: string
  dbSizeBytes: number
  packs: Array<{
    id: string
    name: string
    count: number
    editable: boolean
  }>
  sessionHits: {
    pack: number
    cache: number
    live: number
  }
}

export interface ServerInfo {
  port: number
  lanIp: string
  studioUrl: string
  companionUrl: string
  overlayUrl: string
  audioUrl: string
  ocrAvailable: boolean
  ocrEngine: string
}

export type WsServerMessage =
  | { type: 'subtitle'; payload: SubtitleEvent }
  | { type: 'clear'; payload: ClearRegionEvent }
  | { type: 'history'; payload: SubtitleEvent[] }
  | { type: 'settings'; payload: Pick<AppSettings, 'overlayFontSize' | 'overlayBgOpacity' | 'overlayShowOriginal' | 'overlayBottomOffset'> }
  | { type: 'stats'; payload: PackStats['sessionHits'] }
  | { type: 'audio_relay'; payload: { active: boolean; receivers: number } }
