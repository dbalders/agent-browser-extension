# Optional Native Messaging automatic pairing

A companion desktop application can pair automatically with a packaged build of `agent-browser-extension` without asking the user to copy a connection code. Native Messaging is strictly opt-in at build time: when `BROWSER_NATIVE_HOST_NAME` is unset, the extension does not request the `nativeMessaging` permission and operates identically to the default manual build.

## Architecture

Native Messaging is used **only** as a one-shot credential hand-off (`chrome.runtime.sendNativeMessage`). Browser commands continue to run over the existing authenticated localhost WebSocket bridge.

- On a fresh install with `BROWSER_NATIVE_HOST_NAME` configured, the extension defaults to automatic pairing (`mode: "auto"`).
- Clicking **Disconnect** persists `mode: "off"`, cancels pending retries immediately, disconnects the WebSocket, and stops active browser tasks.
- Automatic credentials are kept in memory only and re-requested on reconnect, so port rotation and bridge restarts recover automatically.
- Manual pairing remains available under **Connect manually** for environments where user-level Native Messaging hosts are unavailable (such as Flatpak/Snap browsers) and for store review testing.

## Wire protocol

The extension sends one JSON message per pairing attempt:

```json
{ "version": 1, "type": "pair" }
```

The companion native host validates the calling extension origin (passed by Chrome on the command line), queries the local desktop app over a private local channel, writes one JSON response frame to stdout, and exits:

| Status | Response shape | Extension behavior |
| --- | --- | --- |
| Ready (single-use ticket, recommended) | `{ "version": 1, "type": "pair", "status": "ready", "port": 43187, "ticket": "<random-ticket>", "expiresInMs": 30000 }` | Opens `ws://127.0.0.1:<port>/extension`, sends `{ "type": "hello", "version": 1, "browser": "Chrome", "ticket": "..." }`, and waits for `{ "type": "hello_ack", "version": 1 }` before enabling commands. |
| Ready (token fallback) | `{ "version": 1, "type": "pair", "status": "ready", "port": 43187, "token": "<token>" }` | Connects using the manual token protocol without persisting the token to extension storage. |
| App closed / not running | `{ "version": 1, "type": "pair", "status": "unavailable" }` (or host exit / not found) | Shows "Waiting for the desktop app" and retries with bounded backoff up to the 30-second alarm cadence. |
| Disabled in desktop app | `{ "version": 1, "type": "pair", "status": "disabled" }` | Shows "Browser automation is disabled in the desktop app" and backs off. |
| Another Chrome profile connected | `{ "version": 1, "type": "pair", "status": "busy" }` (or WebSocket close code `4409`) | Shows "Connected in another Chrome profile" and waits for the 30-second alarm rather than retrying every 5 seconds. |

## Security recommendations for companion apps

1. Pin `allowed_origins` in the Native Messaging manifest **and** enforce the same extension origin allowlist on the WebSocket server.
2. Issue short-lived, single-use, origin-bound pairing tickets rather than returning a persistent HTTP bearer token over Native Messaging.
3. Never include `manifest.key` (`BROWSER_MANIFEST_KEY`) in store builds (`BROWSER_PACKAGE_TARGET=store`).
4. Keep website access approvals and the extension's Disconnect switch under the user's control.
