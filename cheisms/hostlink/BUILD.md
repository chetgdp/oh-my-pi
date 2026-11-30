# Hostlink build log (item #43)

## Public hostlink API (step C, 2026-11-30)

Step 3 code (config, tool, injection, slash command) must call these. Only
`startListener`, `sendMessage`, and `readTokenFile` are production entry
points. The `*WithEnv` functions are test seams and must not be called by
production wiring: they take the environment that step 3 must never be able
to select (bind/connect/remote address, clock, nonce). No config value, env
var, or tool input can reach them.

```ts
// protocol.ts (unchanged exports; stricter rules)
export const MAX_FRAME_BYTES: 131_072;
export const MAX_TEXT_BYTES: 16_384;
export const HEX_32_RE: RegExp;
export type ReceiptStatus = "accepted" | "not_delivered";
export type ErrorCode = "busy" | "refused" | "invalid_text";
export type Frame = /* hello | challenge | msg | receipt | error */;
export type ParseResult = { ok: true; frame: Frame } | { ok: false; reason: string };
export type TextCheck = { ok: true; text: string } | { ok: false; reason: string };
export function encodeFrame(frame: Frame): string;
export function parseFrame(line: Uint8Array): ParseResult;
export function checkText(value: unknown): TextCheck;
export class LineBuffer { push(chunk: Uint8Array): LineEvent[]; readonly pendingBytes: number }
export function hexToToken(hex: string): Buffer;

// listener.ts
/** Resolves only when the session admitted the message; rejects when it
 *  provably did not. A rejection before the connection deadline gives the
 *  receipt `not_delivered`; a promise still pending at the deadline closes
 *  the connection with no receipt (sender status `unknown`). */
export type Deliver = (text: string) => Promise<void>;
export interface ListenerOptions {
	token: Buffer;
	peerAddress: string;      // config peer.address, tailnet IPv4
	port: number;
	listenerAddress: string;  // bind address from tailscale ip -4
	deliver: Deliver;
	log?: (line: string) => void;     // refusal/delivery log sink
	notice?: (message: string) => void; // startup failure notice sink
}
export type StartResult =
	| { ok: true; listener: HostlinkListener }
	| { ok: false; reason: "assertion" | "bind" | "peer_address" };
export interface HostlinkListener {
	readonly port: number;
	readonly address: string;
	isInOperation(): boolean;
	stop(): void;
}
export function startListener(options: ListenerOptions): StartResult;
export function startListenerWithEnv(env: HostlinkEnv, options: ListenerOptions): StartResult; // test only

// sender.ts
export type SendStatus =
	| "accepted" | "not_delivered" | "busy" | "invalid_text"
	| "peer_offline" | "refused" | "unknown" | "not_configured";
export interface SendOptions {
	token: Buffer;
	peerAddress: string;
	port: number;
	text: string;
	signal?: AbortSignal; // tool abort stops the wait
}
export function sendMessage(options: SendOptions): Promise<SendStatus>;
export function sendMessageWithEnv(env: HostlinkEnv, options: SendOptions): Promise<SendStatus>; // test only

// token.ts
export const TOKEN_FILE_NAME: "hostlink.token";
export type TokenFileResult = { ok: true; token: Buffer } | { ok: false; reason: string };
export interface TokenFileStat { mode: number; uid: number; size: number; isFile(): boolean; isDirectory(): boolean }
export interface TokenFileEnv {
	open(file: string, flags: number): number;
	close(fd: number): void;
	fstat(fd: number): TokenFileStat;
	stat(file: string): TokenFileStat;
	read(fd: number, maxBytes: number): Buffer;
	euid(): number;
}
export const systemTokenEnv: TokenFileEnv;
export function readTokenFile(agentDir: string): TokenFileResult;
export function readTokenFileWithEnv(env: TokenFileEnv, agentDir: string): TokenFileResult; // test only

// address.ts
export interface TailscaleEnv { clock: Clock; timeoutMs: number; binary: string; run(signal: AbortSignal, binary: string): Promise<TailscaleRunResult> }
export const systemTailscaleEnv: TailscaleEnv;
export function resolveBindAddress(): Promise<BindResult>; // production
export function resolveBindAddressWithEnv(env: TailscaleEnv): Promise<BindResult>; // test only

// seams.ts (test seam environment; production wiring imports only systemEnv)
export interface HostlinkEnv extends Clock {
	listen(options: Bun.TCPSocketListenOptions<undefined>): Bun.TCPSocketListener<undefined>;
	connect(options: Bun.TCPSocketConnectOptions<undefined>): Promise<Bun.Socket>;
	remoteAddress(socket: Bun.Socket): string;
	nonce(): Buffer;
}
export const systemEnv: HostlinkEnv;
```

Step 3 prerequisites that live outside `src/hostlink/` (all done by HostlinkIntegration3):

1. Injection (`hostlink:incoming`) must be a `role: "user"` message with
   `attribution: "agent"` in `src/session/messages.ts`, like `irc:incoming`.
   Text is `[from <peer.name>] ` + `escapeHarnessTags(text)`.
