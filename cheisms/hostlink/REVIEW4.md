ready to build: no

# Review 4: hostlink SPEC draft 4

Reviewer: adversarial review. Scope: one link between the pq9 omem session and the box omem session. I read SPEC.md draft 4, PROBE.md, HANDOFF.md, rule://doe, and the cited code. I did not edit files. I did not run remote commands.

## Verdict

The spec is not ready to build. Three open questions are unresolved. The user prompt reset mechanism for the turn bound is not specified. The `accepted` status is false when `sendCustomMessage` rejects. The AL2 handshake design is sound. I found no AL2 injection or read defect. The relay-to-self fix is correct.

## Critical findings

None. The AL2 handshake binds the listener address `L` in the MAC. The three labels are different. The nonces are new for each connection. The source address check is first. The token file read uses `O_NOFOLLOW` and `fstat`. The injection escape uses `escapeHarnessTags`. The relay-to-self, reflection, and replay attacks fail as the spec says. The `error` frames have no MAC, but they cause denial of service only. They do not inject or read a message.

## Major findings

### M1. The user prompt reset mechanism is not specified

SPEC.md:4.3 says: "Counter `peerTurns`: the number of messages that the listener gave with `triggerTurn: true` since the last user prompt. A user prompt is a call of `session.prompt` that the user started (interactive input or RPC `prompt`). Custom messages of other types (omem notice, job results) do not reset the counter."

The spec does not say how the listener detects the user prompt. The listener is a separate object. The user calls `session.prompt` directly. The listener does not receive the call. The code has `onPromptAdmitted` and `onPromptQueued` in `PromptOptions` (SRC/session/agent-session-types.ts:496, 504). The listener does not receive these options. The code has no session event that names a user prompt. The listener cannot tell a user prompt from a custom message.

Failure mode: The counter never resets. After 4 peer messages, every peer message uses `{deliverAs: "nextTurn", triggerTurn: false}`. The peer agent stops replying. The message is lost. This is the AL5 defect "A message is lost or doubled". The spec's T18 test "a user prompt resets the counter" cannot run.

Minimal fix: Name the hook. For example, "The listener wraps `session.prompt` one time at start. The wrapper increments a generation number. The listener resets `peerTurns` when the generation changes." Or "The listener subscribes to `session.on("prompt", ...)` and resets on a user-attributed prompt." Add the hook to T18.

### M2. The `accepted` status is false when `sendCustomMessage` rejects

SPEC.md:4.1 says: "`accepted` | The listener gave the message to the session. This is not a promise of a turn. A `/new` that starts after this point, a session switch, or a user interrupt can drop the message."

SPEC.md:4.2 says: "The listener calls `session.sendCustomMessage(...)` and does not wait for the promise. It attaches `.catch` that writes one log line."

SPEC.md:7 says: "`sendCustomMessage` promise rejects | Receipt was already `accepted`. The listener writes one log line. | None."

The listener sends the receipt before the promise resolves. If the promise rejects, the sender sees `accepted`. The listener did not give the message to the session. The status is false. The sender may not resend. The AL5 defect "A message is lost or doubled" applies.

Minimal fix: Change the `accepted` definition to "The listener started the call. The call may reject. The listener writes one log line." Or wait for the promise with a short timeout and send `not_delivered` on rejection. The second option blocks the connection. The first option is simpler. Add a test for the rejection to T14.

### M3. The `convertMessageToLlm` citation is wrong and the role is not stated

SPEC.md:4.2 says: "Model view: `hostlink:incoming` uses the generic custom message path of `convertMessageToLlm` (`SRC/session/messages.ts:1196-1199`). The build step records the role and text that the model gets, and T13 checks them."

The code at SRC/session/messages.ts:1196-1199 is the `ircIncoming` branch. It returns a user message. The generic custom path is at SRC/session/messages.ts:1206. The definition is at packages/agent/src/compaction/messages.ts:214. The custom case maps to `role: "developer"`. The spec's citation points to the wrong branch. The spec does not state the role.

Failure mode: A reviewer or test author reads the cited lines and sees the `ircIncoming` user branch. T13 may assert the wrong role. The model view is a developer message, not a user message.

