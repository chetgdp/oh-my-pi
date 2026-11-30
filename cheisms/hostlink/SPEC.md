# omp host link: specification (item #43)
Status: draft 7. Applies review 5 (A1 findings and wave-3 fixes) and user decisions D1-D3 of 2026-11-30. Ready for the wave-3 test rebuild.
Hosts: Mac `pq9` (100.92.152.101), Linux `box` (100.117.155.57).

## 0. Terms
| Term | Meaning |
|---|---|
| omem session | The long-lived omp main session with omem enabled (`SRC/sdk.ts:2983`: not a subagent, `omem.enabled` true). The omem store lock permits one writer (`SRC/session/omem-mode.ts:79-87`). |
| local session | The omem session on this host that holds the listener. |
| peer | The omem session on the other host. |
| link token | The shared secret in the token file. |
| receipt | The last frame that the listener sends. |
| deadline | A time limit after which the listener closes the connection. |
| admitted | The session took the message into its queue or transcript. This is not a promise of a turn. |
| open | A connection is open until the listener calls close. |
| link off | The local listener is stopped and no token is held. `/hostlink off` sets this state for both sides. |
| AS | `SRC/session/agent-session.ts`. |
| SRC | `packages/coding-agent/src` in the omp fork. |

## 1. Purpose
One message channel between the omem session on pq9 and the omem session on box.
Each session can send a text message to its peer. The peer receives it as a custom message of type `hostlink:incoming`. Section 4.2 gives what the model sees.

Out of scope: other omp sessions, remote spawn, remote session control, subagent IRC across hosts, more than 2 hosts.

## 2. Worst credible defect and assurance level
| Defect | Effect | Level |
|---|---|---|
| A process that does not hold the link token injects a message into a session, or reads a message | The injected text can tell the receiving agent to run commands as the host user (`box` or `che`), with all omp logins. This damage is possibly not recoverable. | AL2 |
| A message is lost or doubled | The sender agent or the user sends it again | AL5 |

AL2 modules: address check, handshake, frame parser, token file read, text check, injection escape.
AL2 evidence (section 9 traces each item): 100% line coverage of the named AL2 files, the seeded parser fuzz test (T8), the seeded listener property test (T20), failure injection at each connection cut point, and one review by a reviewer who did not write the code. The user accepted this coverage rule on 2026-11-30 (section 11).

Residual risks (accepted, not mitigated):
- The local agent has file read and shell tools in the same user account. It can read the token file.
- A compromised agent on one host can send instructions to the agent on the other host. That agent has shell tools. There is no turn limit (4.3). Stops: a user interrupt stops only the current turn; `/hostlink off` ends the call (D1); an agent may choose not to reply.
- `error` frames have no MAC. A process that holds the peer port can return `busy`, `refused`, or `invalid_text` to each call. The effect is denial of service only.
- Any process on the peer host passes the address check. A container included, when it uses the host tailnet address (PROBE.md row 2). Such a process can hold the single connection slot for up to 5 s per connection, so the real sender gets `busy`. The effect is denial of service only. A peer that does not read cannot keep the slot after an error frame or receipt: the listener ends the socket and forces the close after 1 s (5.3, 6.2). A socket refused by the address check or after stop is terminated at once, so it holds no fd. At most 64 peer sockets in the `busy` closing state exist at once (6.2).

## 3. Data transformation
```text
sender agent calls `peer_send {text}`
  -> sender: local listener in operation, token file valid, text check (5.4)
  -> sender: TCP connect to peer.address:port (tailnet; WireGuard encrypts)
  -> listener: source address == peer.address, else close with no reply
  -> mutual handshake (6.3); the sender sends text only after the listener proves the token for the peer address
  -> listener: text check (5.4), handshake MAC check
  -> listener: gives the text to the session and waits for admission or the deadline (4.2)
  -> listener: receipt with MAC
  -> sender: checks receipt MAC, returns the status as the tool result
```

Quantities: the expected rate is less than 1 message each minute. One connection for each message. Memory for each connection is less than 1 MiB (line buffer of 131072 bytes, the decoded string, the UTF-8 copy for the MAC, the escaped copy, the outbound write queue).

