// Local wifi server: serves the phone app over HTTP (port 8765) and talks to the phones over
// WebSocket (port 8766). Messages are described in PROTOCOL.md.

import Foundation
import Network

struct Phone: Identifiable, Equatable {
    let id: Int
    var name: String
    var code: String
    var rtt: Int?
    var address: String
}

final class Server {
    static let httpPort: UInt16 = 8765
    static let wsPort: UInt16 = 8766

    var sessionName = "Mac"
    /// Folder of the phone app's files (inside the app bundle).
    var webRoot: URL
    /// Host clock in milliseconds (the phones measure their offset to it).
    static func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }

    /// Main thread: phones connected, or a server error.
    var onPhones: (([Phone]) -> Void)?
    var onError: ((String) -> Void)?
    /// Main thread: a phone joined (send it the current state).
    var onJoin: (() -> Void)?

    private(set) var httpPort: UInt16 = Server.httpPort
    private(set) var wsPort: UInt16 = Server.wsPort
    private var http: NWListener?
    private var ws: NWListener?
    private var clients: [Int: NWConnection] = [:]
    private var phones: [Int: Phone] = [:]
    private var nextId = 1
    private let queue = DispatchQueue(label: "screening.server")

    init(webRoot: URL) { self.webRoot = webRoot }

    func start() {
        ws = makeListener(port: Server.wsPort, websocket: true)
        http = makeListener(port: Server.httpPort, websocket: false)
    }

    private func makeListener(port: UInt16, websocket: Bool) -> NWListener? {
        let params = NWParameters.tcp
        params.allowLocalEndpointReuse = true
        if websocket {
            let opts = NWProtocolWebSocket.Options()
            opts.autoReplyPing = true
            params.defaultProtocolStack.applicationProtocols.insert(opts, at: 0)
        }
        let listener: NWListener
        do {
            listener = try NWListener(using: params, on: NWEndpoint.Port(rawValue: port)!)
        } catch {
            // Port taken: let the system choose one (host.json tells the phone which).
            guard let l = try? NWListener(using: params) else { report("Impossible d'ouvrir le serveur : \(error)"); return nil }
            listener = l
        }
        if !websocket {
            listener.service = NWListener.Service(name: sessionName, type: "_screening._tcp")
        }
        listener.stateUpdateHandler = { [weak self] state in
            switch state {
            case .ready:
                if let p = listener.port?.rawValue {
                    if websocket { self?.wsPort = p } else { self?.httpPort = p }
                }
                DispatchQueue.main.async { self?.onPhones?(self?.phoneList() ?? []) }
            case let .failed(err):
                self?.report("Serveur arrêté : \(err)")
            default: break
            }
        }
        listener.newConnectionHandler = { [weak self] conn in
            guard let self = self else { return }
            if websocket { self.acceptWS(conn) } else { self.acceptHTTP(conn) }
        }
        listener.start(queue: queue)
        return listener
    }

    private func report(_ msg: String) {
        DispatchQueue.main.async { [weak self] in self?.onError?(msg) }
    }

    // MARK: HTTP (static files + host.json)

    private func acceptHTTP(_ conn: NWConnection) {
        conn.start(queue: queue)
        conn.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, _, _ in
            guard let self = self, let data = data, let req = String(data: data, encoding: .utf8) else { conn.cancel(); return }
            let line = req.split(separator: "\r\n", maxSplits: 1).first.map(String.init) ?? ""
            let parts = line.split(separator: " ")
            guard parts.count >= 2, parts[0] == "GET" || parts[0] == "HEAD" else {
                self.respond(conn, status: "405 Method Not Allowed", type: "text/plain", body: Data("405".utf8))
                return
            }
            var path = String(parts[1])
            if let q = path.firstIndex(where: { $0 == "?" || $0 == "#" }) { path = String(path[..<q]) }
            path = path.removingPercentEncoding ?? path
            if path == "/host.json" {
                let info: [String: Any] = ["name": self.sessionName, "ws": Int(self.wsPort), "version": 1]
                let body = (try? JSONSerialization.data(withJSONObject: info)) ?? Data()
                self.respond(conn, status: "200 OK", type: "application/json", body: body)
                return
            }
            if path.hasSuffix("/") { path += "index.html" }
            let rel = path.split(separator: "/").filter { $0 != ".." && $0 != "." && !$0.isEmpty }.joined(separator: "/")
            let file = self.webRoot.appendingPathComponent(rel)
            guard file.path.hasPrefix(self.webRoot.path), let body = try? Data(contentsOf: file) else {
                self.respond(conn, status: "404 Not Found", type: "text/plain", body: Data("404".utf8))
                return
            }
            self.respond(conn, status: "200 OK", type: Self.mime(file.pathExtension), body: parts[0] == "HEAD" ? Data() : body)
        }
    }

    private func respond(_ conn: NWConnection, status: String, type: String, body: Data) {
        var head = "HTTP/1.1 \(status)\r\n"
        head += "Content-Type: \(type)\r\n"
        head += "Content-Length: \(body.count)\r\n"
        head += "Cache-Control: no-store\r\n"
        head += "Connection: close\r\n\r\n"
        var out = Data(head.utf8)
        out.append(body)
        conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
    }

    static func mime(_ ext: String) -> String {
        switch ext.lowercased() {
        case "html": return "text/html; charset=utf-8"
        case "js", "mjs": return "text/javascript; charset=utf-8"
        case "css": return "text/css; charset=utf-8"
        case "json": return "application/json"
        case "webmanifest": return "application/manifest+json"
        case "png": return "image/png"
        case "svg": return "image/svg+xml"
        case "mp4": return "video/mp4"
        case "csv": return "text/csv"
        default: return "application/octet-stream"
        }
    }

    // MARK: WebSocket (phones)

    private func acceptWS(_ conn: NWConnection) {
        let id = nextId
        nextId += 1
        clients[id] = conn
        var address = ""
        if case let .hostPort(host, _) = conn.endpoint { address = "\(host)" }
        phones[id] = Phone(id: id, name: "", code: "", rtt: nil, address: address)
        conn.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.drop(id)
            default: break
            }
        }
        conn.start(queue: queue)
        send(["t": "welcome", "name": sessionName], to: conn)
        receive(id, conn)
        publishPhones()
    }

    private func receive(_ id: Int, _ conn: NWConnection) {
        conn.receiveMessage { [weak self] data, context, _, error in
            guard let self = self else { return }
            if error != nil { self.drop(id); return }
            let meta = context?.protocolMetadata(definition: NWProtocolWebSocket.definition) as? NWProtocolWebSocket.Metadata
            if meta?.opcode == .close { self.drop(id); return }
            if let data = data, meta?.opcode == .text,
               let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
                self.handle(m, from: id, conn)
            }
            self.receive(id, conn)
        }
    }

    private func handle(_ m: [String: Any], from id: Int, _ conn: NWConnection) {
        switch m["t"] as? String {
        case "ping":
            // Read the clock as late as possible, then answer at once.
            var r: [String: Any] = ["t": "pong", "h": Server.nowMs()]
            r["id"] = m["id"]
            r["c"] = m["c"]
            send(r, to: conn)
        case "hello":
            phones[id]?.name = (m["name"] as? String) ?? ""
            phones[id]?.code = (m["code"] as? String) ?? ""
            publishPhones()
            DispatchQueue.main.async { [weak self] in self?.onJoin?() }
        case "status":
            if let rtt = m["rtt"] as? Double { phones[id]?.rtt = Int(rtt) } else if let rtt = m["rtt"] as? Int { phones[id]?.rtt = rtt }
            publishPhones()
        default:
            break
        }
    }

    private func drop(_ id: Int) {
        queue.async { [weak self] in
            guard let self = self, let c = self.clients.removeValue(forKey: id) else { return }
            self.phones.removeValue(forKey: id)
            c.cancel()
            self.publishPhones()
        }
    }

    private func phoneList() -> [Phone] { phones.values.sorted { $0.id < $1.id } }

    private func publishPhones() {
        let list = phoneList()
        DispatchQueue.main.async { [weak self] in self?.onPhones?(list) }
    }

    private func send(_ m: [String: Any], to conn: NWConnection) {
        guard let data = try? JSONSerialization.data(withJSONObject: m) else { return }
        let meta = NWProtocolWebSocket.Metadata(opcode: .text)
        let ctx = NWConnection.ContentContext(identifier: "msg", metadata: [meta])
        conn.send(content: data, contentContext: ctx, isComplete: true, completion: .idempotent)
    }

    /// Sends a message to every phone (any thread).
    func broadcast(_ m: [String: Any]) {
        queue.async { [weak self] in
            guard let self = self else { return }
            for c in self.clients.values { self.send(m, to: c) }
        }
    }
}
