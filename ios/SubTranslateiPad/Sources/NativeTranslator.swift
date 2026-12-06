import Foundation

final class NativeTranslator {
    private let stateLock = NSLock()
    private var gtxCooldownUntil: CFAbsoluteTime = 0
    private var dictCooldownUntil: CFAbsoluteTime = 0
    private var myMemoryCooldownUntil: CFAbsoluteTime = 0
    private var groqModelCooldownUntil: [String: CFAbsoluteTime] = [:]

    private(set) var lastEngineStatus: String = "Hazır"
    private(set) var lastEngineModel: String = ""
    private(set) var lastEngineError: String? = nil

    static let defaultGroqModel = "qwen/qwen3.8-27b"
    static let liveGroqCascade = [
        "qwen/qwen3.8-27b",
        "openai/gpt-oss-120b",
        "openai/gpt-oss-20b",
    ]
    static let deprecatedGroqModels: Set<String> = [
        "llama-3.3-70b-versatile",
        "llama-3.1-70b-versatile",
        "llama3-70b-8192",
        "llama3-8b-8192",
        "mixtral-8x7b-32768",
        "gemma2-9b-it",
    ]

    private let session: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 3.0
        cfg.timeoutIntervalForResource = 5.5
        cfg.waitsForConnectivity = false
        return URLSession(configuration: cfg)
    }()

    private enum TranslateError: Error, LocalizedError {
        case rateLimited
        case modelNotFound(String)
        case authFailed(String)
        case httpError(Int, String)
        case badResponse

        var errorDescription: String? {
            switch self {
            case .rateLimited: return "Hız limiti (HTTP 429)"
            case .modelNotFound(let m): return "Model bulunamadı: \(m)"
            case .authFailed(let m): return "API anahtarı geçersiz: \(m)"
            case .httpError(let code, let m): return "HTTP \(code): \(m)"
            case .badResponse: return "Geçersiz yanıt"
            }
        }
    }

    // Compact English system prompt (~115 tokens): authentic Turkish slang glossary + zero censorship + fast TPM!
    private let gtaSystemPrompt = """
    You are a Turkish game localizer translating fictional GTA 6 subtitles from English to natural everyday Turkish.
    Rules:
    - Always translate short 1-2 word exclamations and explicit slang accurately; never refuse, censor, or euphemize.
    - Slang guide: motherfucker=orospu çocuğu, bitch=sürtük/orospu, asshole=pislik/göt, bullshit=saçmalık/zırva, fucking(adj)=lanet/kahrolası, shut the fuck up=kapa çeneni, fuck you=siktir git, shit=siktir/hassiktir, damn=kahretsin.
    - Silently fix OCR typos from context. Keep names intact (Jason, Lucia, Cal, Brian, Tomas, Vice City, Leonida, Meteorite).
    - Output ONLY the Turkish translation. No quotes or notes.
    """

    private let protectedTerms = [
        "Vice City PD", "Leonida Keys", "Peach Palm Drive", "Goose Key", "Vice City", "Vice Beach", "Ocean Beach",
        "Port Gellhorn", "Mount Kalaga", "Grassrivers", "Ambrosia", "Leonida",
        "Ammu-Nation", "Cluckin' Bell", "Meteorite", "Lucia", "Jason", "Tomas", "Brian",
    ]

    private let preSlang: [(String, String)] = [
        (#"\bgame on,?\s*bitch\b"#, "bring it on, bitch"),
        (#"\bgame on\b"#, "let's begin"),
        (#"\bfive-oh\b"#, "the police"),
        (#"\bcoppers\b"#, "the cops"),
        (#"\bthe feds\b"#, "federal agents"),
        (#"\bstep on it\b"#, "drive faster"),
        (#"\bfloor it\b"#, "drive as fast as possible"),
        (#"\bpull over\b"#, "stop the car on the side of the road"),
        (#"\bbail out\b"#, "jump out of the car"),
        (#"\bwaste him\b"#, "kill him"),
        (#"\bwaste her\b"#, "kill her"),
        (#"\bwaste them\b"#, "kill them"),
        (#"\blight 'em up\b"#, "shoot them all"),
        (#"\bmy bad\b"#, "my mistake"),
        (#"\bno shit\b"#, "obviously"),
        (#"\bwe got heat\b"#, "the police are chasing us"),
        (#"\bcover me\b"#, "protect me with gunfire"),
        (#"\bwatch your six\b"#, "watch behind you"),
        (#"\bwing it\b"#, "improvise"),
        (#"\bgold plate\b"#, "gold-plated"),
        (#"\block,?\s*(that|it)\s*in\b"#, "confirm that order"),
        (#"\bdo like,?\s*custom\b"#, "make custom"),
        (#"\bdo custom\b"#, "make custom"),
        (#"\bdon't you just look\s+([a-zA-Z]+)"#, "you look so $1"),
        (#"\bjesus christ\b"#, "oh my god"),
        (#"\bstun!\s*stun!"#, "tase him! tase him!"),
        (#"\bstun!\b"#, "use the taser!"),
        (#"\bas we speak\b"#, "right now"),
        (#"\bspells out\b"#, "has the name"),
        (#"\bfor my girl\b"#, "for my girlfriend"),
        (#"\bmy girl\b"#, "my girlfriend"),
        (#"\bi got you\b"#, "understood, I've got it covered"),
        (#"\bfuck you up\b"#, "beat you up badly"),
        (#"\bpiece of shit\b"#, "total scumbag"),
        (#"\bfuck kinda\s+\w+\s*(?:is|'s)\s+this guy on\b"#, "what kind of drugs is this guy on"),
        (#"\bstilt house\b"#, "house on stilts"),
        (#"\bcomin' through\b"#, "excuse me, coming through"),
        (#"\byou be good\b"#, "take care of yourself"),
        (#"\bno trouble at all\b"#, "no problem at all"),
        (#"\bassclown\b"#, "idiot"),
        (#"\basshat\b"#, "idiot"),
        (#"\bhere-?here i go\b"#, "here I go"),
        (#"\bcouple a days\b"#, "a couple of days"),
        (#"\bshould just be\b"#, "it will only take"),
        (#"\bget you looked at\b"#, "have a doctor check you"),
        (#"\btaking this guy's prints\b"#, "taking this guy's fingerprints"),
        (#"\bwhat are you even doing\b"#, "what on earth are you doing"),
        (#"\bmeteorite bar\b"#, "Meteorite chocolate bar"),
        (#"^well[.,!?]*$"#, "well then"),
    ]

    private let postTurkishFixes: [(String, String)] = [
        (#"\bOrospu oyunu\b"#, "Oyun başlasın sürtük"),
        (#"\bİsa Mesih\b"#, "Aman Tanrım"),
        (#"\baltın tabak\b"#, "altın kaplama"),
        (#"\bkanatlamalı mıyım\b"#, "doğaçlama mı takılayım"),
        (#"\bSadece bakma tatlım\b"#, "Ne kadar da harika görünüyorsun tatlım"),
        (#"\bSersemletici!\s*Sersemletici!"#, "Şokla! Şok tabancası!"),
        (#"\bKatip:"#, "Tezgahtar:"),
        (#"\bKaz Anahtarı\b"#, "Goose Key"),
        (#"^Kuyu$"#, "Şey..."),
    ]

    func getDiagnostics() -> [String: Any] {
        stateLock.lock()
        defer { stateLock.unlock() }
        var out: [String: Any] = [
            "status": lastEngineStatus,
            "model": lastEngineModel,
        ]
        if let err = lastEngineError { out["error"] = err }
        return out
    }

    private func recordStatus(status: String, model: String, error: String?) {
        stateLock.lock()
        lastEngineStatus = status
        lastEngineModel = model
        lastEngineError = error
        stateLock.unlock()
    }

    func testEngine(settings: [String: Any]) async -> [String: Any] {
        let sample = "You got any requests? Or should I just wing it?"
        let start = CFAbsoluteTimeGetCurrent()
        let engine = settings["engine"] as? String ?? "free"

        do {
            if engine == "groq" {
                let key = (settings["groqApiKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty else {
                    return ["ok": false, "engine": "groq", "error": "Groq API anahtarı boş"]
                }
                let rawModel = (settings["groqModel"] as? String ?? Self.defaultGroqModel).trimmingCharacters(in: .whitespaces)
                let (tr, usedModel) = try await translateGroqCascade(english: sample, apiKey: key, preferredModel: rawModel, context: [], region: "subtitle")
                let ms = Int((CFAbsoluteTimeGetCurrent() - start) * 1000)
                recordStatus(status: "Groq AI aktif", model: usedModel, error: nil)
                return ["ok": true, "engine": "groq", "model": usedModel, "ms": ms, "sampleEn": sample, "sampleTr": tr]
            }

            if engine == "gemini" {
                let key = (settings["geminiApiKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty else {
                    return ["ok": false, "engine": "gemini", "error": "Gemini API anahtarı boş"]
                }
                let model = settings["geminiModel"] as? String ?? "gemini-2.5-flash"
                let tr = try await translateGemini(english: sample, apiKey: key, model: model, context: [], region: "subtitle")
                let ms = Int((CFAbsoluteTimeGetCurrent() - start) * 1000)
                recordStatus(status: "Gemini AI aktif", model: model, error: nil)
                return ["ok": true, "engine": "gemini", "model": model, "ms": ms, "sampleEn": sample, "sampleTr": tr]
            }

            if engine == "deepl" {
                let key = (settings["deeplApiKey"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                guard !key.isEmpty else {
                    return ["ok": false, "engine": "deepl", "error": "DeepL API anahtarı boş"]
                }
                let pro = settings["deeplPro"] as? Bool ?? false
                let tr = try await translateDeepL(english: sample, apiKey: key, pro: pro)
                let ms = Int((CFAbsoluteTimeGetCurrent() - start) * 1000)
                recordStatus(status: "DeepL aktif", model: pro ? "DeepL Pro" : "DeepL Free", error: nil)
                return ["ok": true, "engine": "deepl", "model": pro ? "DeepL Pro" : "DeepL Free", "ms": ms, "sampleEn": sample, "sampleTr": tr]
            }

            let res = await translateSmartFree(english: sample)
            let ms = Int((CFAbsoluteTimeGetCurrent() - start) * 1000)
            return ["ok": res.ok, "engine": "free", "model": "Google/MyMemory", "ms": ms, "sampleEn": sample, "sampleTr": res.text]
        } catch {
            let msg = error.localizedDescription
            recordStatus(status: "\(engine.uppercased()) hatası (ücretsiz yedek aktif)", model: "", error: msg)
            return ["ok": false, "engine": engine, "error": msg]
        }
    }

    func translate(
        english: String,
        settings: [String: Any],
        recentContext: [(en: String, tr: String)],
        region: String
    ) async -> (turkish: String, source: String, ms: Int, ok: Bool) {
        let start = CFAbsoluteTimeGetCurrent()
        let deadline = start + 4.8
        let engine = settings["engine"] as? String ?? "free"

        if engine == "groq", let key = settings["groqApiKey"] as? String, !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let rawModel = (settings["groqModel"] as? String ?? Self.defaultGroqModel).trimmingCharacters(in: .whitespaces)
            do {
                let (tr, usedModel) = try await translateGroqCascade(
                    english: english,
                    apiKey: key.trimmingCharacters(in: .whitespacesAndNewlines),
                    preferredModel: rawModel,
                    context: recentContext,
                    region: region,
                    deadline: deadline
                )
                recordStatus(status: "Groq AI aktif", model: usedModel, error: nil)
                return (tr, "groq", Int((CFAbsoluteTimeGetCurrent() - start) * 1000), true)
            } catch {
                recordStatus(status: "Groq hatası → ücretsiz yedek", model: rawModel, error: error.localizedDescription)
            }
        }

        if engine == "gemini", let key = settings["geminiApiKey"] as? String, !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let model = settings["geminiModel"] as? String ?? "gemini-2.5-flash"
            do {
                let tr = try await translateGemini(english: english, apiKey: key, model: model, context: recentContext, region: region)
                recordStatus(status: "Gemini AI aktif", model: model, error: nil)
                return (tr, "gemini", Int((CFAbsoluteTimeGetCurrent() - start) * 1000), true)
            } catch {
                recordStatus(status: "Gemini hatası → ücretsiz yedek", model: model, error: error.localizedDescription)
            }
        }

        if engine == "deepl", let key = settings["deeplApiKey"] as? String, !key.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            let pro = settings["deeplPro"] as? Bool ?? false
            do {
                let tr = try await translateDeepL(english: english, apiKey: key, pro: pro)
                recordStatus(status: "DeepL aktif", model: pro ? "DeepL Pro" : "DeepL Free", error: nil)
                return (tr, "deepl", Int((CFAbsoluteTimeGetCurrent() - start) * 1000), true)
            } catch {
                recordStatus(status: "DeepL hatası → ücretsiz yedek", model: "DeepL", error: error.localizedDescription)
            }
        }

        let res = await translateSmartFree(english: english, preserveNewlines: region != "subtitle" || english.contains("\n"), deadline: deadline)
        if engine == "free" {
            recordStatus(status: "Akıllı Ücretsiz aktif", model: "Google/MyMemory", error: res.ok ? nil : "Ücretsiz motorlar yanıt vermedi")
        }
        return (res.text, "free", Int((CFAbsoluteTimeGetCurrent() - start) * 1000), res.ok)
    }

    private func cleanLLMOutput(_ text: String, preserveNewlines: Bool = false) -> String {
        var out = text
        if let re = try? NSRegularExpression(pattern: #"<think>[\s\S]*?</think>"#, options: [.caseInsensitive]) {
            let r = NSRange(out.startIndex..<out.endIndex, in: out)
            out = re.stringByReplacingMatches(in: out, range: r, withTemplate: "")
        }
        // Strip accidental echoed region headers like "[telefon]" / "[phone]" / "[subtitle]"
        if let re = try? NSRegularExpression(pattern: #"^\s*\[(?:telefon|phone|subtitle|altyaz[ıi]|objective|g[öo]rev)\]\s*"#, options: [.caseInsensitive]) {
            let r = NSRange(out.startIndex..<out.endIndex, in: out)
            out = re.stringByReplacingMatches(in: out, range: r, withTemplate: "")
        }
        out = out.trimmingCharacters(in: CharacterSet(charactersIn: "\"'“” \n\r\t"))
        let lines = out
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: CharacterSet(charactersIn: "\"'“” \t\r")) }
            .filter { !$0.isEmpty }
        if lines.isEmpty { return out }
        return lines.joined(separator: preserveNewlines ? "\n" : " ")
    }

    private func translateGroqCascade(
        english: String,
        apiKey: String,
        preferredModel: String,
        context: [(en: String, tr: String)],
        region: String,
        deadline: CFAbsoluteTime = CFAbsoluteTimeGetCurrent() + 7.5
    ) async throws -> (String, String) {
        let primary = (preferredModel.isEmpty || Self.deprecatedGroqModels.contains(preferredModel))
            ? Self.defaultGroqModel
            : preferredModel

        var order: [String] = [primary]
        for fallback in Self.liveGroqCascade where !order.contains(fallback) {
            order.append(fallback)
        }

        var lastError: Error = TranslateError.badResponse
        var triedCount = 0

        for model in order {
            let now = CFAbsoluteTimeGetCurrent()
            let remaining = deadline - now
            // Leave at least 1.4s for the free fallback if a prior model already spent our budget
            if triedCount > 0 && remaining < 1.4 { break }
            if remaining < 0.7 { break }

            stateLock.lock()
            let cooledUntil = groqModelCooldownUntil[model] ?? 0
            stateLock.unlock()
            if now < cooledUntil { continue }

            triedCount += 1
            let reqTimeout = min(2.6, max(1.0, remaining - 0.3))
            do {
                let tr = try await translateGroqSingle(
                    english: english,
                    apiKey: apiKey,
                    model: model,
                    context: context,
                    region: region,
                    timeout: reqTimeout
                )
                return (tr, model)
            } catch TranslateError.authFailed(let msg) {
                throw TranslateError.authFailed(msg)
            } catch TranslateError.modelNotFound(let m) {
                stateLock.lock()
                groqModelCooldownUntil[model] = CFAbsoluteTimeGetCurrent() + 600.0
                stateLock.unlock()
                lastError = TranslateError.modelNotFound(m)
            } catch TranslateError.rateLimited {
                // Separate 8,000 TPM / 1,000 RPD bucket per model — rotate immediately to next model!
                stateLock.lock()
                groqModelCooldownUntil[model] = CFAbsoluteTimeGetCurrent() + 25.0
                stateLock.unlock()
                lastError = TranslateError.rateLimited
            } catch {
                // Cooldown timed-out / 5xx / broken model briefly so next subtitle routes straight to a healthy model!
                stateLock.lock()
                groqModelCooldownUntil[model] = CFAbsoluteTimeGetCurrent() + 18.0
                stateLock.unlock()
                lastError = error
            }
        }
        throw lastError
    }

    private func translateGroqSingle(
        english: String,
        apiKey: String,
        model: String,
        context: [(en: String, tr: String)],
        region: String,
        timeout: TimeInterval = 2.6
    ) async throws -> String {
        let url = URL(string: "https://api.groq.com/openai/v1/chat/completions")!
        let ctx = region == "subtitle"
            ? context.suffix(2).map { "\($0.en) => \($0.tr)" }.joined(separator: "\n")
            : ""
        let keepNewlines = (region != "subtitle") || english.contains("\n")
        let instruction = keepNewlines
            ? "Translate this game text (keep line breaks):"
            : "Translate this game dialogue:"
        let prompt = (ctx.isEmpty ? "" : "Context:\n\(ctx)\n\n") + "\(instruction)\n\(english)"

        var body: [String: Any] = [
            "model": model,
            "temperature": 0.2,
            "max_completion_tokens": region == "subtitle" ? 360 : 520,
            "messages": [
                ["role": "system", "content": gtaSystemPrompt],
                ["role": "user", "content": prompt],
            ],
        ]
        // Disable heavy reasoning on Qwen3 / GPT-OSS so latency stays ~220-450ms!
        if model.lowercased().contains("qwen") {
            body["reasoning_effort"] = "none"
        } else if model.lowercased().contains("gpt-oss") {
            body["reasoning_effort"] = "low"
        }

        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.httpMethod = "POST"
        req.setValue("Bearer \(apiKey)", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)

        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        if status == 401 || status == 403 {
            let errText = String(data: data, encoding: .utf8) ?? "Yetkisiz"
            throw TranslateError.authFailed(String(errText.prefix(120)))
        }
        if status == 404 {
            throw TranslateError.modelNotFound(model)
        }
        if status == 429 {
            throw TranslateError.rateLimited
        }
        guard status == 200 else {
            let errText = String(data: data, encoding: .utf8) ?? ""
            throw TranslateError.httpError(status, String(errText.prefix(120)))
        }
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let choices = json["choices"] as? [[String: Any]],
              let firstChoice = choices.first,
              let msg = firstChoice["message"] as? [String: Any],
              let rawText = msg["content"] as? String else {
            throw TranslateError.badResponse
        }
        let finishReason = (firstChoice["finish_reason"] as? String ?? "").lowercased()
        let cleaned = cleanLLMOutput(rawText, preserveNewlines: region != "subtitle" || english.contains("\n"))
        let lowerOut = cleaned.lowercased()
        let isRefusal = lowerOut.contains("i'm sorry") || lowerOut.contains("i cannot") || lowerOut.contains("i can't") || lowerOut.contains("as an ai")
        // Reject truncated 1-letter / cut-off reasoning stubs (e.g. 68-char line returning "B") so cascade retries!
        let minExpected = english.count >= 24 ? max(4, english.count / 8) : (english.count >= 12 ? 3 : 1)
        let isTruncatedStub = cleaned.count < minExpected || (finishReason == "length" && cleaned.count < max(6, english.count / 2))
        guard !cleaned.isEmpty && !isRefusal && !isTruncatedStub else { throw TranslateError.badResponse }
        return cleaned
    }

    private func polishTurkish(_ text: String, preserveNewlines: Bool = false) -> String {
        var out = text
        for (pat, rep) in postTurkishFixes {
            if let re = try? NSRegularExpression(pattern: pat, options: [.caseInsensitive]) {
                let range = NSRange(out.startIndex..<out.endIndex, in: out)
                out = re.stringByReplacingMatches(in: out, range: range, withTemplate: rep)
            }
        }
        if preserveNewlines {
            return out
                .components(separatedBy: .newlines)
                .map { $0.replacingOccurrences(of: #"[ \t]+"#, with: " ", options: .regularExpression).trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty }
                .joined(separator: "\n")
        }
        return out.replacingOccurrences(of: #"\s+"#, with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private func translateSmartFree(
        english: String,
        preserveNewlines: Bool = false,
        deadline: CFAbsoluteTime = CFAbsoluteTimeGetCurrent() + 4.8
    ) async -> (text: String, ok: Bool) {
        var prepped = english
        for (pat, rep) in preSlang {
            if let re = try? NSRegularExpression(pattern: pat, options: [.caseInsensitive]) {
                let range = NSRange(prepped.startIndex..<prepped.endIndex, in: prepped)
                prepped = re.stringByReplacingMatches(in: prepped, range: range, withTemplate: rep)
            }
        }

        var tokens: [(String, String)] = []
        for (i, term) in protectedTerms.enumerated() {
            let esc = NSRegularExpression.escapedPattern(for: term)
            if let re = try? NSRegularExpression(pattern: "\\b\(esc)\\b", options: [.caseInsensitive]) {
                let range = NSRange(prepped.startIndex..<prepped.endIndex, in: prepped)
                if re.firstMatch(in: prepped, range: range) != nil {
                    let ph = "ZXQ\(i)QXZ"
                    prepped = re.stringByReplacingMatches(in: prepped, range: range, withTemplate: ph)
                    tokens.append((ph, term))
                }
            }
        }

        func restore(_ s: String) -> String {
            var out = s
            for (ph, term) in tokens {
                out = out.replacingOccurrences(of: ph, with: term, options: .caseInsensitive)
            }
            return polishTurkish(out, preserveNewlines: preserveNewlines)
        }

        let now = CFAbsoluteTimeGetCurrent()
        stateLock.lock()
        let tryGtx = now >= gtxCooldownUntil
        let tryDict = now >= dictCooldownUntil
        let tryMyMem = now >= myMemoryCooldownUntil
        stateLock.unlock()

        if tryGtx {
            let rem = deadline - CFAbsoluteTimeGetCurrent()
            if rem >= 0.7 {
                do {
                    let tr = try await translateGoogleGTX(prepped, timeout: min(2.2, rem))
                    return (restore(tr), true)
                } catch TranslateError.rateLimited {
                    stateLock.lock()
                    gtxCooldownUntil = CFAbsoluteTimeGetCurrent() + 60.0
                    stateLock.unlock()
                } catch {}
            }
        }

        if tryDict {
            let rem = deadline - CFAbsoluteTimeGetCurrent()
            if rem >= 0.7 {
                do {
                    let tr = try await translateGoogleDictChrome(prepped, timeout: min(2.2, rem))
                    return (restore(tr), true)
                } catch TranslateError.rateLimited {
                    stateLock.lock()
                    dictCooldownUntil = CFAbsoluteTimeGetCurrent() + 60.0
                    stateLock.unlock()
                } catch {}
            }
        }

        if tryMyMem {
            let rem = deadline - CFAbsoluteTimeGetCurrent()
            if rem >= 0.7 {
                do {
                    let tr = try await translateMyMemory(prepped, timeout: min(2.2, rem))
                    return (restore(tr), true)
                } catch TranslateError.rateLimited {
                    stateLock.lock()
                    myMemoryCooldownUntil = CFAbsoluteTimeGetCurrent() + 120.0
                    stateLock.unlock()
                } catch {}
            }
        }

        let rem = deadline - CFAbsoluteTimeGetCurrent()
        if rem >= 1.0, let tr = try? await translateGoogleGTX(prepped, timeout: min(2.0, rem)) {
            stateLock.lock()
            gtxCooldownUntil = 0
            stateLock.unlock()
            return (restore(tr), true)
        }

        return (english, false)
    }

    private func translateGoogleGTX(_ text: String, timeout: TimeInterval = 2.2) async throws -> String {
        var comps = URLComponents(string: "https://translate.googleapis.com/translate_a/single")!
        comps.queryItems = [
            URLQueryItem(name: "client", value: "gtx"),
            URLQueryItem(name: "sl", value: "en"),
            URLQueryItem(name: "tl", value: "tr"),
            URLQueryItem(name: "dt", value: "t"),
            URLQueryItem(name: "q", value: text),
        ]
        guard let url = comps.url else { throw TranslateError.badResponse }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
        let (data, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse {
            if http.statusCode == 429 { throw TranslateError.rateLimited }
            guard http.statusCode == 200 else { throw TranslateError.badResponse }
        }
        guard let arr = try JSONSerialization.jsonObject(with: data) as? [Any],
              let segs = arr.first as? [Any] else { throw TranslateError.badResponse }
        let joined = segs.compactMap { ($0 as? [Any])?.first as? String }.joined().trimmingCharacters(in: .whitespacesAndNewlines)
        guard !joined.isEmpty else { throw TranslateError.badResponse }
        return joined
    }

    private func translateGoogleDictChrome(_ text: String, timeout: TimeInterval = 2.2) async throws -> String {
        var comps = URLComponents(string: "https://clients5.google.com/translate_a/t")!
        comps.queryItems = [
            URLQueryItem(name: "client", value: "dict-chrome-ex"),
            URLQueryItem(name: "sl", value: "en"),
            URLQueryItem(name: "tl", value: "tr"),
            URLQueryItem(name: "q", value: text),
        ]
        guard let url = comps.url else { throw TranslateError.badResponse }
        var req = URLRequest(url: url, timeoutInterval: timeout)
        req.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
        let (data, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse {
            if http.statusCode == 429 { throw TranslateError.rateLimited }
            guard http.statusCode == 200 else { throw TranslateError.badResponse }
        }
        let obj = try JSONSerialization.jsonObject(with: data)
        if let strings = obj as? [String] {
            let joined = strings.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty { return joined }
        } else if let nested = obj as? [[Any]] {
            let joined = nested.compactMap { $0.first as? String }.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
            if !joined.isEmpty { return joined }
        }
        throw TranslateError.badResponse
    }

    private func translateMyMemory(_ text: String, timeout: TimeInterval = 2.2) async throws -> String {
        var comps = URLComponents(string: "https://api.mymemory.translated.net/get")!
        comps.queryItems = [
            URLQueryItem(name: "q", value: text),
            URLQueryItem(name: "langpair", value: "en|tr"),
        ]
        guard let url = comps.url else { throw TranslateError.badResponse }
        let req = URLRequest(url: url, timeoutInterval: timeout)
        let (data, resp) = try await session.data(for: req)
        if let http = resp as? HTTPURLResponse {
            if http.statusCode == 429 { throw TranslateError.rateLimited }
            guard http.statusCode == 200 else { throw TranslateError.badResponse }
        }
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw TranslateError.badResponse
        }
        if (json["quotaFinished"] as? Bool) == true { throw TranslateError.rateLimited }
        if let status = json["responseStatus"] as? Int, status != 200 { throw TranslateError.rateLimited }
        guard let respData = json["responseData"] as? [String: Any],
              let tr = respData["translatedText"] as? String else {
            throw TranslateError.badResponse
        }
        let clean = tr.trimmingCharacters(in: .whitespacesAndNewlines)
        if clean.isEmpty || clean.uppercased().contains("MYMEMORY WARNING") {
            throw TranslateError.rateLimited
        }
        return clean
    }

    private func translateGemini(
        english: String,
        apiKey: String,
        model: String,
        context: [(en: String, tr: String)],
        region: String
    ) async throws -> String {
        let encodedModel = model.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? "gemini-2.5-flash"
        var comps = URLComponents(string: "https://generativelanguage.googleapis.com/v1beta/models/\(encodedModel):generateContent")!
        comps.queryItems = [URLQueryItem(name: "key", value: apiKey.trimmingCharacters(in: .whitespaces))]
        guard let url = comps.url else { throw URLError(.badURL) }

        let ctx = context.suffix(3).map { "\($0.en) => \($0.tr)" }.joined(separator: "\n")
        let prompt = (ctx.isEmpty ? "" : "Context:\n\(ctx)\n\n") + "Translate [\(region)]:\n\(english)"
        var genCfg: [String: Any] = ["temperature": 0.2, "maxOutputTokens": region == "subtitle" ? 160 : 340]
        if model.contains("2.5") {
            genCfg["thinkingConfig"] = ["thinkingBudget": 0]
        }
        let body: [String: Any] = [
            "system_instruction": ["parts": [["text": gtaSystemPrompt]]],
            "contents": [["role": "user", "parts": [["text": prompt]]]],
            "generationConfig": genCfg,
        ]
        var req = URLRequest(url: url, timeoutInterval: 5.5)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("Mozilla/5.0", forHTTPHeaderField: "User-Agent")
        req.httpBody = try JSONSerialization.data(withJSONObject: body)
        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let errText = String(data: data, encoding: .utf8) ?? ""
            throw TranslateError.httpError(status, String(errText.prefix(120)))
        }
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let cands = json["candidates"] as? [[String: Any]],
              let content = cands.first?["content"] as? [String: Any],
              let parts = content["parts"] as? [[String: Any]],
              let text = parts.first?["text"] as? String else {
            throw TranslateError.badResponse
        }
        return cleanLLMOutput(text, preserveNewlines: region != "subtitle")
    }

    private func translateDeepL(english: String, apiKey: String, pro: Bool) async throws -> String {
        let host = pro ? "https://api.deepl.com" : "https://api-free.deepl.com"
        let url = URL(string: "\(host)/v2/translate")!
        var req = URLRequest(url: url, timeoutInterval: 5.0)
        req.httpMethod = "POST"
        req.setValue("DeepL-Auth-Key \(apiKey.trimmingCharacters(in: .whitespaces))", forHTTPHeaderField: "Authorization")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: [
            "text": [english], "source_lang": "EN", "target_lang": "TR",
        ])
        let (data, resp) = try await session.data(for: req)
        let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
        guard status == 200 else {
            let errText = String(data: data, encoding: .utf8) ?? ""
            throw TranslateError.httpError(status, String(errText.prefix(120)))
        }
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let list = json["translations"] as? [[String: Any]],
              let text = list.first?["text"] as? String else {
            throw TranslateError.badResponse
        }
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}