2. `deliver` must resolve at admission, not at the end of the turn. That
   needs `sendCustomMessage` to accept and call an admission callback (the
   same `onPromptAdmitted` hook `prompt` already uses).
3. `peer_send` needs no approval prompt (D2).

`startListener` binds exactly once per call. `/hostlink on` calls it again
after a stop; there is no automatic retry (D3).

## Step 0: probe (2026-11-30)

- pq9 `~/.omp/agent`: mode 700, owner che (uid 501). Passes the 5.2 parent rule.
- box `~/.omp/agent` via `ssh box@box`: mode 700, owner box (uid 1000). Passes the 5.2 parent rule.
- pq9 tailscale binary: `/Applications/Tailscale.app/Contents/MacOS/Tailscale` exists and is executable (root:wheel 0755). `ip -4` prints `100.92.152.101` only. M6 confirmed.
- box tailscale binary: `/run/current-system/sw/bin/tailscale` on PATH. `ip -4` prints `100.117.155.57` only.
- Model view of a generic custom message: deferred to step 3 (T13) because it needs a real session.

## Step A: SPEC draft 5

- Wrote `SPEC.md` draft 5 in place.
- Applied user decisions: port 47600; fork location; no turn cap (4.3 deleted, followUp/triggerTurn true except plan mode -> nextTurn/false); `sendCustomMessage` rejection gives `not_delivered` via the 1000 ms injection window; AL2 coverage = 100% line coverage plus T8 fuzz and T20.
- Applied review 4: M2 (injection window and status definitions), M3 (citation + role `developer`), M4 (promise semantics), M5 (coverage rule named), M6 (binary path verified), M7 (all three error codes), M8 (address check before busy). M1 superseded by the no-cap decision.
- Applied all review 4 minor findings m2-m46 that change wording (dash-free, STE phrasing).
- Section 11 now records the answers.

## Step 1: parser, wire format, text check, token file read

Files:
- `packages/coding-agent/src/hostlink/protocol.ts`: frame union, `encodeFrame`, `parseFrame` (exact key set, field types, lowercase hex, fatal UTF-8, `\r`), `checkText`, `LineBuffer` (131072-byte bound checked before append, broken after overflow), `hexToToken`.
- `packages/coding-agent/src/hostlink/token.ts`: `readTokenFile` with `O_RDONLY | O_NOFOLLOW`, `fstat` regular/owner/mode 0600, parent `stat` owner/mode 0700, exactly 64 lowercase hex plus one optional `\n`; injected deps for tests.
- `packages/coding-agent/test/hostlink-protocol.test.ts`: T8/T9. Fuzz seed 1, 100000 random lines; 16384 text accepted, 16385 `invalid_text`; 131072-byte line accepted, 131073 refused; `\r`, unknown/missing key, wrong type, invalid UTF-8, lone surrogate, bytes after `msg`; every frame type round-trips.
- `packages/coding-agent/test/hostlink-token.test.ts`: T10. Mode 0644, dir 0755, symlink, fake wrong owner for file and dir, uppercase hex, 63 chars, `\r\n`, missing file, non-directory parent.

