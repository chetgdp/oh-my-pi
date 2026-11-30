# Review 5: hostlink code (item #43)

ready to merge: no

Reviewer: adversarial review, read-only. I did not run builds, tests, linters, or live tailnet commands. Statements about runtime behavior that I did not observe are marked `[INFERENCE]`.

Read: SPEC.md draft 6, BUILD.md, REVIEW4.md, all 18 files in `packages/coding-agent/src/hostlink/`, the hook edits in `sdk.ts`, `session/messages.ts`, `session/agent-session.ts`, `slash-commands/builtin-registry.ts`, `tools/approval.ts`, all 9 `test/hostlink-*.test.ts` files and `test/hostlink-helpers.ts`, `node_modules/bun-types/bun.d.ts` (socket docs).

Paths below are relative to `packages/coding-agent/` unless they start with `cheisms/`.

User decisions not challenged: port 47600, fork location, no turn cap, `not_delivered` on refusal, `/hostlink off` ends the call for both sides, no approval for `peer_send`, bind once with no retry.

## Verdict

No AL2 breach found. The address check, the handshake, the MAC labels, the nonce binding, the token file read, the text check, and the escape agree with SPEC 6.3, 5.2, 5.4, and 4.2.

Not ready. Reasons:
1. `accepted` is still sent for a message that the session then drops (M1). This is REVIEW4 M2 again on the idle path.
2. Start failure notices at session start reach no consumer and are not logged (M2).
3. `/hostlink on` reports success and does nothing after the listener stopped itself (M3).
4. Part of the AL2 test evidence is vacuous or missing (M5, M6), and BUILD.md states that it exists.

## Critical

None.

Checked and found correct:
- Address check runs before the busy check and before any write: `src/hostlink/listener.ts:267-282`.
- Listener MAC, msg MAC, and receipt MAC bind `L`, both nonces, and a distinct label: `src/hostlink/crypto.ts:33-55`. No label is a prefix of another label. Only the last field has a variable length.
- Sender sends `msg` only after the challenge MAC passes with `peerAddress` as `L`: `src/hostlink/sender.ts:98-112`.
- MAC compare is `timingSafeEqual` on equal lengths: `src/hostlink/crypto.ts:57-59`.
- A pipelined `hello` + `msg` fails, because the `msg` MAC needs the fresh `snonce`: `src/hostlink/listener.ts:203-215`.
- Trailing bytes before injection refuse the message; bytes after injection starts are ignored: `src/hostlink/listener.ts:317,330-333`.
- Token read: parent `stat`, `O_NOFOLLOW | O_NONBLOCK`, `fstat` type/owner/mode/size, bounded read: `src/hostlink/token.ts:60-93`.
- Model view: `hostlink:incoming` maps to `role: "user"`, `attribution: "agent"`: `src/session/messages.ts:1194-1203`.
- Config comes from the raw global file only: `src/hostlink/config.ts:64-82`.
- The omem tests pass a temp `agentDir` (`test/omem-session.test.ts:78,155,195,692`), so they do not read the real hostlink config or bind port 47600.
- A failure later in `createAgentSession` disposes the session, and the link disposer was added before the start: `src/sdk.ts:5436-5441`, `6173-6176`.

## Major

### M1. `accepted` is sent before the usage preflight; a preflight denial drops the message

