# Review 6: hostlink code (item #43), after wave 3

ready to merge: no

Verdict: not ready. Critical 0, major 1, minor 11.

Reviewer: adversarial review, read-only. Statements about runtime behavior that I did not observe are marked `[INFERENCE]`.

## Two limits of this review (read first)

1. The two commands were not run. This session has no shell tool. The tool set is read, grep, glob, dialectic, and a write tool that is limited to `local://`. I did not run `bun test ./test/hostlink-*.test.ts` and I did not run `bun scripts/hostlink-coverage-gate.ts`. I have no observed output to quote. The main agent must run the two commands.
2. This file is not at `cheisms/hostlink/REVIEW6.md`. The write tool refused that path ("Other filesystem paths are refused"). The file is at `local://REVIEW6.md`. Copy it to `cheisms/hostlink/REVIEW6.md`.

Output that the builder recorded in `cheisms/hostlink/BUILD.md:321, 323`. Not observed by me:

```text
- `bun test ./test/hostlink-*.test.ts`: 166 pass, 0 fail, 533 expect() calls, 10 files, about 4.2 s.
- `bun scripts/hostlink-coverage-gate.ts`: protocol 117/117, token 54/54, address 66/66, crypto 34/34, listener 293/293, sender 114/114, state-machine 29/29, injection 44/44; exit 0.
```

Read: SPEC.md draft 7, BUILD.md, REVIEW5.md, HANDOFF.md, all 18 files in `packages/coding-agent/src/hostlink/`, the hook in `src/session/agent-session.ts` (10871-10957, 11058-11290, 7357-7393, 3791-3804), `src/session/messages.ts:1186-1210`, `src/session/harness-tags.ts`, `src/session/queued-messages.ts`, `src/session/omem-mode.ts:1-460`, `src/sdk.ts:2984-3081, 4791-4792, 5425-5441`, `packages/agent/src/agent.ts:1735-1783, 1901-1925`, `packages/agent/src/compaction/messages.ts:214-232`, all 10 `test/hostlink-*.test.ts` files, `test/hostlink-helpers.ts`, `scripts/hostlink-coverage-gate.ts`, `docs/hostlink.md`, `docs/tools/peer_send.md`, the CHANGELOG entries, `node_modules/bun-types/bun.d.ts:6500-6568, 7040-7053`.

Paths are relative to `packages/coding-agent/` unless they start with `cheisms/`, `docs/`, `packages/`, or `node_modules/`.

Binding decisions not challenged: port 47600, fork location, no turn cap, `not_delivered` on refusal, `accepted` only after admission, `/hostlink off` ends the call for both sides, interrupt stops only the turn, no approval for `peer_send`, bind once with no retry, 100% line coverage on the handshake files.

## Critical

None.

No AL2 breach found. Checked again after wave 3 and found correct:
- Address check runs before the busy check and before any write: `src/hostlink/listener.ts:305-336`. A missing, throwing, or non-string source address is a refusal: `:311-325`.
- The three MACs bind `L`, both nonces, and a distinct label. No label is a prefix of another label. Only the last field has a variable length: `src/hostlink/crypto.ts:10-55`.
- The sender sends `msg` only after the challenge MAC passes with `peerAddress` as `L`: `src/hostlink/sender.ts:97-113`. An error frame after the text gives `unknown`: `:91-96`.
- Compare is `timingSafeEqual` on equal lengths: `src/hostlink/crypto.ts:57-59`.
- A recorded `msg` fails on a new connection because the `msg` MAC binds the new `snonce`. The test uses the same `cnonce` and a real second handshake: `test/hostlink-listener.test.ts:487-506`.
- No MAC oracle exists for a process without the token. The sender computes a `msg` MAC only after it checked a challenge MAC. The listener computes challenge and receipt MACs under other labels.
- The parser takes own keys only, exact key count, exact field types: `src/hostlink/protocol.ts:77-104`. `__proto__` and `constructor` as `type` fail `Object.hasOwn`.
- Trailing bytes before injection refuse the message: `src/hostlink/listener.ts:387-391`.
- Token read: parent `stat`, `O_NOFOLLOW | O_NONBLOCK`, `fstat` type, owner, mode, size, bounded read: `src/hostlink/token.ts:60-93`.
- Model view: `hostlink:incoming` gives `role: "user"`, `attribution: "agent"`: `src/session/messages.ts:1194-1203`. The message has no `user` attribution, so `#prepareUserAuthoredWake` runs no `before_agent_start` work for peer text: `src/session/queued-messages.ts:62-72`, `src/session/agent-session.ts:10927`.
- Config comes from the raw global file only: `src/hostlink/config.ts:65-83`.

