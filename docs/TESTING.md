# Testing

There are three layers. None of them needs npm packages.

## 1. JavaScript unit and integration tests (`node:test`)

Requires Node 20 or newer.

```bash
node --test tests/*.test.mjs        # same as: npm test
```

| File | Covers |
|------|--------|
| `irc.test.mjs` | Line parsing, prefixes, tag escaping/unescaping, serialization safety, ISUPPORT |
| `caps-sasl.test.mjs` | CAP LS (incl. 302 multiline), cap choice, ACK/NAK, SASL PLAIN payload and 400-byte chunking |
| `pacer.test.mjs` | Outbound pacing: the sliding window never exceeds the limit; urgent PONG; re-entrancy |
| `text.test.mjs` | Control stripping, byte splitting, nick/channel sanitizing, `findMentions`, linkify, tokenizing, composer @-completion |
| `format.test.mjs` | Times, day labels, author grouping and day separators |
| `messages.test.mjs` | Message store: ordering, msgid dedupe, echo reconciliation (FIFO), failures, history selectors |
| `history.test.mjs` | Serialized CHATHISTORY requests and binding of the `draft/chathistory` batch |
| `state.test.mjs` | The reducer: JOIN/PART/KICK/QUIT/NICK/MODE/TOPIC, NAMES/WHO, away, invites, LIST, DMs |
| `config-storage.test.mjs` | `/config.json` normalization, `wss:` resolution, insecure refusal, remembered channels |
| `client.test.mjs` | The controller against a fake socket: sign-in, join, send, history and paging, DM, away, reconnect, failure paths |

`tests/helpers/fakes.mjs` has the fake clock and fake WebSocket. The controller
takes the socket factory, timers, clock, randomness, and storage as parameters,
so the tests are deterministic.

## 2. Coverage gate

```bash
node tools/coverage.mjs             # threshold 90
COVERAGE_MIN=95 node tools/coverage.mjs
```

This runs every `tests/*.test.mjs` with `--experimental-test-coverage` and the
`lcov` reporter (written to `coverage/lcov.info`). It computes line coverage
across every `.js` file under `public/js/core/` and prints a per-file table. A
core file that no test loads counts as 0%. The script exits nonzero when the
tests fail or the total is below the threshold.

## 3. Gateway tests (`unittest`)

```bash
python3 -m unittest discover -s tests -p 'test_*.py' -v
```

They start the gateway on ephemeral ports with a fake WebSocket upstream and a
fake API upstream, and cover:

- static serving, MIME types, HEAD, and 404s
- path traversal (`..`, `%2e%2e`, `%2f`, `%5c`, NUL, symlink escape, dotfiles)
- security headers on every response (CSP with `'self'` only and no inline
  script, `nosniff`, `no-referrer`, frame denial), including early errors
- `/config.json`
- the API proxy: prefix stripping, header forwarding, 3 MiB bodies, the body
  limit (413), chunked uploads (411), and a missing or down upstream
- the WebSocket proxy: Origin and `irc` subprotocol forwarded unchanged, bytes
  relayed both ways, upstream refusal, bad `Sec-WebSocket-Accept`, an unoffered
  subprotocol, and the optional origin allowlist
- configuration safety: plain `ws://` upstream needs `--allow-plain-upstream`,
  plain HTTP only on loopback, and `wss://` verifies by default
- TLS, when `openssl` is on `PATH`: the gateway terminates TLS; the `wss://`
  upstream is verified against the CA file; a wrong CA or wrong name is refused

## 4. Browser end-to-end (Playwright)

```bash
pip install playwright && python3 -m playwright install chromium
IRCD_BIN=/path/to/target/release/ircd python3 tools/e2e/shell_e2e.py --shots e2e-shots
```

Local mode builds a throwaway world in a temp dir (removed afterwards unless
`--keep` or `KEEP_TMP=1` is set):

- ircd with three listeners: plaintext IRC (used only to seed history), WSS
  (the real path), and plain WS (for the negative check). It uses a self-signed
  cert from `ircd gen-cert`, `[security] require_tls_for_auth = true`, history,
  `event_log`, raised flood limits, and two accounts (`alice`, `bob`) with
  random passwords.
- the gateway with TLS on that cert, and `[websocket] allowed_origins` set to
  the gateway origins
- two extra gateways: HTTPS in front of the plain WS listener, and plain HTTP
  with `allowInsecure: false`

The flow, using two browser contexts (alice and bob):

1. Show the login screen (screenshots at 1280×800 and 390×844); a wrong
   password shows "Sign-in failed".
2. Seed 70 messages into `#general`; sign in both users; `#general` shows the
   latest history.
3. Exchange messages (no duplicates, nothing left pending, safe links).
4. @mention with the suggestion list (keyboard only); highlighted on both sides,
   strongly for the mentioned user.
5. Create a private channel (lock icon), invite bob, bob accepts from the
   invite banner, and they talk.
6. DM from the member list both ways; a DM to an offline nick shows "is not
   online".
7. Away on and off, seen in bob's member list and DM list.
8. Mobile at 390×844: no horizontal overflow; drawer (screenshot), member
   overlay.
9. Reload: back to login, no password in `localStorage`; sign in again and see
   channel history.
10. Scroll to the top to page older history: the first seed message appears,
    all 70 are in order, and the scroll position is kept.
11. Leave the private channel.
12. Negative checks: ircd refuses SASL through the plain-WS path ("Sign-in
    failed"), and over plain HTTP the client refuses before it opens a
    WebSocket.

The run fails on any uncaught page error or console error. The expected
failure sections are excluded. On failure it saves `FAIL-*.png` and prints the
ircd and gateway log tails.

### Against a deployed preview

```bash
CHAT_E2E_USER_A=... CHAT_E2E_PASS_A=... CHAT_E2E_USER_B=... CHAT_E2E_PASS_B=... \
  python3 tools/e2e/shell_e2e.py --url https://chat-preview.example --shots shots
```

The same flow runs on a unique `#e2e-<random>` channel. Alice creates it and
bob joins through the Browse dialog. Seeding, history paging, and the
plaintext checks are skipped. The test channels are left at the end. Do not
put these credentials in files in the repository.