- Code: `src/session/agent-session.ts:10874-10890`. `#promptAgentInitiatedMessage` calls `options?.onAdmitted?.()` at 10877, directly after `#beginInFlight()`. The preflight runs after that at 10882. The message enters the transcript only at `this.agent.prompt(...)` at 10890.
- The comment at 10875-10876 says it: "a later preflight failure still settles the turn, but the sender has already been told `accepted`".
- `#runUsageAwarePreflight` (`agent-session.ts:7364-7393`) returns `false` on abort and rethrows the fallback error. On both paths the message is not appended and not recorded.
- SPEC 4.1 lists "a preflight denial" under `not_delivered`. SPEC 4.2 says `deliver` rejects on "a preflight denial". SPEC 0 defines admitted as "The session took the message into its queue or transcript". At 10877 the message is in neither.
- Failure mode: idle peer session with the usage limit reached, unattended. Each peer message gets receipt `accepted`. The message is not in the transcript. The sender agent does not resend. The only trace is `injection_failed` (`src/hostlink/injection.ts:90`) and only when the preflight throws. When it returns `false`, there is no log line.
- This is the common path: idle session, plan mode off, `{followUp, triggerTurn: true}` (`agent-session.ts:11251`).
- No test covers it. `test/hostlink-session.test.ts` has no preflight case. R14 requires "a rejected admission returns `not_delivered`" with a real session.
- Fix options: call `onAdmitted` after the preflight passes, or record the message with `#recordWithoutTurn` when the preflight denies so that `accepted` is true. Add the real-session test.

### M2. Start failure notices at session start reach no consumer, and the failure is not logged

- `src/sdk.ts:5441` calls `void hostlink.autoStart()` inside `createAgentSession`. An async function runs synchronously to its first `await`. The first `await` on the start path is the tailscale call at `src/hostlink/link.ts:103`.
- Before that point, synchronously: invalid config notice (`link.ts:71`), token failure notice (`link.ts:100`).
- `emitNotice` is `this.#emit(...)` with no buffer: `src/session/agent-session.ts:3994-3996`, `3948-3951`. At `sdk.ts:5441` the only subscriber is the omem observer (`sdk.ts:5426`). The caller gets the session object only at the `return` near `sdk.ts:6163`, so no UI or RPC consumer can be subscribed.
- `#fail` (`link.ts:179-182`) sends the notice only. It writes no log line.
- Failure mode: the user copies the token with plain `scp` (mode 0644, the case SPEC 5.2 names). The session starts. No notice shows. No log line exists. `/hostlink status` prints `hostlink off` with no reason. SPEC 5.1, 5.2, and 7 require one notice.
- `[INFERENCE]` The no-tailnet and bind-failure notices fire after one short child process and can also fire before the TUI subscribes.
- No test covers the `sdk.ts` wiring (see M6).
- Fix: log each start failure with the reason code, and deliver the notice after a consumer exists (keep the last start result in the link and show it in `/hostlink status`, or emit from a point after startup).

### M3. `/hostlink on` returns success and does nothing after the listener stopped itself

- `src/hostlink/listener.ts:117-121`: an assertion failure calls the listener's own `stop()`. The link object is not told.
- `src/hostlink/link.ts:92`: `if (this.#listener !== undefined) return { ok: true };`. The stopped listener object is still in `#listener`.
- `src/hostlink/command.ts:33-35`: the command prints `link.describe()`, which is `hostlink off`, and returns `failed: false`.
- Failure mode: after one assertion stop, `/hostlink on` does not bind. The user must know to run `/hostlink off` first. SPEC 4.4 says `/hostlink on` is "one new start attempt".
- Second effect: `#token` stays set while the link is off (`link.ts:128`, cleared only in `stop()` at 141). SPEC 0 defines link off as "no token is held".
- Any exception in a socket handler takes this path, not only real assertions (`listener.ts:301-303`, `338-340`, `246-248`). `test/hostlink-listener.test.ts:786-799` pins this for a throwing `remoteAddress`.
- No test covers recovery after a self-stop.
- Fix: test `isInOperation()` at `link.ts:92`, or give the listener an `onStopped` callback that clears the link state.

### M4. Refused sockets are kept for up to 1 s each with no count limit

