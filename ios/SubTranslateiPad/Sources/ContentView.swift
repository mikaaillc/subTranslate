import SwiftUI
import WebKit
import AVFoundation

final class WebViewStore: ObservableObject {
    @Published var isLoading = true
    @Published var lastError: String? = nil
    @Published var currentPath: String = "/"
    weak var webView: WKWebView?

    func load(baseURL: String, path: String = "/") {
        let cleanBase = baseURL.trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let fullStr = cleanBase + (path.hasPrefix("/") ? path : "/\(path)")
        guard let url = URL(string: fullStr) else {
            lastError = "Geçersiz sunucu adresi: \(fullStr)"
            return
        }
        lastError = nil
        currentPath = path
        var req = URLRequest(url: url)
        req.cachePolicy = .reloadIgnoringLocalCacheData
        webView?.load(req)
    }

    func reload() {
        lastError = nil
        webView?.reload()
    }
}

struct SubTranslateWebView: UIViewRepresentable {
    let baseURL: String
    let path: String
    @ObservedObject var store: WebViewStore

    func makeCoordinator() -> Coordinator {
        Coordinator(store: store)
    }

    func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsAirPlayForMediaPlayback = true
        config.allowsPictureInPictureMediaPlayback = false
        config.websiteDataStore = .default()

        let prefs = WKWebpagePreferences()
        prefs.allowsContentJavaScript = true
        config.defaultWebpagePreferences = prefs

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 0.043, green: 0.051, blue: 0.071, alpha: 1.0)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsBackForwardNavigationGestures = false

        store.webView = webView
        let cacheTypes: Set<String> = [WKWebsiteDataTypeDiskCache, WKWebsiteDataTypeMemoryCache]
        WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: .distantPast) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                store.load(baseURL: baseURL, path: path)
            }
        }
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {}

    final class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate {
        let store: WebViewStore

        init(store: WebViewStore) {
            self.store = store
        }

        func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.store.isLoading = true
                self.store.lastError = nil
            }
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            DispatchQueue.main.async {
                self.store.isLoading = false
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            DispatchQueue.main.async {
                self.store.isLoading = false
                self.store.lastError = error.localizedDescription
            }
        }

        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            DispatchQueue.main.async {
                self.store.isLoading = false
                self.store.lastError = error.localizedDescription
            }
        }

        func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if let url = navigationAction.request.url {
                if url.host == webView.url?.host {
                    webView.load(navigationAction.request)
                } else {
                    UIApplication.shared.open(url)
                }
            }
            return nil
        }
    }
}

struct ContentView: View {
    /// Standalone mode is DEFAULT — runs 100% natively on iPad with ZERO Mac required!
    @AppStorage("subtranslate_standalone_mode") private var standaloneMode: Bool = true
    @AppStorage("subtranslate_mac_url") private var macServerURL: String = "http://192.168.1.100:3456"
    @AppStorage("subtranslate_keep_awake") private var keepAwake: Bool = true

    @StateObject private var store = WebViewStore()
    @State private var showSheet = false
    @State private var draftURL = ""

    private var activeBaseURL: String {
        standaloneMode ? LocalHTTPServer.baseURL : macServerURL
    }

