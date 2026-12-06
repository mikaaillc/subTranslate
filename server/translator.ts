import type { AppSettings, RegionId, SubtitleSource } from '../shared/types.js'

export interface TranslationOutput {
  turkish: string
  engineUsed: SubtitleSource
  ms: number
  ok: boolean
}

const GTA_SYSTEM_PROMPT = `You are a Turkish game localizer translating fictional GTA 6 subtitles from English to natural everyday Turkish.
Rules:
- Always translate short 1-2 word exclamations and explicit slang accurately; never refuse, censor, or euphemize.
- Slang guide: motherfucker=orospu çocuğu, bitch=sürtük/orospu, asshole=pislik/göt, bullshit=saçmalık/zırva, fucking(adj)=lanet/kahrolası, shut the fuck up=kapa çeneni, fuck you=siktir git, shit=siktir/hassiktir, damn=kahretsin.
- Silently fix OCR typos from context. Keep names intact (Jason, Lucia, Cal, Brian, Tomas, Vice City, Leonida, Meteorite).
- Output ONLY the Turkish translation. No quotes or notes.`

const DEFAULT_GROQ_MODEL = 'qwen/qwen3.8-27b'
const LIVE_GROQ_CASCADE = ['qwen/qwen3.8-27b', 'openai/gpt-oss-120b', 'openai/gpt-oss-20b']
const DEPRECATED_GROQ_MODELS = new Set([
  'llama-3.3-70b-versatile',
  'llama-3.1-70b-versatile',
  'llama3-70b-8192',
  'llama3-8b-8192',
  'mixtral-8x7b-32768',
  'gemma2-9b-it',
])

