// MIDI Time Code decoding.
//
// Pro Tools (and DaVinci, or any program that "generates MTC") sends while playing four
// quarter-frame messages per frame (F1 0nnndddd): eight pieces spread over two frames give one
// full timecode. On a locate it sends one full-frame SysEx (F0 7F 7F 01 01 hh mm ss ff F7).

public enum MTCType: Int {
    case fps24 = 0, fps25 = 1, fps2997df = 2, fps30 = 3

    public var rate: Rate {
        switch self {
        case .fps24: return .r24
        case .fps25: return .r25
        case .fps2997df: return .r2997df
        case .fps30: return .r30
        }
    }
}

public enum MTCEvent: Equatable {
    /// Running: `tc` is the frame showing at time `at` (reception time, seconds).
    case quarter(Timecode, MTCType, at: Double)
    /// Full frame (locate, or position while stopped).
    case full(Timecode, MTCType, at: Double)
}

public struct MTCDecoder {
    private var pieces = [Int](repeating: 0, count: 8)
    private var expected = 0
    private var run = 0          // pieces received in order since piece 0
    private var awaitingQF = false
    private var inSysex = false
    private var sysex: [UInt8] = []

    public init() {}

    public mutating func feed(_ bytes: [UInt8], at: Double) -> [MTCEvent] {
        var out: [MTCEvent] = []
        for b in bytes {
            if b >= 0xF8 { continue } // real-time bytes can sit anywhere, even inside SysEx
            if inSysex {
                if b == 0xF7 {
                    inSysex = false
                    if let e = fullFrame(sysex, at: at) { out.append(e) }
                } else if b >= 0x80 {
                    inSysex = false // broken SysEx; this byte starts something else
                    awaitingQF = (b == 0xF1)
                    if b == 0xF0 { inSysex = true; sysex = [] }
                } else if sysex.count < 64 {
                    sysex.append(b)
                }
                continue
            }
            if b == 0xF0 { inSysex = true; sysex = []; awaitingQF = false; continue }
            if b == 0xF1 { awaitingQF = true; continue }
            if b >= 0x80 { awaitingQF = false; continue }
            if awaitingQF {
                awaitingQF = false
                if let e = quarterFrame(b, at: at) { out.append(e) }
            }
        }
        return out
    }

    private mutating func quarterFrame(_ b: UInt8, at: Double) -> MTCEvent? {
        let piece = Int(b >> 4), value = Int(b & 0x0F)
        if piece == 0 {
            run = 1
        } else if piece == expected && run > 0 {
            run += 1
        } else {
            run = 0 // out of order: reverse play, scrub or a lost message
        }
        pieces[piece] = value
        expected = (piece + 1) % 8
        guard piece == 7 && run == 8 else { return nil }
        run = 0
        let f = pieces[0] | ((pieces[1] & 0x1) << 4)
        let s = pieces[2] | ((pieces[3] & 0x3) << 4)
        let m = pieces[4] | ((pieces[5] & 0x3) << 4)
        let h = pieces[6] | ((pieces[7] & 0x1) << 4)
        guard let type = MTCType(rawValue: (pieces[7] >> 1) & 0x3) else { return nil }
        let rate = type.rate
        guard h < 24, m < 60, s < 60, f < rate.nominal else { return nil }
        // The eight pieces describe the frame where piece 0 was sent; piece 7 arrives two frames later.
        let now = Timecode(h, m, s, f).frames(rate) + 2
        return .quarter(Timecode(frames: now, rate: rate), type, at: at)
    }

    private func fullFrame(_ d: [UInt8], at: Double) -> MTCEvent? {
        // F0 7F <device> 01 01 hr mn sc fr F7 (F0 and F7 not in `d`)
        guard d.count >= 8, d[0] == 0x7F, d[2] == 0x01, d[3] == 0x01 else { return nil }
        guard let type = MTCType(rawValue: Int(d[4] >> 5) & 0x3) else { return nil }
        let h = Int(d[4] & 0x1F), m = Int(d[5]), s = Int(d[6]), f = Int(d[7])
        guard h < 24, m < 60, s < 60, f < type.rate.nominal else { return nil }
        return .full(Timecode(h, m, s, f), type, at: at)
    }
}