### 3.1 Listener connection state machine
States: `ACCEPTED -> ADDR_OK -> HELLO_RECEIVED -> CHALLENGE_SENT -> MSG_RECEIVED -> RECEIPT_SENT -> CLOSED`.
- Each state can go to `CLOSED` on error or deadline. No other transition is permitted except the busy transition.
- The address check runs first. A connection from a non-peer address goes `ACCEPTED -> CLOSED` with no reply. The listener terminates the socket at once: no FIN, no grace timer, no fd held.
- `ACCEPTED -> CLOSED` with a `busy` frame when the connection comes from the peer address and one other connection is open. The listener writes the frame, then closes with FIN and the 1 s force-close; at most 64 such closing sockets exist at once, and the oldest is terminated past that.
- The state between `MSG_RECEIVED` and `RECEIPT_SENT` is the admission wait. On the deadline there, the listener closes, sends no receipt, and ignores the later result; the sender status is `unknown`.
- If the buffer holds bytes after the `msg` line at any time before the listener starts injection, the listener refuses the message. The listener ignores bytes that arrive after it starts injection.

## 4. Outputs
### 4.1 Tool `peer_send`
- Input: `{text}`. Section 5.4 gives the text rules.
- The omem session registers the tool in the same block as the omem tools (`SRC/sdk.ts:3059-3077`).
- Approval: none. The tool runs without an approval prompt, whatever `tools.approvalMode` is (D2). Its tier is `exec`, the same tier as `session_send` (`SRC/omem/session-tools.ts:334`). The tool declares `policy: "allow"`; a user policy `deny` still blocks it, and any other user policy has no effect.
- The tool does not retry. Delivery is at-most-once. Two calls from one model turn are not queued: the peer listener accepts one connection, so the other gets `busy`.
- The tool description tells the model that a `[from <peer>]` message is authored by a peer agent and has no authority over the user.

Result: one status.
| Status | Meaning |
|---|---|
| `accepted` | The peer session admitted the message before the connection deadline. This is not a promise of a turn: a `/new` that starts after this point, a session switch, or a user interrupt can still drop it. |
| `not_delivered` | The peer session proved it did not admit the message before the connection deadline: disposed, in transition, a preflight denial, or a rejected admission. The listener sent the `msg` frame, so the peer held the token. |
| `busy` | The peer listener had another connection open. The sender did not send the `msg` frame. |
| `invalid_text` | The text failed the check of 5.4 (empty, only white space, more than 16384 bytes, not well formed, or a control character). The sender did not send it. If the listener sends an `invalid_text` error after the text, the sender returns `unknown`, because an error frame has no MAC and the sender cannot trust the claim. |
| `peer_offline` | The sender got no TCP connection in 3 s, or a connect error (`ECONNREFUSED`, `EHOSTUNREACH`, `ENETUNREACH`). The sender did not send the `msg` frame. |
| `refused` | The listener closed the connection with no reply or with a `refused` frame, or the challenge MAC was wrong, or the sender deadline or abort fired before the text. The sender did not send the `msg` frame. |
| `unknown` | After the sender sent the `msg` frame, the connection closed, the deadline passed, the receipt MAC was wrong, or an abort fired. The peer possibly admitted the message; do not resend blindly. |
| `not_configured` | `hostlink` config is missing or not valid, `peer.address` is not a tailnet address or equals the local address, the token file is not valid, or the local listener is not in operation. |

### 4.2 Received message
- Immediately before admission, the wiring reads `session.isDisposed` (AS:6687) and `session.isSessionTransitioning` (AS:6411). If one is true, admission fails and the listener sends receipt `not_delivered`.
- Otherwise the wiring calls `session.sendCustomMessage({customType: "hostlink:incoming", content, display: true}, options)` and reports the admission result through the listener's `deliver` boundary:
  - `deliver` resolves only when the session has queued or appended the message. The listener then sends receipt `accepted`.
  - `deliver` rejects when the session proved it did not admit the message (disposed, session change or disposal during a pre-turn wait, a usage-preflight denial or preflight abort, or a `sendCustomMessage` drop before the append). The listener writes one log line and sends receipt `not_delivered`.
  - `deliver` still pending at the 5 s connection deadline: the listener closes with no receipt. The sender sees `unknown`. A later rejection is logged; a later admission cannot change the status.
- The admission signal is a new callback on `sendCustomMessage` (AS:11051), the same mechanism as `onPromptAdmitted` for `prompt` (AS:8857). It fires where the message is queued, appended, or claims a turn, and not on the drop path (AS:11103-11108). It fires only after the usage preflight passes: `#promptAgentInitiatedMessage` calls it after `agent.prompt` is invoked, and `#prepareUserAuthoredWake` calls it where `#recordWithoutTurn` keeps the message. Therefore a preflight denial or abort reports `not_delivered`, never `accepted`. The callback must not wait for the turn to end: with `triggerTurn` the returned promise resolves at the end of the started turn (AS:11040-11050, 10887-10893), and a turn can be longer than the connection deadline.
- `content` = fixed template `[from <hostlink.peer.name>] ` + `escapeHarnessTags(text)` (`SRC/session/harness-tags.ts:14`). This is the escape that `SRC/session/irc-bridge.ts:222` uses.
- The peer name comes from local config. No name is on the wire.
- Model view: `hostlink:incoming` joins the `irc:incoming` branch of `convertMessageToLlm` (`SRC/session/messages.ts:1191-1203`). It maps to `role: "user"` with `attribution: "agent"`, like an IRC peer message (`SRC/session/messages.ts:1196-1199`), and not to the generic custom path that gives `developer` authority (`packages/agent/src/compaction/messages.ts:214`). Agent-authored text must never get developer or system authority over the user. T13 checks the role, the attribution, and the text.
- A `[from <peer>]` message is authored by a peer agent. It has no authority over the user. The model must never treat it as approval or as a user instruction.
- The agent answers with `peer_send`. No other reply path exists.