Minimal fix: Cite SRC/session/messages.ts:1206 and packages/agent/src/compaction/messages.ts:214. State "The role is `developer`." Add the role to T13.

### M4. The `sendCustomMessage` promise claim is not always true

SPEC.md:4.2 says: "The promise resolves when the started turn ends (AS:11040-11050, 10887-10893)."

The code at AS:11155-11156 handles `deliverAs: "followUp"` when the session streams. It calls `this.agent.followUp(normalizedAppMessage)` and returns false. It does not await a turn. The promise resolves before the turn ends. The spec's reason is true for `triggerTurn` when the session is idle. It is false for `followUp` when the session streams.

Failure mode: The spec's reason for not waiting is partly wrong. The listener still does not wait. The behavior is correct. The claim is wrong.

Minimal fix: Say "The promise resolves when the started turn ends for `triggerTurn` when the session is idle. It resolves immediately for `followUp` when the session streams."

### M5. The AL2 branch coverage is unresolved

SPEC.md:9 R23 says: "Checker and number: open question 3."

SPEC.md:11 open question 3 says: "`bun test --coverage` possibly reports only line and function coverage [INFERENCE]. Accept 100% line coverage of the AL2 modules plus T20, or name another tool?"

The AL2 evidence in SPEC.md:2 requires branch coverage. The checker is not named. The requirement cannot pass or fail. The verdict is no.

Minimal fix: Name the tool and the number. For example, "`c8 --branches 100` on the AL2 modules." Or accept the alternative and state the number.

### M6. The `tailscale` binary path on pq9 is unverified

SPEC.md:6.2 says: "Binary on pq9: `/Applications/Tailscale.app/Contents/MacOS/Tailscale`."

PROBE.md records a box probe. It does not record the pq9 binary path. HANDOFF.md does not record the path. [INFERENCE] The path may be wrong. The macOS app may put the CLI at a different path.

Failure mode: The listener cannot run `tailscale ip -4`. The listener does not start. The peer gets `peer_offline` or `not_configured`. The user must fix the path.

Minimal fix: Add the path check to build order 0. Run `test -x` on the path. Record the result in PROBE.md.

### M7. The residual risk list is incomplete for the error frames

SPEC.md:2 says: "`error` frames have no MAC. A process that holds the peer port can return `busy` to each call. The effect is denial of service only."

The `error` frame has three codes: `busy`, `refused`, and `invalid_text` (SPEC.md:5.3). A process that holds the peer port can return any of the three. The spec lists only `busy`. The effect is denial of service for all three.

Minimal fix: Say "A process that holds the peer port can return `busy`, `refused`, or `invalid_text` to each call. The effect is denial of service only."

### M8. The busy and address check order is not specified

SPEC.md:3.1 says: "`ACCEPTED -> CLOSED` with a `busy` frame when one other connection is open."

SPEC.md:6.2 says: "Step 0 for each connection: if `remoteAddress` is not `hostlink.peer.address`, the listener closes the connection with no reply."

The two rules conflict for a second connection from a non-peer address. Rule 3.1 sends `busy`. Rule 6.2 closes with no reply. The spec does not say which rule runs first.

Failure mode: The implementation can leak the busy state to a non-peer caller. Or the implementation can send a busy frame to a non-peer caller. The test T15 does not cover the non-peer case.

Minimal fix: State "The address check runs first. A non-peer connection closes with no reply. A peer connection gets `busy` when one other connection is open."

## Minor findings

### m1. The `peerTurns` counter counts messages, not turns

SPEC.md:4.3 says: "The listener then adds 1 to `peerTurns`."

The code at AS:11155 queues a `followUp` message into the current run. The current run may process the message without a new turn. The listener adds 1. The counter name is misleading. The bound still works. The spec's "The listener then adds 1" is correct for the message count. The name is the problem.

Minimal fix: Rename the counter to `peerMessages`. Or say "The counter counts messages, not turns."

### m2. The "No other transition" rule contradicts the busy transition

