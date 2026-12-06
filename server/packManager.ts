import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import zlib from 'node:zlib'
import type { PackEntry, PackStats, RoiConfigState } from '../shared/types.js'

const DATA_DIR = path.resolve(process.cwd(), 'data')
const DB_PATH = path.join(DATA_DIR, 'subtranslate.db')
const PACKS_DIR = path.resolve(process.cwd(), 'packs')
const CUSTOM_PACKS_DIR = path.join(PACKS_DIR, 'custom')
const LEGACY_USER_CACHE_PATH = path.join(PACKS_DIR, 'gta6-user-cache.json')

const LOCAL_DB_PACK_ID = 'gta6-local-db'
const LOCAL_DB_PACK_NAME = 'GTA 6 Yerel DB (Otomatik Büyüyen)'

export interface PackLookupResult {
  turkish: string
  englishMatched: string
  packId: string
  packName: string
  matchType: 'exact' | 'fuzzy'
  similarity: number
  isUserCache: boolean
}

interface SubtitleRow {
  norm: string
  en: string
  tr: string
  pack_id: string
  pack_name: string
  source: string
  hit_count: number
  updated_at: number
}

export function normalizeKey(text: string): string {
  return text
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[-–—]/g, ' ')
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function tokenize(norm: string): string[] {
  return norm.split(' ').filter((w) => w.length >= 2)
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0
  const m = a.length
  const n = b.length
  if (m === 0) return n
  if (n === 0) return m
  if (Math.abs(m - n) > Math.max(m, n) * 0.35) return Math.max(m, n)

  let prev = new Uint16Array(n + 1)
  let curr = new Uint16Array(n + 1)
  for (let j = 0; j <= n; j++) prev[j] = j

  for (let i = 1; i <= m; i++) {
    curr[0] = i
    const ca = a.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1
      const del = prev[j] + 1
      const ins = curr[j - 1] + 1
      const sub = prev[j - 1] + cost
      curr[j] = del < ins ? (del < sub ? del : sub) : ins < sub ? ins : sub
    }
    const tmp = prev
    prev = curr
    curr = tmp
  }
  return prev[n]
}

function parseCsvLines(text: string, delimiter: ',' | '\t'): Array<[string, string]> {
  const results: Array<[string, string]> = []
  const lines = text.split(/\r?\n/)
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (delimiter === '\t') {
      const idx = line.indexOf('\t')
      if (idx === -1) continue
      const en = line.slice(0, idx).trim().replace(/^"|"$/g, '')
      const tr = line.slice(idx + 1).trim().replace(/^"|"$/g, '')
      if (en && tr) results.push([en, tr])
    } else {
      const cols: string[] = []
      let cur = ''
      let inQuotes = false
      for (let i = 0; i < line.length; i++) {
        const ch = line[i]
        if (ch === '"') {
          if (inQuotes && line[i + 1] === '"') {
            cur += '"'
            i++
          } else {
            inQuotes = !inQuotes
          }
        } else if (ch === ',' && !inQuotes) {
          cols.push(cur.trim())
          cur = ''
        } else {
          cur += ch
        }
      }
      cols.push(cur.trim())
      if (cols.length >= 2 && cols[0] && cols[1]) {
        const h0 = cols[0].toLowerCase()
        if ((h0 === 'en' || h0 === 'english' || h0 === 'source') && results.length === 0) continue
        results.push([cols[0], cols[1]])
      }
    }
  }
  return results
}

