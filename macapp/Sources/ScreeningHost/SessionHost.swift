// Ties MIDI, the TC engine and the wifi server together, for the window to show.

import AppKit
import CoreImage
import Foundation
import TCCore

final class SessionHost: ObservableObject {
    @Published var tcText = "--:--:--:--"
    @Published var playing = false
    @Published var hasTC = false
    @Published var mtcSource = ""          // where the last MTC came from
    @Published var mtcRateLabel = ""
    @Published var sources: [String] = []
    @Published var phones: [Phone] = []
    @Published var error = ""
    @Published var url = ""
    @Published var qr: NSImage?
    @Published var rateKey: String {       // "auto" or a Rate key
        didSet {
            UserDefaults.standard.set(rateKey, forKey: "rate")
            queue.async { [self] in
                engine.rateOverride = Rate.byKey(rateKey)
                engine.rateChanged(at: Date().timeIntervalSince1970)
            }
        }
    }
    @Published var sessionName: String {
        didSet {
            UserDefaults.standard.set(sessionName, forKey: "sessionName")
            server.sessionName = sessionName
        }
    }

    private let engine = HostEngine()
    private var decoder = MTCDecoder()
    private let midi = MIDIInput()
    private let server: Server
    private let queue = DispatchQueue(label: "screening.engine") // engine + decoder live here
    private var timer: DispatchSourceTimer?
    private var lastSource = ""

    init() {
        let web = Bundle.main.resourceURL?.appendingPathComponent("web") ?? URL(fileURLWithPath: "web")
        server = Server(webRoot: web)
        rateKey = UserDefaults.standard.string(forKey: "rate") ?? "auto"
        let defaultName = SessionHost.firstName().map { "Screening \($0)" } ?? "Screening"
        sessionName = UserDefaults.standard.string(forKey: "sessionName") ?? defaultName
        server.sessionName = sessionName
        engine.rateOverride = Rate.byKey(rateKey)
    }

    func start() {
        server.onPhones = { [weak self] list in self?.phones = list; self?.refreshURL() }
        server.onError = { [weak self] msg in self?.error = msg }
        server.onJoin = { [weak self] in self?.queue.async { self?.engine.touch() } }
        server.start()

        midi.onSources = { [weak self] names in self?.sources = names }
        midi.onBytes = { [weak self] bytes, at, source in
            guard let self = self else { return }
            self.queue.async {
                let events = self.decoder.feed(bytes, at: at)
                guard !events.isEmpty else { return }
                for e in events { self.engine.handle(e) }
                if source != self.lastSource {
                    self.lastSource = source
                    DispatchQueue.main.async { self.mtcSource = source }
                }
            }
        }
        midi.start()

        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now(), repeating: .milliseconds(40))
        t.setEventHandler { [weak self] in self?.tick() }
        t.resume()
        timer = t
        refreshURL()
    }

    // Engine queue.
    private func tick() {
        let now = Date().timeIntervalSince1970
        if let s = engine.tick(now: now) {
            server.broadcast(SessionHost.message(s, at: now))
        }
        let shown = engine.state
        let text = shown.map { $0.timecode(at: now).description } ?? "--:--:--:--"
        let mtcLabel = engine.mtcType.map { $0.rate.label } ?? ""
        DispatchQueue.main.async { [self] in
            if tcText != text { tcText = text }
            if playing != (shown?.playing ?? false) { playing = shown?.playing ?? false }
            if hasTC != (shown != nil) { hasTC = shown != nil }
            if mtcRateLabel != mtcLabel { mtcRateLabel = mtcLabel }
        }
    }

    /// The state message: the TC label at host time `at` (ms on the wire).
    static func message(_ s: TCState, at now: Double) -> [String: Any] {
        [
            "t": "state",
            "tc": s.timecode(at: now).description,
            "rate": s.rate.key,
            "play": s.playing,
            "h": now * 1000,
            "src": "mtc",
        ]
    }

    // MARK: Address and QR code for the phones

    func refreshURL() {
        let ip = SessionHost.lanAddress() ?? (ProcessInfo.processInfo.hostName)
        let u = "http://\(ip):\(server.httpPort)/"
        if u != url {
            url = u
            qr = SessionHost.qrImage(u)
        }
    }

    static func lanAddress() -> String? {
        var addrs: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&addrs) == 0, let first = addrs else { return nil }
        defer { freeifaddrs(addrs) }
        var best: (rank: Int, ip: String)?
        var p: UnsafeMutablePointer<ifaddrs>? = first
        while let cur = p {
            defer { p = cur.pointee.ifa_next }
            let flags = Int32(cur.pointee.ifa_flags)
            guard let sa = cur.pointee.ifa_addr, sa.pointee.sa_family == UInt8(AF_INET),
                  flags & IFF_UP != 0, flags & IFF_LOOPBACK == 0 else { continue }
            let name = String(cString: cur.pointee.ifa_name)
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(sa, socklen_t(sa.pointee.sa_len), &host, socklen_t(host.count), nil, 0, NI_NUMERICHOST) == 0 else { continue }
            let ip = String(cString: host)
            if ip.hasPrefix("169.254.") { continue }
            // Wifi / Ethernet first (en0, en1…), then the rest (bridges, VPN).
            let rank = name.hasPrefix("en") ? 0 : (name.hasPrefix("bridge") ? 1 : 2)
            if best == nil || rank < best!.rank { best = (rank, ip) }
        }
        return best?.ip
    }

    static func qrImage(_ text: String) -> NSImage? {
        guard let f = CIFilter(name: "CIQRCodeGenerator") else { return nil }
        f.setValue(Data(text.utf8), forKey: "inputMessage")
        f.setValue("M", forKey: "inputCorrectionLevel")
        guard let out = f.outputImage?.transformed(by: CGAffineTransform(scaleX: 10, y: 10)) else { return nil }
        let rep = NSCIImageRep(ciImage: out)
        let img = NSImage(size: rep.size)
        img.addRepresentation(rep)
        return img
    }

    static func firstName() -> String? {
        let full = NSFullUserName()
        return full.split(separator: " ").first.map(String.init)
    }
}