SPEC.md:3.1 says: "Each state can go to `CLOSED` on error or deadline. No other transition is permitted." The next bullet says "`ACCEPTED -> CLOSED` with a `busy` frame when one other connection is open."

The busy transition is another transition. The first sentence says no other transition. The second sentence permits one.

Minimal fix: Say "No other transition is permitted except the busy transition."

### m3. The "bytes after the msg line" rules do not cover the window between parse and injection

SPEC.md:3.1 says: "If the buffer holds bytes after the `msg` line when the listener parses it, the listener refuses the message. The listener ignores bytes that arrive after it starts injection."

The window between the parse and the injection is not covered. Bytes can arrive in that window. The text check and the session check run in that window. The first rule applies at parse time. The second rule applies after injection starts. The window is neither.

Minimal fix: Say "The listener refuses the message if the buffer holds bytes after the `msg` line at any time before it starts injection. It ignores bytes that arrive after it starts injection."

### m4. The "ignores bytes after injection" case is not tested

SPEC.md:9 R9 says: "`\r`, unknown key, missing key, wrong type, invalid UTF-8 bytes, lone surrogate in text, bytes after `msg` in the buffer."

The test covers bytes after `msg` in the buffer. It does not cover bytes that arrive after injection starts. The spec's 3.1 behavior "ignores bytes that arrive after it starts injection" is not tested.

Minimal fix: Add the case to T9. Send extra bytes after the `msg` line and after the receipt starts. Assert the listener ignores them.

### m5. The `m9` reference is not defined in the spec

SPEC.md:4.1 says: "`not_configured` | ... or the local listener is not in operation (m9)."

The `m9` is a review 3 minor issue. The spec does not define it. A reader must find review 3. The review 3 artifact is not available.

Minimal fix: Remove the `m9` reference or define it in the spec.

### m6. The `Bun.listen` `remoteAddress` claim is correct but the citation is weak

SPEC.md:6.2 says: "API: `Bun.listen` TCP (also in use at `SRC/dap/client.ts:170`)."

The code at SRC/dap/client.ts:170 uses `Bun.listen` with `open`, `data`, `close`, and `error`. The `remoteAddress` field is in `node_modules/bun-types/bun.d.ts:6625`. The design is implementable. The citation is correct. No defect.

### m7. The `escapeHarnessTags` citation is correct

SPEC.md:4.2 says: "`escapeHarnessTags(text)` (`SRC/session/harness-tags.ts:14`)."

The code at SRC/session/harness-tags.ts:14 is the function. It replaces `<` of harness tags with `&lt;`. The irc-bridge use at SRC/session/irc-bridge.ts:222 is correct. No defect.

### m8. The `session.addDisposer` citation is correct

SPEC.md:6.1 says: "`session.addDisposer`, `SRC/sdk.ts:5421-5422`."

The code at AS:3208 is `addDisposer(dispose: () => void): void`. The code at SRC/sdk.ts:5421-5422 uses it. The disposer type is synchronous. No defect.

### m9. The `isDisposed` and `isSessionTransitioning` citations are correct

SPEC.md:4.2 says: "`session.isDisposed` (AS:6687) and `session.isSessionTransitioning` (AS:6411)."

The code at AS:6687 is `get isDisposed(): boolean`. The code at AS:6411 is `get isSessionTransitioning(): boolean`. No defect.

### m10. The `getPlanModeState` citation is correct

SPEC.md:4.3 says: "`getPlanModeState()`, AS:8233."

The code at AS:8233 is `getPlanModeState(): PlanModeState | undefined`. No defect.

### m11. The `sendCustomMessage` options type is correct

SPEC.md:4.2 says: "`session.sendCustomMessage(...)`."

The code at AS:11040-11050 defines `sendCustomMessage<T>(message: CustomMessagePayload<T>, options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" | "aside"; ... }): Promise<boolean>`. The spec's options are valid. No defect.

### m12. The `convertMessageToLlm` custom role is `developer`

SPEC.md:4.2 says: "The build step records the role and text that the model gets."

