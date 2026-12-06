import Foundation
import Network

/// Embedded local HTTP server running on `http://127.0.0.1:18456` inside the iPad app.
/// Serves the bundled React web UI AND handles all OCR, SQLite DB, Translation, and Xbox xHome APIs locally on-device.
final class LocalHTTPServer {
    static let port: UInt16 = 18456
    static let baseURL = "http://127.0.0.1:\(port)"

    private var listener: NWListener?
    private var listenerReady = false
    private var restarting = false
    private let queue = DispatchQueue(label: "subtranslate.httpserver", attributes: .concurrent)
    // ONE single serial Vision OCR queue (v3.3): Apple Silicon Vision/Espresso can deadlock if two
    // VNRecognizeTextRequest calls execute concurrently across mismatched QoS queues!
    // Network translation (Groq/Google) runs 100% OUTSIDE this queue, so phone/objective HTTP waits
    // still NEVER block subtitle scanning!
    private let visionOcrQueue = DispatchQueue(label: "subtranslate.visionocr", qos: .userInteractive)
    private let stateLock = NSLock()
    private var visionQueuedCount = 0
    private var lastSlowLogAt: CFAbsoluteTime = 0
    private var pendingSecNormByRegion: [String: String] = [:]

    private let ocr = NativeVisionOCR()
    private let db = LocalSubtitleDB()
    private let translator = NativeTranslator()
    private let xbox = NativeXboxAuth()
    private let debugLogQueue = DispatchQueue(label: "subtranslate.debuglog", qos: .utility)
    private let debugLogURL: URL = {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        return docs.appendingPathComponent("xbox-debug.log")
    }()

    private func appendDebugLogLines(_ lines: [String]) {
        guard !lines.isEmpty else { return }
        let block = lines.joined(separator: "\n") + "\n"
        debugLogQueue.async { [url = debugLogURL] in
            guard let data = block.data(using: .utf8) else { return }
            let fm = FileManager.default
            if fm.fileExists(atPath: url.path) {
                if let attrs = try? fm.attributesOfItem(atPath: url.path),
                   let size = attrs[.size] as? Int, size > 260_000,
                   let existing = try? String(contentsOf: url, encoding: .utf8) {
                    let tail = existing.components(separatedBy: "\n").suffix(400).joined(separator: "\n") + "\n"
                    try? (tail + block).write(to: url, atomically: true, encoding: .utf8)
                    return
                }
                if let fh = try? FileHandle(forWritingTo: url) {
                    fh.seekToEndOfFile()
                    fh.write(data)
                    try? fh.close()
                    return
                }
            }
            try? data.write(to: url, options: .atomic)
        }
    }

    private func readDebugLogTail(limit: Int = 200) -> String {
        debugLogQueue.sync {
            guard let text = try? String(contentsOf: debugLogURL, encoding: .utf8) else { return "" }
            let lines = text.components(separatedBy: "\n").filter { !$0.isEmpty }
            return lines.suffix(limit).joined(separator: "\n")
        }
    }

    private struct RecentTurn {
        let fullNorm: String
        let bodyNorm: String
        let speaker: String?
        let at: CFAbsoluteTime
    }

    private var lastNormByRegion: [String: String] = [:]
    private var lastRawScreenNormByRegion: [String: String] = [:]
    private var lastBodyNormByRegion: [String: String] = [:]
    private var lastSpeakerByRegion: [String: String] = [:]
    private var recentTurnsByRegion: [String: [RecentTurn]] = [:]
    private var lastConfByRegion: [String: Float] = [:]
    private var lastEmittedAtByRegion: [String: CFAbsoluteTime] = [:]
    private var emptyCountByRegion: [String: Int] = [:]
    private var blankSinceByRegion: [String: CFAbsoluteTime] = [:]
    private var uiClearedByRegion: [String: Bool] = [:]
    private var history: [[String: Any]] = []

    private let speakerTurkishNames: [String: String] = [
        "local": "Yerel",
        "locals": "Yerliler",
        "cop": "Polis",
        "cops": "Polisler",
        "police": "Polis",
        "police officer": "Polis",
        "officer": "Memur",
        "guard": "Güvenlik",
        "security": "Güvenlik",
        "security guard": "Güvenlik",
        "gang member": "Çete Üyesi",
        "unknown language": "Yabancı Dil",
        "stranger": "Yabancı",
        "tourist": "Turist",
        "clerk": "Tezgahtar",
        "store clerk": "Tezgahtar",
        "stylist": "Kuaför",
        "dispatch": "Telsiz",
        "dispatcher": "Telsiz",
        "driver": "Sürücü",
        "worker": "İşçi",
        "customer": "Müşteri",
        "bystander": "Tanık",
        "medic": "Sağlıkçı",
        "paramedic": "Sağlıkçı",
        "doctor": "Doktor",
        "bartender": "Barmen",
        "bouncer": "Koruma",
        "waiter": "Garson",
        "waitress": "Garson",
        "neighbor": "Komşu",
        "passenger": "Yolcu",
        "pedestrian": "Yaya",
        "woman": "Kadın",
        "man": "Adam",
        "guy": "Adam",
        "girl": "Kız",
    ]