## Major

### M1. The omem session does not know `hostlink:incoming`. Peer messages never enter the omem chat, and in two paths the model never sees a message that got receipt `accepted`

Hostlink runs only in the omem session (`src/sdk.ts:2988`, `5425-5441`). In that session `OmemMode.transform` builds each model request (`src/sdk.ts:4791-4792`).

Code facts:
- The turn head is the last `role === "user"` message that is not steering, or an omem session notice that starts a turn: `src/session/omem-mode.ts:322-331`. `hostlink:incoming` has `role: "custom"` and is not a session notice (`:180-182`).
- The request is `[view, turn head, ...messages after the turn head]`: `src/session/omem-mode.ts:400`. Messages before the turn head are not sent.
- The log loop writes only `user` messages and session notices to the omem store: `src/session/omem-mode.ts:388-399`.
- `observe` writes only assistant messages and tool results: `src/session/omem-mode.ts:424-460`.
- `src/session/omem-mode.ts` does not name `hostlink`. Omem session notices use the same delivery options as hostlink (`src/sdk.ts:3070-3076`) and have explicit support in these three places. Hostlink has none.

Failure modes `[INFERENCE]` from the code above, not run:
1. Normal path, session idle. The peer message starts a turn. The turn head stays the last real user message. The view is not rebuilt. The model sees the old user message again with the head "Turn: the user's new message:", then the old answer, then the peer text. The peer text is never written to the omem store. After the next user message the view has the agent's answers to the peer and no record of what the peer said.
2. Unattended use (SPEC 4.3: "The two agents may collaborate unattended"). No user message arrives, so the turn head never moves. Each peer message and each answer stays in the raw tail of every later request. The request grows with each exchange and omem never summarizes it.
3. Plan mode (SPEC 4.3, `{nextTurn, triggerTurn: false}`). The message is appended with no turn (`src/session/agent-session.ts:11203-11212`). The next user message becomes the turn head. The peer message is before the turn head and is not in the omem store. The model never sees it. The sender got `accepted`.
4. A peer message that was queued as a follow-up and then recorded without a turn after an interrupt takes the same path as item 3.
5. A fresh omem session with no user message yet: `promptIndex` is -1 and `transform` returns the messages unchanged (`src/session/omem-mode.ts:332`). The request for the peer turn has no omem view.

Why the tests do not show it: no `test/hostlink-*.test.ts` file uses `OmemMode` or `transform`. The real-session tests build a bare `AgentSession` with no omem (`test/hostlink-session.test.ts:103-151`). The only omem session in the suite checks the start failure text (`:360-407`). Live check L1 (SPEC R24) passes with this defect, because the message is visible in the turn that it starts.

This is the AL5 defect of SPEC 2 ("a message is lost") with a false success status in paths 3 and 4, and it is in the main use case in paths 1 and 2.

Fix direction: give `hostlink:incoming` the same three treatments that the omem session notice has (turn head when it follows a finished turn, a log line in the omem store under a kind that is not `user`, and no silent drop when it is before the next turn head). Add a test with a real `OmemMode` for: idle peer turn, two peer turns with no user message between them, plan mode then a user turn.

## Minor

### m1. The sender has no wall-clock force close. REVIEW5 m12 is still open by the SPEC's own statement
- `src/hostlink/sender.ts:57-65`: `finish` calls `writer.end()`. `src/hostlink/writer.ts:34-45, 73-80` arms `socket.timeout(1)` and calls `socket.end()`.
- `src/hostlink/sender.ts:164-172`: the only force close is the socket `timeout` handler.
- SPEC 5.3: "Bun's socket timeout was not observed to fire after FIN, so the timer is what guarantees the fd leaves." The listener got that timer (`src/hostlink/listener.ts:166-179`). The sender did not.
- `node_modules/bun-types/bun.d.ts:6500-6501`: after `end` "the socket remains readable until the remote end also closes its write side or the connection is terminated".
- Failure mode `[INFERENCE]`: a peer process that accepts and does not close (a stopped omp process, or another process that holds the peer port) keeps one sender fd for each `peer_send`. The count is bounded by the tool call rate and it ends when the peer process closes or exits.
- The test calls the handler by hand on a fake socket: `test/hostlink-sender.test.ts:536-560`. No test uses a real server that does not close.
- Fix: one wall-clock `terminate` timer in `finish`, same as the listener, or one real-socket test that shows the sender socket closes with a server that never closes.

