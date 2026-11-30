# Merging the blob shell with the Rust monorepo (`itsflownium/mercury-hermes-rust-rewrite`)

Local clone: `~/Code/mercury-hermes-rust` @ `fda4149` (shallow). Verified 2026‑11‑29.

## What the Rust repo actually is

| Crate | Role |
|---|---|
| `desktop` | the native app — **Iced** (wgpu renderer), 55 of 69 source files import `iced` |
| `gateway` | the server: sessions, RPC, websocket |
| `engine` | agent runtime, embedded herd |
| `library`, `plugins`, `python-host`, `telegram` | aux |

`crates/desktop/src/webview.rs` is **not** the app UI: it is a `wry` child webview laid
*over* one Iced preview pane, for rendering HTML artifacts. Its own docstring says
"The shell stays Iced; only this pane is a webview", and it enforces a guest policy
(only files inside the artifact's folder, external links handed to the OS browser, no
IPC handler, incognito data store).

There is no HTML UI in the repo to paste a web shell into. `public/ds-assets` is 3.8 MB
of bitmap design assets, not a front end.

## So "merge it in" means one of three things

### A. Blob shell is the product shell; the Rust gateway is the backend — **recommended first**
The shell (`~/Code/hermes-blob`) talks to the gateway over HTTP + websocket. Today that
is the Python gateway on `:9120`; pointing it at `crates/gateway` later is a config
change, not a rewrite.
- Cost: days, not months. Ships a usable, beautiful desktop this week.
- Risk: two runtimes (Rust gateway + web shell) to package.
- The blob engine is pure canvas 2D + one SVG filter, so it also runs inside Electron.

### B. Port blobkit to an Iced canvas widget (pure-Rust binary)
One binary, no webview of remote content — the easiest story for a security review.
- The SDF maths already exists in `blobkit.js` and ports directly (`smin`, `sdRoundBox`,
  `sdCapsule`). The goo composite becomes a wgpu pass: a blur + alpha threshold shader,
  which is cheaper than the DOM route.
- Cost: every interaction re-implemented in Iced (drag, springs, hit-test, docking).
  Weeks of work, high quality ceiling.

### C. First-party full-window webview inside the Rust app
Reuse the `wry` machinery that already exists, but as a trusted first-party surface with
its own policy (no guest restrictions, no external navigation). Fastest way to get the
blob desktop *inside* the Rust binary.
- Cost: ~a week, plus a webview security review — the one thing a SOC 2 auditor will ask
  about if the shell renders anything remote.

## What I would do

1. **Now:** finish the blob shell (A) against the gateway — windows, dock, chat, sending.
   A design that is wrong is cheaper to discover here than after a Rust port.
2. **Next:** ship it inside the Rust app via (C) as the first-party shell window.
3. **Only if a pure-Rust binary is a hard requirement:** port the engine to Iced (B).
   `blobkit` is deliberately small and side-effect free so this stays a port, not a rewrite.

## On "SOC 2 compliant app"

SOC 2 is an attestation about an organisation's controls, not a property an app can carry
in its about box. What the app *can* do — and what the Security window above is the first
slice of — is produce and display the evidence: access reviews, change management,
monitoring gaps, with owners and states pulled from real systems. Until those rows come
from a real pipeline they stay labelled placeholder, because a fake green check is worse
than no check.
