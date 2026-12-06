import SwiftUI
import AVFoundation

@main
struct SubTranslateiPadApp: App {
    @Environment(\.scenePhase) private var scenePhase
    private let localServer = LocalHTTPServer()

    init() {
        configureBackgroundAudioSession()
        observeAudioSessionEvents()
        localServer.start()
    }

    var body: some Scene {
        WindowGroup {
            ContentView()
                .preferredColorScheme(.dark)
        }
        .onChange(of: scenePhase) { _, newPhase in
            if newPhase == .active {
                // iPadOS can suspend/cancel NWListener after brief background/screen dim — revive immediately!
                localServer.ensureRunning()
                try? AVAudioSession.sharedInstance().setActive(true)
            }
        }
    }

    private func configureBackgroundAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            // Exclusive .playback (no .mixWithOthers, no forced IO buffer duration) lets WebKit's
            // WebRTC CoreAudio render unit keep full audio priority and hardware-aligned framing
            // without Bluetooth/speaker dropouts or buffer underruns!
            try session.setCategory(
                .playback,
                mode: .default,
                options: [.allowAirPlay, .allowBluetoothA2DP]
            )
            try session.setActive(true)
        } catch {
            print("[SubTranslateiPad] AVAudioSession hatası: \(error)")
        }
    }

    private func observeAudioSessionEvents() {
        NotificationCenter.default.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: .main
        ) { note in
            guard let info = note.userInfo,
                  let typeVal = info[AVAudioSessionInterruptionTypeKey] as? UInt,
                  let type = AVAudioSession.InterruptionType(rawValue: typeVal) else { return }
            if type == .ended {
                try? AVAudioSession.sharedInstance().setActive(true)
            }
        }

        NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { _ in
            try? AVAudioSession.sharedInstance().setActive(true)
        }
    }
}
