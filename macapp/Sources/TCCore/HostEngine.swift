// The player's state as the host shares it: TC at a moment of the host clock, rate, playing or not.
// The phones run the TC themselves from that, so the host only speaks on a change (play, stop,
// locate, rate) and once a second while playing.

import Foundation

public struct TCState: Equatable {
    public var frames: Int      // frame count at `at`
    public var rate: Rate
    public var playing: Bool
    public var at: Double       // host clock, seconds

    public func frames(at t: Double) -> Int {
        guard playing else { return frames }
        return frames + Int(floor(max(0, t - at) * rate.fps + 1e-6))
    }

    public func timecode(at t: Double) -> Timecode { Timecode(frames: frames(at: t), rate: rate) }
}

public final class HostEngine {
    /// Rate chosen on the Mac (23,976 and 29,97 NDF cannot be told apart from 24 and 30 in MTC).
    /// Used when its labels match what MTC sends; otherwise the MTC rate wins.
    public var rateOverride: Rate?
    public private(set) var mtcType: MTCType?
    public private(set) var state: TCState?
    public var stopAfter = 0.25     // no quarter frame for this long = stopped
    public var heartbeat = 1.0      // resend while playing
    public var jumpFrames = 2       // gap with the running TC that counts as a locate

    private var lastQF = -Double.infinity
    private var lastSent = -Double.infinity
    private var dirty = false

    public init() {}

    public var rate: Rate {
        if let t = mtcType { return effectiveRate(t) }
        return rateOverride ?? .r24
    }

    private func effectiveRate(_ type: MTCType) -> Rate {
        let r = type.rate
        if let o = rateOverride, o.nominal == r.nominal, o.drop == r.drop { return o }
        return r
    }

    /// Feeds one decoded MTC event.
    public func handle(_ e: MTCEvent) {
        switch e {
        case let .quarter(tc, type, at):
            mtcType = type
            let r = effectiveRate(type)
            let f = tc.frames(r)
            lastQF = at
            if let s = state, s.playing, s.rate == r, abs(s.frames(at: at) - f) <= jumpFrames {
                state = TCState(frames: f, rate: r, playing: true, at: at) // same run: refresh quietly
            } else {
                state = TCState(frames: f, rate: r, playing: true, at: at)
                dirty = true
            }
        case let .full(tc, type, at):
            mtcType = type
            let r = effectiveRate(type)
            state = TCState(frames: tc.frames(r), rate: r, playing: false, at: at)
            lastQF = -Double.infinity
            dirty = true
        }
    }

    /// A TC typed or set on the Mac (no MTC).
    public func set(frames: Int, rate: Rate, playing: Bool, at: Double) {
        state = TCState(frames: frames, rate: rate, playing: playing, at: at)
        lastQF = -Double.infinity
        dirty = true
    }

    /// The rate chosen on the Mac changed: relabel the current state.
    public func rateChanged(at now: Double) {
        guard var s = state else { return }
        let r = rate
        guard r != s.rate else { return }
        let tc = s.timecode(at: now)
        s.rate = r
        s.frames = tc.frames(r)
        s.at = now
        state = s
        dirty = true
    }

    /// Call often (every ~50 ms). Returns the state to broadcast now, if any.
    public func tick(now: Double) -> TCState? {
        guard var s = state else { return nil }
        if s.playing && now - lastQF > stopAfter && lastQF > -Double.infinity {
            // Stopped: hold the TC reached at the last quarter frame.
            s = TCState(frames: s.frames(at: lastQF), rate: s.rate, playing: false, at: lastQF)
            state = s
            dirty = true
        }
        if dirty || (s.playing && now - lastSent >= heartbeat) {
            dirty = false
            lastSent = now
            return s
        }
        return nil
    }

    /// Forces a send on the next tick (a phone just joined).
    public func touch() { dirty = true }
}