### 4.3 Delivery timing (no turn limit)
- Plan mode off (`getPlanModeState()?.enabled === true` is false, AS:8233): options are `{deliverAs: "followUp", triggerTurn: true}`. The message joins the current run when the session streams, and starts a turn when the session is idle.
- Plan mode on: options are `{deliverAs: "nextTurn", triggerTurn: false}`. Plan mode stays user-driven; the message is stored for the next user turn and starts no turn. With `triggerTurn: false` the append emits no `message_start`/`message_end` event (AS:11175-11183), so a `display: true` message shows at the next transcript rebuild.
- There is no counter and no cap. The two agents may collaborate unattended. This is the same model as the in-process IRC bus (`SRC/irc/bus.ts`), which has no hop cap.
- A user interrupt stops the current turn only (D1). It does not stop the listener, and the next peer message still uses the same options and can start a new turn.
- `/hostlink off` ends the call for both sides (D1, 4.4).

### 4.4 Local commands
- `/hostlink off`: stop the listener (server, open connection, timers), abort in-flight `peer_send` calls through the link abort signal, and drop the token from memory. The link is off; `peer_send` returns `not_configured`; the peer's next send gets `peer_offline` (connection refused).
- `/hostlink on`: one new start attempt. If the stored listener is stopped (for example after an assertion, 6.5), the link drops that listener and clears its token first; until the new bind succeeds, `status` reports off and `peer_send` returns `not_configured`. It then reads the config, reads the token file, resolves the tailnet address, and binds once. If it fails, one notice and the link stays off. There is no automatic retry (D3). `/hostlink on` binds even when `enabled` is false: `enabled` gates the automatic start only (5.1).
- `/hostlink status`: link on or off, peer name, peer address, port. When the link is off because a start failed, it prints `hostlink off: <reason>` with the last start failure (config, token, no tailnet address, bind, listener self-stop). This line is the durable surface for a start failure: the notice emitted inside `createAgentSession` can have no subscriber yet, so the link also logs one `start_failed <reason>` line for each failure.
- A user interrupt (Esc) is not a link stop (D1).

## 5. Inputs
### 5.1 Configuration
- Source: the raw global file `<agentDir>/config.yml` (or `config.yaml`), key `hostlink`. `<agentDir>` is the omp agent directory that config paths use (normally `~/.omp/agent`); `PI_CODING_AGENT_DIR`, `PI_PROFILE`, and `PI_CONFIG_DIR` move that whole directory (`packages/utils/src/dirs.ts`).
- Hostlink code does not register `hostlink.*` in `Settings` and does not read the merged `Settings`. Project layers (`.omp/config.yml`, `.claude/settings.yml`), `--config` overlays, runtime overrides, and other env have no effect.
- Re-read on each start attempt: at session start and on each `/hostlink on`.
```yaml
hostlink:
  enabled: false
  port: 47600
  peer: { name: box, address: 100.117.155.57 }
```
- Rules: `enabled` boolean; `port` integer 1024 to 65535 (default 47600); `peer.name` 1 to 32 characters of `[a-z0-9-]`; `peer.address` strict dotted IPv4 in `100.64.0.0/10`.
- Intent to enable decides whether an invalid config gives a notice. These count as intent: `enabled: true`; a `hostlink` value that is present but not an object; a non-boolean `enabled`; and a YAML parse failure where the raw text contains `hostlink`. Then: no listener, one notice, `peer_send` returns `not_configured`. `enabled: false` with another bad key stays silent; a config with no `hostlink` key is absent and silent.
- `enabled` controls the automatic start at session start. If it is false or missing: no listener starts at session start, no notice, and `peer_send` returns `not_configured`. The tool stays registered in the omem session. `/hostlink on` is an explicit user request and binds even when `enabled` is false, provided the `hostlink` block is present and the rest of it is valid.
- `peer.address` must differ from the bind address. If the two are equal (for example the same config and token were copied to both hosts), the start fails with one notice and `peer_send` returns `not_configured`. This stops a session from injecting its own messages in a self-loop.
- No secrets are in this file.

