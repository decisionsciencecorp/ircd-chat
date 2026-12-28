# ircd-chat

A privately run, Slack-like web chat client for [dsc-ircd](../ircd). It speaks
IRC over a secure WebSocket: no framework, no bundler, no npm dependencies.

```
browser ──https/wss──▶ gateway (Python stdlib) ──wss──▶ dsc-ircd
                          │
                          └──http(s)──▶ optional sidecar (/api/*)
```

## What works (slice 4)

- **Sign in**: account and password, SASL PLAIN, `CAP LS 302`, and requests only
  for the caps the server advertises (`sasl message-tags server-time account-tag
  batch away-notify draft/chathistory echo-message`). The password stays in
  memory only. A reload returns to the login screen. Credentials are refused over
  `ws:` unless `allowInsecure` is set. After an unexpected drop the client
  reconnects with backoff.
- **Shell**: rail (Home, DMs), sidebar (channels, DMs, you), conversation pane
  (name, topic, member count, messages, composer), collapsible member list,
  browse channels (LIST), create channel (with Private = `+i`, shown with a lock),
  invite and accept, edit topic (a 482 reply is shown as a readable error), leave.
  Default channels and channels you joined before are joined on sign-in.
- **Messages**: Enter sends and Shift+Enter adds a newline. Each line is sent as
  its own PRIVMSG with control characters stripped, and long lines are split by
  bytes. URLs are linkified safely. Consecutive messages are grouped, with
  timestamps and day separators. Rendering uses `textContent` only.
- **@mentions**: typing `@` opens a member picker (arrows, Enter/Tab, Escape).
  Mentions are highlighted, more strongly when they mention you.
- **Echo, history, DMs, away**: local echo is reconciled with `echo-message`
  when the server offers it. History comes from `CHATHISTORY LATEST`, and
  scrolling up runs `BEFORE`. Requests are serialized and batched, deduped by
  msgid, and the scroll position is kept. DMs work with "not online" for 401.
  Away status covers your own (305/306) and others (away-notify and WHO
  `G`/`H`).
- **Outbound pacing** at 24 lines / 10 s, below ircd's default flood limit of 30 / 10 s.

Threads, reactions, unread state, search, files, and edits are later slices.
Messages are stored as `{id, msgid, author, account, text, time, tags, pending}`
objects so those features can attach to them.

## Layout

| Path | What |
|------|------|
| `public/` | Everything the browser loads. `index.html`, `css/`, `js/` |
| `public/js/core/` | Pure modules: IRC parsing, caps, SASL, pacing, state reducer, history, messages, text. No DOM. |
| `public/js/ui/` | Thin DOM rendering and event wiring |
| `gateway/gateway.py` | Static files, `/config.json`, `/irc` WebSocket proxy, `/api/` proxy |
| `tests/*.test.mjs` | `node:test` unit and integration tests |
| `tests/test_gateway.py` | Gateway tests (`unittest`) |
| `tools/coverage.mjs` | Runs the JS tests with coverage and fails below 90% on `public/js/core/` |
| `tools/e2e/shell_e2e.py` | Playwright end-to-end run against a real ircd |

## Quick start (lab)

```bash
# 1. ircd with a WSS listener (see ../ircd/docs/LAB.md); note its cert.
# 2. The gateway, on loopback, in front of it:
python3 gateway/gateway.py \
  --listen 127.0.0.1:8443 --tls-cert certs/cert.pem --tls-key certs/key.pem \
  --irc-upstream wss://127.0.0.1:7668/ --irc-ca certs/cert.pem --irc-tls-name localhost \
  --workspace "Org chat" --default-channel '#general'
# 3. Open https://127.0.0.1:8443/ and sign in with an ircd [[accounts]] entry.
```

Set ircd `[websocket] allowed_origins` to the exact page origin
(`https://127.0.0.1:8443` above).

## Runtime config

The gateway serves `/config.json`:

```json
{"workspace": "Org chat", "ircUrl": "/irc", "apiUrl": "/api",
 "defaultChannels": ["#general"], "allowInsecure": false}
```

`ircUrl` is resolved against the page origin (`wss:` on https pages). With
`allowInsecure: false` (the default) the client will not send SASL credentials
over `ws:`.

## Tests

See [docs/TESTING.md](docs/TESTING.md). In short:

```bash
npm test                 # or: node --test tests/*.test.mjs
node tools/coverage.mjs  # tests + line coverage gate (90%) on public/js/core/
python3 -m unittest discover -s tests -p 'test_*.py' -v
IRCD_BIN=/path/to/ircd python3 tools/e2e/shell_e2e.py --shots e2e-shots
```

## Deploying

See [docs/DEPLOY.md](docs/DEPLOY.md): run the gateway on loopback behind nginx with TLS,
with ircd's WSS listener as the upstream.

## License

See `LICENSE`, `LICENSE-AGPL-3.0`, and `LICENSE-CC-BY-SA-4.0`.
