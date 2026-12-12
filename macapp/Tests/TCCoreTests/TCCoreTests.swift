import XCTest
@testable import TCCore

/// Quarter-frame messages for the two frames that start at `tc` (what a generator sends).
func quarterFrames(_ tc: Timecode, _ type: MTCType) -> [[UInt8]] {
    let p: [Int] = [
        tc.f & 0xF, tc.f >> 4,
        tc.s & 0xF, tc.s >> 4,
        tc.m & 0xF, tc.m >> 4,
        tc.h & 0xF, (tc.h >> 4) | (type.rawValue << 1),
    ]
    return (0..<8).map { [0xF1, UInt8(($0 << 4) | p[$0])] }
}

/// A generator playing from `start` for `seconds`: (bytes, time) pairs.
func play(from start: Timecode, _ type: MTCType, fps: Double, seconds: Double, t0: Double = 0) -> [([UInt8], Double)] {
    let rate = type.rate
    var out: [([UInt8], Double)] = []
    var frame = start.frames(rate)
    var t = t0
    let qf = 1.0 / fps / 4
    while t - t0 < seconds {
        for msg in quarterFrames(Timecode(frames: frame, rate: rate), type) {
            out.append((msg, t))
            t += qf
        }
        frame += 2
    }
    return out
}

final class TimecodeTests: XCTestCase {
    func testRoundTripAllRates() {
        for r in Rate.all {
            var n = 0
            while n < r.framesPerDay {
                let tc = Timecode(frames: n, rate: r)
                XCTAssertEqual(tc.frames(r), n, "\(r.key) \(n) \(tc)")
                n += 997
            }
        }
    }

    func testDropFrameLabels() {
        let r = Rate.r2997df
        XCTAssertEqual(Timecode(frames: 1800, rate: r).description, "00:01:00:02")
        XCTAssertEqual(Timecode(frames: 17982, rate: r).description, "00:10:00:00")
        XCTAssertEqual(Timecode(1, 0, 0, 0).frames(r), 107892)
    }
}

final class DecoderTests: XCTestCase {
    func testQuarterFramesGiveRunningTC() {
        var d = MTCDecoder()
        var events: [MTCEvent] = []
        for (b, t) in play(from: Timecode(1, 0, 0, 0), .fps24, fps: 24, seconds: 0.95) {
            events += d.feed(b, at: t)
        }
        XCTAssertEqual(events.count, 12) // one per 2 frames
        guard case let .quarter(tc, type, at) = events[0] else { return XCTFail() }
        XCTAssertEqual(type, .fps24)
        XCTAssertEqual(tc.description, "01:00:00:02")
        XCTAssertEqual(at, 7.0 / 96, accuracy: 1e-9)
        guard case let .quarter(tc2, _, _) = events[11] else { return XCTFail() }
        XCTAssertEqual(tc2.description, "01:00:01:00")
    }

    func testBytesSplitAcrossPacketsAndRealtimeInside() {
        var d = MTCDecoder()
        var events: [MTCEvent] = []
        let all = quarterFrames(Timecode(10, 20, 30, 12), .fps25).flatMap { $0 }
        for b in all {
            events += d.feed([0xF8, b], at: 0) // clock bytes interleaved, one byte per packet
        }
        XCTAssertEqual(events, [.quarter(Timecode(10, 20, 30, 14), .fps25, at: 0)])
    }

    func testFullFrame() {
        var d = MTCDecoder()
        let ev = d.feed([0xF0, 0x7F, 0x7F, 0x01, 0x01, (2 << 5) | 1, 2, 3, 4, 0xF7], at: 5)
        XCTAssertEqual(ev, [.full(Timecode(1, 2, 3, 4), .fps2997df, at: 5)])
    }

    func testReverseOrderIgnored() {
        var d = MTCDecoder()
        var events: [MTCEvent] = []
        for msg in quarterFrames(Timecode(1, 0, 0, 0), .fps30).reversed() { events += d.feed(msg, at: 0) }
        XCTAssertTrue(events.isEmpty)
    }