function parsePackPayload(
  rawBuffer: Buffer,
  filename: string
): { name: string; pairs: Array<[string, string]> } {
  const lower = filename.toLowerCase()
  const content = lower.endsWith('.gz')
    ? zlib.gunzipSync(rawBuffer).toString('utf8')
    : rawBuffer.toString('utf8')

  const baseName = filename.replace(/\.(json\.gz|json|csv|tsv)$/i, '')

  if (lower.endsWith('.tsv')) {
    return { name: baseName, pairs: parseCsvLines(content, '\t') }
  }
  if (lower.endsWith('.csv')) {
    return { name: baseName, pairs: parseCsvLines(content, ',') }
  }

  const parsed = JSON.parse(content) as unknown
  const pairs: Array<[string, string]> = []
  let packName = baseName

  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (item && typeof item === 'object') {
        const rec = item as Record<string, unknown>
        const en = String(rec.en ?? rec.english ?? rec.source ?? rec.orig ?? '').trim()
        const tr = String(rec.tr ?? rec.turkish ?? rec.target ?? rec.translated ?? '').trim()
        if (en && tr) pairs.push([en, tr])
      }
    }
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>
    if (obj.meta && typeof obj.meta === 'object' && (obj.meta as Record<string, unknown>).name) {
      packName = String((obj.meta as Record<string, unknown>).name)
    }
    const sourceMap =
      obj.entries && typeof obj.entries === 'object'
        ? (obj.entries as Record<string, unknown>)
        : obj.lines && typeof obj.lines === 'object'
          ? (obj.lines as Record<string, unknown>)
          : obj.strings && typeof obj.strings === 'object'
            ? (obj.strings as Record<string, unknown>)
            : obj

    for (const [k, v] of Object.entries(sourceMap)) {
      if (k === 'meta') continue
      if (typeof v === 'string' && k.trim() && v.trim()) {
        pairs.push([k.trim(), v.trim()])
      }
    }
  }

  return { name: packName, pairs }
}

/**
 * Local embedded SQLite subtitle database (`data/subtranslate.db`).
 * 100% offline/local: grows automatically as new subtitles are translated,
 * keeps instant <1ms exact PK lookup + token-indexed fuzzy OCR matching.
 */
export class SubtitlePackManager {
  private db: DatabaseSync
  private tokenIndex = new Map<string, Set<string>>()

  sessionHits = {
    pack: 0,
    cache: 0,
    live: 0,
  }

  constructor() {
    fs.mkdirSync(DATA_DIR, { recursive: true })
    fs.mkdirSync(PACKS_DIR, { recursive: true })
    fs.mkdirSync(CUSTOM_PACKS_DIR, { recursive: true })

    this.db = new DatabaseSync(DB_PATH)
    this.initSchema()
    this.seedInitialPacks()
    this.rebuildTokenIndex()
  }