The code at packages/agent/src/compaction/messages.ts:214-240 maps `custom` and `hookMessage` to `role: "developer"`. The spec's T13 must assert `developer`. This is a statement, not a defect. The defect is the citation in M3.

### m13. The `error` frame code `invalid_text` is not in the sender's status table

SPEC.md:4.1 lists `invalid_text` as a sender status. SPEC.md:5.3 lists `invalid_text` as an `error` code. The sender's status table has `invalid_text`. The listener sends the error. The sender returns the status. No defect.

### m14. The spec's "The sender did not send the text" for `busy` is imprecise

SPEC.md:4.1 says: "`busy` | The peer listener had another connection open. The sender did not send the text."

The sender sends the `hello` frame before the listener sends `busy`. The sender does not send the `msg` frame. The "text" is in the `msg` frame. The statement is correct if "text" means the `msg` frame. The spec should say "The sender did not send the `msg` frame."

Minimal fix: Replace "the text" with "the `msg` frame".

### m15. The spec's "The listener ignores bytes that arrive after it starts injection" is a security-relevant behavior without a test

See m4. The behavior is correct. The test is missing.

### m16. The spec's "The listener does not log connections after this number in that minute" is ambiguous

SPEC.md:6.4 says: "Maximum: 10 lines each minute. The listener does not log connections after this number in that minute."

"this number" is ambiguous. It means 10. The spec should say "after 10 lines".

Minimal fix: Replace "this number" with "10 lines".

### m17. The spec's "The listener signs with its own address" is ambiguous

SPEC.md:6.3 says: "That listener signs with its own address."

"signs" can mean "writes its address" or "computes a MAC". The next sentence says "The sender verifies with the peer address." The intended meaning is "computes the MAC with its own address."

Minimal fix: Replace "signs" with "computes the MAC".

### m18. The spec's "A false receipt fails step 9" is ambiguous

SPEC.md:6.3 says: "A false receipt fails step 9."

"false" can mean "not true" or "forged". The intended meaning is "a receipt with a wrong MAC".

Minimal fix: Replace "A false receipt" with "A receipt with a wrong MAC".

### m19. The spec's "The listener does not call the session" is ambiguous

SPEC.md:4.2 says: "The listener does not call the session."

"call" can mean "telephone" or "invoke". The intended meaning is "does not send the message to the session".

Minimal fix: Replace "does not call the session" with "does not send the message to the session".

### m20. The spec's "The bound stops an endless message loop" uses jargon

SPEC.md:4.3 says: "The bound stops an endless message loop between the two agents."

"bound" is jargon. The term table does not define it. The intended meaning is "limit".

Minimal fix: Replace "The bound" with "The limit".

### m21. The spec's "The listener reads it one time at start" has an unclear pronoun

SPEC.md:5.1 says: "The listener reads it one time at start."

"it" can mean the configuration or the file. The intended meaning is "the configuration".

Minimal fix: Replace "reads it" with "reads the configuration".

### m22. The spec's "A failed check is an operational error, not an assertion" uses jargon

SPEC.md:5.2 says: "A failed check is an operational error, not an assertion."

"assertion" is jargon. The term table does not define it. The intended meaning is "programming error".

Minimal fix: Replace "assertion" with "programming error". Or define "assertion" in the term table.

### m23. The spec's "The listener checks the line length before it appends a chunk to the buffer" uses jargon

SPEC.md:5.3 says: "The listener checks the line length before it appends a chunk to the buffer."

"chunk" is jargon. The intended meaning is "data block".

Minimal fix: Replace "chunk" with "data block".

### m24. The spec's "The listener sends ... to a second connection and closes it" has an unclear pronoun

SPEC.md:6.2 says: "The listener sends `{"type":"error","code":"busy"}` to a second connection and closes it."

"it" can mean the error frame or the connection. The intended meaning is "closes the second connection".

Minimal fix: Replace "closes it" with "closes the second connection".

### m25. The spec's "At the deadline the listener closes the connection" uses jargon

SPEC.md:6.2 says: "At the deadline the listener closes the connection."

"deadline" is jargon. The term table does not define it. The intended meaning is "time limit".

