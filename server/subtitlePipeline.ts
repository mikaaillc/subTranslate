import { v4 as uuidv4 } from 'uuid'
import type { ClearRegionEvent, RegionId, SubtitleEvent } from '../shared/types.js'
import type { NativeVisionOcrWorker } from './ocrWorker.js'
import { normalizeKey, type SubtitlePackManager } from './packManager.js'
import type { SettingsManager } from './settings.js'
import type { LiveTranslator } from './translator.js'

const SPEAKER_COLORS: Record<string, string> = {
  jason: '#fde047',
  lucia: '#22d3ee',
  cal: '#fbbf24',
  boobie: '#fb923c',
  dre: '#a78bfa',
  brian: '#34d399',
  kyle: '#34d399',
  jeremy: '#fbbf24',
  dobbs: '#fb923c',
  kenton: '#a78bfa',
  police: '#60a5fa',
  polis: '#60a5fa',
  cop: '#60a5fa',
  dispatcher: '#93c5fd',
  officer: '#60a5fa',
  guard: '#f87171',
  güvenlik: '#f87171',
  'gang member': '#ef4444',
  'çete üyesi': '#ef4444',
}

const OCR_TYPO_FIXES: Array<[RegExp, string]> = [
  [/\bl'(m|ll|ve|d)\b/g, "I'$1"],
  [/(^|\s)\|(m|ll|ve|d)?(\s|'|$)/g, '$1I$2$3'],
  [/([A-Za-z])\/(t|s|m|ll|ve|re|d)\b/gi, "$1'$2"],
  [/\b(Move|Stop|Wait|Run|Help|Fuck|Shit|Hey|Whoa|Mattia)l(?=\s|$)/gi, '$1!'],
  [/\bvour\b/gi, 'your'],
  [/\bpersent\b/gi, 'percent'],
  [/\bokav\b/gi, 'okay'],
  [/\bfuckino\b/gi, 'fucking'],
  [/\btryina\b/gi, 'trying'],
  [/\b(conna|carna|corna)\b/gi, 'gonna'],
  [/\bgotte\b/gi, 'gotta'],
  [/\blat's\b/gi, "let's"],
  [/\bdant\b/gi, "don't"],
  [/\bthare\b/gi, 'there'],
  [/\btroucht\b/gi, 'thought'],
  [/\bchark\b/gi, 'shark'],
  [/\bspearaun\b|\bsopanaun\b|\bspearoun\b/gi, 'speargun'],
  [/\bblesdina\b/gi, 'bleeding'],
  [/\byour taut\b/gi, 'your fault'],
  [/\b(Babbs|Dabbs|Dobos)\b/g, 'Dobbs'],
  [/\b(Jereny|Jeromy|lerar|larem)\b/g, 'Jeremy'],
  [/\b(Kule|Kels)\b/g, 'Kyle'],
]

function getSpeakerColor(speaker: string): string {
  const lower = speaker.toLowerCase()
  if (SPEAKER_COLORS[lower]) return SPEAKER_COLORS[lower]
  const palette = ['#38bdf8', '#f472b6', '#fbbf24', '#34d399', '#a78bfa', '#fb923c']
  let hash = 0
  for (let i = 0; i < lower.length; i++) hash = (hash * 31 + lower.charCodeAt(i)) | 0
  return palette[Math.abs(hash) % palette.length]
}

const SPEAKER_TR: Record<string, string> = {
  local: 'Yerel',
  locals: 'Yerliler',
  cop: 'Polis',
  cops: 'Polisler',
  police: 'Polis',
  'police officer': 'Polis',
  officer: 'Memur',
  guard: 'Güvenlik',
  security: 'Güvenlik',
  'security guard': 'Güvenlik',
  'gang member': 'Çete Üyesi',
  'unknown language': 'Yabancı Dil',
  stranger: 'Yabancı',
  tourist: 'Turist',
  clerk: 'Tezgahtar',
  'store clerk': 'Tezgahtar',
  stylist: 'Kuaför',
  dispatch: 'Telsiz',
  dispatcher: 'Telsiz',
  driver: 'Sürücü',
  worker: 'İşçi',
  customer: 'Müşteri',
  bystander: 'Tanık',
  medic: 'Sağlıkçı',
  paramedic: 'Sağlıkçı',
  doctor: 'Doktor',
  bartender: 'Barmen',
  bouncer: 'Koruma',
  waiter: 'Garson',
  waitress: 'Garson',
  neighbor: 'Komşu',
  passenger: 'Yolcu',
  pedestrian: 'Yaya',
  woman: 'Kadın',
  man: 'Adam',
  guy: 'Adam',
  girl: 'Kız',
}

function parseSpeakerPrefix(text: string): { speaker?: string; body: string } {
  const match = text.match(/^([A-Z][A-Za-z0-9 .'-]{1,22}):\s+(.+)$/)
  if (match) {
    const raw = match[1].trim()
    const speaker = SPEAKER_TR[raw.toLowerCase()] || raw
    return { speaker, body: match[2].trim() }
  }
  return { body: text.trim() }
}

function cleanSingleSubtitleLine(rawLine: string): string {
  let out = rawLine
    .replace(/\s+/g, ' ')
    .replace(/^[|_~•·¡….\-]+|[|_~•·]+$/g, '')
    .replace(/(^|\s)\|(\s|'|$)/g, '$1I$2')
    .replace(/^rk:\s+/, 'Clerk: ')
    .replace(/^([A-Z][A-Za-z]{1,14});\s+/, '$1: ')
    .trim()

  const spMatch = out.match(/^(.+?)\s+([A-Z][A-Za-z.'-]{1,15}(?:\s+[A-Z][A-Za-z.'-]{1,15}){0,2}:\s+.+)$/)
  if (spMatch) {
    const prefix = spMatch[1]
    const hasDigits = /\d/.test(prefix)
    const lowerCount = (prefix.match(/[a-z]/g) || []).length
    const upperCount = (prefix.match(/[A-Z]/g) || []).length
    if ((prefix.length <= 16 && hasDigits) || (upperCount >= 3 && lowerCount <= 2)) {
      out = spMatch[2]
    }
  }
  out = out
    .replace(/^(?:[A-Za-z0-9_~-]{0,3}\d[A-Za-z0-9_~-]{1,5}\s+){1,2}/, '')
    .replace(/(?:\s+[A-Z]{3,10}){1,2}\s*$/, '')

  for (const [re, rep] of OCR_TYPO_FIXES) {
    out = out.replace(re, rep)
  }
  return out.replace(/\s+/g, ' ').trim()
}

function cleanOcrText(raw: string, region: RegionId): string {
  if (region !== 'subtitle') {
    return raw
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/[ \t]+/g, ' ')
          .replace(/^[|_~•·]+|[|_~•·]+$/g, '')
          .replace(/(^|\s)\|(\s|'|$)/g, '$1I$2')
          .trim()
      )
      .filter((l) => l.length > 0)
      .join('\n')
  }
  return cleanSingleSubtitleLine(raw)
}

const SPEAKER_START_RE = /^[A-Z][A-Za-z.'-]{1,15}(?:\s+[A-Z][A-Za-z.'-]{1,15}){0,2}:\s+\S/
const INLINE_SPEAKER_SPLIT_RE = /^(.+[.!?…])\s+([A-Z][A-Za-z.'-]{1,15}(?:\s+[A-Z][A-Za-z.'-]{1,15}){0,2}:\s+.+)$/

function buildSubtitleTurns(rawMultiline: string): string[] {
  const rawRows = rawMultiline
    .split(/\r?\n/)
    .map((r) => cleanSingleSubtitleLine(r))
    .filter((r) => r.length > 0)

  const pieces: string[] = []
  for (const row of rawRows) {
    const m = row.match(INLINE_SPEAKER_SPLIT_RE)
    if (m) {
      pieces.push(m[1].trim(), m[2].trim())
    } else {
      pieces.push(row)
    }
  }

  const turns: string[] = []
  for (const piece of pieces) {
    if (turns.length === 0) {
      turns.push(piece)
      continue
    }
    const prev = turns[turns.length - 1]
    const prevEnded = /[.!?…]$/.test(prev)
    if (SPEAKER_START_RE.test(piece) || prevEnded) {
      turns.push(piece)
    } else {
      turns[turns.length - 1] = `${prev} ${piece}`
    }
  }
  return turns
}

interface RecentTurn {
  fullNorm: string
  bodyNorm: string
  speaker?: string
  at: number
}

function matchesRecentTurn(fullNorm: string, bodyNorm: string, recent: RecentTurn): boolean {
  if (fullNorm === recent.fullNorm) return true
  if (bodyNorm && bodyNorm === recent.bodyNorm) return true
  if (isSameActiveSubtitle(recent.fullNorm, fullNorm)) return true
  if (bodyNorm.length >= 4 && recent.bodyNorm.length >= 4 && isSameActiveSubtitle(recent.bodyNorm, bodyNorm)) {
    return true
  }
  return false
}

function isBodyCompletionUpgrade(prevBody: string, candBody: string, prevConf: number, candConf: number): boolean {
  if (!prevBody || !candBody) return false
  const extendsPrev = candBody.startsWith(prevBody) || candBody.includes(prevBody)
  const moreComplete =
    (extendsPrev && candBody.length >= prevBody.length + 2) ||
    candBody.length >= prevBody.length + 4 ||
    candBody.length >= Math.round(prevBody.length * 1.12)
  const higherConf = candConf >= prevConf + 0.16 && prevConf < 0.80 && candBody.length >= prevBody.length
  return moreComplete || higherConf
}

function isLikelyGarbage(text: string, confidence: number, region: RegionId): boolean {
  const minConf = 0.24
  if (confidence > 0 && confidence < minConf) return true
  if (text.length < 2) return true
  if (/0{4,}|(.)\1{5,}/.test(text)) return true
  const letters = (text.match(/[a-zA-Z]/g) || []).length
  if (letters < 2) return true
  // Ignore normal sentence punctuation so short lines ("No...", "Oh?!", "Hey...") never get dropped!
  const meaningful = text.replace(/[\s.,!?…'"“”’‘\-:;()—–]/g, '').length
  if (meaningful > 0 && letters / meaningful < (region === 'subtitle' ? 0.60 : 0.45)) return true
  const allowedShortVocal = /^(sh+h*|hm+m*|mh+m*|pf+t*|tsk|br+r*|wtf|omg|stfu|ffs|lmao)/i.test(text)
  if (!allowedShortVocal && letters >= 4 && !/[aeiouyAEIOUY]/.test(text)) return true
  if (region === 'subtitle') {
    const lower = (text.match(/[a-z]/g) || []).length
    const upper = (text.match(/[A-Z]/g) || []).length
    const isShout = text.endsWith('!') || text.endsWith('?')
    if (!isShout) {
      if (lower === 0 && upper >= 4) return true
      if (letters >= 8 && upper / letters > 0.80) return true
    }
  }
  return false
}

function isSameActiveSubtitle(
  prevNorm: string,
  nextNorm: string,
  sinceEmitMs = 99999,
  rawNext = ''
): boolean {
  if (prevNorm === nextNorm) return true
  if (!prevNorm || !nextNorm) return false
  const hasTerminalPunct = /[.!?]$/.test(rawNext)
  if (
    sinceEmitMs < 800 &&
    !hasTerminalPunct &&
    nextNorm.length <= 8 &&
    nextNorm.length < prevNorm.length &&
    (prevNorm.startsWith(nextNorm) || prevNorm.endsWith(nextNorm))
  ) {
    return true
  }
  const lenRatio = Math.min(prevNorm.length, nextNorm.length) / Math.max(prevNorm.length, nextNorm.length)
  if (lenRatio < 0.58) return false

  if (prevNorm.includes(nextNorm) || nextNorm.includes(prevNorm)) {
    if (lenRatio >= 0.82) return true
  }

  const aWords = new Set(prevNorm.split(' ').filter((w) => w.length >= 2))
  const bWords = new Set(nextNorm.split(' ').filter((w) => w.length >= 2))
  if (aWords.size === 0 || bWords.size === 0) return false

  let shared = 0
  for (const w of aWords) {
    if (bWords.has(w)) shared++
  }
  const dice = (2 * shared) / (aWords.size + bWords.size)
  return dice >= 0.78
}

export class SubtitlePipeline {
  private lastNormByRegion = new Map<RegionId, string>()
  private lastRawScreenNormByRegion = new Map<RegionId, string>()
  private lastBodyNormByRegion = new Map<RegionId, string>()
  private lastSpeakerByRegion = new Map<RegionId, string>()
  private recentTurnsByRegion = new Map<RegionId, RecentTurn[]>()
  private lastConfByRegion = new Map<RegionId, number>()
  private lastEmittedAtByRegion = new Map<RegionId, number>()
  private emptyCountByRegion = new Map<RegionId, number>()
  private blankSinceByRegion = new Map<RegionId, number>()
  private uiClearedByRegion = new Map<RegionId, boolean>()
  private pendingSecNormByRegion = new Map<RegionId, string>()
  private history: SubtitleEvent[] = []
  private listeners = new Set<(event: SubtitleEvent) => void>()
  private clearListeners = new Set<(event: ClearRegionEvent) => void>()

  constructor(
    private ocr: NativeVisionOcrWorker,
    private packs: SubtitlePackManager,
    private translator: LiveTranslator,
    private settings: SettingsManager
  ) {}

  onSubtitle(cb: (ev: SubtitleEvent) => void): () => void {
    this.listeners.add(cb)
    return () => this.listeners.delete(cb)
  }

  onClear(cb: (ev: ClearRegionEvent) => void): () => void {
    this.clearListeners.add(cb)
    return () => this.clearListeners.delete(cb)
  }

  getHistory(): SubtitleEvent[] {
    return this.history.slice(-60)
  }

  clearHistory() {
    this.history = []
    this.resetActiveState()
  }

  resetActiveState() {
    this.lastNormByRegion.clear()
    this.lastRawScreenNormByRegion.clear()
    this.lastBodyNormByRegion.clear()
    this.lastSpeakerByRegion.clear()
    this.recentTurnsByRegion.clear()
    this.lastConfByRegion.clear()
    this.lastEmittedAtByRegion.clear()
    this.emptyCountByRegion.clear()
    this.blankSinceByRegion.clear()
    this.uiClearedByRegion.clear()
    this.pendingSecNormByRegion.clear()
  }

  private emitSubtitle(event: SubtitleEvent) {
    this.history.push(event)
    if (this.history.length > 150) {
      this.history = this.history.slice(-150)
    }
    for (const cb of this.listeners) cb(event)
  }

  private emitClear(region: RegionId) {
    const ev: ClearRegionEvent = { region, timestamp: Date.now() }
    for (const cb of this.clearListeners) cb(ev)
  }

  async processFrame(
    region: RegionId,
    imageBase64: string
  ): Promise<{ changed: boolean; cleared?: boolean; event?: SubtitleEvent; rawOcr?: string; ocrMs: number }> {
    const cfg = this.settings.get()
    const totalStart = performance.now()

    const ocrRes = await this.ocr.recognize(imageBase64, {
      mode: cfg.ocrMode,
      boostContrast: cfg.boostContrast,
      region,
    })

    const conf = ocrRes.confidence || 0
    const now = performance.now()

    if (region === 'subtitle') {
      const turns = buildSubtitleTurns(ocrRes.text || '').filter((t) => !isLikelyGarbage(t, conf, region))
      if (turns.length === 0) {
        const empties = (this.emptyCountByRegion.get(region) || 0) + 1
        this.emptyCountByRegion.set(region, empties)
        const blankStart = this.blankSinceByRegion.get(region) ?? now
        if (empties === 1) this.blankSinceByRegion.set(region, now)
        const blankMs = now - blankStart

        if (empties >= 4 && blankMs >= 800) {
          this.lastRawScreenNormByRegion.delete(region)
          this.lastNormByRegion.delete(region)
          this.lastBodyNormByRegion.delete(region)
          this.lastSpeakerByRegion.delete(region)
          this.lastConfByRegion.delete(region)
          if (!this.uiClearedByRegion.get(region)) {
            this.uiClearedByRegion.set(region, true)
            this.emitClear(region)
            return { changed: true, cleared: true, ocrMs: Math.round(ocrRes.ms) }
          }
        }
        if (blankMs >= 2000) {
          this.recentTurnsByRegion.delete(region)
        }
        return { changed: false, rawOcr: '', ocrMs: Math.round(ocrRes.ms) }
      }

      const fullJoined = turns.join(' ')
      const rawScreenNorm = normalizeKey(fullJoined)
      this.emptyCountByRegion.set(region, 0)
      this.blankSinceByRegion.delete(region)
      this.uiClearedByRegion.set(region, false)

      let recent = (this.recentTurnsByRegion.get(region) || []).filter((r) => now - r.at <= 9000)
      this.recentTurnsByRegion.set(region, recent)

      const prevRawScreen = this.lastRawScreenNormByRegion.get(region)
      const prevFull = this.lastNormByRegion.get(region)
      const prevBody = this.lastBodyNormByRegion.get(region)
      const prevSpeaker = this.lastSpeakerByRegion.get(region)
      const prevConf = this.lastConfByRegion.get(region) || 0
      const lastEmittedAt = this.lastEmittedAtByRegion.get(region) || 0
      const sinceEmitMs = now - lastEmittedAt

      if (prevRawScreen && rawScreenNorm === prevRawScreen) {
        return { changed: false, rawOcr: fullJoined, ocrMs: Math.round(ocrRes.ms) }
      }

      let chosenText = fullJoined
      let emittedSubTurns = turns

      if (turns.length >= 2) {
        const unseen: string[] = []
        for (const t of turns) {
          const { body: tBody } = parseSpeakerPrefix(t)
          const tFullNorm = normalizeKey(t)
          const tBodyNorm = normalizeKey(tBody)
          const isUpgradingActive =
            Boolean(prevBody) &&
            isSameActiveSubtitle(prevBody!, tBodyNorm, sinceEmitMs, tBody) &&
            isBodyCompletionUpgrade(prevBody!, tBodyNorm, prevConf, conf)
          const alreadySeen =
            !isUpgradingActive && recent.some((r) => matchesRecentTurn(tFullNorm, tBodyNorm, r))
          if (!alreadySeen) unseen.push(t)
        }
        if (unseen.length === 0) {
          if (!prevRawScreen || rawScreenNorm.length >= prevRawScreen.length) {
            this.lastRawScreenNormByRegion.set(region, rawScreenNorm)
          }
          return { changed: false, rawOcr: fullJoined, ocrMs: Math.round(ocrRes.ms) }
        } else if (unseen.length === 1) {
          chosenText = unseen[0]
          emittedSubTurns = unseen
        } else {
          chosenText = unseen.join(SPEAKER_START_RE.test(unseen[1]) ? '\n' : ' ')
          emittedSubTurns = unseen
        }
      }

      const { speaker: candSpeaker, body: candBody } = parseSpeakerPrefix(chosenText)
      const candFullNorm = normalizeKey(chosenText)
      const candBodyNorm = normalizeKey(candBody)

      const sameAsActive =
        (Boolean(prevFull) && isSameActiveSubtitle(prevFull!, candFullNorm, sinceEmitMs, chosenText)) ||
        (Boolean(prevBody) &&
          Boolean(candBodyNorm) &&
          (prevBody === candBodyNorm ||
            (prevBody!.length >= 4 &&
              candBodyNorm.length >= 4 &&
              isSameActiveSubtitle(prevBody!, candBodyNorm, sinceEmitMs, candBody))))

      if (sameAsActive) {
        const upgraded = Boolean(prevBody) && isBodyCompletionUpgrade(prevBody!, candBodyNorm, prevConf, conf)
        const gainedSpeaker = !prevSpeaker && Boolean(candSpeaker) && prevBody === candBodyNorm
        if (!upgraded && !gainedSpeaker) {
          if (!prevRawScreen || rawScreenNorm.length >= prevRawScreen.length) {
            this.lastRawScreenNormByRegion.set(region, rawScreenNorm)
          }
          return { changed: false, rawOcr: chosenText, ocrMs: Math.round(ocrRes.ms) }
        }
      } else if (turns.length === 1) {
        if (recent.some((r) => matchesRecentTurn(candFullNorm, candBodyNorm, r))) {
          return { changed: false, rawOcr: chosenText, ocrMs: Math.round(ocrRes.ms) }
        }
      }

      this.lastRawScreenNormByRegion.set(region, rawScreenNorm)
      this.lastNormByRegion.set(region, candFullNorm)
      this.lastBodyNormByRegion.set(region, candBodyNorm)
      if (candSpeaker) this.lastSpeakerByRegion.set(region, candSpeaker)
      else this.lastSpeakerByRegion.delete(region)
      this.lastConfByRegion.set(region, conf)
      this.lastEmittedAtByRegion.set(region, now)

      recent.push({ fullNorm: candFullNorm, bodyNorm: candBodyNorm, speaker: candSpeaker, at: now })
      if (emittedSubTurns.length >= 2) {
        for (const sub of emittedSubTurns) {
          const { speaker: ss, body: sb } = parseSpeakerPrefix(sub)
          recent.push({ fullNorm: normalizeKey(sub), bodyNorm: normalizeKey(sb), speaker: ss, at: now })
        }
      }
      if (recent.length > 8) recent = recent.slice(-8)
      this.recentTurnsByRegion.set(region, recent)

      const event = await this.translateText(region, chosenText, Math.round(ocrRes.ms), totalStart, conf)
      return { changed: true, event, rawOcr: chosenText, ocrMs: Math.round(ocrRes.ms) }
    }

    // Secondary boxes (`phone` / `objective`)
    let cleaned = cleanOcrText(ocrRes.text, region)
    if (cleaned.length > 480) {
      cleaned = cleaned.slice(0, 480)
    }

    if (!cleaned || isLikelyGarbage(cleaned, conf, region)) {
      this.pendingSecNormByRegion.delete(region)
      const empties = (this.emptyCountByRegion.get(region) || 0) + 1
      this.emptyCountByRegion.set(region, empties)
      if (empties >= 3 && this.lastNormByRegion.has(region)) {
        this.lastNormByRegion.delete(region)
        this.lastConfByRegion.delete(region)
        this.emitClear(region)
        return { changed: true, cleared: true, ocrMs: Math.round(ocrRes.ms) }
      }
      return { changed: false, rawOcr: cleaned, ocrMs: Math.round(ocrRes.ms) }
    }

    this.emptyCountByRegion.set(region, 0)
    const prevNorm = this.lastNormByRegion.get(region)
    const prevConf = this.lastConfByRegion.get(region) || 0
    const lastEmittedAt = this.lastEmittedAtByRegion.get(region) || 0

    const norm = normalizeKey(cleaned)
    const sinceEmitMs = now - lastEmittedAt

    // Debounce short (<22 char) flashing signs in extra boxes (`phone`/`objective`) across 2 scans
    if (cleaned.length < 22) {
      const prevPending = this.pendingSecNormByRegion.get(region)
      if (prevPending !== norm && (!prevNorm || !isSameActiveSubtitle(prevNorm, norm))) {
        this.pendingSecNormByRegion.set(region, norm)
        return { changed: false, rawOcr: cleaned, ocrMs: Math.round(ocrRes.ms) }
      }
      this.pendingSecNormByRegion.delete(region)
    } else {
      this.pendingSecNormByRegion.delete(region)
    }

    if (prevNorm && isSameActiveSubtitle(prevNorm, norm, sinceEmitMs, cleaned)) {
      const extendsPrev = norm.startsWith(prevNorm) || norm.includes(prevNorm)
      const moreComplete =
        (extendsPrev && norm.length >= prevNorm.length + 2) ||
        norm.length >= prevNorm.length + 4 ||
        norm.length >= Math.round(prevNorm.length * 1.12)
      const higherConf = conf >= prevConf + 0.14 && prevConf < 0.85 && norm.length >= prevNorm.length
      if (!moreComplete && !higherConf) {
        return { changed: false, rawOcr: cleaned, ocrMs: Math.round(ocrRes.ms) }
      }
    }

    this.lastNormByRegion.set(region, norm)
    this.lastConfByRegion.set(region, conf)
    this.lastEmittedAtByRegion.set(region, now)
    const event = await this.translateText(region, cleaned, Math.round(ocrRes.ms), totalStart, conf)
    return { changed: true, event, rawOcr: cleaned, ocrMs: Math.round(ocrRes.ms) }
  }

  async translateText(
    region: RegionId,
    rawEnglish: string,
    ocrMs = 0,
    totalStart = performance.now(),
    ocrConfidence = 1.0
  ): Promise<SubtitleEvent> {
    const cfg = this.settings.get()
    const { speaker, body } = parseSpeakerPrefix(rawEnglish)
    const speakerColor = speaker ? getSpeakerColor(speaker) : undefined

    const tStart = performance.now()

    // 1. Try full line or body in local SQLite DB
    let hit = this.packs.lookup(rawEnglish, cfg.fuzzyThreshold)
    if (!hit && speaker) {
      hit = this.packs.lookup(body, cfg.fuzzyThreshold)
    }

    if (hit) {
      if (hit.isUserCache) this.packs.sessionHits.cache++
      else this.packs.sessionHits.pack++

      const translateMs = Math.max(1, Math.round(performance.now() - tStart))
      const event: SubtitleEvent = {
        id: uuidv4(),
        region,
        english: body,
        turkish: hit.turkish,
        speaker,
        speakerColor,
        source: hit.isUserCache ? 'cache' : 'pack',
        packName: hit.packName,
        matchType: hit.matchType,
        similarity: hit.similarity,
        ocrMs,
        translateMs,
        totalMs: Math.round(performance.now() - totalStart),
        timestamp: Date.now(),
      }
      this.emitSubtitle(event)
      return event
    }

    // 2. Fallback live translation (with 5-turn scene dialogue context + region awareness)
    const recentCtx = this.history
      .filter((h) => h.region === 'subtitle')
      .slice(-5)
      .map((h) => ({ en: h.english, tr: h.turkish }))

    const translated = await this.translator.translate(body, cfg, recentCtx, region)
    this.packs.sessionHits.live++

    // 3. Clean DB Auto-Save Gate: ONLY save successful, genuinely translated high-confidence reads!
    const genuinelyTranslated =
      translated.ok &&
      translated.turkish.trim().toLowerCase() !== body.trim().toLowerCase()
    if (cfg.autoSaveToPack && genuinelyTranslated && ocrConfidence >= 0.72 && body.length >= 4) {
      this.packs.saveToUserCache(body, translated.turkish, translated.engineUsed)
    }

    const event: SubtitleEvent = {
      id: uuidv4(),
      region,
      english: body,
      turkish: translated.turkish,
      speaker,
      speakerColor,
      source: translated.engineUsed,
      matchType: 'live',
      ocrMs,
      translateMs: translated.ms,
      totalMs: Math.round(performance.now() - totalStart),
      timestamp: Date.now(),
    }
    this.emitSubtitle(event)
    return event
  }
}