  private initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS packs (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        editable INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subtitles (
        norm TEXT PRIMARY KEY,
        en TEXT NOT NULL,
        tr TEXT NOT NULL,
        pack_id TEXT NOT NULL,
        pack_name TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'pack',
        hit_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_subtitles_pack_id ON subtitles(pack_id);
      CREATE INDEX IF NOT EXISTS idx_subtitles_updated_at ON subtitles(updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_subtitles_hit_count ON subtitles(hit_count DESC);

      CREATE TABLE IF NOT EXISTS app_state (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      DELETE FROM subtitles WHERE pack_id = 'gta6-local-db' AND (
        (length(trim(en)) >= 16 AND length(trim(tr)) <= 3)
        OR tr LIKE '[telefon]%'
        OR tr LIKE '[phone]%'
        OR tr LIKE '[altyazı]%'
      );
    `)

    const now = Date.now()
    this.db
      .prepare(
        `INSERT OR IGNORE INTO packs (id, name, editable, created_at) VALUES (?, ?, 1, ?)`
      )
      .run(LOCAL_DB_PACK_ID, LOCAL_DB_PACK_NAME, now)
  }

  private seedInitialPacks() {
    // 1. Seed starter pack (INSERT OR IGNORE keeps user edits intact)
    const starterPath = path.join(PACKS_DIR, 'gta6-starter-tr.json')
    if (fs.existsSync(starterPath)) {
      this.seedFileIfPresent(starterPath, 'gta6-starter-tr', false, 'pack', false)
    }

    // 2. Migrate any custom JSON/CSV packs in packs/custom
    if (fs.existsSync(CUSTOM_PACKS_DIR)) {
      const files = fs.readdirSync(CUSTOM_PACKS_DIR).sort()
      for (const file of files) {
        if (!/\.(json|json\.gz|csv|tsv)$/i.test(file)) continue
        const id = 'custom-' + file.replace(/\.(json\.gz|json|csv|tsv)$/i, '')
        this.seedFileIfPresent(path.join(CUSTOM_PACKS_DIR, file), id, false, 'pack', false)
      }
    }

    // 3. Migrate legacy gta6-user-cache.json if it exists from earlier version
    if (fs.existsSync(LEGACY_USER_CACHE_PATH)) {
      this.seedFileIfPresent(
        LEGACY_USER_CACHE_PATH,
        LOCAL_DB_PACK_ID,
        true,
        'cache',
        true
      )
    }
  }

  private seedFileIfPresent(
    filePath: string,
    packId: string,
    editable: boolean,
    source: string,
    overwriteExisting: boolean
  ) {
    try {
      const buf = fs.readFileSync(filePath)
      const { name, pairs } = parsePackPayload(buf, path.basename(filePath))
      if (pairs.length === 0) return

      const now = Date.now()
      const displayName = packId === LOCAL_DB_PACK_ID ? LOCAL_DB_PACK_NAME : name
      this.db
        .prepare(
          `INSERT INTO packs (id, name, editable, created_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET name = excluded.name`
        )
        .run(packId, displayName, editable ? 1 : 0, now)

      const stmt = overwriteExisting
        ? this.db.prepare(
            `INSERT INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
             ON CONFLICT(norm) DO UPDATE SET
               en = excluded.en,
               tr = excluded.tr,
               pack_id = excluded.pack_id,
               pack_name = excluded.pack_name,
               source = excluded.source,
               updated_at = excluded.updated_at`
          )
        : this.db.prepare(
            `INSERT OR IGNORE INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)`
          )

      this.db.exec('BEGIN')
      try {
        for (const [en, tr] of pairs) {
          const norm = normalizeKey(en)
          if (!norm) continue
          stmt.run(norm, en, tr, packId, displayName, source, now, now)
        }
        this.db.exec('COMMIT')
      } catch (err) {
        this.db.exec('ROLLBACK')
        throw err
      }
    } catch (err) {
      console.error(`[LocalDB] Paket aktarılamadı (${filePath}):`, err)
    }
  }

  private rebuildTokenIndex() {
    this.tokenIndex.clear()
    const rows = this.db.prepare('SELECT norm FROM subtitles').all() as Array<{ norm: string }>
    for (const row of rows) {
      this.indexNormTokens(row.norm)
    }
  }

  private indexNormTokens(norm: string) {
    for (const token of tokenize(norm)) {
      let bucket = this.tokenIndex.get(token)
      if (!bucket) {
        bucket = new Set<string>()
        this.tokenIndex.set(token, bucket)
      }
      if (bucket.size < 4000) {
        bucket.add(norm)
      }
    }
  }

  private getByNorm(norm: string): SubtitleRow | undefined {
    return this.db
      .prepare(
        `SELECT norm, en, tr, pack_id, pack_name, source, hit_count, updated_at
         FROM subtitles WHERE norm = ?`
      )
      .get(norm) as SubtitleRow | undefined
  }

  private recordHit(norm: string) {
    this.db.prepare(`UPDATE subtitles SET hit_count = hit_count + 1 WHERE norm = ?`).run(norm)
  }

  lookup(english: string, fuzzyThreshold = 0.87): PackLookupResult | null {
    const norm = normalizeKey(english)
    if (!norm) return null

    // 1. O(1) SQLite Primary Key exact lookup
    const exact = this.getByNorm(norm)
    if (exact) {
      this.recordHit(exact.norm)
      return {
        turkish: exact.tr,
        englishMatched: exact.en,
        packId: exact.pack_id,
        packName: exact.pack_name,
        matchType: 'exact',
        similarity: 1,
        isUserCache: exact.pack_id === LOCAL_DB_PACK_ID,
      }
    }

    // 2. Token-indexed fuzzy lookup (handles minor OCR typos like I/l)
    if (norm.length < 6 || fuzzyThreshold >= 1) return null

    const tokens = tokenize(norm)
    if (tokens.length === 0) return null

    const candidateScores = new Map<string, number>()
    for (const tok of tokens) {
      const bucket = this.tokenIndex.get(tok)
      if (!bucket) continue
      for (const candNorm of bucket) {
        candidateScores.set(candNorm, (candidateScores.get(candNorm) || 0) + 1)
      }
    }

    const minShared = Math.max(1, Math.floor(tokens.length * 0.5))
    const topCandidates = Array.from(candidateScores.entries())
      .filter(([, count]) => count >= minShared)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 25)

    let bestNorm = ''
    let bestSim = 0

    for (const [candNorm] of topCandidates) {
      const maxLen = Math.max(norm.length, candNorm.length)
      const dist = levenshtein(norm, candNorm)
      const sim = 1 - dist / maxLen
      if (sim > bestSim && sim >= fuzzyThreshold) {
        bestSim = sim
        bestNorm = candNorm
      }
    }

    if (bestNorm) {
      const row = this.getByNorm(bestNorm)
      if (row) {
        this.recordHit(row.norm)
        return {
          turkish: row.tr,
          englishMatched: row.en,
          packId: row.pack_id,
          packName: row.pack_name,
          matchType: 'fuzzy',
          similarity: Number(bestSim.toFixed(3)),
          isUserCache: row.pack_id === LOCAL_DB_PACK_ID,
        }
      }
    }

    return null
  }

  saveToUserCache(english: string, turkish: string, source = 'manual'): void {
    const cleanEn = english.trim()
    const cleanTr = turkish.trim()
    const norm = normalizeKey(cleanEn)
    if (!cleanEn || !cleanTr || !norm) return

    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(norm) DO UPDATE SET
           en = excluded.en,
           tr = excluded.tr,
           pack_id = excluded.pack_id,
           pack_name = excluded.pack_name,
           source = excluded.source,
           updated_at = excluded.updated_at`
      )
      .run(norm, cleanEn, cleanTr, LOCAL_DB_PACK_ID, LOCAL_DB_PACK_NAME, source, now, now)

    this.indexNormTokens(norm)
  }

  deleteFromUserCache(english: string): boolean {
    const norm = normalizeKey(english)
    if (!norm) return false
    const res = this.db.prepare('DELETE FROM subtitles WHERE norm = ?').run(norm)
    if (res.changes > 0) {
      this.rebuildTokenIndex()
      return true
    }
    return false
  }

  importPack(filename: string, rawBuffer: Buffer): { name: string; importedCount: number } {
    const safeName = filename.replace(/[^a-zA-Z0-9._-]/g, '_')
    const { name, pairs } = parsePackPayload(rawBuffer, safeName)
    if (pairs.length === 0) {
      throw new Error('Pakette geçerli İngilizce → Türkçe satır bulunamadı.')
    }

    const slug = safeName.replace(/\.(json\.gz|json|csv|tsv)$/i, '')
    const packId = `custom-${slug}`
    const now = Date.now()

    this.db
      .prepare(
        `INSERT INTO packs (id, name, editable, created_at)
         VALUES (?, ?, 0, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name`
      )
      .run(packId, name, now)

    const stmt = this.db.prepare(
      `INSERT INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 'pack', 0, ?, ?)
       ON CONFLICT(norm) DO UPDATE SET
         en = excluded.en,
         tr = excluded.tr,
         pack_id = excluded.pack_id,
         pack_name = excluded.pack_name,
         updated_at = excluded.updated_at`
    )

    this.db.exec('BEGIN')
    let count = 0
    try {
      for (const [en, tr] of pairs) {
        const norm = normalizeKey(en)
        if (!norm) continue
        stmt.run(norm, en, tr, packId, name, now, now)
        this.indexNormTokens(norm)
        count++
      }
      this.db.exec('COMMIT')
    } catch (err) {
      this.db.exec('ROLLBACK')
      throw err
    }

    return { name, importedCount: count }
  }

  exportCombinedPack(): { meta: Record<string, unknown>; entries: Record<string, string> } {
    const rows = this.db
      .prepare('SELECT en, tr FROM subtitles ORDER BY updated_at DESC')
      .all() as Array<{ en: string; tr: string }>
    const entries: Record<string, string> = {}
    for (const r of rows) {
      entries[r.en] = r.tr
    }
    return {
      meta: {
        id: 'gta6-local-db-export',
        name: 'GTA 6 Yerel DB Türkçe Altyazı Yedeği',
        exportedAt: new Date().toISOString(),
        count: rows.length,
      },
      entries,
    }
  }

  getDbFilePath(): string {
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
    } catch {
      // ignore
    }
    return DB_PATH
  }

  searchEntries(query: string, limit = 80, sort: 'recent' | 'hits' = 'recent'): PackEntry[] {
    const q = query.trim()
    const orderBy =
      sort === 'hits' ? 'hit_count DESC, updated_at DESC' : 'updated_at DESC, hit_count DESC'

    const rows = q
      ? (this.db
          .prepare(
            `SELECT en, tr, pack_name, source, hit_count, updated_at
             FROM subtitles
             WHERE en LIKE ? OR tr LIKE ?
             ORDER BY ${orderBy}
             LIMIT ?`
          )
          .all(`%${q}%`, `%${q}%`, limit) as Array<{
          en: string
          tr: string
          pack_name: string
          source: string
          hit_count: number
          updated_at: number
        }>)
      : (this.db
          .prepare(
            `SELECT en, tr, pack_name, source, hit_count, updated_at
             FROM subtitles
             ORDER BY ${orderBy}
             LIMIT ?`
          )
          .all(limit) as Array<{
          en: string
          tr: string
          pack_name: string
          source: string
          hit_count: number
          updated_at: number
        }>)

    return rows.map((r) => ({
      en: r.en,
      tr: r.tr,
      pack: r.pack_name,
      source: r.source,
      hitCount: r.hit_count,
      updatedAt: r.updated_at,
    }))
  }

  getRoiState(): RoiConfigState | null {
    const row = this.db
      .prepare(`SELECT value FROM app_state WHERE key = 'roi_state'`)
      .get() as { value?: string } | undefined
    if (!row?.value) return null
    try {
      return JSON.parse(row.value) as RoiConfigState
    } catch {
      return null
    }
  }

  saveRoiState(state: RoiConfigState): RoiConfigState {
    const now = Date.now()
    this.db
      .prepare(
        `INSERT INTO app_state (key, value, updated_at)
         VALUES ('roi_state', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
      )
      .run(JSON.stringify(state), now)
    return state
  }

  getStats(): PackStats {
    const totals = this.db
      .prepare(
        `SELECT
           COUNT(*) AS totalLines,
           COALESCE(SUM(hit_count), 0) AS totalReuseHits,
           COALESCE(SUM(CASE WHEN pack_id = ? THEN 1 ELSE 0 END), 0) AS learnedCount
         FROM subtitles`
      )
      .get(LOCAL_DB_PACK_ID) as {
      totalLines: number
      totalReuseHits: number
      learnedCount: number
    }

    const packRows = this.db
      .prepare(
        `SELECT p.id, p.name, p.editable, COUNT(s.norm) AS count
         FROM packs p
         LEFT JOIN subtitles s ON s.pack_id = p.id
         GROUP BY p.id
         ORDER BY p.editable DESC, count DESC`
      )
      .all() as Array<{ id: string; name: string; editable: number; count: number }>

    let dbSizeBytes = 0
    try {
      dbSizeBytes = fs.statSync(DB_PATH).size
      const walPath = DB_PATH + '-wal'
      if (fs.existsSync(walPath)) dbSizeBytes += fs.statSync(walPath).size
    } catch {
      // ignore
    }

    return {
      totalLines: Number(totals?.totalLines || 0),
      learnedCount: Number(totals?.learnedCount || 0),
      totalReuseHits: Number(totals?.totalReuseHits || 0),
      dbPath: 'data/subtranslate.db',
      dbSizeBytes,
      packs: packRows.map((p) => ({
        id: p.id,
        name: p.name,
        editable: Boolean(p.editable),
        count: Number(p.count || 0),
      })),
      sessionHits: { ...this.sessionHits },
    }
  }

  flushCacheNow() {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // ignore
    }
  }
}
