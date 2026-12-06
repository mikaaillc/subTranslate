import Foundation

/// 100% Native iPadOS Xbox MSAL + XBL + XSTS + xHome Authentication & Proxy Manager.
/// Zero Mac required — iPad talks directly to Microsoft/Xbox xHome APIs.
actor NativeXboxAuth {
    private let clientId = "1f907974-e22b-4810-a9de-d9647380c97e"
    private let tokenFileURL: URL

    private var accessToken = ""
    private var refreshToken = ""
    private var accessExpiresAt: Date = .distantPast

    private struct RegionOption {
        let name: String
        let baseUri: String
        let isDefault: Bool
    }

    private var xHomeToken = ""
    private var xHomeBaseUri = ""
    private var xHomeRegionName = ""
    private var availableRegions: [RegionOption] = []
    private var preferredRegionUri = ""
    private var xHomeFetchedAt: Date = .distantPast

    private var pendingAuth: [String: Any]? = nil
    private var pollTask: Task<Void, Never>? = nil
    private var keepaliveTask: Task<Void, Never>? = nil
    private var lastError: String? = nil

    private static func makeDeviceInfoHeader(prefer720p: Bool) -> String {
        let dict: [String: Any] = [
            "appInfo": [
                "env": [
                    "clientAppId": "Microsoft.GamingApp",
                    "clientAppType": "native",
                    "clientAppVersion": "2203.1001.4.0",
                    "clientSdkVersion": "8.5.2",
                    "httpEnvironment": "prod",
                    "sdkInstallId": "",
                ]
            ],
            "dev": [
                "hw": ["make": "Microsoft", "model": "Surface Pro", "sdktype": "native"],
                "os": [
                    "name": prefer720p ? "android" : "Windows 11",
                    "ver": "22631.2715",
                    "platform": prefer720p ? "mobile" : "desktop",
                ],
                "displayInfo": [
                    "dimensions": [
                        "widthInPixels": prefer720p ? 1280 : 1920,
                        "heightInPixels": prefer720p ? 720 : 1080,
                    ],
                    "pixelDensity": ["dpiX": 1, "dpiY": 1],
                ],
            ],
        ]
        let data = (try? JSONSerialization.data(withJSONObject: dict)) ?? Data()
        return String(data: data, encoding: .utf8) ?? "{}"
    }

    private let deviceInfoHeader720p = NativeXboxAuth.makeDeviceInfoHeader(prefer720p: true)
    private let deviceInfoHeader1080p = NativeXboxAuth.makeDeviceInfoHeader(prefer720p: false)

    init() {
        let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first!
        self.tokenFileURL = docs.appendingPathComponent("xbox-tokens.json")
        if let data = try? Data(contentsOf: tokenFileURL),
           let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
            self.accessToken = json["access_token"] as? String ?? ""
            self.refreshToken = json["refresh_token"] as? String ?? ""
            self.preferredRegionUri = (json["preferred_region_uri"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if let exp = json["expires_at"] as? Double {
                self.accessExpiresAt = Date(timeIntervalSince1970: exp)
            }
        }
    }

    func hydrateIfNeeded() async {
        guard !refreshToken.isEmpty, xHomeToken.isEmpty || xHomeBaseUri.isEmpty else { return }
        try? await refreshStreamingTokens()
    }

    private func pickRegion(from regions: [RegionOption], preferred: String) -> (name: String, baseUri: String) {
        let pref = preferred.trimmingCharacters(in: CharacterSet(charactersIn: "/ \n\t"))
        if !pref.isEmpty, let matched = regions.first(where: { $0.baseUri.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == pref }) {
            return (matched.name, matched.baseUri)
        }
        if let def = regions.first(where: { $0.isDefault }) {
            return (def.name, def.baseUri)
        }
        if let eu = regions.first(where: {
            let s = "\($0.name) \($0.baseUri)".lowercased()
            return s.contains("westeurope") || s.contains("northeurope") || s.contains("uksouth")
                || s.contains("weu.") || s.contains("neu.") || s.contains("uks.")
        }) {
            return (eu.name, eu.baseUri)
        }
        if let first = regions.first {
            return (first.name, first.baseUri)
        }
        return ("", "https://xhome.gssv-play-prod.xboxlive.com")
    }

    private func saveTokens() {
        var payload: [String: Any] = [
            "access_token": accessToken,
            "refresh_token": refreshToken,
            "expires_at": accessExpiresAt.timeIntervalSince1970,
        ]
        if !preferredRegionUri.isEmpty {
            payload["preferred_region_uri"] = preferredRegionUri
        }
        if let data = try? JSONSerialization.data(withJSONObject: payload, options: [.prettyPrinted]) {
            try? data.write(to: tokenFileURL, options: .atomic)
        }
    }

    func getStatus() -> [String: Any] {
        var res: [String: Any] = [
            "authenticated": !refreshToken.isEmpty || !xHomeToken.isEmpty,
            "hasXHomeToken": !xHomeToken.isEmpty && !xHomeBaseUri.isEmpty,
            "method": "msal",
        ]
        if !xHomeRegionName.isEmpty { res["regionName"] = xHomeRegionName }
        if !xHomeBaseUri.isEmpty { res["regionHost"] = xHomeBaseUri }
        if !preferredRegionUri.isEmpty { res["preferredRegionUri"] = preferredRegionUri }
        if !availableRegions.isEmpty {
            res["regions"] = availableRegions.map { [
                "name": $0.name,
                "baseUri": $0.baseUri,
                "isDefault": $0.isDefault,
            ] }
        }
        if let lastError { res["error"] = lastError }
        if let pendingAuth { res["pendingAuth"] = pendingAuth }
        return res
    }

    func setRegion(baseUri: String) async throws -> [String: Any] {
        let trimmed = baseUri.trimmingCharacters(in: CharacterSet(charactersIn: "/ \n\t"))
        if !trimmed.isEmpty && !availableRegions.isEmpty {
            guard let valid = availableRegions.first(where: { $0.baseUri.trimmingCharacters(in: CharacterSet(charactersIn: "/")) == trimmed }) else {
                throw NSError(domain: "XboxAuth", code: 400, userInfo: [NSLocalizedDescriptionKey: "Geçersiz xHome bölgesi"])
            }
            self.preferredRegionUri = valid.baseUri
        } else {
            self.preferredRegionUri = trimmed
        }
        saveTokens()
        if !availableRegions.isEmpty {
            let picked = pickRegion(from: availableRegions, preferred: preferredRegionUri)
            self.xHomeBaseUri = picked.baseUri
            self.xHomeRegionName = picked.name
        } else if !refreshToken.isEmpty {
            try await refreshStreamingTokens()
        }
        return getStatus()
    }

    func startDeviceCodeLogin() async throws -> [String: Any] {
        lastError = nil
        var req = URLRequest(url: URL(string: "https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode")!)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        req.httpBody = "client_id=\(clientId)&scope=xboxlive.signin%20openid%20profile%20offline_access".data(using: .utf8)

        let (data, _) = try await URLSession.shared.data(for: req)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let deviceCode = json["device_code"] as? String,
              let userCode = json["user_code"] as? String else {
            throw NSError(domain: "XboxAuth", code: 500, userInfo: [NSLocalizedDescriptionKey: "Microsoft cihaz kodu alınamadı"])
        }

        let verifyUrl = json["verification_uri"] as? String ?? "https://www.microsoft.com/link"
        let message = json["message"] as? String ?? ""
        let expiresIn = json["expires_in"] as? Double ?? 900

        pendingAuth = [
            "type": "device_code",
            "url": verifyUrl,
            "userCode": userCode,
            "message": message,
        ]

        pollTask?.cancel()
        pollTask = Task {
            await self.pollDeviceCode(deviceCode: deviceCode, deadline: Date().addingTimeInterval(expiresIn))
        }

        return getStatus()
    }

    private func pollDeviceCode(deviceCode: String, deadline: Date) async {
        while !Task.isCancelled && Date() < deadline {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            var req = URLRequest(url: URL(string: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token")!)
            req.httpMethod = "POST"
            req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
            req.httpBody = "grant_type=urn:ietf:params:oauth:grant-type:device_code&client_id=\(clientId)&device_code=\(deviceCode)".data(using: .utf8)

            if let (data, resp) = try? await URLSession.shared.data(for: req),
               let http = resp as? HTTPURLResponse,
               http.statusCode == 200,
               let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let acc = json["access_token"] as? String,
               let ref = json["refresh_token"] as? String {
                let expSec = json["expires_in"] as? Double ?? 3600
                self.accessToken = acc
                self.refreshToken = ref
                self.accessExpiresAt = Date().addingTimeInterval(expSec)
                self.pendingAuth = nil
                self.saveTokens()
                do {
                    try await self.refreshStreamingTokens()
                } catch {
                    self.lastError = error.localizedDescription
                }
                return
            }
        }
        self.pendingAuth = nil
    }

    func logout() {
        pollTask?.cancel()
        stopKeepalive()
        accessToken = ""
        refreshToken = ""
        xHomeToken = ""
        xHomeBaseUri = ""
        xHomeRegionName = ""
        availableRegions = []
        preferredRegionUri = ""
        pendingAuth = nil
        lastError = nil
        try? FileManager.default.removeItem(at: tokenFileURL)
    }

    private func getValidAccessToken() async throws -> String {
        if !accessToken.isEmpty && accessExpiresAt.timeIntervalSinceNow > 60 {
            return accessToken
        }
        guard !refreshToken.isEmpty else {
            throw NSError(domain: "XboxAuth", code: 401, userInfo: [NSLocalizedDescriptionKey: "Xbox hesabı bağlı değil. Önce giriş yapın."])
        }

        var req = URLRequest(url: URL(string: "https://login.microsoftonline.com/consumers/oauth2/v2.0/token")!)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let encRef = refreshToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? refreshToken
        req.httpBody = "client_id=\(clientId)&grant_type=refresh_token&refresh_token=\(encRef)&scope=xboxlive.signin%20openid%20profile%20offline_access".data(using: .utf8)

        let (data, resp) = try await URLSession.shared.data(for: req)
        guard let http = resp as? HTTPURLResponse, http.statusCode == 200,
              let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let acc = json["access_token"] as? String else {
            throw NSError(domain: "XboxAuth", code: 401, userInfo: [NSLocalizedDescriptionKey: "Microsoft token yenilenemedi. Lütfen tekrar giriş yapın."])
        }
        self.accessToken = acc
        if let newRef = json["refresh_token"] as? String { self.refreshToken = newRef }
        self.accessExpiresAt = Date().addingTimeInterval(json["expires_in"] as? Double ?? 3600)
        self.saveTokens()
        return acc
    }

    func refreshStreamingTokens() async throws {
        let userAcc = try await getValidAccessToken()

        // 1. XBL user authenticate
        var xblReq = URLRequest(url: URL(string: "https://user.auth.xboxlive.com/user/authenticate")!)
        xblReq.httpMethod = "POST"
        xblReq.setValue("1", forHTTPHeaderField: "x-xbl-contract-version")
        xblReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        xblReq.setValue("https://www.xbox.com", forHTTPHeaderField: "Origin")
        xblReq.httpBody = try JSONSerialization.data(withJSONObject: [
            "Properties": [
                "AuthMethod": "RPS",
                "RpsTicket": "d=\(userAcc)",
                "SiteName": "user.auth.xboxlive.com",
            ],
            "RelyingParty": "http://auth.xboxlive.com",
            "TokenType": "JWT",
        ])
        let (xblData, _) = try await URLSession.shared.data(for: xblReq)
        guard let xblJson = try JSONSerialization.jsonObject(with: xblData) as? [String: Any],
              let xblToken = xblJson["Token"] as? String else {
            throw NSError(domain: "XboxAuth", code: 401, userInfo: [NSLocalizedDescriptionKey: "Xbox Live (XBL) token alınamadı"])
        }

        // 2. XSTS GSSV authorize
        var xstsReq = URLRequest(url: URL(string: "https://xsts.auth.xboxlive.com/xsts/authorize")!)
        xstsReq.httpMethod = "POST"
        xstsReq.setValue("1", forHTTPHeaderField: "x-xbl-contract-version")
        xstsReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        xstsReq.setValue("https://www.xbox.com", forHTTPHeaderField: "Origin")
        xstsReq.httpBody = try JSONSerialization.data(withJSONObject: [
            "Properties": [
                "SandboxId": "RETAIL",
                "UserTokens": [xblToken],
            ],
            "RelyingParty": "http://gssv.xboxlive.com/",
            "TokenType": "JWT",
        ])
        let (xstsData, _) = try await URLSession.shared.data(for: xstsReq)
        guard let xstsJson = try JSONSerialization.jsonObject(with: xstsData) as? [String: Any],
              let gssvToken = xstsJson["Token"] as? String else {
            throw NSError(domain: "XboxAuth", code: 401, userInfo: [NSLocalizedDescriptionKey: "Xbox XSTS GSSV token alınamadı"])
        }

        // 3. xHome login
        var homeReq = URLRequest(url: URL(string: "https://xhome.gssv-play-prod.xboxlive.com/v2/login/user")!)
        homeReq.httpMethod = "POST"
        homeReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
        homeReq.setValue("XboxComBrowser", forHTTPHeaderField: "x-gssv-client")
        homeReq.httpBody = try JSONSerialization.data(withJSONObject: [
            "token": gssvToken,
            "offeringId": "xhome",
        ])
        let (homeData, _) = try await URLSession.shared.data(for: homeReq)
        guard let homeJson = try JSONSerialization.jsonObject(with: homeData) as? [String: Any],
              let gsToken = homeJson["gsToken"] as? String else {
            throw NSError(domain: "XboxAuth", code: 401, userInfo: [NSLocalizedDescriptionKey: "xHome token alınamadı"])
        }

        var parsedRegions: [RegionOption] = []
        if let settings = homeJson["offeringSettings"] as? [String: Any],
           let regions = settings["regions"] as? [[String: Any]] {
            for r in regions {
                guard let rawUri = r["baseUri"] as? String, !rawUri.isEmpty else { continue }
                let cleanUri = rawUri.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
                let fallbackName = cleanUri
                    .replacingOccurrences(of: "https://", with: "")
                    .replacingOccurrences(of: "http://", with: "")
                    .components(separatedBy: ".").first ?? "Region"
                let name = (r["name"] as? String).flatMap { $0.isEmpty ? nil : $0 } ?? fallbackName
                let isDef = (r["isDefault"] as? Bool) == true
                parsedRegions.append(RegionOption(name: name, baseUri: cleanUri, isDefault: isDef))
            }
        }
        let picked = pickRegion(from: parsedRegions, preferred: preferredRegionUri)

        self.xHomeToken = gsToken
        self.availableRegions = parsedRegions
        self.xHomeBaseUri = picked.baseUri
        self.xHomeRegionName = picked.name
        self.xHomeFetchedAt = Date()
        self.lastError = nil
    }

    private func ensureStreamingTokens(forceRefresh: Bool = false) async throws {
        // Proactively refresh every 25 min (1500s) so xHome gsToken NEVER expires mid-session and kills keepalive!
        if forceRefresh || xHomeToken.isEmpty || xHomeBaseUri.isEmpty || Date().timeIntervalSince(xHomeFetchedAt) > 1500 {
            try await refreshStreamingTokens()
        }
    }

    func getMsalTransferToken() async throws -> String {
        _ = try await getValidAccessToken()
        var req = URLRequest(url: URL(string: "https://login.live.com/oauth20_token.srf")!)
        req.httpMethod = "POST"
        req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let encRef = refreshToken.addingPercentEncoding(withAllowedCharacters: .urlQueryAllowed) ?? refreshToken
        req.httpBody = "client_id=\(clientId)&scope=service::http://Passport.NET/purpose::PURPOSE_XBOX_CLOUD_CONSOLE_TRANSFER_TOKEN&grant_type=refresh_token&refresh_token=\(encRef)".data(using: .utf8)

        let (data, _) = try await URLSession.shared.data(for: req)
        guard let json = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let lpt = json["access_token"] as? String else {
            throw NSError(domain: "XboxAuth", code: 401, userInfo: [NSLocalizedDescriptionKey: "MSAL transfer token alınamadı"])
        }
        return lpt
    }

    func listConsoles() async throws -> [[String: Any]] {
        let resp = try await proxyRequest(method: "GET", path: "/v6/servers/home", body: nil)
        guard (200...299).contains(resp.status),
              let json = try? JSONSerialization.jsonObject(with: resp.data) as? [String: Any],
              let results = json["results"] as? [[String: Any]] else {
            let txt = String(data: resp.data, encoding: .utf8) ?? ""
            throw NSError(domain: "XboxAuth", code: resp.status, userInfo: [NSLocalizedDescriptionKey: "Konsol listesi alınamadı (HTTP \(resp.status)): \(txt)"])
        }
        return results
    }

    func proxyRequest(method: String, path: String, body: Data?, allowRetryOn401: Bool = true, prefer720p: Bool = true) async throws -> (status: Int, data: Data, contentType: String) {
        try await ensureStreamingTokens()
        let normPath = path.hasPrefix("/") ? path : "/\(path)"
        guard let url = URL(string: "\(xHomeBaseUri)\(normPath)") else {
            throw URLError(.badURL)
        }
        var req = URLRequest(url: url, timeoutInterval: 15)
        req.httpMethod = method.uppercased()
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.setValue("XboxComBrowser", forHTTPHeaderField: "X-Gssv-Client")
        req.setValue(prefer720p ? deviceInfoHeader720p : deviceInfoHeader1080p, forHTTPHeaderField: "X-MS-Device-Info")
        req.setValue("Bearer \(xHomeToken)", forHTTPHeaderField: "Authorization")

        if let body, !body.isEmpty, method.uppercased() != "GET", method.uppercased() != "DELETE" {
            req.httpBody = body
        }

        let (data, resp) = try await URLSession.shared.data(for: req)
        let http = resp as? HTTPURLResponse
        let status = http?.statusCode ?? 200
        // CRITICAL: If xHome gsToken expired early (HTTP 401), immediately refresh tokens and retry once!
        if status == 401 && allowRetryOn401 {
            try await ensureStreamingTokens(forceRefresh: true)
            return try await proxyRequest(method: method, path: path, body: body, allowRetryOn401: false, prefer720p: prefer720p)
        }
        let ctype = http?.value(forHTTPHeaderField: "Content-Type") ?? "application/json"
        return (status, data, ctype)
    }

    func startKeepalive(sessionPath: String) {
        stopKeepalive()
        let norm = sessionPath.hasPrefix("/") ? sessionPath : "/\(sessionPath)"
        keepaliveTask = Task {
            // Send keepalive every 25s (matching Xbox Web / CouchSubs cadence inside 60s timeout)
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 25_000_000_000)
                if Task.isCancelled { break }
                do {
                    let res = try await self.proxyRequest(method: "POST", path: "\(norm)/keepalive", body: Data("{}".utf8))
                    if res.status >= 400 {
                        print("[NativeXboxAuth] Keepalive HTTP \(res.status)")
                    }
                } catch {
                    print("[NativeXboxAuth] Keepalive hatası: \(error.localizedDescription)")
                }
            }
        }
    }

    func stopKeepalive() {
        keepaliveTask?.cancel()
        keepaliveTask = nil
    }
}
