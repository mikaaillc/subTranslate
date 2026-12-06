import Foundation
import SQLite3

private let SQLITE_TRANSIENT_DESTRUCTOR = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

struct DBPackLookup {
    let turkish: String
    let englishMatched: String
    let packId: String
    let packName: String
    let matchType: String // "exact" | "fuzzy"
    let similarity: Double
    let isUserCache: Bool
}

final class LocalSubtitleDB {
    private var db: OpaquePointer?
    private let queue = DispatchQueue(label: "subtranslate.localdb")
    private let dbURL: URL
    private let settingsURL: URL
    private var tokenIndex: [String: Set<String>] = [:]
    private var cachedSettings: [String: Any]?

    private let localPackId = "gta6-local-db"
    private let localPackName = "GTA 6 Yerel DB (Otomatik Büyüyen)"

    var sessionPackHits = 0
    var sessionCacheHits = 0
    var sessionLiveHits = 0

    init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        self.dbURL = docs.appendingPathComponent("subtranslate.db")
        self.settingsURL = docs.appendingPathComponent("settings.json")
        openAndInit()
        seedBundledPack()
        rebuildTokenIndex()
    }

    deinit {
        if let db { sqlite3_close(db) }
    }

    var dbFilePath: URL {
        queue.sync {
            if let db { sqlite3_exec(db, "PRAGMA wal_checkpoint(PASSIVE);", nil, nil, nil) }
        }
        return dbURL
    }

    static func normalizeKey(_ text: String) -> String {
        var s = text.lowercased()
        s = s.replacingOccurrences(of: "’", with: "'")
        s = s.replacingOccurrences(of: "‘", with: "'")
        s = s.replacingOccurrences(of: "`", with: "'")
        s = s.replacingOccurrences(of: "“", with: "\"")
        s = s.replacingOccurrences(of: "”", with: "\"")
        var out = ""
        out.reserveCapacity(s.count)
        var lastWasSpace = true
        for scalar in s.unicodeScalars {
            let v = scalar.value
            let isAsciiAlphaNum = (v >= 97 && v <= 122) || (v >= 48 && v <= 57) || v == 39
            if isAsciiAlphaNum {
                out.unicodeScalars.append(scalar)
                lastWasSpace = false
            } else if !lastWasSpace {
                out.append(" ")
                lastWasSpace = true
            }
        }
        return out.trimmingCharacters(in: .whitespaces)
    }

    private static func tokenize(_ norm: String) -> [String] {
        norm.split(separator: " ").map(String.init).filter { $0.count >= 2 }
    }

    private static func levenshtein(_ a: String, _ b: String) -> Int {
        if a == b { return 0 }
        let ca = Array(a.utf8)
        let cb = Array(b.utf8)
        let m = ca.count
        let n = cb.count
        if m == 0 { return n }
        if n == 0 { return m }
        if abs(m - n) > Int(Double(max(m, n)) * 0.35) { return max(m, n) }

        var prev = Array(0...n)
        var curr = Array(repeating: 0, count: n + 1)
        for i in 1...m {
            curr[0] = i
            for j in 1...n {
                let cost = ca[i - 1] == cb[j - 1] ? 0 : 1
                curr[j] = min(prev[j] + 1, min(curr[j - 1] + 1, prev[j - 1] + cost))
            }
            swap(&prev, &curr)
        }
        return prev[n]
    }

    private func openAndInit() {
        queue.sync {
            if sqlite3_open(dbURL.path, &db) != SQLITE_OK {
                print("[LocalSubtitleDB] SQLite açılamadı")
                return
            }
            let schema = """
            PRAGMA journal_mode = WAL;
            PRAGMA synchronous = NORMAL;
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
            """
            sqlite3_exec(db, schema, nil, nil, nil)
            // Scrub untranslated rows, license plates, ALL-CAPS signs/menus, and known literal-MT mistakes
            let cleanupSQL = """
            DELETE FROM subtitles WHERE pack_id = 'gta6-local-db' AND (
              lower(trim(en)) = lower(trim(tr))
              OR length(trim(en)) < 5
              OR en = upper(en)
              OR en LIKE '%J26%'
              OR en LIKE '%|%'
              OR en LIKE '4B7 %'
              OR en LIKE '482 %'
              OR en LIKE '68H %'
              OR en LIKE 'des 487 %'
              OR en LIKE '%ORDER NECKLACI%'
              OR en LIKE '%CAUTION WIDE%'
              OR en LIKE '%CAUTIN WIDE%'
              OR en LIKE '%SENIORS DISCOUNT%'
              OR en LIKE '%BARNACLE BEAUTIES%'
              OR en LIKE '%Parrotfish out the wa%'
              OR en LIKE '%GO HOME%'
              OR en LIKE '%GO HOMI%'
              OR en LIKE '%PATRIOT BEER%'
              OR en LIKE '%MUDSLIDE%'
              OR en LIKE '%ECOLA SODA%'
              OR en LIKE '%LEONIDA DST%'
              OR en LIKE '%GONE FISHIN%'
              OR en LIKE '%¿SER%'
              OR tr LIKE '%Orospu oyunu%'
              OR tr LIKE '%altın tabak%'
              OR tr LIKE '%kanatlamalı%'
              OR tr LIKE '%Sadece bakma tatlım%'
              OR tr LIKE '%İsa Mesih%'
              OR tr LIKE '%Sersemletici%'
              OR tr = 'Kuyu'
              OR (length(trim(en)) >= 16 AND length(trim(tr)) <= 3)
              OR ((en LIKE '%! %: %' OR en LIKE '%? %: %' OR en LIKE '%. %: %') AND tr NOT LIKE '%:%' AND length(trim(tr)) * 2 < length(trim(en)))
              OR tr LIKE '[telefon]%'
              OR tr LIKE '[phone]%'
              OR tr LIKE '[altyazı]%'
            );
            """
            sqlite3_exec(db, cleanupSQL, nil, nil, nil)
            migrateV29WideSubtitleRoiUnsafe()
            insertPackMeta(id: localPackId, name: localPackName, editable: true)
        }
    }

    private func migrateV29WideSubtitleRoiUnsafe() {
        guard let db else { return }
        var stmt: OpaquePointer?
        var alreadyMigrated = false
        if sqlite3_prepare_v2(db, "SELECT value FROM app_state WHERE key = 'v29_roi_migrated';", -1, &stmt, nil) == SQLITE_OK {
            if sqlite3_step(stmt) == SQLITE_ROW { alreadyMigrated = true }
        }
        sqlite3_finalize(stmt)
        if alreadyMigrated { return }

        // Read existing ROI state so we preserve user's extra boxes while widening ONLY the narrow subtitle box!
        var existingStr: String?
        if sqlite3_prepare_v2(db, "SELECT value FROM app_state WHERE key = 'roi_state';", -1, &stmt, nil) == SQLITE_OK {
            if sqlite3_step(stmt) == SQLITE_ROW, let c = sqlite3_column_text(stmt, 0) {
                existingStr = String(cString: c)
            }
        }
        sqlite3_finalize(stmt)

        var newStateJSON = #"{"rois":[{"id":"subtitle","label":"Altyazı Kutusu","enabled":true,"x":0.05,"y":0.78,"w":0.90,"h":0.18},{"id":"objective","label":"Görev / Üst Sol","enabled":false,"x":0.02,"y":0.03,"w":0.38,"h":0.12},{"id":"phone","label":"GTA 6 Telefon","enabled":false,"x":0.72,"y":0.45,"w":0.25,"h":0.48}],"hidden":true}"#

        if let existingStr,
           let data = existingStr.data(using: .utf8),
           var obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           var rois = obj["rois"] as? [[String: Any]] {
            for i in 0..<rois.count {
                if (rois[i]["id"] as? String) == "subtitle" {
                    rois[i]["x"] = 0.05
                    rois[i]["y"] = 0.78
                    rois[i]["w"] = 0.90
                    rois[i]["h"] = 0.18
                    rois[i]["enabled"] = true
                }
            }
            obj["rois"] = rois
            if let outData = try? JSONSerialization.data(withJSONObject: obj),
               let outStr = String(data: outData, encoding: .utf8) {
                newStateJSON = outStr
            }
        }

        let now = Int64(Date().timeIntervalSince1970 * 1000)
        var up: OpaquePointer?
        let sql = "INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at;"
        if sqlite3_prepare_v2(db, sql, -1, &up, nil) == SQLITE_OK {
            sqlite3_bind_text(up, 1, "roi_state", -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_bind_text(up, 2, newStateJSON, -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_bind_int64(up, 3, now)
            sqlite3_step(up)
            sqlite3_reset(up)
            sqlite3_bind_text(up, 1, "v29_roi_migrated", -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_bind_text(up, 2, "1", -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_bind_int64(up, 3, now)
            sqlite3_step(up)
        }
        sqlite3_finalize(up)
    }

    private func insertPackMeta(id: String, name: String, editable: Bool) {
        guard let db else { return }
        var stmt: OpaquePointer?
        let sql = "INSERT INTO packs (id, name, editable, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name;"
        if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, id, -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_bind_text(stmt, 2, name, -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_bind_int(stmt, 3, editable ? 1 : 0)
            sqlite3_bind_int64(stmt, 4, Int64(Date().timeIntervalSince1970 * 1000))
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    private func seedBundledPack() {
        guard let seedURL = Bundle.main.url(forResource: "gta6-seed", withExtension: "json"),
              let data = try? Data(contentsOf: seedURL),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let entries = json["entries"] as? [String: String] else {
            return
        }
        let packName = (json["meta"] as? [String: Any])?["name"] as? String ?? "GTA 6 Başlangıç & Sokak Dili Paketi (TR)"
        queue.sync {
            guard let db else { return }
            insertPackMeta(id: "gta6-starter-tr", name: packName, editable: false)
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            sqlite3_exec(db, "BEGIN;", nil, nil, nil)
            var stmt: OpaquePointer?
            let sql = "INSERT OR IGNORE INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at) VALUES (?, ?, ?, 'gta6-starter-tr', ?, 'pack', 0, ?, ?);"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                for (en, tr) in entries {
                    let norm = Self.normalizeKey(en)
                    if norm.isEmpty || tr.isEmpty { continue }
                    sqlite3_reset(stmt)
                    sqlite3_bind_text(stmt, 1, norm, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 2, en, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 3, tr, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 4, packName, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_int64(stmt, 5, now)
                    sqlite3_bind_int64(stmt, 6, now)
                    sqlite3_step(stmt)
                }
            }
            sqlite3_finalize(stmt)
            sqlite3_exec(db, "COMMIT;", nil, nil, nil)
        }
    }

    private func rebuildTokenIndex() {
        queue.sync {
            tokenIndex.removeAll()
            guard let db else { return }
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "SELECT norm FROM subtitles;", -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    if let cstr = sqlite3_column_text(stmt, 0) {
                        let norm = String(cString: cstr)
                        indexTokensUnsafe(norm)
                    }
                }
            }
            sqlite3_finalize(stmt)
        }
    }

    private func indexTokensUnsafe(_ norm: String) {
        for tok in Self.tokenize(norm) {
            var set = tokenIndex[tok] ?? Set<String>()
            if set.count < 3000 {
                set.insert(norm)
                tokenIndex[tok] = set
            }
        }
    }

    private func fetchByNormUnsafe(_ norm: String) -> (en: String, tr: String, packId: String, packName: String)? {
        guard let db else { return nil }
        var stmt: OpaquePointer?
        var out: (String, String, String, String)? = nil
        if sqlite3_prepare_v2(db, "SELECT en, tr, pack_id, pack_name FROM subtitles WHERE norm = ?;", -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, norm, -1, SQLITE_TRANSIENT_DESTRUCTOR)
            if sqlite3_step(stmt) == SQLITE_ROW {
                let en = String(cString: sqlite3_column_text(stmt, 0))
                let tr = String(cString: sqlite3_column_text(stmt, 1))
                let pid = String(cString: sqlite3_column_text(stmt, 2))
                let pname = String(cString: sqlite3_column_text(stmt, 3))
                out = (en, tr, pid, pname)
            }
        }
        sqlite3_finalize(stmt)
        return out
    }

    private func bumpHitUnsafe(_ norm: String) {
        guard let db else { return }
        var stmt: OpaquePointer?
        if sqlite3_prepare_v2(db, "UPDATE subtitles SET hit_count = hit_count + 1 WHERE norm = ?;", -1, &stmt, nil) == SQLITE_OK {
            sqlite3_bind_text(stmt, 1, norm, -1, SQLITE_TRANSIENT_DESTRUCTOR)
            sqlite3_step(stmt)
        }
        sqlite3_finalize(stmt)
    }

    func lookup(english: String, fuzzyThreshold: Double) -> DBPackLookup? {
        let norm = Self.normalizeKey(english)
        if norm.isEmpty { return nil }

        return queue.sync {
            if let exact = fetchByNormUnsafe(norm) {
                bumpHitUnsafe(norm)
                return DBPackLookup(
                    turkish: exact.tr,
                    englishMatched: exact.en,
                    packId: exact.packId,
                    packName: exact.packName,
                    matchType: "exact",
                    similarity: 1.0,
                    isUserCache: exact.packId == localPackId
                )
            }

            guard norm.count >= 6, fuzzyThreshold < 1.0 else { return nil }
            let tokens = Self.tokenize(norm)
            if tokens.isEmpty { return nil }

            var scores: [String: Int] = [:]
            for tok in tokens {
                if let bucket = tokenIndex[tok] {
                    for cand in bucket {
                        scores[cand, default: 0] += 1
                    }
                }
            }
            let minShared = max(1, tokens.count / 2)
            let top = scores.filter { $0.value >= minShared }.sorted { $0.value > $1.value }.prefix(25)

            var bestNorm = ""
            var bestSim = 0.0
            for (cand, _) in top {
                let maxLen = max(norm.count, cand.count)
                let dist = Self.levenshtein(norm, cand)
                let sim = 1.0 - (Double(dist) / Double(maxLen))
                if sim > bestSim && sim >= fuzzyThreshold {
                    bestSim = sim
                    bestNorm = cand
                }
            }

            if !bestNorm.isEmpty, let row = fetchByNormUnsafe(bestNorm) {
                bumpHitUnsafe(bestNorm)
                return DBPackLookup(
                    turkish: row.tr,
                    englishMatched: row.en,
                    packId: row.packId,
                    packName: row.packName,
                    matchType: "fuzzy",
                    similarity: (bestSim * 1000).rounded() / 1000,
                    isUserCache: row.packId == localPackId
                )
            }
            return nil
        }
    }

    func saveEntry(en: String, tr: String, source: String) {
        let cleanEn = en.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanTr = tr.trimmingCharacters(in: .whitespacesAndNewlines)
        let norm = Self.normalizeKey(cleanEn)
        guard !cleanEn.isEmpty, !cleanTr.isEmpty, !norm.isEmpty else { return }

        queue.sync {
            guard let db else { return }
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            var stmt: OpaquePointer?
            let sql = """
            INSERT INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
            ON CONFLICT(norm) DO UPDATE SET
              en = excluded.en,
              tr = excluded.tr,
              pack_id = excluded.pack_id,
              pack_name = excluded.pack_name,
              source = excluded.source,
              updated_at = excluded.updated_at;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, norm, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_text(stmt, 2, cleanEn, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_text(stmt, 3, cleanTr, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_text(stmt, 4, localPackId, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_text(stmt, 5, localPackName, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_text(stmt, 6, source, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_int64(stmt, 7, now)
                sqlite3_bind_int64(stmt, 8, now)
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
            indexTokensUnsafe(norm)
        }
    }

    func deleteEntry(en: String) -> Bool {
        let norm = Self.normalizeKey(en)
        guard !norm.isEmpty else { return false }
        var deleted = false
        queue.sync {
            guard let db else { return }
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "DELETE FROM subtitles WHERE norm = ?;", -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, norm, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_step(stmt)
                deleted = sqlite3_changes(db) > 0
            }
            sqlite3_finalize(stmt)
        }
        if deleted { rebuildTokenIndex() }
        return deleted
    }

    func importPack(filename: String, data: Data) throws -> (name: String, count: Int) {
        let lower = filename.lowercased()
        let baseName = filename.replacingOccurrences(of: #"\.(json|csv|tsv)$"#, with: "", options: .regularExpression)
        var pairs: [(String, String)] = []
        var packName = baseName

        if lower.hasSuffix(".tsv") || lower.hasSuffix(".csv") {
            let text = String(data: data, encoding: .utf8) ?? ""
            let sep: Character = lower.hasSuffix(".tsv") ? "\t" : ","
            for line in text.split(whereSeparator: \.isNewline) {
                let parts = line.split(separator: sep, maxSplits: 1).map {
                    String($0).trimmingCharacters(in: CharacterSet(charactersIn: "\" "))
                }
                if parts.count == 2, !parts[0].isEmpty, !parts[1].isEmpty {
                    pairs.append((parts[0], parts[1]))
                }
            }
        } else {
            let obj = try JSONSerialization.jsonObject(with: data)
            if let dict = obj as? [String: Any] {
                if let meta = dict["meta"] as? [String: Any], let n = meta["name"] as? String {
                    packName = n
                }
                let src = (dict["entries"] as? [String: Any]) ?? (dict["lines"] as? [String: Any]) ?? dict
                for (k, v) in src where k != "meta" {
                    if let s = v as? String, !k.isEmpty, !s.isEmpty {
                        pairs.append((k, s))
                    }
                }
            } else if let arr = obj as? [[String: Any]] {
                for item in arr {
                    let en = (item["en"] ?? item["english"] ?? item["source"]) as? String ?? ""
                    let tr = (item["tr"] ?? item["turkish"] ?? item["target"]) as? String ?? ""
                    if !en.isEmpty && !tr.isEmpty { pairs.append((en, tr)) }
                }
            }
        }

        if pairs.isEmpty {
            throw NSError(domain: "SubTranslate", code: 400, userInfo: [NSLocalizedDescriptionKey: "Pakette geçerli satır bulunamadı."])
        }

        let packId = "custom-\(baseName)"
        var count = 0
        queue.sync {
            guard let db else { return }
            insertPackMeta(id: packId, name: packName, editable: false)
            let now = Int64(Date().timeIntervalSince1970 * 1000)
            sqlite3_exec(db, "BEGIN;", nil, nil, nil)
            var stmt: OpaquePointer?
            let sql = """
            INSERT INTO subtitles (norm, en, tr, pack_id, pack_name, source, hit_count, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, 'pack', 0, ?, ?)
            ON CONFLICT(norm) DO UPDATE SET en=excluded.en, tr=excluded.tr, pack_id=excluded.pack_id, pack_name=excluded.pack_name, updated_at=excluded.updated_at;
            """
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                for (en, tr) in pairs {
                    let norm = Self.normalizeKey(en)
                    if norm.isEmpty { continue }
                    sqlite3_reset(stmt)
                    sqlite3_bind_text(stmt, 1, norm, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 2, en, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 3, tr, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 4, packId, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 5, packName, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_int64(stmt, 6, now)
                    sqlite3_bind_int64(stmt, 7, now)
                    sqlite3_step(stmt)
                    indexTokensUnsafe(norm)
                    count += 1
                }
            }
            sqlite3_finalize(stmt)
            sqlite3_exec(db, "COMMIT;", nil, nil, nil)
        }
        return (packName, count)
    }

    func searchEntries(query: String, limit: Int, sort: String) -> [[String: Any]] {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        let order = sort == "hits" ? "hit_count DESC, updated_at DESC" : "updated_at DESC, hit_count DESC"
        return queue.sync {
            guard let db else { return [] }
            var rows: [[String: Any]] = []
            var stmt: OpaquePointer?
            let sql = q.isEmpty
                ? "SELECT en, tr, pack_name, source, hit_count, updated_at FROM subtitles ORDER BY \(order) LIMIT ?;"
                : "SELECT en, tr, pack_name, source, hit_count, updated_at FROM subtitles WHERE en LIKE ? OR tr LIKE ? ORDER BY \(order) LIMIT ?;"

            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                if q.isEmpty {
                    sqlite3_bind_int(stmt, 1, Int32(limit))
                } else {
                    let pat = "%\(q)%"
                    sqlite3_bind_text(stmt, 1, pat, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_text(stmt, 2, pat, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                    sqlite3_bind_int(stmt, 3, Int32(limit))
                }
                while sqlite3_step(stmt) == SQLITE_ROW {
                    rows.append([
                        "en": String(cString: sqlite3_column_text(stmt, 0)),
                        "tr": String(cString: sqlite3_column_text(stmt, 1)),
                        "pack": String(cString: sqlite3_column_text(stmt, 2)),
                        "source": String(cString: sqlite3_column_text(stmt, 3)),
                        "hitCount": Int(sqlite3_column_int(stmt, 4)),
                        "updatedAt": Int64(sqlite3_column_int64(stmt, 5)),
                    ])
                }
            }
            sqlite3_finalize(stmt)
            return rows
        }
    }

    func exportCombinedJSON() -> [String: Any] {
        return queue.sync {
            guard let db else { return ["entries": [:]] }
            var entries: [String: String] = [:]
            var stmt: OpaquePointer?
            if sqlite3_prepare_v2(db, "SELECT en, tr FROM subtitles ORDER BY updated_at DESC;", -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    let en = String(cString: sqlite3_column_text(stmt, 0))
                    let tr = String(cString: sqlite3_column_text(stmt, 1))
                    entries[en] = tr
                }
            }
            sqlite3_finalize(stmt)
            return [
                "meta": [
                    "id": "gta6-ipad-local-db",
                    "name": "GTA 6 iPad Yerel DB Yedeği",
                    "count": entries.count,
                ],
                "entries": entries,
            ]
        }
    }

    func getStats() -> [String: Any] {
        return queue.sync {
            guard let db else { return [:] }
            var totalLines = 0
            var totalReuseHits = 0
            var learnedCount = 0
            var stmt: OpaquePointer?
            let sql = "SELECT COUNT(*), COALESCE(SUM(hit_count), 0), COALESCE(SUM(CASE WHEN pack_id = ? THEN 1 ELSE 0 END), 0) FROM subtitles;"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, localPackId, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                if sqlite3_step(stmt) == SQLITE_ROW {
                    totalLines = Int(sqlite3_column_int(stmt, 0))
                    totalReuseHits = Int(sqlite3_column_int(stmt, 1))
                    learnedCount = Int(sqlite3_column_int(stmt, 2))
                }
            }
            sqlite3_finalize(stmt)

            var packs: [[String: Any]] = []
            let pSql = "SELECT p.id, p.name, p.editable, COUNT(s.norm) FROM packs p LEFT JOIN subtitles s ON s.pack_id = p.id GROUP BY p.id ORDER BY p.editable DESC, COUNT(s.norm) DESC;"
            if sqlite3_prepare_v2(db, pSql, -1, &stmt, nil) == SQLITE_OK {
                while sqlite3_step(stmt) == SQLITE_ROW {
                    packs.append([
                        "id": String(cString: sqlite3_column_text(stmt, 0)),
                        "name": String(cString: sqlite3_column_text(stmt, 1)),
                        "editable": sqlite3_column_int(stmt, 2) != 0,
                        "count": Int(sqlite3_column_int(stmt, 3)),
                    ])
                }
            }
            sqlite3_finalize(stmt)

            let sizeBytes = (try? FileManager.default.attributesOfItem(atPath: dbURL.path)[.size] as? Int) ?? 0
            return [
                "totalLines": totalLines,
                "learnedCount": learnedCount,
                "totalReuseHits": totalReuseHits,
                "dbPath": "iPad/Documents/subtranslate.db",
                "dbSizeBytes": sizeBytes,
                "packs": packs,
                "sessionHits": [
                    "pack": sessionPackHits,
                    "cache": sessionCacheHits,
                    "live": sessionLiveHits,
                ],
            ]
        }
    }

    // MARK: - ROI State & Settings

    func getRoiState() -> [String: Any]? {
        return queue.sync {
            guard let db else { return nil }
            var stmt: OpaquePointer?
            var str: String?
            if sqlite3_prepare_v2(db, "SELECT value FROM app_state WHERE key = 'roi_state';", -1, &stmt, nil) == SQLITE_OK {
                if sqlite3_step(stmt) == SQLITE_ROW, let c = sqlite3_column_text(stmt, 0) {
                    str = String(cString: c)
                }
            }
            sqlite3_finalize(stmt)
            guard let str, let data = str.data(using: .utf8),
                  let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
            return obj
        }
    }

    func saveRoiState(_ state: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: state),
              let jsonStr = String(data: data, encoding: .utf8) else { return }
        queue.sync {
            guard let db else { return }
            var stmt: OpaquePointer?
            let sql = "INSERT INTO app_state (key, value, updated_at) VALUES ('roi_state', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at;"
            if sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK {
                sqlite3_bind_text(stmt, 1, jsonStr, -1, SQLITE_TRANSIENT_DESTRUCTOR)
                sqlite3_bind_int64(stmt, 2, Int64(Date().timeIntervalSince1970 * 1000))
                sqlite3_step(stmt)
            }
            sqlite3_finalize(stmt)
        }
    }

    func getSettings() -> [String: Any] {
        return queue.sync {
            if let cached = cachedSettings { return cached }
            var defaults: [String: Any] = [
                "engine": "free",
                "geminiApiKey": "",
                "geminiModel": "gemini-2.5-flash",
                "groqApiKey": "",
                "groqModel": "qwen/qwen3.8-27b",
                "deeplApiKey": "",
                "deeplPro": false,
                "ollamaUrl": "http://127.0.0.1:11434",
                "ollamaModel": "gemma3:4b",
                "ocrMode": "accurate",
                "ocrIntervalMs": 350,
                "videoBitrateKbps": 4000,
                "boostContrast": true,
                "autoSaveToPack": true,
                "fuzzyThreshold": 0.87,
                "overlayFontSize": 34,
                "overlayBgOpacity": 0.72,
                "overlayShowOriginal": true,
                "overlayBottomOffset": 48,
            ]
            if let data = try? Data(contentsOf: settingsURL),
               let saved = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                for (k, v) in saved { defaults[k] = v }
                var migrated = false
                if let gm = defaults["groqModel"] as? String, NativeTranslator.deprecatedGroqModels.contains(gm) {
                    defaults["groqModel"] = NativeTranslator.defaultGroqModel
                    migrated = true
                }
                // One-time v3.1 migration: switch unbounded 17.8 Mbps 1080p (0) or <=3000 to rock-solid 720p @ 4000 kbps
                if defaults["v31BitrateMigrated"] as? Bool != true {
                    if let vb = defaults["videoBitrateKbps"] as? Int, vb == 0 || vb <= 3000 {
                        defaults["videoBitrateKbps"] = 4000
                    }
                    defaults["v31BitrateMigrated"] = true
                    migrated = true
                }
                if migrated, let updatedData = try? JSONSerialization.data(withJSONObject: defaults, options: [.prettyPrinted]) {
                    try? updatedData.write(to: settingsURL, options: .atomic)
                }
            }
            cachedSettings = defaults
            return defaults
        }
    }

    func updateSettings(_ patch: [String: Any]) -> [String: Any] {
        var cur = getSettings()
        for (k, v) in patch { cur[k] = v }
        queue.sync {
            cachedSettings = cur
        }
        if let data = try? JSONSerialization.data(withJSONObject: cur, options: [.prettyPrinted]) {
            try? data.write(to: settingsURL, options: .atomic)
        }
        return cur
    }
}