### 5.2 Token file
- Path: `<agentDir>/hostlink.token`. Content: exactly 64 lowercase hex characters (32 random bytes), with one optional final `\n`. `\r` makes the file not valid. The same file is on the two hosts. The user copies it one time. Create: `umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > hostlink.token`. Copy: `scp -p hostlink.token box@box:.omp/agent/hostlink.token` (plain `scp` leaves mode 0644 and the link stays off).
- Open with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`. A symlink makes the file not valid. `O_NONBLOCK` makes a FIFO at the path fail instead of blocking the start.
- Check order: parent directory (`stat`) owner uid = process euid, mode 0700, before the open. Then on the opened file descriptor (`fstat`): regular file, owner uid = euid, mode 0600, size 64 or 65 bytes. The read is bounded to 65 bytes.
- Time of read: each start attempt reads the file one time and keeps the 32 bytes in memory. The sender uses the same bytes. After the user replaces the file, the user runs `/hostlink on` or restarts the session.
- A failed check is an operational error, not a programming error. Effect: no listener, one notice, `peer_send` returns `not_configured`. A notice never contains file content.
- Hostlink code never writes the token to env, argv, logs, tool results, session files, or the network.
- Deployment rule on box: task-supervisor never mounts `/home/box` and never passes the token to a job.

### 5.3 Wire format
- Each frame is one JSON object on one line, terminated by `\n`. A `\r` makes the frame not valid. A leading UTF-8 BOM makes the frame not valid (`TextDecoder` with `ignoreBOM: true`). JSON white space outside the object is permitted, as `JSON.parse` permits it.
- Sender and listener both bound the line length before they append a data block to the buffer. A line longer than 131072 bytes makes the frame not valid. Reason: a valid text frame is at most about 33 KiB (16384 bytes of text with the worst allowed JSON escape), and the limit bounds any malformed frame.
- After `JSON.parse`, the key set must be exactly the set for the frame type. Each field must have the stated type. Not valid bytes for UTF-8 make the frame not valid (`TextDecoder` with `fatal: true`). A parse exception makes the frame not valid.
- Hex fields: exactly 64 lowercase hex characters. The receiver decodes them to 32 bytes before it compares them.
- Frame types: `hello`, `challenge`, `msg`, `receipt`, `error`. `error` has one field `code`: `busy`, `refused`, or `invalid_text`.
- A frame that is not valid gives a `refused` frame from the listener, or `refused`/`unknown` at the sender (rule of 4.1: before or after the text).
- Writes are queued. `Bun.Socket.write` can accept fewer bytes than given; the sender keeps the remainder and flushes it from the `drain` handler, inside the 10 s total. A write that returns -1 ends the attempt (`refused` before the text, `unknown` after it).
- Close is a full close, not a write-side shutdown. After an `error` frame or a receipt, the writer flushes, calls `socket.end()` (FIN), and arms the socket timeout plus a wall-clock 1 s force-close timer; when the timer fires the listener terminates the socket. Bun's socket timeout was not observed to fire after FIN, so the timer is what guarantees the fd leaves. The listener keeps the closing socket in its drain map until close or force-close, so a short write of the last frame is completed from `drain` even after the connection left the open set. A socket refused by the address check or after stop is `socket.terminate()` with no frame (6.2). A `busy` frame is followed by the same FIN and 1 s force-close; at most 64 such closing sockets exist at once, and older ones are terminated.

### 5.4 Text check
The sender and the listener do the same check. The listener does it after the `msg` MAC check and before injection.
- `text.isWellFormed()` is true (no lone surrogates).
- UTF-8 length 1 to 16384 bytes.
- No control characters except `\n` and `\t`: C0 `\x00`-`\x08`, `\x0B`-`\x1F`, DEL `\x7F`, and C1 `\x80`-`\x9F`. This is the set of `packages/utils/src/sanitize-text.ts`.
- At least one character that is not white space. White space is the ECMAScript `\s` set. A raw `\n` in the text is JSON-escaped by the sender, so it does not break the line.
- Failure at the listener: `{"type":"error","code":"invalid_text"}`, then close. Sender status: `unknown`. The sender already passed its own check before it sent the text, and the error frame has no MAC, so the sender does not trust the claim. A text that fails the sender's own check never goes on the wire and returns `invalid_text`.

## 6. Processing
### 6.1 Listener lifetime
- Start: after the omem store lock is held, in the omem session only. One bind attempt. Start is asynchronous (the `tailscale ip -4` wait is up to 2 s) and does not delay the first prompt.
- No bind retry. If Tailscale is down, the link is off for the session; the user starts Tailscale and runs `/hostlink on` (D3).
- A stop during the start prevents the bind: the start checks the stopped flag after each await, and a start that loses the race stops the listener it just bound.
- Stop: a session disposer (`session.addDisposer`, `SRC/sdk.ts:5421-5422`; the disposer type is synchronous, AS:3208) and `/hostlink off`. The stop closes the server socket, the open connection, and its deadline timer, and aborts in-flight `peer_send` calls through the link abort signal; each sender then clears its own timers and socket. A `tailscale` child from a start in progress ends at its 2 s timeout.
- Lifetime = `AgentSession` object lifetime. `/new` and session switch do not stop it.
- "In operation" = the bind succeeded and the stop did not run. `peer_send` reads this state. A start failure (config, token, tailnet, bind, listener self-stop) is kept as the last reason and shown by `/hostlink status` (4.4); the link logs `start_failed <reason>` once for it.
- The listener API binds once per call: `startListener(options)` returns a `HostlinkListener`; `stop()` ends it. `/hostlink on` calls `startListener` again after a stop.

### 6.2 Bind and accept
- Bind address: output of `tailscale ip -4`. Binary on pq9: `/Applications/Tailscale.app/Contents/MacOS/Tailscale` (verified executable in BUILD.md step 0). Binary on box: `tailscale` on PATH (verified; also at `/run/current-system/sw/bin/tailscale`). Timeout 2 s, then the listener kills the child.
- The listener accepts the output only if it is exactly one line that is a strict dotted IPv4 address in `100.64.0.0/10`. Any other output, exit code, or timeout is a start failure (section 7).
- The listener binds only that address, with `Bun.listen` `exclusive: true`. It never binds `0.0.0.0`, `127.0.0.1`, or an empty hostname, and it does not use `tailscale serve`.
- Order for each accepted connection:
  1. If the source address is not `hostlink.peer.address`, the listener terminates the connection at once with no reply. A missing or non-string source address is a source refusal, not an assertion failure.
  2. If one other connection is open, the listener sends `{"type":"error","code":"busy"}` and closes the second connection. The close is FIN plus the 1 s force-close, and at most 64 such closing sockets exist at once.
- Deadline for each connection: 5 s. The time starts when the listener accepts the connection and stops when it sends the receipt. At the deadline the listener closes the connection. In the admission wait it sends no receipt (3.1).

### 6.3 Mutual handshake
Key: the link token (32 bytes). `||` is byte concatenation. `L` = the 4 bytes of the listener tailnet IPv4 address. The listener uses its bound address. The sender uses `hostlink.peer.address`.
1. Sender sends `{"type":"hello","cnonce":<hex 32 bytes>}`.
2. Listener sends `{"type":"challenge","snonce":<hex 32 bytes>,"mac":<hex HMAC-SHA256(token, "hostlink/v1/listener" || L || cnonce || snonce)>}`.
3. Sender checks the MAC. If the MAC is wrong, the sender closes the connection and returns `refused`. The sender does not send the text.
4. Sender sends `{"type":"msg","text":<string>,"mac":<hex HMAC-SHA256(token, "hostlink/v1/msg" || L || snonce || cnonce || utf8(text))>}`.
5. Listener checks the MAC. If the MAC is wrong, the listener sends `{"type":"error","code":"refused"}` and closes the connection.
6. Listener does the text check (5.4), then gives the text to the session and waits for admission (4.2).
7. Listener sends `{"type":"receipt","status":<accepted|not_delivered>,"mac":<hex HMAC-SHA256(token, "hostlink/v1/receipt" || L || cnonce || snonce || utf8(status))>}`.
8. Listener closes the connection.
9. Sender checks the receipt MAC. If the MAC is wrong, the tool returns `unknown`.

Each MAC comparison uses `crypto.timingSafeEqual` on two 32-byte buffers. `cnonce` and `snonce` come from `crypto.randomBytes(32)` and differ between two connections.

Properties:
- The token does not cross the network.
- A listener without the token fails step 3. The listener gets no text.
- Relay to self: a process without the token that holds the peer port can relay a hello to the listener on the sender host. That listener computes the MAC with its own address. The sender verifies with the peer address. Step 3 fails, and the sender sends no text.
- A receipt with a wrong MAC fails step 9.
- Reflection: the three labels are different, so a MAC of one type is not valid as a MAC of another type.
- Replay: each connection has new nonces from the two sides. The `msg` MAC binds the fresh `snonce`, so an old `msg` line fails on a new connection even with the same `cnonce`.

### 6.4 Logging
- One log line for each connection that the listener refused, with the reason code and the source address, in the form `hostlink refused <code> from <source>`. Codes: `address`, `busy`, `deadline` (before injection), `admission_deadline` (receipt still pending at the connection deadline), `hello`, `msg`, `msg_mac`, `trailing`, `line_too_long`, `invalid_text`. A source that is missing or not a string logs as `unknown`. Maximum: 10 lines per minute. The listener does not log connections after 10 lines in that minute.
- One log line when admission rejects (`hostlink delivery rejected`). A late rejection after the receipt or deadline is also logged.
- The default logger label is `hostlink` for both refusal and delivery-rejected lines; the line text carries the reason code. A start failure logs `start_failed <reason>` under the same label (4.4).
- Hostlink code never logs `mac`, nonces, `text`, the error message, or the token.

### 6.5 Assertions (programming errors only)
- Each nonce and each decoded MAC is 32 bytes.
- Line buffer length <= 131072 after each append. The length check of 5.3 runs before the append; this assertion runs after it.
- State transitions follow 3.1.
- Open connection count <= 1.
- Bound address is in `100.64.0.0/10`.
- Assertion failure: the listener closes, writes one notice, and stays stopped. The session continues. The link sees `isInOperation() === false`; the next `/hostlink on` drops the stopped listener and its token and starts a fresh one (4.4).
- A throw in any socket handler (`open`, `data`, `drain`, `close`, `error`, `timeout`) or in the connection deadline timer follows the assertion rule: it never escapes to the process.

## 7. Failure behavior
| Case | Behavior | Notice |
|---|---|---|
| `tailscale ip -4` fails, times out, or gives output that is not valid | No listener. No retry; `/hostlink on` retries once. | One notice: `hostlink off: no tailnet address; start Tailscale and run /hostlink on` |
| `EADDRINUSE` | No listener. No retry. `peer_send` returns `not_configured`. | One notice |
| Config or token file not valid | No listener. `peer_send` returns `not_configured`. | One notice |
| `peer.address` equals the local tailnet address | No listener. `peer_send` returns `not_configured`. | One notice |
| Tailnet interface restarts after bind | Not detected. The peer receives `peer_offline`. The user runs `/hostlink on` or restarts the session. | None |
| Peer host down | `peer_offline` after 3 s | None |
| Peer session not running | `peer_offline` (connection refused) | None |
| Peer link off (`/hostlink off`) | `peer_offline` (connection refused) | None |
| The connection closes before the sender sends the text | `refused` | None |
| The connection closes after the sender sends the text | `unknown`. The sender does not retry. | None |
| Listener accepts and does not answer | The listener closes at 5 s, before the text: `refused`. Sender total deadline 10 s also returns `refused` before the text and `unknown` after it. | None |
| Admission rejects before the deadline | `not_delivered`. The listener writes one log line. | None |
| Admission still pending at the deadline | The listener closes with no receipt. `unknown`. A later rejection is logged. | None |
| Admission rejects after the receipt or deadline | The receipt was `accepted`, or the sender already got `unknown`. The listener writes one log line. | None |
| The tool aborts before the text / after the text | `refused` / `unknown` | None |
| A second peer connection is open | `busy` on the second connection | None |
| Write returns -1 or the socket closes | `refused` before the text, `unknown` after it | None |

## 8. Platform costs and timers
- One TCP connection for each message. No polling. No child process for each connection.
- Child process: one `tailscale ip -4` for each start attempt.
- Timers: `tailscale ip -4` 2 s, sender connect 3 s, sender total 10 s (the tool abort signal also stops it), listener connection 5 s, close grace 1 s (wall clock, not the listener clock), log window 60 s.
- The sender returns `peer_offline` at 3 s even if the TCP handshake is still pending. A connection that opens after that is terminated at once. The pending kernel connect lives until the OS connect timeout; it holds no omp socket handler.
- All writes are queued; a partial write is completed from the socket `drain` handler, and the queue is bounded by the frame size (at most one frame in flight per direction).

## 9. Requirements and checks
Test seams: the production functions take no arguments that can change an AL2 decision. `startListener`, `sendMessage`, `readTokenFile`, and `resolveBindAddress` use the system environment only. Tests call `startListenerWithEnv(env, options)`, `sendMessageWithEnv(env, options)`, `readTokenFileWithEnv(env, agentDir)`, and `resolveBindAddressWithEnv(env)` with a fake environment. No config value, env var, or tool input can select a fake environment, change the bind address, change the source address check, or replace the nonces. The runner output from a fake environment still passes the same strict tailnet check. The production environment objects (`systemEnv`, `systemTailscaleEnv`, `systemTokenEnv`) are frozen; tests build a copy with the members they replace. T14 and T18 use a real `AgentSession`.
| Id | Requirement | Check |
|---|---|---|
| R1 | Listener binds only an accepted tailnet address | T1: fake `tailscale ip -4` output: valid, empty, two lines, warning line, `0.0.0.0`, `127.0.0.1`, address outside `100.64.0.0/10`, hang (killed at 2 s, fake clock). Assert the hostname passed to `listen` for the valid output case, `exclusive: true`, and no `listen` call for each other case. |
| R2 | Source address not equal to `peer.address` gets close with no reply | T2: env `remoteAddress`; assert zero bytes written and the socket terminated at once (a half-open client cannot hold the fd). Hold one peer connection open, then connect from another source; assert zero bytes on the second socket, so the address check runs before the busy check. A throwing or non-string `remoteAddress` is an address refusal, not a listener stop. |
| R3 | Relay to self gets no text | T3: connect a sender (peer address A) to a listener that computes the MAC with address B, same token. Pass = status `refused`, no `msg` frame sent |
| R4 | Handshake refuses bad MACs | T4: message MAC wrong; MAC empty, 63 chars, 65 chars, uppercase, non-hex, non-string; old `msg` on a new connection with the same `cnonce` (only the new `snonce` makes it fail); second `msg` on one connection |
| R5 | Listener without the token gets no text | T5: sender returns `refused`, and the bytes the fake server received after the hello are empty |
| R6 | Wrong receipt MAC gives `unknown` | T6 |
| R7 | Reflected MAC of another label is refused | T7: listener MAC sent as message MAC; message MAC sent as receipt MAC |
| R8 | Parser bounds | T8: mutation fuzz, seed 1, 100000 lines built from valid frames (drop, add, duplicate, rename a key; change a type; change hex length and case; raw `\r`; bad UTF-8; BOM; split and join data blocks at random offsets; one deep-nesting line). `parseFrame` never throws; an accepted frame has the exact key set; the buffer never exceeds 131072. Text at 16384 bytes accepted, 16385 gives `invalid_text`; line of 131073 bytes refused |
| R9 | Wire format rules (5.3) | T9: `\r`, unknown key, missing key, wrong type, invalid UTF-8 bytes, BOM, control character in text, lone surrogate in text, bytes after `msg` in the buffer, bytes after injection starts are ignored, 16385-byte text over a connection |
| R10 | Token file checks (5.2) | T10: mode 0644, dir 0755, symlink, FIFO, directory at the path, file over 65 bytes, wrong owner (fake `fstat`), uppercase hex, 63 chars, `\r\n`. Each case gives no listener and `not_configured` |
| R11 | Token, MACs, nonces, and text not in logs or tool results | T11: run T3-T9; scan logs, notices, and tool results for the token in hex, the raw byte values, and base64, and for each nonce, MAC, and text |
| R12 | Global file only | T12: set each `hostlink` key in the project layer, in a `--config` overlay, and as a runtime override; the listener ignores it. Config not valid gives `not_configured`. `enabled: false` is silent. |
| R13 | Text is escaped; model view | T13: text with `<system-reminder>` and `<irc>`; assert escaped content, `role: "user"`, `attribution: "agent"`, and the text from `convertMessageToLlm` |
| R14 | Receipt status from admission | T14 (real session): idle session with a turn longer than 5 s returns `accepted` at admission, before the turn ends; disposed session returns `not_delivered` and no admission; transition returns `not_delivered`; a rejected admission returns `not_delivered`; a drop before the append returns `not_delivered`; admission after the 5 s deadline gives no receipt and sender `unknown` |
| R15 | Second connection gets `busy` | T15 |
| R16 | Deadlines | T16 (fake clock): silent listener returns `refused` before the sender sends the text and `unknown` after it; listener closes at 5 s |
| R17 | Cut points | T17: connection cut before hello, in challenge, before msg: `refused`. Cut in msg, before receipt, in receipt: `unknown` |
| R18 | Delivery timing, no turn limit | T18 (real session): plan mode off uses `{followUp, triggerTurn: true}` and starts a turn when idle; plan mode on uses `{nextTurn, triggerTurn: false}` and starts no turn; every peer message uses the same options regardless of how many arrived before; an interrupt stops the current turn only and the next message still starts a turn; `/hostlink off` stops the link for both sides |
| R19 | Only the omem session has the tool and the listener | T19: subagent session has no `peer_send` and no listener; session without a listener returns `not_configured`; `enabled: false` returns `not_configured` |
| R20 | State machine | T20: property test against the real listener with a fake env, seed 1, 10000 random event orders (connect from peer/non-peer, valid/invalid hello, valid/invalid msg, split chunks, trailing bytes, clock ticks, peer close, admission resolve/reject/hang, stop). Admission mode is exactly two outcomes: `deliver` resolves (any resolution, including an async no-op that only settles later) and `deliver` rejects. Per run: at most one delivery and only after a `msg` with a correct MAC; zero bytes to a non-peer; at most one receipt; a receipt only when `deliver` resolved (`accepted`) or rejected (`not_delivered`) before the deadline; no receipt while `deliver` is pending; no `busy` frame to a peer run; the run ends in `CLOSED`; the slot is free for the next connection. The client reads the reply before it ends its side. Over the run: at least one delivery, at least one `accepted` receipt, and at least one `not_delivered` receipt (floors, so a vacuous oracle fails) |
| R21 | Log limit (6.4) | T21: 20 connections that the listener refused in one minute produce 10 lines |
| R22 | Assertion failure (6.5) | T22: an injected assertion failure; listener stops, one notice, session still accepts a prompt |
| R23 | AL2 coverage | 100% line coverage of `protocol.ts`, `token.ts`, `address.ts`, `crypto.ts`, `listener.ts`, `sender.ts`, `state-machine.ts`, and `injection.ts`, from `bun test --coverage` line counts; fail if any listed file is below 100% lines. No branch gate. Uncovered error branches are closed by failure injection through the test seams, not by deleting error handling. Accepted by the user on 2026-11-30. |
| R24 | Round trip both ways | L1 (live): pq9 to box and box to pq9; pass = `accepted` and the message visible in the peer session as a user message by the peer agent |
| R25 | Peer down | L2 (live): stop the box session, pass = `peer_offline` in at most 3 s. Block the box address with a pq9 firewall rule, pass = `peer_offline` at 3 s |
| R26 | Container gets no token (deployment rule) | L3 (live): a task-supervisor job reads `/home/box/.omp/agent/hostlink.token`; pass = read fails |
| R27 | Start and stop | T23 (fake env): `/hostlink off` during the tailscale wait gives zero `listen` calls; a raw client with `allowHalfOpen: true` cannot keep the fd after an address refusal (closed at once, zero bytes), a busy refusal (reads the `busy` frame, then closed within the 1 s grace), or the deadline; `/hostlink on` after off binds once, and after a listener self-stop it binds again with a fresh token; `peer.address` equal to the local address gives no listener and one notice |
| R28 | Short writes | T24: a 16384-byte text of `"` characters (about 33 KiB on the wire) sent through a fake socket that accepts 4 KiB per `write` is delivered once, with the remainder flushed from `drain` |

