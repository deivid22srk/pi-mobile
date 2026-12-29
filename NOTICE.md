# Notices and attribution

Pi Mobile is an independent, unofficial project. It is not affiliated with or
endorsed by the OpenCode team, Anomaly Innovations, the Pi project, or
Earendil Works.

- The Android app in `android/` is derived from
  [anomalyco/opencode-mobile](https://github.com/anomalyco/opencode-mobile)
  (the official OpenCode mobile app, package `ai.opencode.mobilecode`),
  Copyright (c) 2026 Anomaly, licensed under the MIT License. See
  [LICENSE](LICENSE). The interface is kept; the app was renamed to Pi Mobile
  with a new application ID (`dev.deivid.pimobile`) and its pairing copy now
  points at the Pi bridge.
- The bridge in `bridge/` is original code written for this project. It
  drives [Pi](https://pi.dev) (`@earendil-works/pi-coding-agent`) through its
  documented RPC mode. Pi itself is not bundled; you install it separately.
- The subagent extension bundled with the bridge
  (`bridge/extensions/subagent/`) is adapted from the official Pi example
  extension of the same name, Copyright (c) Earendil Works, MIT License. The
  attribution is kept in the extension sources.
- Bundled fonts and other third-party assets keep their own licenses, shipped
  in the app under `android/core/src/main/assets/licenses/`.