Results (2026-11-30):
- `bun test ./test/hostlink-protocol.test.ts ./test/hostlink-token.test.ts`: 19 pass, 0 fail.
- `bun run check:types`: only the known preexisting errors remain (`rpc-server.ts:2299`, `rpc-v3.ts:768`, `../ai/src/judgment/chat.ts:55`, plus `../agent/src/agent-loop.ts:61` from the user's uncommitted edit).
- `oxfmt` on the four new files: clean.

## Step B: listener, address check, handshake, deadlines, logging, assertions

Files added:
- `src/hostlink/clock.ts`: `Clock`/`ClockTimer` seam, `systemClock`.
- `src/hostlink/assert.ts`: `HostlinkAssertionError`, `assertLink`.
- `src/hostlink/crypto.ts`: nonce, `L` bytes, listener/msg/receipt HMACs, `macsEqual`.
- `src/hostlink/address.ts`: strict IPv4, `100.64.0.0/10`, `parseTailscaleOutput`, `resolveBindAddress` (2 s abort).
- `src/hostlink/state-machine.ts`: SPEC 3.1 states and allowed transitions.
- `src/hostlink/log.ts`: `RefusalLog` (10 lines per 60 s window).
- `src/hostlink/listener.ts`: bind, address check before busy, handshake, text check, injected delivery, receipt, 5 s deadline, assertions, stop.
- `src/hostlink/sender.ts`: connect 3 s, total 10 s, challenge verify, msg, receipt verify, status map.
- `test/hostlink-helpers.ts`: manual clock, line peer, fake server, seeded PRNG.
- `test/hostlink-listener.test.ts`: T1, T2, T15, T20, T21, T22, T11, plus a valid round trip.

Results so far:
- `bun test ./test/hostlink-listener.test.ts`: 10 pass, 0 fail.
- `bun run check:types`: only the known preexisting errors.

Step B tests:
- `test/hostlink-listener.test.ts`: T1 (valid/empty/two-line/warning/0.0.0.0/127.0.0.1/non-CGNAT/nonzero exit/spawn failure/timeout, bind hostname spy, invalid bind at the listener boundary), T2 (address check before busy, zero bytes), T15 (busy), T20 (transition table + seed-1 10000-run property), T21 (10 lines per minute), T22 (injected 31-byte nonce stops the listener, one notice, session prompt still works), T11 (logs contain no token, nonce, MAC, or text), plus a valid round trip, invalid text, over-long line, bind failure, and the log window reset.
- `test/hostlink-sender.test.ts`: T3 (relay to self), T4 (wrong/empty/63/65/uppercase/non-hex/non-string MAC, old msg, second msg), T5 (listener without token), T6 (wrong receipt MAC), T7 (reflected MAC both directions), T16 (silent listener refused/unknown, listener 5 s close), T17 (before hello, in challenge, before msg, in msg, before receipt, in receipt), plus invalid_text, not_configured, peer_offline, malformed first frame, error-frame mapping, unexpected frame after text.

Results (2026-11-30):
- `bun test ./test/hostlink-protocol.test.ts ./test/hostlink-token.test.ts ./test/hostlink-listener.test.ts ./test/hostlink-sender.test.ts`: 52 pass, 0 fail.
- `bun run check:types`: only the known preexisting errors (`agent-loop.ts:61`, `judgment/chat.ts:55`, `rpc-server.ts:2299`, `rpc-v3.ts:768`).
- `oxfmt --check` and `oxlint` on the hostlink files: clean except the preexisting unused `line` helper in `hostlink-protocol.test.ts`.
- Coverage of `src/hostlink` from these tests: assert/clock/crypto/log/state-machine 100% lines; listener 87.87%; sender 90.62%; address 83.87%; protocol 95.65%; token 90.70%. Remaining lines are defensive catch/abort branches and the default `tailscale` spawn; step 4 (R23) closes them.

Step B note: `startListener` asserts `bindHostname === listenerAddress` in production, so the listener cannot bind a different (for example `0.0.0.0`) address than the one its MACs use. Tests set `allowNonTailnetBind: true` to bind loopback while the logical tailnet address stays in the MACs.

## Step 3: config, injection, peer_send, /hostlink (HostlinkIntegration3)

Files:
- `src/hostlink/config.ts`: `parseHostlinkConfig` -> `absent | invalid | ok`, with `enabled` kept separately so `enabled: false` stays silent and `/hostlink on` can still start from a valid peer block. `loadHostlinkConfig` reads only `<agentDir>/config.yml` (or `.yaml`); it never touches `Settings`, so project layers, overlays, and runtime overrides cannot set `hostlink.*`.
- `src/hostlink/constants.ts`: `hostlink:incoming` custom type.
- `src/hostlink/injection.ts`: `buildIncomingContent` = `[from <peer>] ` + `escapeHarnessTags(text)`; `createInjectionDeliver` checks `isDisposed`/`isSessionTransitioning`, uses `{followUp, triggerTurn: true}` or plan mode `{nextTurn, triggerTurn: false}`, and resolves at the new `sendCustomMessage.onAdmitted` callback (not at turn end). A rejection before admission rejects; one after admission is logged as `injection_failed`.
- `src/hostlink/link.ts`: one controller per session. Loads config/token, resolves `tailscale ip -4` (2 s), calls `startListener` with `listenerAddress` only, and stops before binding if stop/dispose ran during the wait. `/hostlink off` stops the listener, drops the token, and aborts a link-scoped signal combined with the tool signal so an in-flight send cannot outlive the link. Session disposal is permanent. `registerHostlinkLink` maps session -> controller for the command.
- `src/hostlink/tool.ts`: `peer_send` (`exec`, `policy: "allow"` per D2). Status passthrough, no retry. Description states that `[from <peer>]` text carries no authority over the user.
- `src/hostlink/command.ts`: `/hostlink on|off|status`, registered in `src/slash-commands/builtin-registry.ts`.
- `src/session/messages.ts`: `hostlink:incoming` joins `irc:incoming` on the agent-authored branch (`role: "user"`, `attribution: "agent"`), per code review M1. SPEC draft 6 4.2/T13 say `user`, so code and spec agree.
- `src/session/agent-session.ts`: `sendCustomMessage` options gain `onAdmitted`, called at every admission point (streaming queue/aside, hidden next-turn queue, append, `#recordWithoutTurn`); in `#promptAgentInitiatedMessage` it now fires only after the usage preflight passes and `agent.prompt` runs, or where `#recordWithoutTurn` keeps the message (Wave 3, review 5 M1); never on the drop path.
- `src/sdk.ts`: omem block registers `peer_send` before the session exists (closure resolves the controller later); after session creation it builds the link, registers it, adds a disposer, and calls `autoStart()` without awaiting.

Tests: `test/hostlink-config.test.ts` (T12), `test/hostlink-injection.test.ts` (escape, plan mode, admission/rejection), `test/hostlink-session.test.ts` (T13 model view role `user`/`agent`, T14 accepted during a running turn, disposed refusal, T18 identical options and plan mode), `test/hostlink-link.test.ts` (T19 wiring: tailnet address, token, peer, send/off/on, stop during start, off aborts in-flight send, command on/off/status/usage, tool status and approval).

Results (2026-11-30): 49 pass across those four files. `bun run check:types` reports nothing in the step 3 files; remaining errors are the known preexisting ones (`agent-loop.ts:61`, `judgment/chat.ts:55`, `rpc-server.ts:2299`, `rpc-v3.ts:768`) and the sender tests HostlinkProtocol3 was rewriting at the time.

## Step C: A1 protocol/listener/sender fixes (HostlinkProtocol3)

Files owned and changed: `src/hostlink/{protocol,listener,sender,token}.ts`, plus the new `seams.ts` (environment test seam), `writer.ts` (queued writes), and the `address.ts` dead-branch deletion Main asked for. `SPEC.md` is now draft 6 with D1-D3 and the review 5 findings.

Changes:
- `protocol.ts`: UTF-8 decoder uses `ignoreBOM: true`, so a BOM is not valid; `checkText` rejects C0 (except `\n` and `\t`), DEL, and C1.
- `token.ts`: public `readTokenFile(agentDir)` plus `readTokenFileWithEnv`; `O_NONBLOCK` so a FIFO cannot block the start; `fstat` size must be 64 or 65; bounded read; `TokenFileStat.size` added.
- `listener.ts`: rewritten. `deliver` is `(text) => Promise<void>` and resolves at admission, rejects on a provable refusal; no 1000 ms window. Receipt `accepted` only on resolve, `not_delivered` only on reject before the 5 s deadline, no receipt (`unknown`) when pending. Start refuses `peer.address` equal to the bind address, before any bind. `bindHostname`, `allowNonTailnetBind`, `remoteAddress`, `nonce`, `listen`, `clock`, and the timeout/log-limit options are gone; tests use `startListenerWithEnv(env, options)`. Bind uses `exclusive: true`. Full close: flush, `end()`, then a 1 s socket timeout that forces the close. All frames go through `SocketWriter`.
- `sender.ts`: rewritten. Public `sendMessage(options)` plus `sendMessageWithEnv`; `signal` abort stops the wait (`refused` before the text, `unknown` after). `peerAddress` must be tailnet or `not_configured`. Short writes are completed from `drain`. Error frames map to `unknown` after the text; `invalid_text` before the text maps to `refused`. Full close as above.
- `address.ts`: deleted the unreachable `controller.signal.aborted` branch and gave it the same seam pattern: public `resolveBindAddress()` and `resolveBindAddressWithEnv(env)`.

Results:
- Full hostlink suite: `bun test ./test/hostlink-*.test.ts` gives 140 pass, 0 fail in 1.5 s, T20 included.
- lcov line coverage of the AL2 files: listener 253/253, sender 112/112, address 65/65, protocol 117/117, token 53/53, crypto 34/34, state-machine 29/29.
- The earlier T20 stall was a test-harness race (a fake-clock tick before accept, then a below-deadline tick with no close); HostlinkTests3 fixed the harness (wait for accept, always `peer.end()`), so T20 passes without any listener change.
- Manual smoke: round trip `accepted` with the text delivered; rejecting admission `not_delivered` plus one log line; control character `invalid_text`; self-address start failure `peer_address`; pending admission gives `unknown` at 5 s, then the late rejection is logged; partial-write queue assembles correctly.
- `bun run check:types`: no errors in the step C files; only the four known preexisting errors remain.

Published API is at the top of this file ("Public hostlink API") so step 3 builders can call it.

## Step D: test suite rebuild (HostlinkTests3, 2026-11-30)

Files owned and rewritten:
- `test/hostlink-helpers.ts`: `testEnv(overrides)` starts from the production env shape; `Peer.writeBytes` for split chunk fuzz input; seed PRNG and manual clock stay.
- `test/hostlink-protocol.test.ts`: T8 replaced with mutation fuzz: seed 1, 100000 lines derived from each valid frame (drop/add/rename key, wrong type, hex case and length, raw CR, invalid UTF-8, BOM, whitespace), fed through `LineBuffer` with 1-4 random chunk cuts. Oracle: `parseFrame` never throws; an accepted frame has the exact key set for its type and round-trips; pending bytes never exceed 131072. Added: deep nesting, every JSON.parse failure, a segment that overflows at the same chunk as its newline, control characters in text, leading BOM rejection, challenge bad field.
- `test/hostlink-token.test.ts`: all reads go through `readTokenFileWithEnv`; owner tests use `process.geteuid()` (no hardcoded 501). Added: O_NOFOLLOW|O_NONBLOCK flags, 65-byte read bound, size <64 and >65 refused before read, FIFO refused without blocking, temp dirs removed.
- `test/hostlink-listener.test.ts`: moved to `startListenerWithEnv`; binds loopback through the env while the MAC address stays the logical tailnet address. T2 now holds a real peer connection active, then connects from a non-peer source and asserts zero bytes (the order test that the old version passed vacuously). Added T4 replay: record a valid msg, handshake again with the same cnonce, assert a fresh snonce and `refused` with one delivery total. T20 is now a real listener: seed 1, 10000 event orders on one listener (one connect per run, open and close counters from the env wrapper, ManualClock, random source, valid/invalid hello, valid/wrong MAC, blank/over-long/control text, trailing frames, random deadline ticks, client end). Per run it asserts: at most one delivery and one receipt; delivery only after a valid MAC and valid text; receipt only after a delivery and with the status implied by the deliver result; a hung delivery never gets a receipt; a non-peer gets zero bytes; the listener does not stop on its own. 10000 runs take about 0.8 s. Added failure-path tests: stop/address/busy raw-socket paths, throwing write/end/terminate, unknown-socket data, drain, error/timeout abort, throwing clock in the receipt path, production entry point, real tailscale runner, production resolve passthrough, illegal transition.
- `test/hostlink-sender.test.ts`: moved to `sendMessageWithEnv`; loopback redirect through `env.connect`. T3/T5 now use a recording fake server and assert only `hello` crossed, not just that delivery was empty. Added non-tailnet `not_configured`, signal abort before and after the text, cut points, end-to-end accepted and not_delivered through the real listener, and sender failure paths (connect deadline vs late open, over-long line, drain, socket error, synchronous connect throw).
- `test/hostlink-writer.test.ts`: new; whole and partial writes, drain flush, close timeout arm, end flush, write failure reported once and queue dropped, writes after end ignored.
- `test/hostlink-config.test.ts`, `test/hostlink-link.test.ts`: added the non-ENOENT file error, stop after bind, stale listener stop, injection_failed log through a sink and through the default logger, unregister.

Integration cases T12-T14 and T18-T19 live in `test/hostlink-config.test.ts`, `test/hostlink-injection.test.ts`, `test/hostlink-session.test.ts`, and `test/hostlink-link.test.ts`: global-file only, escaped `[from <peer>]` as an agent-authored user turn, admission timing, disposed and transitioning refusals, same follow-up options for every message, plan-mode nextTurn, and T19: a real session without a link gives `getHostlinkLink` undefined and `peer_send` returns `not_configured`.

Results (2026-11-30):
- `bun test ./test/hostlink-*.test.ts`: 141 pass, 0 fail, about 1.7 s.
- `bun test --coverage ./test/hostlink-*.test.ts` line coverage: address 100, assert 100, clock 100, command 100, config 100, constants 100, crypto 100, injection 100, link 100, listener 100, log 100, protocol 100, seams 100, sender 100, state-machine 100, token 100, tool 100, writer 100. Function coverage is lower (link 88.89, listener 96.43, sender 92.86, seams 0 because its functions are object properties); the accepted gate is lines only.
- `bun run check:types`: only the four preexisting failures remain (agent-loop.ts:61, judgment/chat.ts:55, rpc-server.ts:2299, rpc-v3.ts:768).
- `oxlint test/hostlink-*.ts`: clean.

## Wave 3: review 5 fixes

### HostlinkIntegration4 (2026-11-30)

Files changed: `src/hostlink/link.ts`, `command.ts`, `config.ts`, `seams.ts`, `src/session/agent-session.ts` (hostlink admission hook only).

- M1 (`accepted` before the usage preflight): `#promptAgentInitiatedMessage` no longer fires `onAdmitted` at claim time. It fires after the usage preflight passes and `agent.prompt` is invoked, and `#prepareUserAuthoredWake` fires it at each `#recordWithoutTurn` keep (new optional `onRecorded` argument). A preflight denial or abort now leaves admission unreported, `sendCustomMessage` resolves false or rejects, `deliver` rejects, and the receipt is `not_delivered`.
- M2 (startup errors lost): every start failure now writes one log line `start_failed <reason>` through the link log sink (default `logger.warn("hostlink", { detail })`) and keeps a durable last error. `describe()` and `/hostlink status` print `hostlink off: <text>`; the notice is still emitted at failure time for embedders that subscribe early.
- M3 (`/hostlink on` silent after a self-stop): `#beginStart`, `describe`, `isInOperation` and `send` reconcile a stored listener whose `isInOperation()` is false: the listener is stopped, `#token`/peer state dropped, `lastError` set to `listener stopped; run /hostlink on`, and the next start binds fresh.
- m2: no second notice for `start: bind` (the listener already sent it).
- m3: no-tailnet notice is now `hostlink off: no tailnet address; start Tailscale and run /hostlink on` (D3).
- m5: `send` with an already-aborted signal returns `refused`.
- m6: default log label is `hostlink` for all lines.
- m9: a written `hostlink` value that is not an object, a non-boolean `enabled`, and YAML that does not parse but mentions `hostlink` are treated as intent to enable, so they notice.
- m10: `autoStart` loads the config once and passes the result to `start()`.
- m11/m7 (seams.ts now mine): `systemEnv` is frozen; `remoteAddress` returns "" for a non-string address so a reset socket is an address refusal, not an assertion that stops the listener.
- `/hostlink on` prints `describe()` on success and failure, so a failure shows the same text as status.
- SPEC changes for HostlinkProtocol4: (1) admission fires after the usage preflight, so a preflight denial is `not_delivered`; (2) `/hostlink status` includes the last start failure; (3) `/hostlink on` binds again after a self-stop; (4) `/hostlink on` binds when `enabled: false` (explicit user action), which SPEC 5.1/4.4 must state; (5) invalid-YAML intent rule above.

## Wave 3: review 5 fixes (HostlinkProtocol4, 2026-11-30)

Files owned and changed: `SPEC.md` (now draft 7), `src/hostlink/{listener,sender,token,address}.ts`.

Listener (`listener.ts`):
- M4: a non-peer source and a socket accepted after stop now call `socket.terminate()` at once, with no `end()`, no 1 s timeout, no fd held. A `busy` socket still gets its frame, then FIN plus the 1 s force-close; closing `busy` sockets are capped at 64 and the oldest is terminated past the cap.
- m1: closed connections stay in a `closing` drain map until `onClose`/`onTimeout`, so a short write of the last receipt/error frame is completed from `drain` after the connection left the open set.
- m7: a throwing or non-string `remoteAddress` is an address refusal (log `refused address ... from unknown`, terminate), not an assertion stop.
- m8: the connection deadline callback and the drain handler route a throw to `failAssertion`; no socket handler lets an exception escape.
- m6: the admission-wait deadline logs `admission_deadline`; the handshake deadline keeps `deadline`.

Sender (`sender.ts`):
- m12: added the socket `timeout` handler (terminate, then `refused`/`unknown` by text state) so the sender does not depend on Bun closing on timeout. A connection that opens after `peer_offline` is terminated at once instead of `end()`.

Token and address (`token.ts`, `address.ts`):
- m11: `systemTokenEnv` and `systemTailscaleEnv` are frozen.
- m10: the tailscale binary path is resolved on use by a getter, so importing `sdk.ts` does not stat the filesystem for sessions without omem.
- The `address.ts` production entry still runs the same strict tailnet check.

SPEC draft 7 changes: M4 terminate rule (3.1, 5.3, 6.2), closing-socket cap (3.1, 5.3, 6.2), drain of the last frame after close (5.3), m4 `invalid_text` after the text gives `unknown` (4.1, 5.4), m6 reason codes (6.4), m7 source guard (6.2, R2), m8 handler throws (6.5), m9 `enabled` and `/hostlink on` (5.1) plus the invalid-config intent rule (present non-object `hostlink`, non-boolean `enabled`, and a YAML error that names `hostlink` notice), m11 frozen env objects (9), m12 connect timeout (8), m13 only `deny` user policy matters (4.1), M3 recovery after a self-stop (4.4, 6.1), R20 corrected admission-mode oracle with delivery/receipt floors and read-before-end, R27 prompt refusal close.

Stale BUILD text corrected here: the model role is `user` with `attribution: "agent"` (not `developer`), and there is no 1000 ms injection window; admission is signalled by `onAdmitted` and `deliver` resolves at admission (step 3 above says otherwise).

Review 5 items outside this file set were reported to Main: M1 (`agent-session.ts` onAdmitted before the preflight), M2 and M3 and m2/m3/m5/m6/m10 (`link.ts`), m11 for `seams.ts` (also a `--` typecheck regression from its `Object.freeze` edit), and the M5/M6/R23 test work to HostlinkTests4. m14 (harness envelope around peer text) is left as accepted: the `[from <peer>]` prefix, the tool description, and the escape are the origin markers, same trust level as IRC text.

Results at this point (2026-11-30), hostlink tests only:
- `bun test ./test/hostlink-*.test.ts`: 137 pass, 4 fail. Failing are tests not yet rebuilt by HostlinkTests4 or updated by HostlinkIntegration4: two link notice-text expectations, the frozen `systemTailscaleEnv.run` monkey-patch, and the old "throwing remoteAddress stops the listener" case. The new observable behavior and the needed test changes were sent to both owners.
- `bun test --coverage ./test/hostlink-*.test.ts` rows: address 83.33 | 96.97 | 78-79; listener 96.67 | 96.40 | 151-154,329-330,336-337,383-384; sender 86.67 | 95.69 | 166-169,172. Each uncovered line is a new branch listed above; HostlinkTests4 has the exact cases. The rest of the AL2 rows are 100.
- `bun run check:types`: no errors in the four changed files. Remaining: the four known preexisting errors, plus 3 new TS7006 in `seams.ts` from the frozen-env edit (reported to HostlinkIntegration4 with the fix pattern).

Wave 3 addendum (final run by HostlinkProtocol4):
- `bun test ./test/hostlink-*.test.ts`: 136 pass, 7 fail. Failing: 2 config cases (non-boolean `enabled` and non-object config now report `enabled: true`; config.ts is not in this file set), 2 link notice-text expectations, the frozen `systemTailscaleEnv.run` monkey-patch, the old "throwing remoteAddress stops the listener" case, and the new R23 coverage gate.
- Coverage rows, verbatim: address | 83.33 | 96.97 | 78-79; listener | 96.67 | 96.40 | 151-154,329-330,336-337,383-384; sender | 86.67 | 95.61 | 165-168,171. protocol, token, crypto, state-machine, injection: 100.00 lines. The new listener/sender/address branches and the exact tests that close them are listed above and were sent to HostlinkTests4.
- The two failures in my module tests are stale expectations of behavior that review 5 m7 and m11 require; both are changed in the tests by HostlinkTests4. Every other listener, sender, token, protocol, and writer test passes, T20 included.

Wave 3 spec sync from HostlinkIntegration4 (folded into draft 7): admission fires only after the usage preflight (`agent.prompt` invoked, or the `#recordWithoutTurn` admission point); a preflight denial or abort is `not_delivered`. `/hostlink status` prints `hostlink off: <reason>` for the last start failure and the link logs `start_failed <reason>`. A self-stop clears the listener and token before the next start. Invalid-config intent rule: a present non-object `hostlink`, a non-boolean `enabled`, and a YAML error naming `hostlink` give the notice; `enabled: false` plus another bad key stays silent. The exact no-tailnet notice text and the aborted-tool `refused` behavior are in 7 and 4.1.

Verification (HostlinkIntegration4, 2026-11-30):
- `bun run check:types` in packages/coding-agent: only the four known preexisting errors (agent-loop.ts:61, judgment/chat.ts:55, rpc-server.ts:2299, rpc-v3.ts:768). No error in hostlink or agent-session.
- Ad-hoc checks against the real `HostlinkLink` (temp script, deleted): self-stop then `/hostlink on` rebinds and status flips to on; between them `describe()` = `hostlink off: listener stopped; run /hostlink on`, `send()` = `not_configured`; no-tailnet gives exactly one notice and one `start_failed bind_address: spawn` log plus durable status text; listener bind failure gives zero link notices and status `hostlink off: bind failed`; aborted send = `refused`; `off` clears the error; `autoStart` loads the config once.
- M1 on a real `AgentSession` (temp test, deleted): abort during the usage preflight, then `deliver` rejects, `onAdmitted` never ran, no log line, and no `hostlink:incoming` in the transcript.
- Existing regression: `bun test test/agent-session-aside-delivery.test.ts -t "reports false when the agent-initiated turn never dispatches"` passes (1 pass).
- Full hostlink suite is red only on stale test pins owed to HostlinkTests4: config not_object/non-boolean enabled (new intent rule), link no-tailnet notice text, `/hostlink on` failure output (now `describe()`), `systemTailscaleEnv` freeze assignment, and the listener remoteAddress test (a throw is now an address refusal). The R23 gate fails only because the suite exits non-zero.
- m14 argued as accepted: the fixed `[from <peer>] ` prefix plus the escape plus the tool description is the same trust level as IRC, and SPEC 4.2 fixes the template; no harness block added.
- m15 docs (HostlinkIntegration4, 2026-11-30): `packages/coding-agent/CHANGELOG.md` gets three `[Unreleased] / Added` entries (peer_send plus `/hostlink`, the token file, and the model view). New `docs/hostlink.md` covers the config key and its precedence, the token file checks, `/hostlink on|off|status` (including the durable last-failure status), the receive path and admission receipt, the `peer_send` status table, and the accepted risks. New `docs/tools/peer_send.md` follows the per-tool doc convention. `packages/coding-agent/DEVELOPMENT.md` gets a `hostlink/` row and lists `peer_send` in the per-tool reference.

Wave 3 follow-up (HostlinkProtocol4): T23 showed that Bun's `socket.timeout` does not fire after FIN, so a closing half-open peer could hold the fd. `listener.ts` now arms a wall-clock 1 s force-close timer for every closing socket (`terminate()` when it fires), clears it on close/error/timeout, untracks it on stop, and keeps the drain map for a partial last frame. SPEC 5.3/8 say the close grace is wall clock, not the listener clock. New tests for the grace-timer callback (listener 169-170), the closeRawSocket catch (185-187), and the sender timeout handler (165-171) were sent to HostlinkTests4; those are the only remaining line gaps in my files. Latest suite: 147 pass, 5 fail (2 config expectations, 2 link notice texts, the R23 gate), T20 plus T9/T23/drain/deadline all passing.

## Wave 3: review 5 test fixes (HostlinkTests4, 2026-11-30)

Files owned and changed: all nine `test/hostlink-*.test.ts` files, `test/hostlink-helpers.ts`, the new `test/hostlink-coverage.test.ts`, and the new `scripts/hostlink-coverage-gate.ts`. Two scripts were added to `packages/coding-agent/package.json`: `test:hostlink` and `test:hostlink:coverage`.

M5, T20 (REVIEW5 M5): the old mode table had `not_delivered` as a mode whose `deliver` resolved, while the oracle expected a `not_delivered` receipt, and the client called `end()` before reading. T20 now drives one real listener for 10000 seeded runs with a resolve/reject/hang table (receipt `accepted` only for resolve, `not_delivered` only for reject, no receipt for hang), reads the listener's answer before any client end, and covers these events: clock tick before data, tick in the handshake, valid and invalid hello, valid and wrong MAC, blank/over-long/control text, trailing frames, client end, and a listener stop that restarts on a fresh listener. Per run it asserts: at most one delivery and one receipt; zero bytes and no delivery for a non-peer; no `busy` frame on a peer run, so the slot did not leak; a receipt only with a delivery in the same run; the run ends in CLOSED (env close counter); the client observed the close. Floors: `acceptedReceipts > 100`, `notDeliveredReceipts > 100`, `totalDeliveries > 1000`, `clientEndRuns > 100`. The suite reports 166 tests and the floors pass, so the receipt checks are not vacuous.

M6, tests the SPEC required (REVIEW5 M6):
- T22 real session: `test/hostlink-session.test.ts` "T22: a listener assertion stop leaves the real session usable". The listener T22 case no longer calls a fake `prompt`; it asserts the assertion stop, one notice, and that a new start binds again.
- T23 half-open: `test/hostlink-listener.test.ts` "hostlink listener half-open sockets". `test/hostlink-helpers.ts` gains `connectHalfOpen` on `node:net`, because `Bun.connect` has no `allowHalfOpen`. Address refusal resets the client (`sawFin` false, zero bytes, under 500 ms); a busy refusal is readable before the listener's FIN (1 s force close); the deadline closes a silent client and the slot stays free.
- T24 short writes: `test/hostlink-sender.test.ts` "hostlink short writes". A real listener and the real sender run over an in-memory pipe that accepts 4096 bytes per write; a 16384-byte `"` text is delivered once, the msg frame needs several writes, and the reassembled frame carries the full text.
- T18 interrupt: "T18: an interrupt stops only the current turn; the next peer message starts a new turn". `/hostlink off` both sides: `test/hostlink-link.test.ts` "off closes the link for both sides and on opens it again", "returns refused when the tool signal is already aborted", "rebinds after the listener stopped itself and drops the token while off".
- T14 real session: preflight race (abort inside the usage-aware preflight) gives receipt `not_delivered`, no transcript entry, no turn; a session transition refuses admission; the disposed case stays. The dropped-before-append path is the `sendCustomMessage` false resolution the preflight case reaches.
- T19: `test/hostlink-session.test.ts` "hostlink sdk gating" creates a real session through `createAgentSession` with `taskDepth: 1` and `omem.enabled`: no `peer_send`, no link.
- T12: `test/hostlink-config.test.ts` "a sibling YAML file, an overlay file, and a project layer never win"; the global `config.yml` wins.
- T9: "refuses a line after msg before injection and ignores bytes after injection starts" (deterministic, both sides of the injection boundary).
- T11: the listener log scan stays; `test/hostlink-link.test.ts` adds "logs a rejected injection through the provided sink and never the text".
- R23: `scripts/hostlink-coverage-gate.ts` runs only the hostlink tests with lcov, parses `SF:`/`DA:` counts, prints one row per gated file, and exits 1 when a gated file is missing or below 100% lines. `test/hostlink-coverage.test.ts` runs the gate inside the normal `bun test ./test/hostlink-*.test.ts` run and unit-tests the verdict (a 1/2 file fails, missing files fail). The gate run itself excludes the coverage test file.

Test-file minors fixed: m11 (`systemTailscaleEnv` is frozen; the test uses `Object.isFrozen` and a spread copy through `resolveBindAddressWithEnv`; `resolveBindAddress` is exercised once, tolerantly), m16 (the FIFO test fails when `mkfifo` fails instead of returning), and the old expectations that draft 7 moved: a throwing or non-string `remoteAddress` is an address refusal (listener stays in operation, socket terminated, one log line), the busy path ends with FIN plus the 1 s force close, and the no-tailnet notice is "hostlink off: no tailnet address; start Tailscale and run /hostlink on".

New source-contract tests also cover the draft 7/8 lines Protocol4 reported as uncovered: the closing-socket grace timer (fake timers on a fake socket), the `closeRawSocket` catch, the deadline callback catch, the `onOpen` catch, the `onDrain` catch, the 64 closing-socket cap, and the sender's socket `timeout` handler with a throwing `terminate`.

Not covered by these tests: the live tailnet runs L1-L3, and the sdk notice timing itself (the notice can precede the first UI subscriber). M2 is pinned through the durable `describe()`/`lastError` surface at both the link level and a real omem session with a 0644 token.

Results (2026-11-30):
- `bun test ./test/hostlink-*.test.ts`: 166 pass, 0 fail, 533 expect() calls, 10 files, about 4.2 s.
- `bun test --coverage ./test/hostlink-*.test.ts` lines: address 100.00, assert 100.00, clock 100.00, command 100.00, config 100.00, constants 100.00, crypto 100.00, injection 100.00, link 100.00, listener 100.00, log 100.00, protocol 100.00, seams 100.00, sender 100.00, state-machine 100.00, token 100.00, tool 100.00, writer 100.00.
- `bun scripts/hostlink-coverage-gate.ts`: protocol 117/117, token 54/54, address 66/66, crypto 34/34, listener 293/293, sender 114/114, state-machine 29/29, injection 44/44; exit 0.
- `bun run check:types`: only the four known preexisting failures (agent-loop.ts:61, judgment/chat.ts:55, rpc-server.ts:2299, rpc-v3.ts:768).
- `oxlint` and `oxfmt --check` on the hostlink test files and the gate script: clean.
