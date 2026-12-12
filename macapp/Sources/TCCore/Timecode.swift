// Timecode labels and frame counts, with the same rate keys as the phone app (tc.js).

public struct Rate: Equatable, Hashable {
    public let key: String      // "24", "29.97df", … as in tc.js
    public let nominal: Int     // frames per labelled second
    public let fps: Double      // real frames per second
    public let drop: Int        // labels skipped each minute (drop-frame), 0 otherwise
    public let label: String

    public static let r23976 = Rate(key: "23.976", nominal: 24, fps: 24000.0 / 1001.0, drop: 0, label: "23,976")
    public static let r24 = Rate(key: "24", nominal: 24, fps: 24, drop: 0, label: "24")
    public static let r25 = Rate(key: "25", nominal: 25, fps: 25, drop: 0, label: "25")
    public static let r2997 = Rate(key: "29.97", nominal: 30, fps: 30000.0 / 1001.0, drop: 0, label: "29,97 NDF")
    public static let r2997df = Rate(key: "29.97df", nominal: 30, fps: 30000.0 / 1001.0, drop: 2, label: "29,97 DF")
    public static let r30 = Rate(key: "30", nominal: 30, fps: 30, drop: 0, label: "30")

    public static let all: [Rate] = [.r23976, .r24, .r25, .r2997, .r2997df, .r30]

    public static func byKey(_ key: String) -> Rate? { all.first { $0.key == key } }

    /// Frames in 24 hours.
    public var framesPerDay: Int {
        drop > 0 ? 144 * (nominal * 600 - drop * 9) : 86400 * nominal
    }
}

public struct Timecode: Equatable, CustomStringConvertible {
    public var h: Int, m: Int, s: Int, f: Int

    public init(_ h: Int, _ m: Int, _ s: Int, _ f: Int) {
        self.h = h; self.m = m; self.s = s; self.f = f
    }

    public var description: String {
        String(format: "%02d:%02d:%02d:%02d", h, m, s, f)
    }

    /// Frame count since 00:00:00:00 (drop-frame labels skip numbers, the count does not).
    public func frames(_ rate: Rate) -> Int {
        let n = ((h * 60 + m) * 60 + s) * rate.nominal + f
        guard rate.drop > 0 else { return n }
        let minutes = h * 60 + m
        return n - rate.drop * (minutes - minutes / 10)
    }

    public init(frames: Int, rate: Rate) {
        let perDay = rate.framesPerDay
        var n = frames % perDay
        if n < 0 { n += perDay }
        if rate.drop > 0 {
            let per10 = rate.nominal * 600 - rate.drop * 9
            let per1 = rate.nominal * 60 - rate.drop
            let d = n / per10, r = n % per10
            n += rate.drop * 9 * d + (r > rate.drop ? rate.drop * ((r - rate.drop) / per1) : 0)
        }
        let f = n % rate.nominal
        let total = n / rate.nominal
        self.init(total / 3600, (total / 60) % 60, total % 60, f)
    }
}