- `src/hostlink/listener.ts:149-160`: `finishRawSocket` calls `socket.end()` and `socket.timeout(1)`. It is used for a non-peer source (`:268-271`), for busy (`:273-281`), and after stop (`:263-265`).
- These sockets are not in `connections`. Nothing counts them. Nothing limits them.
- Failure mode: a host that can reach the port (any tailnet node that the ACL permits, or a local process) opens connections and does not close its side. Each one holds one fd in the omp process for 1 s. `[INFERENCE]` At a few thousand connections per second the session process reaches its fd limit, and file reads, child processes, and provider sockets fail. SPEC 2 accepts denial of service of the link slot from the peer host only. This is the whole session process, and from non-peer hosts too.
- SPEC 6.2 step 1 says "closes the connection with no reply". No grace period is needed there.
- Fix: `terminate()` at once for a non-peer source and after stop. For busy, write the frame and terminate, or cap the number of sockets in the closing state.

### M5. T20 has a wrong oracle, so its receipt checks cannot run in at least one mode

- `test/hostlink-listener.test.ts:551-553`: `deliveryMode` is one of `accepted`, `not_delivered`, `reject`, `hang`.
- `:526-528`: `deliver` throws only for `reject` and hangs only for `hang`. For `not_delivered` it resolves. The listener then must send `accepted` (`src/hostlink/listener.ts:253`).
- `:626-627`: the oracle expects `not_delivered` for every mode that is not `accepted`.
- So one of these is true: T20 fails, or no run in mode `not_delivered` ever sees a receipt. BUILD.md says T20 passes. About 25% of 10000 runs use that mode.
- `[INFERENCE]` No run sees a receipt. The client calls `peer.end()` at `:598` before it reads, in every run.
- The test has no floor on observed receipts or deliveries. T8 has one (`test/hostlink-protocol.test.ts:248`). T20 does not.
- R20 items with no assertion: "the run ends in `CLOSED`", "the slot is free for the next connection" (a `busy` frame on the next run passes every check), and the `stop` event (never generated).
- T20 is named AL2 evidence in SPEC 2. BUILD.md step D states "receipt only after a delivery and with the status implied by the deliver result".
- Fix: correct the mode table, read the reply before `peer.end()`, add floors for deliveries and receipts per mode, assert no `busy` frame on a peer run, add `stop` events.

### M6. Tests that the SPEC requires are missing or vacuous, and BUILD.md reports them as done

| SPEC check | State | Evidence |
|---|---|---|
| T22 "session still accepts a prompt" | Vacuous | `test/hostlink-listener.test.ts:299-300` builds `{ prompt: async () => "ok" }` and calls it. No session is involved. |
| T23 half-open client cannot keep the fd (address refusal, busy refusal, deadline) | Missing | No `allowHalfOpen` in any `test/hostlink-*.test.ts`. Real-socket tests use a default client that closes on FIN. Fake-socket tests reach `terminate` only by making `end` throw (`:757-783`). |
| T24 16384 `"` characters through a 4 KiB-per-write socket, delivered once | Missing | `test/hostlink-writer.test.ts` uses frames of 4 to 7 bytes. No sender or listener test uses a short-write socket. |
| T18 interrupt stops the turn only; `/hostlink off` both sides (real session) | Missing | `test/hostlink-session.test.ts` has no interrupt or abort case. |
| T14 real session: transition, rejected admission, drop before append | Missing | Only fake-session cases in `test/hostlink-injection.test.ts`. Real-session cases: admission during a turn, disposed. |
| T19 subagent session has no `peer_send` and no listener | Missing | `test/hostlink-session.test.ts:104-110` builds a bare `AgentSession` and builds the tool by hand. No test references the `sdk.ts` wiring (`sdk.ts:3078`, `5429-5441`). |
| T12 `--config` overlay and runtime override | Missing | `test/hostlink-config.test.ts` has the project layer case only. |
| T11 scan of tool results and of T3-T9 runs | Partial | `test/hostlink-listener.test.ts:381-408` scans listener logs and notices of two connections. |
| T9 bytes after injection starts are ignored | Missing | No deterministic test. REVIEW4 m4 is still open. |
| R23 "fail if any listed file is below 100% lines" | Manual | No coverage threshold or script in `package.json` or `bunfig.toml`. |