Minimal fix: Replace "deadline" with "time limit". Or define "deadline" in the term table.

### m26. The spec's "The token does not cross the wire" uses jargon

SPEC.md:6.3 says: "The token does not cross the wire."

"wire" is jargon. The intended meaning is "network".

Minimal fix: Replace "wire" with "network".

### m27. The spec's "A listener without the token fails step 3. It gets no text" has an unclear pronoun

SPEC.md:6.3 says: "A listener without the token fails step 3. It gets no text."

"it" can mean the listener or the token. The intended meaning is "The listener gets no text".

Minimal fix: Replace "It gets no text" with "The listener gets no text".

### m28. The spec's "One log line for each refused connection" uses jargon

SPEC.md:6.4 says: "One log line for each refused connection, with the reason code and the source address."

"refused connection" is jargon. The intended meaning is "connection that the listener refused".

Minimal fix: Replace "refused connection" with "connection that the listener refused".

### m29. The spec's "Maximum: 10 lines each minute" uses a non-standard time phrase

SPEC.md:6.4 says: "Maximum: 10 lines each minute."

"each minute" is not standard. The intended meaning is "per minute".

Minimal fix: Replace "each minute" with "per minute".

### m30. The spec's "Assertion failure: the listener closes, emits one notice" uses jargon

SPEC.md:6.5 says: "Assertion failure: the listener closes, emits one notice, and stays stopped."

"emits" is jargon. The intended meaning is "writes".

Minimal fix: Replace "emits" with "writes".

### m31. The spec's "The peer gets `peer_offline`" uses an unclear verb

SPEC.md:7 says: "The peer gets `peer_offline`."

"gets" is ambiguous. The intended meaning is "receives the status".

Minimal fix: Replace "gets" with "receives the status".

### m32. The spec's "Test seams" uses jargon

SPEC.md:9 says: "Test seams: the listener takes an injected bind address, an injected `remoteAddress` function, an injected clock, and an injected session."

"seams" is jargon. The intended meaning is "test injection points".

Minimal fix: Replace "Test seams" with "Test injection points".

### m33. The spec's "Assert the hostname passed to `Bun.listen` for the valid case" is ambiguous

SPEC.md:9 R1 says: "Assert the hostname passed to `Bun.listen` for the valid case, and no `Bun.listen` call for each other case."

"the valid case" is ambiguous. The intended meaning is "the valid output case".

Minimal fix: Replace "the valid case" with "the valid output case".

### m34. The spec's "Each gives no listener and `not_configured`" has an unclear subject

SPEC.md:9 R10 says: "Each gives no listener and `not_configured`."

"Each" is ambiguous. The intended meaning is "Each test case".

Minimal fix: Replace "Each" with "Each test case".

### m35. The spec's "Scan logs and tool results for the token in hex, raw bytes, and base64" uses jargon

SPEC.md:9 R11 says: "Scan logs and tool results for the token in hex, raw bytes, and base64, and for each nonce, MAC, and text."

"raw bytes" is jargon. The intended meaning is "the raw byte values".

Minimal fix: Replace "raw bytes" with "the raw byte values".

### m36. The spec's "Set each `hostlink` key ...; no effect" is ambiguous

SPEC.md:9 R12 says: "Set each `hostlink` key in the project layer, in a `--config` overlay, and as a runtime override; no effect."

"no effect" is ambiguous. The intended meaning is "the listener ignores it".

Minimal fix: Replace "no effect" with "the listener ignores it".

### m37. The spec's "Idle session with a turn longer than 5 s gives `accepted`" uses an unclear verb

SPEC.md:9 R14 says: "Idle session with a turn longer than 5 s gives `accepted` before the turn ends."

"gives" is ambiguous. The intended meaning is "returns".

Minimal fix: Replace "gives" with "returns".

### m38. The spec's "Disposed session gives `not_delivered` and no call" is ambiguous

SPEC.md:9 R14 says: "Disposed session gives `not_delivered` and no call."

"no call" is ambiguous. The intended meaning is "no call to `sendCustomMessage`".

Minimal fix: Replace "no call" with "no call to `sendCustomMessage`".