    private let ocrTypoFixes: [(String, String)] = [
        (#"\bl'(m|ll|ve|d)\b"#, "I'$1"),
        (#"([A-Za-z])/(t|s|m|ll|ve|re|d)\b"#, "$1'$2"),
        (#"\b(Move|Stop|Wait|Run|Help|Fuck|Shit|Hey|Whoa|Mattia)l(?=\s|$)"#, "$1!"),
        (#"\bvour\b"#, "your"),
        (#"\bpersent\b"#, "percent"),
        (#"\bokav\b"#, "okay"),
        (#"\bfuckino\b"#, "fucking"),
        (#"\btryina\b"#, "trying"),
        (#"\b(conna|carna|corna)\b"#, "gonna"),
        (#"\bgotte\b"#, "gotta"),
        (#"\blat's\b"#, "let's"),
        (#"\bdant\b"#, "don't"),
        (#"\bthare\b"#, "there"),
        (#"\btroucht\b"#, "thought"),
        (#"\bchark\b"#, "shark"),
        (#"\b(spearaun|sopanaun|spearoun)\b"#, "speargun"),
        (#"\bblesdina\b"#, "bleeding"),
        (#"\byour taut\b"#, "your fault"),
        (#"\b(Babbs|Dabbs|Dobos)\b"#, "Dobbs"),
        (#"\b(Jereny|Jeromy|lerar|larem)\b"#, "Jeremy"),
        (#"\b(Kule|Kels)\b"#, "Kyle"),
    ]

    private let speakerColors: [String: String] = [
        "jason": "#fde047",
        "lucia": "#22d3ee",
        "cal": "#fbbf24",
        "boobie": "#fb923c",
        "dre": "#a78bfa",
        "brian": "#34d399",
        "police": "#60a5fa",
        "polis": "#60a5fa",
        "cop": "#60a5fa",
        "officer": "#60a5fa",
        "güvenlik": "#f87171",
        "gang member": "#ef4444",
        "çete üyesi": "#ef4444",
    ]

    func start() {
        stateLock.lock()
        if listener != nil && listenerReady {
            stateLock.unlock()
            return
        }
        let old = listener
        listener = nil
        listenerReady = false
        stateLock.unlock()

        old?.cancel()

        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            let l = try NWListener(using: params, on: NWEndpoint.Port(rawValue: Self.port)!)
            l.newConnectionHandler = { [weak self] conn in
                self?.handleConnection(conn)
            }
            l.stateUpdateHandler = { [weak self] state in
                guard let self else { return }
                switch state {
                case .ready:
                    self.stateLock.lock()
                    self.listenerReady = true
                    self.restarting = false
                    self.stateLock.unlock()
                    print("[LocalHTTPServer] Ready on \(Self.baseURL)")
                    Task { await self.xbox.hydrateIfNeeded() }
                case .failed(let err):
                    print("[LocalHTTPServer] Listener failed: \(err) — auto-restarting...")
                    self.scheduleRestart()
                case .cancelled:
                    self.stateLock.lock()
                    let isCurrent = (self.listener === l)
                    if isCurrent { self.listenerReady = false }
                    self.stateLock.unlock()
                    if isCurrent {
                        self.scheduleRestart()
                    }
                default:
                    break
                }
            }
            stateLock.lock()
            self.listener = l
            stateLock.unlock()
            l.start(queue: queue)
        } catch {
            print("[LocalHTTPServer] Start error: \(error)")
            scheduleRestart()
        }
    }

    func ensureRunning() {
        stateLock.lock()
        let ok = (listener != nil && listenerReady)
        stateLock.unlock()
        if !ok {
            start()
        }
    }

    private func scheduleRestart() {
        stateLock.lock()
        if restarting {
            stateLock.unlock()
            return
        }
        restarting = true
        listenerReady = false
        let old = listener
        listener = nil
        stateLock.unlock()

        old?.cancel()
        queue.asyncAfter(deadline: .now() + 0.45) { [weak self] in
            guard let self else { return }
            self.stateLock.lock()
            self.restarting = false
            self.stateLock.unlock()
            self.start()
        }
    }

    private final class ConnectionReadState {
        var buffer = Data()
        var headersParsed = false
        var method = "GET"
        var target = "/"
        var contentLength = 0
        var bodyStart = 0
        var resolutionHeader = "720p"
        var finished = false
        var timeoutItem: DispatchWorkItem?
    }

    private func handleConnection(_ conn: NWConnection) {
        let state = ConnectionReadState()
        let timeout = DispatchWorkItem { [weak conn] in
            if !state.finished {
                state.finished = true
                conn?.cancel()
            }
        }
        state.timeoutItem = timeout
        queue.asyncAfter(deadline: .now() + 12.0, execute: timeout)

        conn.start(queue: queue)
        receiveHTTP(conn: conn, state: state)
    }

    private func receiveHTTP(conn: NWConnection, state: ConnectionReadState) {
        conn.receive(minimumIncompleteLength: 1, maximumLength: 131072) { [weak self] data, _, isComplete, error in
            guard let self else {
                state.timeoutItem?.cancel()
                conn.cancel()
                return
            }
            if state.finished { return }
            if error != nil {
                state.finished = true
                state.timeoutItem?.cancel()
                conn.cancel()
                return
            }

            if let data, !data.isEmpty {
                state.buffer.append(data)
            }

            if !state.headersParsed {
                if let headerRange = state.buffer.range(of: Data("\r\n\r\n".utf8)) {
                    let headerData = state.buffer.subdata(in: 0..<headerRange.lowerBound)
                    let headerStr = String(data: headerData, encoding: .utf8) ?? ""
                    let lines = headerStr.components(separatedBy: "\r\n")
                    let firstParts = (lines.first ?? "").split(separator: " ")
                    state.method = firstParts.count > 0 ? String(firstParts[0]) : "GET"
                    state.target = firstParts.count > 1 ? String(firstParts[1]) : "/"
                    state.bodyStart = headerRange.upperBound

                    var expectsContinue = false
                    for line in lines.dropFirst() {
                        if let colon = line.firstIndex(of: ":") {
                            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                            if key == "content-length" {
                                state.contentLength = Int(val) ?? 0
                            } else if key == "expect" && val.lowercased().contains("100-continue") {
                                expectsContinue = true
                            } else if key == "x-subtranslate-resolution" {
                                state.resolutionHeader = val.lowercased()
                            }
                        }
                    }
                    state.headersParsed = true

                    // Respond to CFNetwork/WKWebView Expect: 100-continue immediately so large POSTs never stall
                    if expectsContinue && (state.buffer.count - state.bodyStart) < state.contentLength {
                        conn.send(content: Data("HTTP/1.1 100 Continue\r\n\r\n".utf8), completion: .contentProcessed { _ in })
                    }
                } else if !isComplete {
                    self.receiveHTTP(conn: conn, state: state)
                    return
                } else {
                    state.finished = true
                    state.timeoutItem?.cancel()
                    conn.cancel()
                    return
                }
            }

            let availableBody = state.buffer.count - state.bodyStart
            if availableBody < state.contentLength && !isComplete {
                self.receiveHTTP(conn: conn, state: state)
                return
            }

            state.finished = true
            state.timeoutItem?.cancel()
            let bodyEnd = min(state.buffer.count, state.bodyStart + state.contentLength)
            let body = state.bodyStart < bodyEnd ? state.buffer.subdata(in: state.bodyStart..<bodyEnd) : Data()
            let method = state.method
            let target = state.target
            let resHeader = state.resolutionHeader
            state.buffer.removeAll(keepingCapacity: false)

            let task = Task {
                let resp = await self.route(method: method, target: target, body: body, resolutionHeader: resHeader)
                guard !Task.isCancelled else { return }
                self.sendResponse(conn: conn, status: resp.status, contentType: resp.contentType, body: resp.body, extraHeaders: resp.extraHeaders)
            }
            conn.stateUpdateHandler = { state in
                if case .cancelled = state { task.cancel() }
                else if case .failed = state { task.cancel() }
            }
        }
    }

    private func sendResponse(
        conn: NWConnection,
        status: Int,
        contentType: String,
        body: Data,
        extraHeaders: [String: String] = [:]
    ) {
        let reason: String
        switch status {
        case 200: reason = "OK"
        case 204: reason = "No Content"
        case 400: reason = "Bad Request"
        case 401: reason = "Unauthorized"
        case 404: reason = "Not Found"
        default: reason = "Error"
        }

        var head = "HTTP/1.1 \(status) \(reason)\r\n"
        head += "Access-Control-Allow-Origin: *\r\n"
        head += "Access-Control-Allow-Methods: GET, POST, PUT, DELETE, OPTIONS\r\n"
        head += "Access-Control-Allow-Headers: Content-Type, Authorization, X-SubTranslate-Resolution\r\n"
        head += "Cache-Control: no-store\r\n"
        if status != 204 {
            head += "Content-Type: \(contentType)\r\n"
            head += "Content-Length: \(body.count)\r\n"
        }
        for (k, v) in extraHeaders {
            head += "\(k): \(v)\r\n"
        }
        head += "Connection: close\r\n\r\n"

        var payload = Data(head.utf8)
        if status != 204 { payload.append(body) }
        conn.send(content: payload, contentContext: .finalMessage, isComplete: true, completion: .contentProcessed { [weak self] _ in
            self?.queue.asyncAfter(deadline: .now() + 0.05) {
                conn.cancel()
            }
        })
    }

    private struct HTTPResp {
        let status: Int
        let contentType: String
        let body: Data
        let extraHeaders: [String: String]

        static func json(_ obj: Any, status: Int = 200, extraHeaders: [String: String] = [:]) -> HTTPResp {
            let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
            return HTTPResp(status: status, contentType: "application/json; charset=utf-8", body: data, extraHeaders: extraHeaders)
        }

        static func error(_ message: String, status: Int = 500) -> HTTPResp {
            .json(["error": message], status: status)
        }
    }

    private func parseJSON(_ data: Data) -> [String: Any] {
        (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:]
    }

    private func parseQuery(_ target: String) -> (path: String, query: [String: String]) {
        guard let comps = URLComponents(string: "http://127.0.0.1\(target)") else {
            return (target, [:])
        }
        var q: [String: String] = [:]
        for item in comps.queryItems ?? [] {
            q[item.name] = item.value ?? ""
        }
        return (comps.path, q)
    }

    // MARK: - Router

    private func route(method: String, target: String, body: Data, resolutionHeader: String = "720p") async -> HTTPResp {
        if method == "OPTIONS" {
            return HTTPResp(status: 204, contentType: "text/plain", body: Data(), extraHeaders: [:])
        }

        let (path, query) = parseQuery(target)

        // --- System Info ---
        if method == "GET" && path == "/api/info" {
            return .json([
                "port": Int(Self.port),
                "lanIp": "127.0.0.1",
                "studioUrl": "\(Self.baseURL)/",
                "companionUrl": "\(Self.baseURL)/companion",
                "overlayUrl": "\(Self.baseURL)/overlay",
                "audioUrl": "\(Self.baseURL)/audio",
                "ocrAvailable": true,
                "ocrEngine": "Apple Vision (iPad On-Device)",
            ])
        }

        // --- Settings ---
        if path == "/api/settings" {
            if method == "GET" { return .json(db.getSettings()) }
            if method == "PUT" { return .json(db.updateSettings(parseJSON(body))) }
        }

        if method == "POST" && path == "/api/settings/test-engine" {
            let patch = parseJSON(body)
            let cfg = patch.isEmpty ? db.getSettings() : db.updateSettings(patch)
            let res = await translator.testEngine(settings: cfg)
            return .json(res)
        }

        if method == "GET" && path == "/api/settings/engine-status" {
            return .json(translator.getDiagnostics())
        }

        // --- Shared ROI State ---
        if path == "/api/rois" {
            if method == "GET" {
                if let st = db.getRoiState() { return .json(["state": st]) }
                return .json(["state": NSNull()])
            }
            if method == "PUT" {
                let json = parseJSON(body)
                db.saveRoiState(json)
                return .json(["state": json])
            }
        }

        // --- OCR & Subtitle Pipeline ---
        if method == "POST" && path == "/api/ocr/frame" {
            let json = parseJSON(body)
            let region = json["region"] as? String ?? "subtitle"
            guard let img = json["imageBase64"] as? String, !img.isEmpty else {
                return .error("imageBase64 gerekli", status: 400)
            }
            return await handleOCRFrame(region: region, imageBase64: img)
        }

        if method == "POST" && path == "/api/ocr/reset" {
            stateLock.lock()
            lastNormByRegion.removeAll()
            lastRawScreenNormByRegion.removeAll()
            lastBodyNormByRegion.removeAll()
            lastSpeakerByRegion.removeAll()
            recentTurnsByRegion.removeAll()
            lastConfByRegion.removeAll()
            lastEmittedAtByRegion.removeAll()
            emptyCountByRegion.removeAll()
            blankSinceByRegion.removeAll()
            uiClearedByRegion.removeAll()
            pendingSecNormByRegion.removeAll()
            stateLock.unlock()
            return .json(["ok": true])
        }

        if method == "POST" && path == "/api/translate/text" {
            let json = parseJSON(body)
            let region = json["region"] as? String ?? "subtitle"
            let text = (json["text"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return .error("Metin boş", status: 400) }
            let ev = await translateLine(region: region, rawEnglish: text, ocrMs: 0, totalStart: CFAbsoluteTimeGetCurrent())
            return .json(ev)
        }

        if method == "POST" && path == "/api/history/clear" {
            stateLock.lock()
            history.removeAll()
            lastNormByRegion.removeAll()
            lastRawScreenNormByRegion.removeAll()
            lastBodyNormByRegion.removeAll()
            lastSpeakerByRegion.removeAll()
            recentTurnsByRegion.removeAll()
            blankSinceByRegion.removeAll()
            uiClearedByRegion.removeAll()
            stateLock.unlock()
            return .json(["ok": true])
        }

        // --- Local SQLite DB & Packs ---
        if method == "GET" && path == "/api/packs/stats" {
            return .json(db.getStats())
        }

        if method == "GET" && path == "/api/packs/entries" {
            let q = query["q"] ?? ""
            let limit = min(200, Int(query["limit"] ?? "80") ?? 80)
            let sort = query["sort"] == "hits" ? "hits" : "recent"
            return .json(["entries": db.searchEntries(query: q, limit: limit, sort: sort)])
        }

        if path == "/api/packs/entry" {
            let json = parseJSON(body)
            if method == "POST" {
                let en = json["en"] as? String ?? ""
                let tr = json["tr"] as? String ?? ""
                guard !en.isEmpty, !tr.isEmpty else { return .error("EN ve TR gerekli", status: 400) }
                db.saveEntry(en: en, tr: tr, source: "manual")
                return .json(["ok": true, "stats": db.getStats()])
            }
            if method == "DELETE" {
                let en = json["en"] as? String ?? ""
                let del = db.deleteEntry(en: en)
                return .json(["ok": del, "stats": db.getStats()])
            }
        }

        if method == "POST" && path == "/api/packs/import" {
            let json = parseJSON(body)
            guard let filename = json["filename"] as? String,
                  let b64 = json["contentBase64"] as? String,
                  let rawData = Data(base64Encoded: b64) else {
                return .error("Geçersiz paket verisi", status: 400)
            }
            do {
                let res = try db.importPack(filename: filename, data: rawData)
                return .json(["ok": true, "name": res.name, "importedCount": res.count, "stats": db.getStats()])
            } catch {
                return .error(error.localizedDescription, status: 400)
            }
        }

        if method == "GET" && path == "/api/packs/export" {
            return .json(
                db.exportCombinedJSON(),
                extraHeaders: ["Content-Disposition": "attachment; filename=\"gta6-ipad-yerel-db.json\""]
            )
        }

        if method == "GET" && path == "/api/packs/export-db" {
            if let data = try? Data(contentsOf: db.dbFilePath) {
                return HTTPResp(
                    status: 200,
                    contentType: "application/octet-stream",
                    body: data,
                    extraHeaders: ["Content-Disposition": "attachment; filename=\"subtranslate-ipad.db\""]
                )
            }
            return .error("DB dosyası okunamadı", status: 500)
        }

        // --- Xbox Remote Play Auth & xHome Proxy ---
        if method == "GET" && path == "/api/xbox/status" {
            return .json(await xbox.getStatus())
        }

        if method == "POST" && path == "/api/xbox/auth/start" {
            do {
                return .json(try await xbox.startDeviceCodeLogin())
            } catch {
                return .error(error.localizedDescription)
            }
        }

        if method == "POST" && path == "/api/xbox/auth/refresh" {
            do {
                try await xbox.refreshStreamingTokens()
                return .json(await xbox.getStatus())
            } catch {
                return .error(error.localizedDescription)
            }
        }

        if method == "POST" && path == "/api/xbox/auth/logout" {
            await xbox.logout()
            return .json(await xbox.getStatus())
        }

        if method == "PUT" && path == "/api/xbox/region" {
            let json = parseJSON(body)
            let baseUri = json["baseUri"] as? String ?? ""
            do {
                return .json(try await xbox.setRegion(baseUri: baseUri))
            } catch {
                return .error(error.localizedDescription, status: 400)
            }
        }

        if method == "GET" && path == "/api/xbox/consoles" {
            do {
                let consoles = try await xbox.listConsoles()
                return .json(["consoles": consoles])
            } catch {
                return .error(error.localizedDescription)
            }
        }

        if method == "GET" && path == "/api/xbox/msal" {
            do {
                let tok = try await xbox.getMsalTransferToken()
                return .json(["token": tok])
            } catch {
                return .error(error.localizedDescription)
            }
        }

        if method == "POST" && path == "/api/xbox/keepalive/start" {
            let json = parseJSON(body)
            if let sp = json["sessionPath"] as? String {
                await xbox.startKeepalive(sessionPath: sp)
                return .json(["ok": true, "sessionPath": sp])
            }
            return .error("sessionPath gerekli", status: 400)
        }

        if method == "POST" && path == "/api/xbox/keepalive/stop" {
            await xbox.stopKeepalive()
            return .json(["ok": true])
        }

        if method == "POST" && path == "/api/xbox/debug-log" {
            let json = parseJSON(body)
            if let lines = json["lines"] as? [String] {
                appendDebugLogLines(lines)
            } else if let line = json["line"] as? String, !line.isEmpty {
                appendDebugLogLines([line])
            }
            return .json(["ok": true])
        }

        if method == "GET" && path == "/api/xbox/debug-log" {
            let limit = min(500, Int(query["limit"] ?? "200") ?? 200)
            return .json(["log": readDebugLogTail(limit: limit)])
        }

        if method == "POST" && path == "/api/xbox/debug-log/clear" {
            debugLogQueue.sync { try? FileManager.default.removeItem(at: debugLogURL) }
            return .json(["ok": true])
        }

        if path.hasPrefix("/api/xbox/proxy") {
            let sub = String(path.dropFirst("/api/xbox/proxy".count))
            let prefer720p = resolutionHeader != "1080p"
            do {
                let resp = try await xbox.proxyRequest(method: method, path: sub, body: body, prefer720p: prefer720p)
                return HTTPResp(status: resp.status, contentType: resp.contentType, body: resp.data, extraHeaders: [:])
            } catch {
                return .error(error.localizedDescription)
            }
        }

        // --- Bundled Static React Web UI ---
        return serveStatic(path: path)
    }

    // MARK: - OCR + Subtitle Pipeline

    private func cleanSingleSubtitleLine(_ rawLine: String) -> String {
        var s = rawLine.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
        s = s.trimmingCharacters(in: CharacterSet(charactersIn: "|_~•·¡….- \n\t"))
        // Fix pipe '|' misread as pronoun 'I' (e.g. "Here-here | go!" -> "Here-here I go!")
        s = s.replacingOccurrences(of: #"(^|\s)\|(\s|'|$)"#, with: "$1I$2", options: .regularExpression)
        // Fix clipped "rk: " -> "Clerk: "
        s = s.replacingOccurrences(of: #"^rk:\s+"#, with: "Clerk: ", options: .regularExpression)
        // Fix semicolon instead of colon after speaker
        s = s.replacingOccurrences(of: #"^([A-Z][A-Za-z]{1,14});\s+"#, with: "$1: ", options: .regularExpression)

        // Strip leading license plates / ALL-CAPS HUD signs before a 1-3 word speaker label
        // e.g. "J26_187 Local: Get off...", "des 487 Cop: Yeah...", "ORDER NECKLACI Store Clerk: ..."
        if let re = try? NSRegularExpression(pattern: #"^(.+?)\s+([A-Z][A-Za-z.'-]{1,15}(?:\s+[A-Z][A-Za-z.'-]{1,15}){0,2}:\s+.+)$"#),
           let m = re.firstMatch(in: s, range: NSRange(s.startIndex..<s.endIndex, in: s)),
           let rPrefix = Range(m.range(at: 1), in: s),
           let rRest = Range(m.range(at: 2), in: s) {
            let prefix = String(s[rPrefix])
            let hasDigits = prefix.rangeOfCharacter(from: .decimalDigits) != nil
            let lowerCount = prefix.unicodeScalars.filter { CharacterSet.lowercaseLetters.contains($0) }.count
            let upperCount = prefix.unicodeScalars.filter { CharacterSet.uppercaseLetters.contains($0) }.count
            let looksLikePlateOrHud =
                (prefix.count <= 16 && hasDigits) ||
                (upperCount >= 3 && lowerCount <= 2)
            if looksLikePlateOrHud {
                s = String(s[rRest])
            }
        }

        // Strip leading short license plate token with digits even without speaker ("68H you need...", "J26 Cal ...")
        s = s.replacingOccurrences(
            of: #"^(?:[A-Za-z0-9_~-]{0,3}\d[A-Za-z0-9_~-]{1,5}\s+){1,2}"#,
            with: "",
            options: .regularExpression
        )

        // Strip trailing ALL-CAPS button prompts ("... RUN", "... MAYB", "... EXIT")
        s = s.replacingOccurrences(
            of: #"(?:\s+[A-Z]{3,10}){1,2}\s*$"#,
            with: "",
            options: .regularExpression
        )

        for (pat, rep) in ocrTypoFixes {
            if let re = try? NSRegularExpression(pattern: pat, options: [.caseInsensitive]) {
                let range = NSRange(s.startIndex..<s.endIndex, in: s)
                s = re.stringByReplacingMatches(in: s, range: range, withTemplate: rep)
            }
        }
        return s.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func cleanOcrText(_ raw: String, region: String) -> String {
        if region != "subtitle" {
            // Preserve multi-line formatting for extra boxes (phone messages, menus, HUD instructions)
            let lines = raw
                .components(separatedBy: .newlines)
                .map { line -> String in
                    var l = line.replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression)
                    l = l.trimmingCharacters(in: CharacterSet(charactersIn: "|_~•· \t\r"))
                    l = l.replacingOccurrences(of: #"(^|\s)\|(\s|'|$)"#, with: "$1I$2", options: .regularExpression)
                    return l
                }
                .filter { !$0.isEmpty }
            return lines.joined(separator: "\n")
        }
        return cleanSingleSubtitleLine(raw)
    }

    private func startsWithSpeakerLabel(_ text: String) -> Bool {
        text.range(of: #"^[A-Z][A-Za-z.'-]{1,15}(?:\s+[A-Z][A-Za-z.'-]{1,15}){0,2}:\s+\S"#, options: .regularExpression) != nil
    }

    /// Parses vertically-separated Vision rows into logical GTA 6 dialogue turns:
    /// - Stacked speakers (`Lucia: ...` + `\n` + `Jason: ...`) become TWO distinct turns.
    /// - Long single-speaker wrapped lines (`Jason: I told you we shouldn't\ntake that road.`) merge into ONE turn.
    private func buildSubtitleTurns(_ rawMultiline: String) -> [String] {
        let rawRows = rawMultiline
            .components(separatedBy: .newlines)
            .map { cleanSingleSubtitleLine($0) }
            .filter { !$0.isEmpty }

        // Split any single row that accidentally concatenated two speakers inline
        var pieces: [String] = []
        let inlineSpeakerRe = try? NSRegularExpression(pattern: #"^(.+[.!?…])\s+([A-Z][A-Za-z.'-]{1,15}(?:\s+[A-Z][A-Za-z.'-]{1,15}){0,2}:\s+.+)$"#)
        for row in rawRows {
            if let re = inlineSpeakerRe,
               let m = re.firstMatch(in: row, range: NSRange(row.startIndex..<row.endIndex, in: row)),
               let r1 = Range(m.range(at: 1), in: row),
               let r2 = Range(m.range(at: 2), in: row) {
                pieces.append(String(row[r1]).trimmingCharacters(in: .whitespaces))
                pieces.append(String(row[r2]).trimmingCharacters(in: .whitespaces))
            } else {
                pieces.append(row)
            }
        }

        var turns: [String] = []
        for piece in pieces {
            guard let prev = turns.last else {
                turns.append(piece)
                continue
            }
            let prevEnded = prev.hasSuffix(".") || prev.hasSuffix("!") || prev.hasSuffix("?") || prev.hasSuffix("…")
            if startsWithSpeakerLabel(piece) || prevEnded {
                turns.append(piece)
            } else {
                turns[turns.count - 1] = prev + " " + piece
            }
        }
        return turns
    }

    private func matchesRecentTurn(fullNorm: String, bodyNorm: String, recent: RecentTurn) -> Bool {
        if fullNorm == recent.fullNorm { return true }
        if !bodyNorm.isEmpty && bodyNorm == recent.bodyNorm { return true }
        if isSameActiveSubtitle(recent.fullNorm, fullNorm) { return true }
        if bodyNorm.count >= 4 && recent.bodyNorm.count >= 4 && isSameActiveSubtitle(recent.bodyNorm, bodyNorm) {
            return true
        }
        return false
    }

    private func isBodyCompletionUpgrade(prevBody: String, candBody: String, prevConf: Float, candConf: Float) -> Bool {
        guard !prevBody.isEmpty, !candBody.isEmpty else { return false }
        let extendsPrev = candBody.hasPrefix(prevBody) || candBody.contains(prevBody)
        let moreComplete =
            (extendsPrev && candBody.count >= prevBody.count + 2) ||
            candBody.count >= prevBody.count + 4 ||
            candBody.count >= Int(Double(prevBody.count) * 1.12)
        let higherConf = candConf >= prevConf + 0.16 && prevConf < 0.80 && candBody.count >= prevBody.count
        return moreComplete || higherConf
    }

    private func isNoise(_ text: String, confidence: Float, region: String) -> Bool {
        let minConf: Float = 0.24
        if confidence > 0 && confidence < minConf { return true }
        if text.count < 2 { return true }
        if text.range(of: #"0{4,}|(.)\1{5,}"#, options: .regularExpression) != nil { return true }

        let letters = text.unicodeScalars.filter { CharacterSet.letters.contains($0) }.count
        if letters < 2 { return true }

        // Exclude normal sentence punctuation (. , ! ? ... ' " -) so short lines like "No...", "Oh?!", "Hey..." NEVER get dropped!
        let normalPunct = CharacterSet(charactersIn: ".,!?…'\"“”’‘-:;()—–")
        let meaningfulChars = text.unicodeScalars.filter {
            !CharacterSet.whitespacesAndNewlines.contains($0) && !normalPunct.contains($0)
        }.count
        if meaningfulChars > 0 && Double(letters) / Double(meaningfulChars) < (region == "subtitle" ? 0.60 : 0.45) {
            return true
        }

        // Allow vowelless vocalizations & common slang acronyms ("Shhh!", "Hmm...", "Mhm.", "Pfft!", "WTF!", "OMG!", "STFU!")
        let lowerText = text.lowercased()
        let allowedShortVocal = lowerText.range(of: #"^(sh+h*|hm+m*|mh+m*|pf+t*|tsk|br+r*|wtf|omg|stfu|ffs|lmao)"#, options: .regularExpression) != nil
        if !allowedShortVocal && letters >= 4 && text.range(of: #"[aeiouyAEIOUY]"#, options: .regularExpression) == nil {
            return true
        }

        if region == "subtitle" {
            let lower = text.unicodeScalars.filter { CharacterSet.lowercaseLetters.contains($0) }.count
            let upper = text.unicodeScalars.filter { CharacterSet.uppercaseLetters.contains($0) }.count
            let isShout = text.hasSuffix("!") || text.hasSuffix("?")
            if !isShout {
                if lower == 0 && upper >= 4 { return true }
                if letters >= 8 && Double(upper) / Double(letters) > 0.80 { return true }
            }
        }
        return false
    }

    private func isSameActiveSubtitle(_ prevNorm: String, _ nextNorm: String, sinceEmit: Double = 99.0, rawNext: String = "") -> Bool {
        if prevNorm == nextNorm { return true }
        if prevNorm.isEmpty || nextNorm.isEmpty { return false }

        // Only treat a shorter prefix/suffix as a fade-out artifact if it happens <0.8s after emit
        // AND lacks terminal punctuation (like "Now,"). Real short replies ("What the fuck?", "No way.", "Shit!") ALWAYS pass!
        let hasTerminalPunct = rawNext.hasSuffix("!") || rawNext.hasSuffix("?") || rawNext.hasSuffix(".")
        if sinceEmit < 0.8 && !hasTerminalPunct && nextNorm.count <= 8 && nextNorm.count < prevNorm.count
            && (prevNorm.hasPrefix(nextNorm) || prevNorm.hasSuffix(nextNorm)) {
            return true
        }

        let lenRatio = Double(min(prevNorm.count, nextNorm.count)) / Double(max(prevNorm.count, nextNorm.count))
        if lenRatio < 0.58 { return false }

        if prevNorm.contains(nextNorm) || nextNorm.contains(prevNorm) {
            if lenRatio >= 0.82 { return true }
        }
        let a = Set(prevNorm.split(separator: " ").map(String.init).filter { $0.count >= 2 })
        let b = Set(nextNorm.split(separator: " ").map(String.init).filter { $0.count >= 2 })
        if a.isEmpty || b.isEmpty { return false }
        let shared = a.intersection(b).count
        let dice = (2.0 * Double(shared)) / Double(a.count + b.count)
        return dice >= 0.78
    }

    private func parseSpeaker(_ text: String) -> (speaker: String?, body: String) {
        if let re = try? NSRegularExpression(pattern: #"^([A-Z][A-Za-z0-9 .'-]{1,22}):\s+(.+)$"#),
           let match = re.firstMatch(in: text, range: NSRange(text.startIndex..<text.endIndex, in: text)),
           let r1 = Range(match.range(at: 1), in: text),
           let r2 = Range(match.range(at: 2), in: text) {
            let rawSpeaker = String(text[r1]).trimmingCharacters(in: .whitespaces)
            let displaySpeaker = speakerTurkishNames[rawSpeaker.lowercased()] ?? rawSpeaker
            return (displaySpeaker, String(text[r2]).trimmingCharacters(in: .whitespaces))
        }
        return (nil, text)
    }

    private func handleOCRFrame(region: String, imageBase64: String) async -> HTTPResp {
        let totalStart = CFAbsoluteTimeGetCurrent()
        let isSub = (region == "subtitle")

        // Backpressure gate: never queue an unbounded OCR backlog, and yield immediately to `subtitle`
        // if Vision is currently busy so dialogue always wins the single Vision queue!
        stateLock.lock()
        let maxAllowedQueue = isSub ? 2 : 1
        if visionQueuedCount >= maxAllowedQueue {
            stateLock.unlock()
            return .json(["changed": false, "skipped": true, "ocrMs": 0])
        }
        visionQueuedCount += 1
        stateLock.unlock()

        let cfg = db.getSettings()
        let mode = cfg["ocrMode"] as? String ?? "accurate"
        let boost = cfg["boostContrast"] as? Bool ?? true

        let (rawText, conf, ocrMs): (String, Float, Int) = await withCheckedContinuation { cont in
            visionOcrQueue.async {
                let res = autoreleasepool {
                    self.ocr.recognize(imageBase64: imageBase64, mode: mode, boostContrast: boost, region: region)
                }
                self.stateLock.lock()
                self.visionQueuedCount = max(0, self.visionQueuedCount - 1)
                self.stateLock.unlock()
                cont.resume(returning: res)
            }
        }
        let now = CFAbsoluteTimeGetCurrent()

        // --- ANTI-FLICKER GTA 6 SUBTITLE PIPELINE (v3.4) ---
        if isSub {
            let turns = buildSubtitleTurns(rawText).filter { !isNoise($0, confidence: conf, region: region) }

            if turns.isEmpty {
                var shouldClear = false
                stateLock.lock()
                let empties = (emptyCountByRegion[region] ?? 0) + 1
                emptyCountByRegion[region] = empties
                let blankStart = blankSinceByRegion[region] ?? now
                if empties == 1 { blankSinceByRegion[region] = now }
                let blankSec = now - blankStart

                // Hold Turkish subtitle steady through transient 1-3 frame glare/fade blinks (<0.80s),
                // and NEVER wipe dedup state until the screen is genuinely silent for >=0.80s!
                if empties >= 4 && blankSec >= 0.80 {
                    lastRawScreenNormByRegion.removeValue(forKey: region)
                    lastNormByRegion.removeValue(forKey: region)
                    lastBodyNormByRegion.removeValue(forKey: region)
                    lastSpeakerByRegion.removeValue(forKey: region)
                    lastConfByRegion.removeValue(forKey: region)
                    if uiClearedByRegion[region] != true {
                        uiClearedByRegion[region] = true
                        shouldClear = true
                    }
                }
                if blankSec >= 2.0 {
                    recentTurnsByRegion.removeValue(forKey: region)
                }
                stateLock.unlock()

                if shouldClear {
                    return .json(["changed": true, "cleared": true, "ocrMs": ocrMs])
                }
                return .json(["changed": false, "rawOcr": "", "ocrMs": ocrMs])
            }

            let fullJoined = turns.joined(separator: " ")
            let rawScreenNorm = LocalSubtitleDB.normalizeKey(fullJoined)

            stateLock.lock()
            emptyCountByRegion[region] = 0
            blankSinceByRegion.removeValue(forKey: region)
            uiClearedByRegion[region] = false

            // Prune recent emitted turns older than 9s
            var recent = (recentTurnsByRegion[region] ?? []).filter { (now - $0.at) <= 9.0 }
            recentTurnsByRegion[region] = recent

            let prevRawScreen = lastRawScreenNormByRegion[region]
            let prevFull = lastNormByRegion[region]
            let prevBody = lastBodyNormByRegion[region]
            let prevSpeaker = lastSpeakerByRegion[region]
            let prevConf = lastConfByRegion[region] ?? 0
            let lastEmittedAt = lastEmittedAtByRegion[region] ?? 0
            let sinceEmit = now - lastEmittedAt

            // Fast path: exact full-screen match (completely eliminates 2-speaker ping-pong!)
            if let prevRawScreen, rawScreenNorm == prevRawScreen {
                stateLock.unlock()
                return .json(["changed": false, "rawOcr": fullJoined, "ocrMs": ocrMs])
            }

            // Pick ONLY newly appeared / upgraded turns from stacked GTA 6 rows (e.g. Lucia top + Jason bottom)
            var chosenText = fullJoined
            var emittedSubTurns: [String] = turns

            if turns.count >= 2 {
                var unseen: [String] = []
                for t in turns {
                    let (_, tBody) = parseSpeaker(t)
                    let tFullNorm = LocalSubtitleDB.normalizeKey(t)
                    let tBodyNorm = LocalSubtitleDB.normalizeKey(tBody)
                    let isUpgradingActive = (prevBody != nil)
                        && isSameActiveSubtitle(prevBody!, tBodyNorm, sinceEmit: sinceEmit, rawNext: tBody)
                        && isBodyCompletionUpgrade(prevBody: prevBody!, candBody: tBodyNorm, prevConf: prevConf, candConf: conf)
                    let alreadySeen = !isUpgradingActive && recent.contains {
                        matchesRecentTurn(fullNorm: tFullNorm, bodyNorm: tBodyNorm, recent: $0)
                    }
                    if !alreadySeen {
                        unseen.append(t)
                    }
                }
                if unseen.isEmpty {
                    // All currently visible rows were already emitted recently (e.g. slight OCR jitter or fade)
                    if prevRawScreen == nil || rawScreenNorm.count >= prevRawScreen!.count {
                        lastRawScreenNormByRegion[region] = rawScreenNorm
                    }
                    stateLock.unlock()
                    return .json(["changed": false, "rawOcr": fullJoined, "ocrMs": ocrMs])
                } else if unseen.count == 1 {
                    chosenText = unseen[0]
                    emittedSubTurns = unseen
                } else {
                    let hasSecondSpeaker = startsWithSpeakerLabel(unseen[1])
                    chosenText = unseen.joined(separator: hasSecondSpeaker ? "\n" : " ")
                    emittedSubTurns = unseen
                }
            }

            let (candSpeaker, candBody) = parseSpeaker(chosenText)
            let candFullNorm = LocalSubtitleDB.normalizeKey(chosenText)
            let candBodyNorm = LocalSubtitleDB.normalizeKey(candBody)

            // Check against active emitted turn (speaker-aware: flickering speaker name NEVER causes re-emit!)
            let sameAsActive: Bool = {
                if let prevFull, isSameActiveSubtitle(prevFull, candFullNorm, sinceEmit: sinceEmit, rawNext: chosenText) {
                    return true
                }
                if let prevBody, !prevBody.isEmpty && !candBodyNorm.isEmpty {
                    if prevBody == candBodyNorm { return true }
                    if prevBody.count >= 4 && candBodyNorm.count >= 4
                        && isSameActiveSubtitle(prevBody, candBodyNorm, sinceEmit: sinceEmit, rawNext: candBody) {
                        return true
                    }
                }
                return false
            }()

            if sameAsActive {
                let upgraded = (prevBody != nil) && isBodyCompletionUpgrade(
                    prevBody: prevBody!,
                    candBody: candBodyNorm,
                    prevConf: prevConf,
                    candConf: conf
                )
                let gainedSpeaker = (prevSpeaker == nil && candSpeaker != nil && prevBody == candBodyNorm)
                // If speaker flickered OFF (prevSpeaker != nil && candSpeaker == nil) and body didn't grow, ignore!
                if !upgraded && !gainedSpeaker {
                    if prevRawScreen == nil || rawScreenNorm.count >= prevRawScreen!.count {
                        lastRawScreenNormByRegion[region] = rawScreenNorm
                    }
                    stateLock.unlock()
                    return .json(["changed": false, "rawOcr": chosenText, "ocrMs": ocrMs])
                }
            } else if turns.count == 1 {
                // Single visible row matches a turn emitted within the last 9s (e.g. dimmed Row 2 flickered off
                // leaving Row 1 alone, or Row 1 faded off leaving Row 2 alone) -> NEVER flip backwards!
                let matchedOld = recent.contains {
                    matchesRecentTurn(fullNorm: candFullNorm, bodyNorm: candBodyNorm, recent: $0)
                }
                if matchedOld {
                    stateLock.unlock()
                    return .json(["changed": false, "rawOcr": chosenText, "ocrMs": ocrMs])
                }
            }

            // Record full screen + active turn + recent turns history
            lastRawScreenNormByRegion[region] = rawScreenNorm
            lastNormByRegion[region] = candFullNorm
            lastBodyNormByRegion[region] = candBodyNorm
            if let s = candSpeaker { lastSpeakerByRegion[region] = s }
            else { lastSpeakerByRegion.removeValue(forKey: region) }
            lastConfByRegion[region] = conf
            lastEmittedAtByRegion[region] = now

            recent.append(RecentTurn(fullNorm: candFullNorm, bodyNorm: candBodyNorm, speaker: candSpeaker, at: now))
            if emittedSubTurns.count >= 2 {
                for sub in emittedSubTurns {
                    let (ss, sb) = parseSpeaker(sub)
                    recent.append(RecentTurn(
                        fullNorm: LocalSubtitleDB.normalizeKey(sub),
                        bodyNorm: LocalSubtitleDB.normalizeKey(sb),
                        speaker: ss,
                        at: now
                    ))
                }
            }
            if recent.count > 8 { recent = Array(recent.suffix(8)) }
            recentTurnsByRegion[region] = recent
            stateLock.unlock()

            let ev = await translateLine(region: region, rawEnglish: chosenText, ocrMs: ocrMs, totalStart: totalStart, ocrConfidence: conf)
            let totalMs = Int((CFAbsoluteTimeGetCurrent() - totalStart) * 1000)
            if totalMs >= 2500 {
                let logNow = CFAbsoluteTimeGetCurrent()
                var shouldLog = false
                stateLock.lock()
                if logNow - lastSlowLogAt >= 10.0 {
                    lastSlowLogAt = logNow
                    shouldLog = true
                }
                stateLock.unlock()
                if shouldLog {
                    let src = ev["source"] as? String ?? "?"
                    let trMs = ev["translateMs"] as? Int ?? 0
                    let diag = translator.getDiagnostics()
                    let err = (diag["error"] as? String ?? "").prefix(60)
                    let df = ISO8601DateFormatter()
                    let ts = String(df.string(from: Date()).dropFirst(11).prefix(8))
                    appendDebugLogLines(["[\(ts)] [OCR-Yavaş] reg=\(region) ocr=\(ocrMs)ms tr=\(trMs)ms tot=\(totalMs)ms src=\(src) \(err)"])
                }
            }
            return .json(["changed": true, "event": ev, "rawOcr": chosenText, "ocrMs": ocrMs])
        }

        // --- SECONDARY EXTRA BOXES (`phone` / `objective`) ---
        var cleaned = cleanOcrText(rawText, region: region)
        if cleaned.count > 480 {
            cleaned = String(cleaned.prefix(480))
        }

        if cleaned.isEmpty || isNoise(cleaned, confidence: conf, region: region) {
            var shouldClear = false
            stateLock.lock()
            pendingSecNormByRegion.removeValue(forKey: region)
            let empties = (emptyCountByRegion[region] ?? 0) + 1
            emptyCountByRegion[region] = empties
            if empties >= 3 && lastNormByRegion[region] != nil {
                lastNormByRegion.removeValue(forKey: region)
                lastConfByRegion.removeValue(forKey: region)
                shouldClear = true
            }
            stateLock.unlock()

            if shouldClear {
                return .json(["changed": true, "cleared": true, "ocrMs": ocrMs])
            }
            return .json(["changed": false, "rawOcr": cleaned, "ocrMs": ocrMs])
        }

        stateLock.lock()
        let prev = lastNormByRegion[region]
        let prevConf = lastConfByRegion[region] ?? 0
        let lastEmittedAt = lastEmittedAtByRegion[region] ?? 0
        stateLock.unlock()

        let norm = LocalSubtitleDB.normalizeKey(cleaned)
        let sinceEmit = now - lastEmittedAt

        // For extra boxes (`phone` / `objective`), debounce short (<22 char) flashing text across 2 scans
        // so passing street signs / truck logos while driving NEVER burn Groq quota!
        if cleaned.count < 22 {
            stateLock.lock()
            let prevPending = pendingSecNormByRegion[region]
            if prevPending != norm && (prev == nil || !isSameActiveSubtitle(prev!, norm)) {
                pendingSecNormByRegion[region] = norm
                stateLock.unlock()
                return .json(["changed": false, "rawOcr": cleaned, "ocrMs": ocrMs])
            }
            pendingSecNormByRegion.removeValue(forKey: region)
            stateLock.unlock()
        } else {
            stateLock.lock()
            pendingSecNormByRegion.removeValue(forKey: region)
            stateLock.unlock()
        }

        stateLock.lock()
        emptyCountByRegion[region] = 0
        if let prev, isSameActiveSubtitle(prev, norm, sinceEmit: sinceEmit, rawNext: cleaned) {
            let extendsPrev = norm.hasPrefix(prev) || norm.contains(prev)
            let moreComplete =
                (extendsPrev && norm.count >= prev.count + 2) ||
                norm.count >= prev.count + 4 ||
                norm.count >= Int(Double(prev.count) * 1.12)
            let higherConf = conf >= prevConf + 0.14 && prevConf < 0.85 && norm.count >= prev.count
            if !moreComplete && !higherConf {
                stateLock.unlock()
                return .json(["changed": false, "rawOcr": cleaned, "ocrMs": ocrMs])
            }
        }
        lastNormByRegion[region] = norm
        lastConfByRegion[region] = conf
        lastEmittedAtByRegion[region] = now
        stateLock.unlock()

        let ev = await translateLine(region: region, rawEnglish: cleaned, ocrMs: ocrMs, totalStart: totalStart, ocrConfidence: conf)
        return .json(["changed": true, "event": ev, "rawOcr": cleaned, "ocrMs": ocrMs])
    }

    private func translateLine(region: String, rawEnglish: String, ocrMs: Int, totalStart: CFAbsoluteTime, ocrConfidence: Float = 1.0) async -> [String: Any] {
        let cfg = db.getSettings()
        let fuzzy = cfg["fuzzyThreshold"] as? Double ?? 0.87
        let autoSave = cfg["autoSaveToPack"] as? Bool ?? true

        let (speaker, body) = parseSpeaker(rawEnglish)
        let speakerColor = speaker.map { speakerColors[$0.lowercased()] ?? "#f5b942" }

        let tStart = CFAbsoluteTimeGetCurrent()
        let hit = db.lookup(english: rawEnglish, fuzzyThreshold: fuzzy) ?? (speaker != nil ? db.lookup(english: body, fuzzyThreshold: fuzzy) : nil)

        if let hit {
            if hit.isUserCache { db.sessionCacheHits += 1 } else { db.sessionPackHits += 1 }
            let tMs = max(1, Int((CFAbsoluteTimeGetCurrent() - tStart) * 1000))
            let totalMs = Int((CFAbsoluteTimeGetCurrent() - totalStart) * 1000)
            var ev: [String: Any] = [
                "id": UUID().uuidString,
                "region": region,
                "english": body,
                "turkish": hit.turkish,
                "source": hit.isUserCache ? "cache" : "pack",
                "packName": hit.packName,
                "matchType": hit.matchType,
                "similarity": hit.similarity,
                "ocrMs": ocrMs,
                "translateMs": tMs,
                "totalMs": totalMs,
                "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
            ]
            if let speaker { ev["speaker"] = speaker }
            if let speakerColor { ev["speakerColor"] = speakerColor }
            recordHistory(ev)
            return ev
        }

        stateLock.lock()
        let ctx: [(en: String, tr: String)] = history.suffix(5).compactMap {
            guard let e = $0["english"] as? String, let t = $0["turkish"] as? String else { return nil }
            return (e, t)
        }
        stateLock.unlock()

        let translated = await translator.translate(english: body, settings: cfg, recentContext: ctx, region: region)
        db.sessionLiveHits += 1

        let genuinelyTranslated = translated.ok
            && !translated.turkish.isEmpty
            && translated.turkish.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() != body.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        if autoSave && genuinelyTranslated && ocrConfidence >= 0.72 && body.count >= 4 {
            db.saveEntry(en: body, tr: translated.turkish, source: translated.source)
        }

        let totalMs = Int((CFAbsoluteTimeGetCurrent() - totalStart) * 1000)
        var ev: [String: Any] = [
            "id": UUID().uuidString,
            "region": region,
            "english": body,
            "turkish": translated.turkish,
            "source": translated.source,
            "matchType": "live",
            "ocrMs": ocrMs,
            "translateMs": translated.ms,
            "totalMs": totalMs,
            "timestamp": Int64(Date().timeIntervalSince1970 * 1000),
        ]
        if let speaker { ev["speaker"] = speaker }
        if let speakerColor { ev["speakerColor"] = speakerColor }
        recordHistory(ev)
        return ev
    }

    private func recordHistory(_ ev: [String: Any]) {
        stateLock.lock()
        history.append(ev)
        if history.count > 120 { history = Array(history.suffix(120)) }
        stateLock.unlock()
    }

    // MARK: - Static Web Files from App Bundle

    private func serveStatic(path: String) -> HTTPResp {
        guard let webRoot = Bundle.main.resourceURL?.appendingPathComponent("web") else {
            return .error("Web arayüzü paket içinde bulunamadı", status: 404)
        }
        let cleanRel = path == "/" ? "index.html" : String(path.dropFirst())
        var fileURL = webRoot.appendingPathComponent(cleanRel)
        if !FileManager.default.fileExists(atPath: fileURL.path) {
            fileURL = webRoot.appendingPathComponent("index.html")
        }
        guard let data = try? Data(contentsOf: fileURL) else {
            return .error("Dosya bulunamadı", status: 404)
        }
        let ext = fileURL.pathExtension.lowercased()
        let mime: String
        switch ext {
        case "html": mime = "text/html; charset=utf-8"
        case "js": mime = "application/javascript; charset=utf-8"
        case "css": mime = "text/css; charset=utf-8"
        case "svg": mime = "image/svg+xml"
        case "png": mime = "image/png"
        case "webmanifest", "json": mime = "application/json"
        default: mime = "application/octet-stream"
        }
        return HTTPResp(status: 200, contentType: mime, body: data, extraHeaders: [:])
    }
}
