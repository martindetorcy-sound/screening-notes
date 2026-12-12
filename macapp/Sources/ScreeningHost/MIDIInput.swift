// Listens to every MIDI source of the Mac (the IAC bus where Pro Tools sends its MTC, or an
// interface) and hands the raw bytes over with their reception time.

import CoreMIDI
import Foundation

final class MIDIInput {
    /// Called on CoreMIDI's thread: bytes, reception time (seconds, wall clock), source name.
    var onBytes: (([UInt8], Double, String) -> Void)?
    /// Called on the main thread when the list of sources changes.
    var onSources: (([String]) -> Void)?

    private var client = MIDIClientRef()
    private var port = MIDIPortRef()
    private var connected: [MIDIEndpointRef] = []

    func start() {
        let status = MIDIClientCreateWithBlock("Screening Host" as CFString, &client) { [weak self] note in
            if note.pointee.messageID == .msgSetupChanged {
                DispatchQueue.main.async { self?.connectAll() }
            }
        }
        guard status == noErr else { NSLog("MIDIClientCreate failed: \(status)"); return }
        // The MIDIPacketList API gives MIDI 1.0 bytes as they were sent, SysEx included.
        let s2 = MIDIInputPortCreateWithBlock(client, "Input" as CFString, &port) { [weak self] list, src in
            let now = Date().timeIntervalSince1970
            let name = src.map { Unmanaged<CFString>.fromOpaque($0).takeUnretainedValue() as String } ?? ""
            guard let self = self, let cb = self.onBytes else { return }
            for packet in list.unsafeSequence() {
                let len = Int(packet.pointee.length)
                guard len > 0, let off = MemoryLayout<MIDIPacket>.offset(of: \MIDIPacket.data) else { continue }
                let start = UnsafeRawPointer(packet).advanced(by: off).assumingMemoryBound(to: UInt8.self)
                cb(Array(UnsafeBufferPointer(start: start, count: len)), now, name)
            }
        }
        guard s2 == noErr else { NSLog("MIDIInputPortCreate failed: \(s2)"); return }
        connectAll()
    }

    private func connectAll() {
        for src in connected { MIDIPortDisconnectSource(port, src) }
        connected = []
        var names: [String] = []
        for i in 0..<MIDIGetNumberOfSources() {
            let src = MIDIGetSource(i)
            let name = Self.name(of: src)
            // The source's name travels as the connection's refCon, to show where MTC comes from.
            let ref = Unmanaged.passRetained(name as CFString).toOpaque()
            if MIDIPortConnectSource(port, src, ref) == noErr {
                connected.append(src)
                names.append(name)
            }
        }
        onSources?(names)
    }

    static func name(of obj: MIDIObjectRef) -> String {
        var s: Unmanaged<CFString>?
        if MIDIObjectGetStringProperty(obj, kMIDIPropertyDisplayName, &s) == noErr, let v = s?.takeRetainedValue() {
            return v as String
        }
        if MIDIObjectGetStringProperty(obj, kMIDIPropertyName, &s) == noErr, let v = s?.takeRetainedValue() {
            return v as String
        }
        return "MIDI"
    }
}