100% line coverage (BUILD.md step D) does not show these behaviors. The `sdk.ts`, `agent-session.ts`, and `messages.ts` edits are outside the R23 file list.

## Minor

### m1. Listener drain is dead after close; a short write of the last frame is not completed
`src/hostlink/listener.ts:123-130` removes the connection from the map, then `:136` calls `writer.end()`. `onDrain` (`:343-346`) looks the socket up in the map and finds nothing. If the receipt or error frame is written in part (`src/hostlink/writer.ts:50-61`), the remainder is never sent and `socket.end()` is never called; the 1 s timeout terminates the socket. Sender result: `unknown`. `[INFERENCE]` Not reachable in practice for a 120-byte frame. The comment at `listener.ts:132` ("Flush queued frames") is not true for this case. T24 would show it.

### m2. Two `bind failed` notices for one bind failure
`src/hostlink/listener.ts:392` sends the notice. `src/hostlink/link.ts:125` sends it again; the listener got `notice: this.#notice` at `link.ts:118`. SPEC 7 says one notice. The listener test (`test/hostlink-listener.test.ts:362-379`) and the link test (fake `listen`) each see one, so no test sees two.

### m3. The no-tailnet notice contradicts D3
`src/hostlink/link.ts:32`: "restart the session after tailscale is up". SPEC 7 and D3: start Tailscale and run `/hostlink on`. `test/hostlink-link.test.ts:148-150` pins the wrong text.

### m4. `invalid_text` from the listener gives `unknown` at the sender
`src/hostlink/sender.ts:92`. SPEC 5.4 says "Sender status: `invalid_text`". SPEC 4.1 says "or the listener refused it". `test/hostlink-sender.test.ts:259-262` pins `invalid_text` before the text as `refused`. The code is the safer choice (the frame has no MAC). Change the SPEC or the code so that they agree.

### m5. A tool call that is already aborted returns `not_configured`
`src/hostlink/link.ts:158`. SPEC 7 says `refused`. The sender returns `refused` for the same case (`src/hostlink/sender.ts:45`).

### m6. Log label and reason codes are misleading
`src/hostlink/link.ts:189` logs every line as "hostlink refused connection", including `hostlink delivery rejected` and `injection_failed`. `src/hostlink/listener.ts:295` logs `refused deadline` also when the deadline fires in the admission wait, where the message can still be admitted.

### m7. A missing `remoteAddress` stops the listener for good
`src/hostlink/seams.ts:31` calls `.replace` on `socket.remoteAddress` with no check. A throw goes to `failAssertion` (`listener.ts:301-303`) and then M3 applies. `[INFERENCE]` If Bun gives `undefined` for a connection that was reset before `open` runs, one unauthenticated connection turns the link off. Treat a non-string address as an address refusal.

### m8. The deadline timer callback has no `try`
`src/hostlink/listener.ts:294-297`. Every socket handler routes a throw to `failAssertion`; this callback does not. `[INFERENCE]` A throw from `socket.write` inside `writer.end()` would be an uncaught exception in the session process.

### m9. Config edge cases are silent or not specified
- `src/hostlink/config.ts:38`: `enabled: "yes"` gives `invalid` with `enabled: false`, so no notice. Same for a YAML error (`:77`, `:80`).
- `src/hostlink/link.ts:93-98`: `/hostlink on` binds when `enabled: false`. SPEC 5.1 says "If `enabled` is false or missing: no listener". SPEC 4.4 does not state an exception. Make the SPEC say which one applies.

### m10. Sync file work on the session start path, twice
`src/hostlink/link.ts:69` and `:93` each read and parse the whole global `config.yml` synchronously inside `createAgentSession` (`src/sdk.ts:5441`), then `:99` reads the token. Pass the first result to `start()`. `src/hostlink/address.ts:71` runs `existsSync` at module import for every process that imports `sdk.ts`, also sessions with no omem.