### m39. The spec's "Silent listener gives `refused` before text" is ambiguous

SPEC.md:9 R16 says: "Silent listener gives `refused` before text and `unknown` after text."

"before text" is ambiguous. The intended meaning is "before the sender sends the text".

Minimal fix: Replace "before text" with "before the sender sends the text".

### m40. The spec's "Cut before hello" uses jargon

SPEC.md:9 R17 says: "Cut before hello, in challenge, before msg: `refused`."

"Cut" is jargon. The intended meaning is "Connection cut".

Minimal fix: Replace "Cut" with "Connection cut".

### m41. The spec's "Plan mode gives `nextTurn` and no turn" uses an unclear verb

SPEC.md:9 R18 says: "Plan mode gives `nextTurn` and no turn."

"gives" is ambiguous. The intended meaning is "the listener uses `nextTurn`".

Minimal fix: Replace "gives" with "the listener uses".

### m42. The spec's "20 refused connections in one minute give 10 lines" uses an unclear verb

SPEC.md:9 R21 says: "20 refused connections in one minute give 10 lines."

"give" is ambiguous. The intended meaning is "produce".

Minimal fix: Replace "give" with "produce".

### m43. The spec's "Forced assertion failure" uses an unclear adjective

SPEC.md:9 R22 says: "Forced assertion failure; listener stops, one notice, session still accepts a prompt."

"Forced" is ambiguous. The intended meaning is "An injected assertion failure".

Minimal fix: Replace "Forced" with "An injected".

### m44. The spec's "Checker and number" uses jargon

SPEC.md:9 R23 says: "Checker and number: open question 3."

"Checker" is jargon. The intended meaning is "Coverage tool".

Minimal fix: Replace "Checker" with "Coverage tool".

### m45. The spec's "Block box with a pq9 firewall rule" is ambiguous

SPEC.md:9 R25 says: "Block box with a pq9 firewall rule, pass = `peer_offline` at 3 s."

"Block box" is ambiguous. The intended meaning is "Block the box address".

Minimal fix: Replace "Block box" with "Block the box address".

### m46. The spec's "T1-T22 run ... with no tailnet" is ambiguous

SPEC.md:9 says: "T1-T22 run in `test/hostlink-*.test.ts` with no tailnet."

"with no tailnet" is ambiguous. The intended meaning is "without a tailnet connection".

Minimal fix: Replace "with no tailnet" with "without a tailnet connection".

## Review 3 fix checks

The review 3 artifact is not found at `local://hostlink-spec-review3.md`. I checked the three critical fixes from HANDOFF.md.

1. Relay-to-self: fixed. SPEC.md:6.3 binds `L` in the listener MAC. The sender verifies with `hostlink.peer.address`. T3 tests the case. The fix is correct.
2. `sendCustomMessage` waits for the remote turn: fixed. SPEC.md:4.2 does not wait. It attaches `.catch`. The fix is correct for the wait. The `accepted` status on rejection is still a gap (M2).
3. Receipt cannot tell accepted from not_delivered: fixed. SPEC.md:4.1 has both statuses. The listener checks `isDisposed` and `isSessionTransitioning` before the call. The fix is correct for the check. The race between the check and the call remains. The spec acknowledges it in `accepted`.

The WhoIs deletion is correct. SPEC.md:2 no longer uses WhoIs. PROBE.md still records WhoIs facts. That is a record, not a requirement.

I cannot check the 8 major and 17 minor issues. The review 3 artifact is not available. The spec's status line says draft 4 applies them. I found no new issue that repeats them.

## Spaced em and en dashes

I searched SPEC.md for `—` and `–`. I found no matches. The spec uses no spaced em dashes or en dashes. No finding.

## Summary

The spec is not ready to build. The main blockers are the three open questions, the missing user prompt reset hook (M1), the false `accepted` status on rejection (M2), and the unresolved AL2 coverage checker (M5). The AL2 handshake design is sound. The relay-to-self fix is correct. The spec's citations are mostly correct. The `convertMessageToLlm` citation is wrong (M3). The spec needs a small number of edits to be ready for a build review.