### m2. `accepted` is still possible for a message that the session then drops: `onAdmitted` fires after `agent.prompt` is called, not after the run takes the message
- `src/session/agent-session.ts:10895-10896`: `const run = this.agent.prompt(...)`, then `options?.onAdmitted?.()` with no check.
- `packages/agent/src/agent.ts:1743-1748`: `prompt` is `async`. It rejects with `AgentBusyError` when the agent streams, and with "No model configured" when no model is set. Both happen before the message enters the run. The promise is already rejected when `onAdmitted` fires.
- The user prompt path has a model check (`src/session/agent-session.ts:9670-9674`). The agent-initiated path has none.
- Failure mode `[INFERENCE]`: an omem session with no model gives `accepted` for each peer message. The message is not in the transcript. The only trace is one `injection_failed` log line (`src/hostlink/injection.ts:90`).
- This touches the binding decision "accepted only after admission". The preflight case of REVIEW5 M1 is fixed. This case is the remainder.
- Fix: fire `onAdmitted` only when `this.agent.state.isStreaming` is true after the call, or check the model before the call. Add the no-model case to T14.

### m3. `/hostlink off` does not cancel an admission that is in progress
- `src/hostlink/link.ts:157-170` stops the listener and aborts senders. `src/hostlink/listener.ts:430-438` closes the connection. `src/hostlink/injection.ts:44-93` has no abort input.
- `src/session/agent-session.ts:11115-11124`: a turn-triggering message waits for context replacement with no time limit.
- Failure mode `[INFERENCE]`: a peer message arrives during a compaction. The user runs `/hostlink off`. The compaction ends. The message is admitted and starts a turn while the status is `hostlink off`. This is against D1 as the user sees it. Only a message that passed the MAC check before the off can do this.
- Fix: give `deliver` the link abort signal and drop the message when it is aborted before admission.

### m4. T12 does not test a `--config` overlay or a runtime override. REVIEW5 M6 row T12 is not fixed
`test/hostlink-config.test.ts:93-121` writes a file named `overlay.yml` and a project `config.yml`, then calls `loadHostlinkConfig(agentDir)`. That function reads only `config.yml` and `config.yaml` by construction, so the test cannot fail. No test sets a `hostlink` key through `Settings`, a `--config` overlay, or a runtime override and then starts a session. SPEC R12 names those three.

### m5. T19 has no positive control
`test/hostlink-session.test.ts:329-358` asserts that a subagent session has no `peer_send`. No test asserts that an omem main session has it. `test/hostlink-session.test.ts:360-407` builds that session and checks the link only. If the registration at `src/sdk.ts:3078-3081` breaks, all tests pass.

### m6. The T8 key-set oracle cannot fail
`test/hostlink-protocol.test.ts:236-240` compares the keys of `parsed.frame` with the expected set. `parseFrame` builds `parsed.frame` itself with exactly those keys (`src/hostlink/protocol.ts:85-104`). If the parser accepted a line with an extra key, this check passes. The fixed cases at `test/hostlink-protocol.test.ts:55-56` do cover the extra key and the missing key. The fuzz adds no evidence for that rule. Fix: compare `Object.keys(JSON.parse(line))` with the expected set for each accepted line.

### m7. Tests that exist for line coverage and assert nothing useful; one runs the real Tailscale binary
- `test/hostlink-listener.test.ts:888-892`: `await resolveBindAddress()` runs the real `tailscale ip -4` (on pq9 the app binary) and asserts `typeof resolved.ok === "boolean"`. SPEC 9 says T1-T24 run "without a tailnet connection". The result depends on the machine and can take 2 s.
- `test/hostlink-sender.test.ts:527-533`: starts a second send, calls `clearTimeout({ id: 0 })`, asserts `expect(late).toBeDefined()`, and leaves the promise pending.
- `test/hostlink-link.test.ts:405-425`: "falls back to the logger" has no `expect`.
The R23 gate counts these lines as covered.

### m8. T23 cannot show that the grace timer is what releases the socket
- `test/hostlink-listener.test.ts:812-815`: `waitFor` runs at most 200 `setImmediate` turns. `:840` and `:863` use it to wait for the server-side close after a FIN to a half-open client.
- The grace timer is 1 s of wall clock (`src/hostlink/listener.ts:156, 168-171`). `[INFERENCE]` 200 `setImmediate` turns end long before 1 s. If these tests pass, the close did not come from the grace timer, and the statement in SPEC 5.3 that the timer "guarantees the fd leaves" has no test. If the close does need the timer, these tests fail on time.
- `:827` asserts `< 500` ms of wall clock. This can fail on a loaded machine.
- Fix: one test with a real half-open client that counts the open server sockets after the FIN and again after 1 s. The same check decides m1.