    var body: some View {
        ZStack(alignment: .bottomTrailing) {
            Color(red: 0.043, green: 0.051, blue: 0.071)
                .ignoresSafeArea()

            SubTranslateWebView(baseURL: activeBaseURL, path: "/", store: store)
                .ignoresSafeArea(.container, edges: .bottom)

            if let err = store.lastError {
                VStack(spacing: 14) {
                    Image(systemName: "wifi.exclamationmark")
                        .font(.system(size: 42))
                        .foregroundColor(.orange)
                    Text(standaloneMode ? "Yerel Motor Başlatılıyor" : "Mac Sunucusuna Bağlanılamadı")
                        .font(.headline)
                        .foregroundColor(.white)
                    Text("\(activeBaseURL)\n\(err)")
                        .font(.caption)
                        .foregroundColor(.gray)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 24)
                    HStack(spacing: 12) {
                        Button("Tekrar Dene") {
                            store.load(baseURL: activeBaseURL, path: store.currentPath)
                        }
                        .buttonStyle(.borderedProminent)
                        .tint(.orange)

                        if !standaloneMode {
                            Button("Bağımsız iPad Moduna Geç") {
                                standaloneMode = true
                                store.load(baseURL: LocalHTTPServer.baseURL, path: "/")
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                }
                .padding(28)
                .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 20))
                .padding(24)
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }

            Button {
                draftURL = macServerURL
                showSheet = true
            } label: {
                Image(systemName: "slider.horizontal.3")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundColor(.white.opacity(0.85))
                    .padding(10)
                    .background(Color.black.opacity(0.55), in: Circle())
                    .overlay(Circle().stroke(Color.white.opacity(0.18), lineWidth: 1))
            }
            .padding(.trailing, 14)
            .padding(.bottom, 14)
            .accessibilityLabel("iPad Uygulama Ayarları")
        }
        .onAppear {
            UIApplication.shared.isIdleTimerDisabled = keepAwake
            try? AVAudioSession.sharedInstance().setActive(true)
        }
        .onChange(of: keepAwake) { _, newValue in
            UIApplication.shared.isIdleTimerDisabled = newValue
        }
        .sheet(isPresented: $showSheet) {
            NavigationStack {
                Form {
                    Section("Çalışma Modu") {
                        Toggle("📱 Bağımsız iPad Modu (Mac Gerekmez)", isOn: $standaloneMode)
                            .onChange(of: standaloneMode) { _, _ in
                                store.load(baseURL: activeBaseURL, path: "/")
                            }
                        Text(
                            standaloneMode
                                ? "Apple Vision OCR, SQLite veritabanı, çeviri ve Xbox Remote Play doğrudan iPad içinde çalışır — Mac tamamen kapalı olabilir."
                                : "Aynı Wi-Fi'deki Mac sunucusuna bağlanır (Mac→iPad ses aktarımı ve ikinci ekran için)."
                        )
                        .font(.caption)
                        .foregroundColor(.secondary)
                    }

                    Section("Hızlı Ekran Geçişi") {
                        Button("🎮 Tam Uygulama (Remote Play + Altyazı)") {
                            showSheet = false
                            store.load(baseURL: activeBaseURL, path: "/")
                        }
                        if !standaloneMode {
                            Button("🎧 Mac'ten Sadece Ses Al (/audio)") {
                                showSheet = false
                                store.load(baseURL: activeBaseURL, path: "/audio")
                            }
                            Button("💬 İkinci Ekran Sadece Altyazı") {
                                showSheet = false
                                store.load(baseURL: activeBaseURL, path: "/companion")
                            }
                        }
                    }

                    if !standaloneMode {
                        Section("Mac Sunucu Adresi") {
                            TextField("http://192.168.1.100:3456", text: $draftURL)
                                .keyboardType(.URL)
                                .textInputAutocapitalization(.never)
                                .autocorrectionDisabled()
                            Button("Kaydet ve Bağlan") {
                                let trimmed = draftURL.trimmingCharacters(in: .whitespacesAndNewlines)
                                if !trimmed.isEmpty {
                                    macServerURL = trimmed
                                    showSheet = false
                                    store.load(baseURL: macServerURL, path: store.currentPath)
                                }
                            }
                            .tint(.orange)
                        }
                    }

                    Section("Ekran & Yenile") {
                        Toggle("Ekranı Açık Tut (Otomatik Kilidi Engelle)", isOn: $keepAwake)
                        Button("🔄 Sayfayı Yenile") {
                            showSheet = false
                            store.reload()
                        }
                    }
                }
                .navigationTitle("SubTranslate iPad")
                .toolbar {
                    ToolbarItem(placement: .topBarTrailing) {
                        Button("Kapat") { showSheet = false }
                    }
                }
            }
            .presentationDetents([.medium, .large])
        }
    }
}
