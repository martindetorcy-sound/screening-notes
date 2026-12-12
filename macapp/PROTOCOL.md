# Screening session protocol (v1)

One host per session (the Mac app "Screening Host" today, a phone later). Phones on the same wifi
join it. v1 travels over the local network; the same messages can later go through an online relay.

## Joining

- The host serves the phone app over HTTP on port 8765 (`http://<mac-ip>:8765/`, shown as a QR code).
  An https page (GitHub Pages) may not open a plain connection to a local address, so the phone
  must load the page from the host.
- `GET /host.json` → `{"name": "Screening Sofía", "ws": 8766, "version": 1}`.
- WebSocket on the `ws` port; every message is one JSON text frame with a `t` field.
- Bonjour: the HTTP port is announced as `_screening._tcp` (not used by the phone yet).

## Messages

| From | `t` | Fields | Meaning |
| --- | --- | --- | --- |
| host | `welcome` | `name` | Sent on connect. |
| phone | `hello` | `name`, `code`, `app` | Who the phone is (name and 3-letter code of the app). |
| phone | `ping` | `id`, `c` (phone clock, ms) | Clock measurement. |
| host | `pong` | `id`, `c` (echoed), `h` (host clock, ms) | Answer at once. |
| phone | `status` | `rtt`, `off` (ms) | Best round trip and measured offset, for the host's display. |
| host | `state` | `tc` (`HH:MM:SS:FF`), `rate` (key as in `tc.js`), `play` (bool), `h` (host clock, ms), `src` | Player state at host time `h`. |

`rate` keys: `23.976`, `24`, `25`, `29.97`, `29.97df`, `30` (`59.94df` etc. reserved).

## Timing

- The phone keeps the 20 last ping samples and uses the one with the shortest round trip:
  `offset = h − (c + receive_time) / 2` (host minus phone).
- A `state` is sent on every change (play, stop, locate, rate), once a second while playing, and
  to a phone that just said `hello`. The phone runs the TC itself: `tc + (now + offset − h) × fps`
  while playing, `tc` held while stopped. A late message does not shift the TC.
- In the screening, each state that disagrees with the running TC by more than one frame (or
  switches play/stop) becomes a sync point `{t, frames, stop?}` of the session, so notes and
  exports keep working as with a manual sync.

## Mac side: MTC

- Quarter frames (F1): eight pieces over two frames give `hh:mm:ss:ff` and the type
  (24, 25, 29.97 DF, 30); the TC showing when piece 7 arrives is that value + 2 frames.
- Full frame SysEx (F0 7F 7F 01 01 hh mm ss ff F7): locate, the player is stopped there.
- No quarter frame for 0.25 s = stopped, TC held at the last one.
- MTC cannot tell 23.976 from 24 or 29.97 NDF from 30: the rate chosen on the Mac wins when its
  labels match.