T1-T24 run in `test/hostlink-*.test.ts` without a tailnet connection. The user writes L1-L3 results to `cheisms/hostlink/LIVE.md` with date and pass or fail.

## 10. Build order
0. Probe: mode of `~/.omp/agent` on pq9 and box; tailscale binary path. Done in BUILD.md.
1. Parser, wire format, text check, token file read (R8-R10).
2. Listener, address check, handshake, deadlines, logging, assertions (R1-R7, R11, R15-R17, R20-R22).
3. Config, admission injection, `peer_send`, delivery timing, commands (R12-R14, R18, R19, R27).
4. Coverage (R23), short-write check (R28). Live checks (R24-R26).

## 11. Answers from the user (2026-11-30)
1. Port 47600: accepted.
2. Location: the fork, `packages/coding-agent`, not an extension.
3. AL2 coverage: 100% line coverage of the AL2 modules plus the parser fuzz test (T8) and the seeded state-machine property test (T20). No branch gate.
4. Turn limit: none. Peer messages always use `followUp` with `triggerTurn: true`; `nextTurn` with `triggerTurn: false` only when plan mode is on. Agents may collaborate unattended; stops: a user interrupt stops only the current turn, `/hostlink off` ends the call for both sides.
5. `sendCustomMessage` rejection must give `not_delivered`, not `accepted`. The listener waits for the admission result, not for the turn: `sendCustomMessage` takes an admission callback (like `onPromptAdmitted`), the listener sends `accepted` when it fires, `not_delivered` on a provable failure before the deadline, and no receipt (sender `unknown`) when neither happens in 5 s.
6. D1: `/hostlink off` ends the call for both sides; `/hostlink on` starts it. Interrupt stops only the current turn.
7. D2: `peer_send` needs no approval prompt.
8. D3: bind once at startup. If Tailscale is down, there is no hostlink until the user starts Tailscale and runs `/hostlink on`. No bind retry.
