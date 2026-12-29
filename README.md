# Pi Mobile

Use [Pi](https://pi.dev) from your Android phone, with the interface of the
official OpenCode mobile app: sessions, streaming responses, tool activity,
permissions, models — and **subagents you can open and read**, in the
background-work panel.

Pi itself has no server: it runs on your computer or server and speaks RPC
over stdin/stdout. Pi Mobile is two pieces:

| Piece | What | Stack |
| --- | --- | --- |
| [`android/`](android/) | The Android app (Pi Mobile, `dev.deivid.pimobile`) | Kotlin, Jetpack Compose |
| [`bridge/`](bridge/) | `pi-mobile-bridge`: runs where Pi runs, drives `pi --mode rpc`, serves the app | Node ≥ 22.19, zero dependencies |

```
phone (Pi Mobile)  ⇄  pi-mobile-bridge (your machine)  ⇄  pi --mode rpc
```

## Quick start

1. Install Pi on your computer and log in to a provider there:
   `npm install -g @earendil-works/pi-coding-agent`, then `pi` and `/login`.
   (Or skip `/login`: after pairing, add a custom provider with base URL,
   API key, and model IDs in the app under Settings › Connections. You can
   add several API keys for the same provider: the bridge keeps them
   (0600, never shown again) and fails over automatically — if a key hits a
   rate limit or fails before answering, the next key takes over mid-turn
   without stopping. Pi
   packages — subagents, web access, and more from pi.dev/packages — install
   from Settings › Packages, with an explicit confirmation, since a package
   runs third-party code on the bridge host.)
2. Start the bridge on the same machine:

   ```sh
   cd bridge
   node bin/pi-mobile-bridge.mjs
   ```

   It prints pairing URLs and a one-time pairing code. Keep it reachable from
   your phone over your LAN or Tailscale — do not expose it to the public
   internet: whoever pairs with the bridge can run code on that machine
   through Pi's tools.
3. Install the APK for your phone from the
   [v0.0.1 release](../../releases/tag/v0.0.1) (see
   [Download and updates](#download-and-updates)), open Pi Mobile, and pair
   by pasting the link the bridge printed (or enter the address manually;
   the username is `pi`).

Need a fresh pairing code later? Run `pi-mobile-bridge --pair`.

### The `pi-mobile` command

Install a global `pi-mobile` command once (no sudo; creates a small wrapper
in `~/.local/bin` pointing at this clone, so `git pull` updates it):

```sh
cd bridge
node bin/pi-mobile-bridge.mjs --install
```

Then, from any folder: `pi-mobile` starts the bridge, `pi-mobile --pair`
prints a fresh pairing code. If `~/.local/bin` is not on your `PATH`, the
installer prints the line to add to your shell profile. In a terminal, the
running bridge shows a key menu: `[c]` copy pairing link, `[n]` new code,
`[u]` check for bridge updates (and pull), `[i]` install the command,
`[q]` quit.

## Download and updates

The app version is fixed at **0.0.1**; builds differ by commit. Every push
to `main` publishes four APKs on the
[v0.0.1 release](../../releases/tag/v0.0.1) (also as Actions artifacts):

| File | For |
| --- | --- |
| `pi-mobile-0.0.1-release-arm64-v8a-<sha>.apk` | Most modern phones (64-bit ARM), fixed release signature |
| `pi-mobile-0.0.1-release-armeabi-v7a-<sha>.apk` | Older 32-bit ARM phones |
| `pi-mobile-0.0.1-debug-arm64-v8a-<sha>.apk` | Debug build, 64-bit ARM |
| `pi-mobile-0.0.1-debug-armeabi-v7a-<sha>.apk` | Debug build, 32-bit ARM |

Not sure of the architecture? Almost every phone from the last decade is
arm64-v8a. **Debug and release are different apps** (debug installs as
`dev.deivid.pimobile.debug`): a release APK does not install over a debug
one, and vice versa — uninstall first if you switch. Within the same
variant, each new build installs over the previous one.

The app checks the v0.0.1 release on launch; when a newer commit exists it
shows an update dialog, downloads the APK matching its variant and the
phone's architecture, and opens the system installer.

## Termux (Android, everything on the same phone)

Pi and the bridge can run on the phone itself, in Termux; pair the app with
`127.0.0.1:49374`. First install:

Install Pi first with `curl -fsSL https://pi.dev/install.sh | sh`, then:

```sh
cd ~
pkg install -y git
git clone https://github.com/deivid22srk/pi-mobile.git
cd pi-mobile/bridge
export PATH="$HOME/.local/bin:$PATH"
pi --version
termux-wake-lock
node bin/pi-mobile-bridge.mjs
```

(No Pi yet and prefer npm? `pkg install -y nodejs` and
`npm install -g --ignore-scripts @earendil-works/pi-coding-agent` also work.)

Or install the global command once (`node bin/pi-mobile-bridge.mjs --install`
inside `bridge/`) and next times just run:

```sh
termux-wake-lock && pi-mobile
```

## Subagents

The bridge bundles a subagent extension (adapted from Pi's official example)
with `scout`, `planner`, `worker`, and `reviewer` agents, so delegation works
out of the box. Every subagent run appears in the app as a child session of
the session that spawned it: watch it live in the background-work panel, open
it, and read its full transcript. Your own agents in `~/.pi/agent/agents` and
project agents in `.pi/agents` take precedence over the bundled ones.

## Development

- Bridge tests (no Android build needed): `cd bridge && npm test`
- Android check (translations, assemble, lint, unit tests):
  `cd android && scripts/check.sh` — needs JDK 17 and the Android SDK with
  platform 37. CI runs both on every push to `main`, uploads the four
  debug/release × ABI APKs as artifacts, and publishes them on the v0.0.1
  release; see [`.github/workflows/android.yml`](.github/workflows/android.yml).

## Origin and license

The Android app is derived from
[anomalyco/opencode-mobile](https://github.com/anomalyco/opencode-mobile)
(MIT), renamed and repointed at the Pi bridge; the interface is kept. The
bridge is original code. Pi Mobile is unofficial and not affiliated with
OpenCode, Anomaly Innovations, Pi, or Earendil Works. See
[NOTICE.md](NOTICE.md) and [LICENSE](LICENSE).