    func testDropFrameRollover() {
        var d = MTCDecoder()
        var last: Timecode?
        // 00:00:59:28 DF + 2 frames = 00:01:00:02 (labels 00 and 01 skipped)
        for msg in quarterFrames(Timecode(0, 0, 59, 28), .fps2997df) {
            for e in d.feed(msg, at: 0) { if case let .quarter(tc, _, _) = e { last = tc } }
        }
        XCTAssertEqual(last?.description, "00:01:00:02")
    }
}

final class EngineTests: XCTestCase {
    func run(_ e: HostEngine, _ d: inout MTCDecoder, _ stream: [([UInt8], Double)], sent: inout [TCState]) {
        var nextTick = stream.first?.1 ?? 0
        for (b, t) in stream {
            while nextTick <= t {
                if let s = e.tick(now: nextTick) { sent.append(s) }
                nextTick += 0.05
            }
            for ev in d.feed(b, at: t) { e.handle(ev) }
        }
    }

    func testPlayHeartbeatStopLocate() {
        let e = HostEngine()
        var d = MTCDecoder()
        var sent: [TCState] = []
        run(e, &d, play(from: Timecode(1, 0, 0, 0), .fps24, fps: 24, seconds: 3), sent: &sent)
        XCTAssertGreaterThanOrEqual(sent.count, 3) // start + heartbeats
        XCTAssertTrue(sent.allSatisfy { $0.playing })
        // Extrapolated TC agrees with what MTC says later (within a frame).
        let first = sent[0]
        let last = e.state!
        XCTAssertLessThanOrEqual(abs(first.frames(at: last.at) - last.frames), 1)

        // Silence: stopped after 0.25 s, TC held.
        var stop: TCState?
        var t = last.at
        while stop == nil && t < last.at + 1 { t += 0.05; if let s = e.tick(now: t), !s.playing { stop = s } }
        XCTAssertNotNil(stop)
        XCTAssertLessThan(t - last.at, 0.4)
        XCTAssertEqual(stop!.frames, last.frames)

        // Locate (full frame) while stopped.
        for ev in d.feed([0xF0, 0x7F, 0x7F, 0x01, 0x01, 2, 0, 0, 0, 0xF7], at: t + 1) { e.handle(ev) }
        let loc = e.tick(now: t + 1.01)
        XCTAssertEqual(loc?.playing, false)
        XCTAssertEqual(loc?.timecode(at: t + 2).description, "02:00:00:00")

        // Play again from there: one state at once.
        sent = []
        run(e, &d, play(from: Timecode(2, 0, 0, 0), .fps24, fps: 24, seconds: 0.3, t0: t + 2), sent: &sent)
        XCTAssertEqual(sent.first?.playing, true)
    }

    func testJumpWhilePlayingIsSentAtOnce() {
        let e = HostEngine()
        var d = MTCDecoder()
        var sent: [TCState] = []
        run(e, &d, play(from: Timecode(1, 0, 0, 0), .fps25, fps: 25, seconds: 0.5), sent: &sent)
        run(e, &d, play(from: Timecode(1, 5, 0, 0), .fps25, fps: 25, seconds: 0.3, t0: 0.5), sent: &sent)
        XCTAssertTrue(sent.contains { $0.timecode(at: $0.at).m == 5 && $0.at < 0.7 })
    }

    func testRateOverride2398() {
        let e = HostEngine()
        e.rateOverride = .r23976
        var d = MTCDecoder()
        var sent: [TCState] = []
        run(e, &d, play(from: Timecode(1, 0, 0, 0), .fps24, fps: 24000.0 / 1001.0, seconds: 0.5), sent: &sent)
        XCTAssertEqual(sent.first?.rate, .r23976)
        e.rateOverride = .r25 // does not match MTC 24-frame labels: ignored
        XCTAssertEqual(e.rate, .r24)
    }
}