### m11. The production environment objects can be changed by in-process code
`systemEnv` (`src/hostlink/seams.ts:27-33`), `systemTailscaleEnv` (`src/hostlink/address.ts:68-73`), and `systemTokenEnv` (`src/hostlink/token.ts:41-53`) are exported and not frozen. `test/hostlink-listener.test.ts:651-653` replaces `systemTailscaleEnv.run`. SPEC 9 holds for config, env vars, and tool input only. Freeze the objects and change that test.

### m12. Sender force-close depends on Bun behavior that no test shows
`src/hostlink/sender.ts:130-165` has no `timeout` handler; `src/hostlink/writer.ts:39` arms `socket.timeout(1)`. `bun.d.ts:6531-6535` says the socket closes at the timeout. The listener does not rely on that (`listener.ts:358-368` terminates). `[INFERENCE]` If Bun only calls the handler, a peer that does not close keeps one sender fd per `peer_send`. Also, a connect that never completes is not cancelled after `peer_offline` (`sender.ts:71-74`); the attempt lives until the OS connect timeout.

### m13. A user policy `prompt` for `peer_send` has no effect
`src/hostlink/tool.ts:52` sets `policy: "allow"`. `src/tools/approval.ts` returns the tool policy before it reads the user policy, except for `deny`. This agrees with D2. State it in the SPEC so that the user knows only `deny` works.

### m14. Peer text has no harness envelope
`src/hostlink/injection.ts:27-29` gives the model a user-role message that starts with plain text `[from box] `. IRC text is inside an `<irc>` block (`src/prompts/system/irc-incoming.md`), which is why the same escape is sufficient there. For hostlink the escape protects other blocks only. The only origin marker is the prefix and the tool description. Optional: use a harness block.

### m15. Docs and log are stale
- BUILD.md step A says role `developer` and a "1000 ms injection window". BUILD.md step 3 says "SPEC 4.2/T13 still say `developer`". SPEC draft 6 says `user`, and the code has no window.
- No CHANGELOG or docs entry for `peer_send`, `/hostlink`, or the `hostlink` config key.

### m16. The FIFO test passes when `mkfifo` fails
`test/hostlink-token.test.ts:213`: `if (made.exitCode !== 0) return;`. Use `it.skipIf` or fail.

## REVIEW4 M1-M8

| Id | State | Evidence |
|---|---|---|
| M1 turn counter reset | Not applicable | No counter in the code. Removed by the no-cap decision. |
| M2 `accepted` when the session did not take the message | Partly fixed | Receipt now waits for `onAdmitted` (`src/hostlink/injection.ts:55-93`, `src/hostlink/listener.ts:250-258`). Still false on the idle path before the preflight: finding M1 above. |
| M3 model view role and citation | Fixed | `src/session/messages.ts:1194-1203`; `test/hostlink-session.test.ts` asserts `user` and `agent`. BUILD.md is stale (m15). |
| M4 promise claim | Fixed | SPEC 4.2 states the turn-end resolve; the code uses the callback and does not wait for the promise. |
| M5 coverage rule | Fixed in the SPEC | R23 names the tool and the number. No automatic gate exists (M6 table). |
| M6 tailscale path on pq9 | Fixed | BUILD.md step 0; `src/hostlink/address.ts:53-56`. |
| M7 error frame residual risk | Fixed | SPEC 2 lists the three codes. |
| M8 address check before busy | Fixed | `src/hostlink/listener.ts:267-282`; `test/hostlink-listener.test.ts` T2 holds a peer connection open and asserts zero bytes for the non-peer. |

## Checks for the main agent after fixes

`bun test ./test/hostlink-*.test.ts`, `bun test --coverage ./test/hostlink-*.test.ts`, `bun run check:types`. New tests needed: M1 (real session, preflight denial), M2 (`sdk.ts` wiring with a bad token), M3 (start after self-stop), M5, and the M6 table.