### m9. Doc and code do not agree
- `cheisms/hostlink/BUILD.md:244`: "`remoteAddress` returns "" for a non-string address". `src/hostlink/seams.ts:32` still calls `.replace` with no check. The behavior is safe because the listener catches the throw (`src/hostlink/listener.ts:311-319`).
- SPEC 5.2 and SPEC 7 say "one notice" for a config or token failure. At session start that notice has no subscriber (SPEC 4.4 says so). `docs/hostlink.md` has the same two statements. The durable surface is `/hostlink status` and the log line only.
- `docs/hostlink.md` ("Sending") and SPEC 4.1: "one model turn cannot queue two peer messages". `[INFERENCE]` Two `peer_send` calls that run one after the other in one turn are both delivered. Only calls that overlap get `busy`.
- `cheisms/hostlink/BUILD.md:316` names "draft 7/8". No draft 8 exists.

### m10. The memory bound of SPEC 3 does not hold for small data blocks
`src/hostlink/protocol.ts:152, 165` stores one `Uint8Array` copy for each data block. A peer-address client that sends 131072 bytes in 1-byte blocks makes 131072 array objects for one connection. `[INFERENCE]` That is several MiB, not "less than 1 MiB". The 5 s deadline and the single slot bound it. Fix: copy into one preallocated 131072-byte buffer, or change the SPEC number.

### m11. The 64-socket cap can terminate the socket that carries a receipt
`src/hostlink/listener.ts:173-178` removes the oldest entry of `closing`. That map also holds the socket of the last real connection while its receipt is in flight (`:193-198`). 64 `busy` connections from the peer host inside 1 s terminate that socket. `[INFERENCE]` The sender then gets `unknown` for a message that was admitted. Denial of service from the peer host is an accepted risk; a wrong status for an admitted message is not in that list. Fix: evict only entries with no writer.

## Optional improvements (not defects)
- m14 of REVIEW5 (no harness envelope around peer text) is not changed. BUILD.md says it is "accepted". No user decision in SPEC 11 covers it.
- `peer_send` has `loadMode: "essential"` (`src/hostlink/tool.ts:50`) and is registered in each omem session, also on a host with no `hostlink` config. Each request of each omem session pays for the description. Registration after a valid config would remove that cost.
- `test/hostlink-coverage.test.ts:31-48` runs the other 9 test files again in a child process inside each `bun test ./test/hostlink-*.test.ts` run. The suite runs twice, T20 included.
- `test/hostlink-listener.test.ts:705-706`: `settle` maps a rejection to `true`, so "a peer connection got no answer" passes when the listener closed with no reply.
- `test/hostlink-session.test.ts:261-264`: the preflight test depends on the number of microtask turns between `#beginInFlight` and `agent.prompt`. It fails, and does not pass falsely, if that number changes.
- The grace timers at `src/hostlink/listener.ts:168` are not `unref`'d, and they use the wall clock while the deadline uses the env clock.

## REVIEW5 item status