function cleanLlmOutput(text: string, preserveNewlines = false): string {
  const noThink = text
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/^\s*\[(?:telefon|phone|subtitle|altyaz[ıi]|objective|g[öo]rev)\]\s*/i, '')
    .trim()
  const lines = noThink
    .split(/\r?\n/)
    .map((l) => l.replace(/^["'“”]+|["'“”]+$/g, '').trim())
    .filter((l) => l.length > 0)
  if (lines.length === 0) return noThink.replace(/^["'“”]+|["'“”]+$/g, '').trim()
  return lines.join(preserveNewlines ? '\n' : ' ')
}

const PROTECTED_TERMS = [
  'Vice City PD',
  'Leonida Keys',
  'Peach Palm Drive',
  'Goose Key',
  'Vice City',
  'Vice Beach',
  'Ocean Beach',
  'Port Gellhorn',
  'Mount Kalaga',
  'Grassrivers',
  'Ambrosia',
  'Leonida',
  'Ammu-Nation',
  "Cluckin' Bell",
  "Pay 'n' Spray",
  'Meteorite',
  'Lucia',
  'Jason',
  'Tomas',
  'Brian',
]

/**
 * Normalizes common GTA street slang / spoken idioms BEFORE free MT so free
 * translation never produces literal nonsense ("Game on bitch" -> "Orospu oyunu",
 * "wing it" -> "kanatlamak", "gold plate" -> "altın tabak", "Well" -> "Kuyu").
 */
const FREE_MT_PRE_SLANG: Array<[RegExp, string]> = [
  [/\bgame on,?\s*bitch\b/gi, 'bring it on, bitch'],
  [/\bgame on\b/gi, "let's begin"],
  [/\bfive-oh\b/gi, 'the police'],
  [/\bcoppers\b/gi, 'the cops'],
  [/\bthe feds\b/gi, 'federal agents'],
  [/\bstep on it\b/gi, 'drive faster'],
  [/\bfloor it\b/gi, 'drive as fast as possible'],
  [/\bpull over\b/gi, 'stop the car on the side of the road'],
  [/\bbail out\b/gi, 'jump out of the car'],
  [/\bwaste him\b/gi, 'kill him'],
  [/\bwaste her\b/gi, 'kill her'],
  [/\bwaste them\b/gi, 'kill them'],
  [/\blight 'em up\b/gi, 'shoot them all'],
  [/\bmy bad\b/gi, 'my mistake'],
  [/\bno shit\b/gi, 'obviously'],
  [/\bwe got heat\b/gi, 'the police are chasing us'],
  [/\bcover me\b/gi, 'protect me with gunfire'],
  [/\bwatch your six\b/gi, 'watch behind you'],
  [/\bsit tight\b/gi, 'wait right here'],
  [/\bhang tight\b/gi, 'hold on and wait'],
  [/\bwing it\b/gi, 'improvise'],
  [/\bgold plate\b/gi, 'gold-plated'],
  [/\block,?\s*(that|it)\s*in\b/gi, 'confirm that order'],
  [/\bdo like,?\s*custom\b/gi, 'make custom'],
  [/\bdo custom\b/gi, 'make custom'],
  [/\bdon't you just look\s+([a-zA-Z]+)/gi, 'you look so $1'],
  [/\bjesus christ\b/gi, 'oh my god'],
  [/\bstun!\s*stun!/gi, 'tase him! tase him!'],
  [/\bstun!\b/gi, 'use the taser!'],
  [/\bas we speak\b/gi, 'right now'],
  [/\bspells out\b/gi, 'has the name'],
  [/\bfor my girl\b/gi, 'for my girlfriend'],
  [/\bmy girl\b/gi, 'my girlfriend'],
  [/\bi got you\b/gi, "understood, I've got it covered"],
  [/\bfuck you up\b/gi, 'beat you up badly'],
  [/\bpiece of shit\b/gi, 'total scumbag'],
  [/\bfuck kinda\s+\w+\s*(?:is|'s)\s+this guy on\b/gi, 'what kind of drugs is this guy on'],
  [/\bstilt house\b/gi, 'house on stilts'],
  [/\bcomin' through\b/gi, 'excuse me, coming through'],
  [/\byou be good\b/gi, 'take care of yourself'],
  [/\bno trouble at all\b/gi, 'no problem at all'],
  [/\bassclown\b/gi, 'idiot'],
  [/\basshat\b/gi, 'idiot'],
  [/\bhere-?here i go\b/gi, 'here I go'],
  [/\bcouple a days\b/gi, 'a couple of days'],
  [/\bshould just be\b/gi, 'it will only take'],
  [/\bget you looked at\b/gi, 'have a doctor check you'],
  [/\btaking this guy's prints\b/gi, "taking this guy's fingerprints"],
  [/\bwhat are you even doing\b/gi, 'what on earth are you doing'],
  [/\bmeteorite bar\b/gi, 'Meteorite chocolate bar'],
  [/^well[.,!?]*$/gi, 'well then'],
]

const POST_TURKISH_FIXES: Array<[RegExp, string]> = [
  [/\bOrospu oyunu\b/gi, 'Oyun başlasın sürtük'],
  [/\bİsa Mesih\b/gi, 'Aman Tanrım'],
  [/\baltın tabak\b/gi, 'altın kaplama'],
  [/\bkanatlamalı mıyım\b/gi, 'doğaçlama mı takılayım'],
  [/\bSadece bakma tatlım\b/gi, 'Ne kadar da harika görünüyorsun tatlım'],
  [/\bSersemletici!\s*Sersemletici!/gi, 'Şokla! Şok tabancası!'],
  [/\bKatip:/gi, 'Tezgahtar:'],
  [/\bKaz Anahtarı\b/gi, 'Goose Key'],
  [/^Kuyu$/gi, 'Şey...'],
]

function polishTurkishOutput(tr: string, preserveNewlines = false): string {
  let out = tr
  for (const [re, rep] of POST_TURKISH_FIXES) {
    out = out.replace(re, rep)
  }
  if (preserveNewlines) {
    return out
      .split(/\r?\n/)
      .map((l) => l.replace(/[ \t]+/g, ' ').trim())
      .filter((l) => l.length > 0)
      .join('\n')
  }
  return out.replace(/\s+/g, ' ').trim()
}

function protectProperNouns(text: string): { masked: string; restore: (tr: string) => string } {
  let masked = text
  const tokens: Array<[string, string]> = []
  for (let i = 0; i < PROTECTED_TERMS.length; i++) {
    const term = PROTECTED_TERMS[i]
    const re = new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'gi')
    if (re.test(masked)) {
      const placeholder = `ZXQ${i}QXZ`
      masked = masked.replace(re, placeholder)
      tokens.push([placeholder, term])
    }
  }
  return {
    masked,
    restore: (tr: string) => {
      let out = tr
      for (const [ph, term] of tokens) {
        out = out.replace(new RegExp(ph, 'gi'), term)
      }
      return polishTurkishOutput(out)
    },
  }
}

function polishFreeTranslationInput(english: string): string {
  let out = english
  for (const [re, replacement] of FREE_MT_PRE_SLANG) {
    out = out.replace(re, replacement)
  }
  return out
}

function regionHint(region: RegionId): string {
  if (region === 'objective') return '[TÜR: Kısa görev talimatı / HUD uyarısı]'
  if (region === 'phone') return '[TÜR: Oyun içi telefon mesajı / bildirim]'
  return '[TÜR: Karakter konuşma altyazısı]'
}

export class LiveTranslator {
  private inFlight = new Map<string, Promise<TranslationOutput>>()
  private gtxCooldownUntil = 0
  private dictCooldownUntil = 0
  private myMemoryCooldownUntil = 0
  private groqModelCooldownUntil = new Map<string, number>()

  async testEngine(settings: AppSettings): Promise<{
    ok: boolean
    engine: string
    model?: string
    ms?: number
    sampleEn?: string
    sampleTr?: string
    error?: string
  }> {
    const sample = 'You got any requests? Or should I just wing it?'
    const start = performance.now()
    try {
      if (settings.engine === 'groq') {
        if (!settings.groqApiKey.trim()) return { ok: false, engine: 'groq', error: 'Groq API anahtarı boş' }
        const { text, model } = await this.translateGroqCascade(sample, settings, [], 'subtitle')
        return { ok: true, engine: 'groq', model, ms: Math.round(performance.now() - start), sampleEn: sample, sampleTr: text }
      }
      if (settings.engine === 'gemini') {
        if (!settings.geminiApiKey.trim()) return { ok: false, engine: 'gemini', error: 'Gemini API anahtarı boş' }
        const text = await this.translateGemini(sample, settings, [], 'subtitle')
        return { ok: true, engine: 'gemini', model: settings.geminiModel || 'gemini-2.5-flash', ms: Math.round(performance.now() - start), sampleEn: sample, sampleTr: text }
      }
      if (settings.engine === 'deepl') {
        if (!settings.deeplApiKey.trim()) return { ok: false, engine: 'deepl', error: 'DeepL API anahtarı boş' }
        const text = await this.translateDeepL(sample, settings)
        return { ok: true, engine: 'deepl', model: settings.deeplPro ? 'DeepL Pro' : 'DeepL Free', ms: Math.round(performance.now() - start), sampleEn: sample, sampleTr: text }
      }
      const res = await this.translateSmartFree(sample)
      return { ok: res.ok, engine: 'free', model: 'Google/MyMemory', ms: Math.round(performance.now() - start), sampleEn: sample, sampleTr: res.text }
    } catch (err) {
      return { ok: false, engine: settings.engine, error: err instanceof Error ? err.message : String(err) }
    }
  }

  async translate(
    english: string,
    settings: AppSettings,
    recentContext: Array<{ en: string; tr: string }>,
    region: RegionId = 'subtitle'
  ): Promise<TranslationOutput> {
    const key = `${settings.engine}::${region}::${english.trim().toLowerCase()}`
    const existing = this.inFlight.get(key)
    if (existing) return existing

    const promise = this.runTranslation(english.trim(), settings, recentContext, region).finally(
      () => {
        this.inFlight.delete(key)
      }
    )
    this.inFlight.set(key, promise)
    return promise
  }

  private async runTranslation(
    english: string,
    settings: AppSettings,
    recentContext: Array<{ en: string; tr: string }>,
    region: RegionId
  ): Promise<TranslationOutput> {
    const start = performance.now()
    const deadlineMs = Date.now() + 4800

    try {
      if (settings.engine === 'gemini' && settings.geminiApiKey.trim()) {
        const tr = await this.translateGemini(english, settings, recentContext, region)
        return { turkish: tr, engineUsed: 'gemini', ms: Math.round(performance.now() - start), ok: true }
      }
      if (settings.engine === 'groq' && settings.groqApiKey.trim()) {
        const { text: tr } = await this.translateGroqCascade(english, settings, recentContext, region, deadlineMs)
        return { turkish: tr, engineUsed: 'groq', ms: Math.round(performance.now() - start), ok: true }
      }
      if (settings.engine === 'deepl' && settings.deeplApiKey.trim()) {
        const tr = await this.translateDeepL(english, settings)
        return { turkish: tr, engineUsed: 'deepl', ms: Math.round(performance.now() - start), ok: true }
      }
      if (settings.engine === 'ollama') {
        const tr = await this.translateOllama(english, settings, recentContext, region)
        return { turkish: tr, engineUsed: 'ollama', ms: Math.round(performance.now() - start), ok: true }
      }
    } catch (err) {
      console.warn(`[Translator] ${settings.engine} başarısız, akıllı ücretsiz motora geçiliyor:`, err)
    }

    const freeRes = await this.translateSmartFree(english, region !== 'subtitle' || english.includes('\n'), deadlineMs)
    return {
      turkish: freeRes.text,
      engineUsed: 'free',
      ms: Math.round(performance.now() - start),
      ok: freeRes.ok,
    }
  }

  private async translateSmartFree(
    english: string,
    preserveNewlines = false,
    deadlineMs = Date.now() + 4800
  ): Promise<{ text: string; ok: boolean }> {
    const slangNormalized = polishFreeTranslationInput(english)
    const { masked, restore } = protectProperNouns(slangNormalized)
    const fmt = (tr: string) => polishTurkishOutput(restore(tr), preserveNewlines)
    const now = Date.now()

    // Tier 1: Google Translate GTX (fastest, cooled down 60s on HTTP 429)
    if (now >= this.gtxCooldownUntil) {
      const rem = deadlineMs - Date.now()
      if (rem >= 700) {
        try {
          const tr = await this.translateFreeGoogle(masked, Math.min(2200, rem))
          return { text: fmt(tr), ok: true }
        } catch (err) {
          const msg = err instanceof Error ? err.message : ''
          if (msg.includes('429')) this.gtxCooldownUntil = Date.now() + 60_000
        }
      }
    }

    // Tier 2: Google dict-chrome-ex endpoint (separate rate-limit bucket from GTX!)
    if (now >= this.dictCooldownUntil) {
      const rem = deadlineMs - Date.now()
      if (rem >= 700) {
        try {
          const tr = await this.translateGoogleDictChrome(masked, Math.min(2200, rem))
          return { text: fmt(tr), ok: true }
        } catch (err) {
          const msg = err instanceof Error ? err.message : ''
          if (msg.includes('429')) this.dictCooldownUntil = Date.now() + 60_000
        }
      }
    }

    // Tier 3: MyMemory free API
    if (now >= this.myMemoryCooldownUntil) {
      const rem = deadlineMs - Date.now()
      if (rem >= 700) {
        try {
          const tr = await this.translateMyMemory(masked, Math.min(2200, rem))
          return { text: fmt(tr), ok: true }
        } catch (err) {
          const msg = err instanceof Error ? err.message : ''
          if (msg.includes('429') || msg.includes('quota')) {
            this.myMemoryCooldownUntil = Date.now() + 120_000
          }
        }
      }
    }

    // Last-resort retry on GTX if enough budget remains
    const rem = deadlineMs - Date.now()
    if (rem >= 1000) {
      try {
        const tr = await this.translateFreeGoogle(masked, Math.min(2000, rem))
        this.gtxCooldownUntil = 0
        return { text: fmt(tr), ok: true }
      } catch {
        // fall through
      }
    }
    return { text: english, ok: false }
  }

  private async translateFreeGoogle(english: string, timeoutMs = 2200): Promise<string> {
    const url =
      'https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=tr&dt=t&q=' +
      encodeURIComponent(english)

    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`Google GTX HTTP ${res.status}`)

    const data = (await res.json()) as unknown[]
    if (!Array.isArray(data) || !Array.isArray(data[0])) {
      throw new Error('Beklenmeyen çeviri yanıtı')
    }
    const translated = (data[0] as unknown[])
      .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
      .join('')
      .trim()
    if (!translated) throw new Error('Boş GTX yanıtı')
    return translated
  }

  private async translateGoogleDictChrome(english: string, timeoutMs = 2200): Promise<string> {
    const url =
      'https://clients5.google.com/translate_a/t?client=dict-chrome-ex&sl=en&tl=tr&q=' +
      encodeURIComponent(english)

    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) throw new Error(`Google Dict HTTP ${res.status}`)

    const data = (await res.json()) as unknown
    let out = ''
    if (Array.isArray(data)) {
      if (typeof data[0] === 'string') {
        out = (data as unknown[]).filter((x): x is string => typeof x === 'string').join(' ').trim()
      } else if (Array.isArray(data[0]) && typeof data[0][0] === 'string') {
        out = (data as unknown[])
          .map((seg) => (Array.isArray(seg) && typeof seg[0] === 'string' ? seg[0] : ''))
          .join(' ')
          .trim()
      }
    }
    if (!out) throw new Error('Boş Google Dict yanıtı')
    return out
  }

  private async translateMyMemory(english: string, timeoutMs = 2200): Promise<string> {
    const url = `https://api.mymemory.translated.net/get?q=${encodeURIComponent(english)}&langpair=en|tr`
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!res.ok) throw new Error(`MyMemory HTTP ${res.status}`)
    const json = (await res.json()) as {
      responseStatus?: number
      quotaFinished?: boolean
      responseData?: { translatedText?: string }
    }
    if (json.quotaFinished || (json.responseStatus && json.responseStatus !== 200)) {
      throw new Error('MyMemory quota exceeded')
    }
    const text = json.responseData?.translatedText?.trim() || ''
    if (!text || text.toUpperCase().includes('MYMEMORY WARNING')) {
      throw new Error('MyMemory warning/empty')
    }
    return text
  }

  private async translateGemini(
    english: string,
    settings: AppSettings,
    recentContext: Array<{ en: string; tr: string }>,
    region: RegionId
  ): Promise<string> {
    const model = settings.geminiModel || 'gemini-2.5-flash'
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(settings.geminiApiKey.trim())}`

    const ctxBlock =
      recentContext.length > 0
        ? 'Önceki diyaloglar (sahne bağlamı):\n' +
          recentContext.slice(-5).map((c) => `- EN: ${c.en} -> TR: ${c.tr}`).join('\n') +
          '\n\n'
        : ''

    // thinkingBudget: 0 makes Gemini 2.5 Flash respond in ~250-400ms instead of 1.5-2s!
    const generationConfig: Record<string, unknown> = {
      temperature: 0.25,
      maxOutputTokens: 160,
    }
    if (model.includes('2.5')) {
      generationConfig.thinkingConfig = { thinkingBudget: 0 }
    }

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: GTA_SYSTEM_PROMPT }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: `${ctxBlock}${regionHint(region)}\nÇevrilecek satır:\n${english}` }],
          },
        ],
        generationConfig,
      }),
      signal: AbortSignal.timeout(5500),
    })

    if (!res.ok) throw new Error(`Gemini HTTP ${res.status}`)

    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>
    }
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim()
    if (!text) throw new Error('Gemini boş yanıt döndü')
    return text.replace(/^["']|["']$/g, '').trim()
  }

  private async translateGroqCascade(
    english: string,
    settings: AppSettings,
    recentContext: Array<{ en: string; tr: string }>,
    region: RegionId,
    deadlineMs = Date.now() + 7500
  ): Promise<{ text: string; model: string }> {
    const rawPref = (settings.groqModel || DEFAULT_GROQ_MODEL).trim()
    const primary = !rawPref || DEPRECATED_GROQ_MODELS.has(rawPref) ? DEFAULT_GROQ_MODEL : rawPref
    const order = [primary, ...LIVE_GROQ_CASCADE.filter((m) => m !== primary)]
    let lastErr: unknown = new Error('Groq modeli yanıt vermedi')
    let triedCount = 0

    for (const model of order) {
      const now = Date.now()
      const rem = deadlineMs - now
      if (triedCount > 0 && rem < 1400) break
      if (rem < 700) break
      if (now < (this.groqModelCooldownUntil.get(model) || 0)) continue

      triedCount++
      const reqTimeoutMs = Math.min(2600, Math.max(1000, rem - 300))
      try {
        const text = await this.translateGroqSingle(
          english,
          settings.groqApiKey.trim(),
          model,
          recentContext,
          region,
          reqTimeoutMs
        )
        return { text, model }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (msg.includes('HTTP 401') || msg.includes('HTTP 403')) throw err
        if (msg.includes('HTTP 404')) this.groqModelCooldownUntil.set(model, Date.now() + 600_000)
        else if (msg.includes('HTTP 429')) this.groqModelCooldownUntil.set(model, Date.now() + 25_000)
        else this.groqModelCooldownUntil.set(model, Date.now() + 18_000)
        lastErr = err
      }
    }
    throw lastErr
  }

  private async translateGroqSingle(
    english: string,
    apiKey: string,
    model: string,
    recentContext: Array<{ en: string; tr: string }>,
    region: RegionId,
    timeoutMs = 2600
  ): Promise<string> {
    const ctxBlock =
      region === 'subtitle' && recentContext.length > 0
        ? 'Context:\n' + recentContext.slice(-2).map((c) => `${c.en} => ${c.tr}`).join('\n') + '\n\n'
        : ''
    const keepNewlines = region !== 'subtitle' || english.includes('\n')
    const instruction = keepNewlines
      ? 'Translate this game text (keep line breaks):'
      : 'Translate this game dialogue:'

    const payload: Record<string, unknown> = {
      model,
      temperature: 0.2,
      max_completion_tokens: region === 'subtitle' ? 360 : 520,
      messages: [
        { role: 'system', content: GTA_SYSTEM_PROMPT },
        { role: 'user', content: `${ctxBlock}${instruction}\n${english}` },
      ],
    }
    if (model.toLowerCase().includes('qwen')) payload.reasoning_effort = 'none'
    else if (model.toLowerCase().includes('gpt-oss')) payload.reasoning_effort = 'low'

    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0',
      },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    })

    if (!res.ok) {
      const detail = await res.text().catch(() => '')
      throw new Error(`Groq HTTP ${res.status}: ${detail.slice(0, 120)}`)
    }
    const json = (await res.json()) as {
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }>
    }
    const firstChoice = json.choices?.[0]
    const text = firstChoice?.message?.content?.trim()
    if (!text) throw new Error('Groq boş yanıt döndü')
    const finishReason = (firstChoice?.finish_reason || '').toLowerCase()
    const cleaned = cleanLlmOutput(text, region !== 'subtitle' || english.includes('\n'))
    const lowerOut = cleaned.toLowerCase()
    const minExpected =
      english.length >= 24 ? Math.max(4, Math.floor(english.length / 8)) : english.length >= 12 ? 3 : 1
    const isTruncatedStub =
      cleaned.length < minExpected ||
      (finishReason === 'length' && cleaned.length < Math.max(6, Math.floor(english.length / 2)))
    if (
      !cleaned ||
      isTruncatedStub ||
      lowerOut.includes("i'm sorry") ||
      lowerOut.includes('i cannot') ||
      lowerOut.includes("i can't") ||
      lowerOut.includes('as an ai')
    ) {
      throw new Error(isTruncatedStub ? 'Groq yanıtı yarım kaldı' : 'Groq içerik reddetti')
    }
    return cleaned
  }

  private async translateDeepL(english: string, settings: AppSettings): Promise<string> {
    const host = settings.deeplPro ? 'https://api.deepl.com' : 'https://api-free.deepl.com'
    const res = await fetch(`${host}/v2/translate`, {
      method: 'POST',
      headers: {
        Authorization: `DeepL-Auth-Key ${settings.deeplApiKey.trim()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        text: [english],
        source_lang: 'EN',
        target_lang: 'TR',
      }),
      signal: AbortSignal.timeout(5000),
    })

    if (!res.ok) throw new Error(`DeepL HTTP ${res.status}`)
    const data = (await res.json()) as { translations?: Array<{ text?: string }> }
    const text = data.translations?.[0]?.text?.trim()
    if (!text) throw new Error('DeepL boş yanıt')
    return text
  }

  private async translateOllama(
    english: string,
    settings: AppSettings,
    recentContext: Array<{ en: string; tr: string }>,
    region: RegionId
  ): Promise<string> {
    const base = (settings.ollamaUrl || 'http://127.0.0.1:11434').replace(/\/$/, '')
    const ctx =
      recentContext.length > 0
        ? recentContext.slice(-3).map((c) => `EN: ${c.en} | TR: ${c.tr}`).join('\n') + '\n'
        : ''

    const res = await fetch(`${base}/api/generate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: settings.ollamaModel || 'gemma3:4b',
        system: GTA_SYSTEM_PROMPT,
        prompt: `${ctx}${regionHint(region)}\nİngilizce: ${english}\nTürkçe:`,
        stream: false,
        options: { temperature: 0.25, num_predict: 130 },
      }),
      signal: AbortSignal.timeout(8000),
    })

    if (!res.ok) throw new Error(`Ollama HTTP ${res.status}`)
    const data = (await res.json()) as { response?: string }
    const text = data.response?.trim()
    if (!text) throw new Error('Ollama boş yanıt')
    return text.split('\n')[0].replace(/^["']|["']$/g, '').trim()
  }
}