| Id | State | Evidence |
|---|---|---|
| M1 `accepted` before the preflight | Fixed for the preflight. One other false `accepted` path remains (m2). | `src/session/agent-session.ts:10882-10896`: `onAdmitted` is after the preflight and after `#prepareUserAuthoredWake`. Real-session test: `test/hostlink-session.test.ts:248-277` (abort inside the preflight, receipt `not_delivered`, zero stream calls, no transcript entry). |
| M2 start failure notices lost | Fixed by the status option. The notice itself is still lost for config and token failures at session start (m9). | `src/hostlink/link.ts:223-228` logs `start_failed <reason>` and keeps `#lastError`; `:75-82` prints it. Tests: `test/hostlink-session.test.ts:360-407`, `test/hostlink-link.test.ts:136-151`. |
| M3 `/hostlink on` after a self-stop | Fixed. | `src/hostlink/link.ts:208-217` drops the stopped listener and the token; `:113` calls it before the bind. Test: `test/hostlink-link.test.ts:275-310`. The drop is lazy: the token stays until the next `describe`, `send`, or `start`. |
| M4 refused sockets kept 1 s with no limit | Fixed. | `src/hostlink/listener.ts:307-309, 321-324` terminate at once. Busy sockets are capped at 64 (`:155, 173-178`). Tests: `test/hostlink-listener.test.ts:1019`, `:1087`. New side effect: m11. |
| M5 T20 oracle | Fixed. | `test/hostlink-listener.test.ts:550-772`: modes are resolve, reject, hang; the client reads before the end; floors at `:766-769`; no `busy` on a peer run at `:736-740`; stop events at `:700-702`. |
| M6 T22 | Fixed. | `test/hostlink-session.test.ts:310-325` uses a real session and a real `prompt`. |
| M6 T23 | Present. The evidence is weak for the grace timer (m8). | `test/hostlink-listener.test.ts:775-872`. |
| M6 T24 | Fixed. | `test/hostlink-sender.test.ts:650-733`: real listener and real sender over a 4096-byte pipe, delivered once, short writes > 0. |
| M6 T18 | Fixed. | `test/hostlink-session.test.ts:294-308`. |
| M6 T14 | Fixed for preflight, transition, disposed. The no-model case is missing (m2). | `test/hostlink-session.test.ts:248-292`. |
| M6 T19 | Partly fixed. No positive control (m5). | `test/hostlink-session.test.ts:329-358`. |
| M6 T12 | Not fixed. The new test is a tautology (m4). | `test/hostlink-config.test.ts:93-121`. |
| M6 T11 | Partial, as before. | Listener scan of two connections (`test/hostlink-listener.test.ts:407-434`), link log sink (`test/hostlink-link.test.ts:393-403`), tool result (`:446-460`). No scan over the T3-T9 runs. |
| M6 T9 | Fixed. | `test/hostlink-listener.test.ts:445-484`. |
| M6 R23 gate | Present. Not run by me. | `scripts/hostlink-coverage-gate.ts`, `test/hostlink-coverage.test.ts`. A missing or zero-line gated file fails. |
| m1 drain after close | Fixed. | `src/hostlink/listener.ts:193-198, 401-409`; test `test/hostlink-listener.test.ts:1140`. |
| m2 two bind notices | Fixed. | `src/hostlink/link.ts:146` passes `notice = false`; `test/hostlink-link.test.ts:153-171`. |
| m3 no-tailnet text | Fixed. | `src/hostlink/link.ts:33`. |
| m4 `invalid_text` after the text | Fixed in the SPEC (4.1, 5.4). | Code unchanged: `src/hostlink/sender.ts:91-96`. |
| m5 aborted call | Fixed. | `src/hostlink/link.ts:181`. |
| m6 log label and codes | Fixed. | `src/hostlink/link.ts:230-236`; `src/hostlink/listener.ts:350`. |
| m7 missing `remoteAddress` | Fixed in the listener. `seams.ts` is unchanged, against BUILD.md (m9). | `src/hostlink/listener.ts:311-325`. |
| m8 deadline callback | Fixed. | `src/hostlink/listener.ts:347-355`. |
| m9 config edge cases | Fixed. | `src/hostlink/config.ts:36-39, 78-79`; SPEC 5.1 and 4.4 state the `/hostlink on` rule. |
| m10 sync file work twice | Fixed. | `src/hostlink/link.ts:88-97`; `src/hostlink/address.ts:71-74`. |
| m11 env objects not frozen | Fixed for the three env objects. `systemClock` is exported and not frozen (`src/hostlink/clock.ts:18-22`), and `systemTailscaleEnv.clock` points to it (`src/hostlink/address.ts:69`). | `src/hostlink/seams.ts:35`, `src/hostlink/token.ts:56`, `src/hostlink/address.ts:68`. |
| m12 sender force close | Partly fixed. A late open is terminated (`src/hostlink/sender.ts:130-140`). The force close after FIN still depends on the Bun timeout (m1). | |
| m13 user policy `prompt` | Fixed in the SPEC (4.1) and in `docs/tools/peer_send.md`. | |
| m14 no harness envelope | Not changed. | See optional improvements. |
| m15 docs and CHANGELOG | Fixed. | `docs/hostlink.md`, `docs/tools/peer_send.md`, `CHANGELOG.md:7-9`, `DEVELOPMENT.md:98, 141`. New drift: m9. |
| m16 FIFO test | Fixed. | `test/hostlink-token.test.ts:209-215`. |

## Checks for the main agent

1. Run `bun test ./test/hostlink-*.test.ts` and `bun scripts/hostlink-coverage-gate.ts` from `packages/coding-agent` and record the output. I did not run them.
2. After the M1 fix: a test with a real `OmemMode.transform` for the three cases named in M1.
3. One real-socket check of what Bun does to the fd after `end()` when the remote side does not close. The answer decides m1 and m8 together.
