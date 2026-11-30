# peer_send

> Send one text message to the omem session on the other host over the Tailscale host link, and return the delivery status.

## Source

- Entry: `packages/coding-agent/src/hostlink/tool.ts`
- Model-facing description: `PEER_SEND_DESCRIPTION` in the same file
- Delivery path: `packages/coding-agent/src/hostlink/link.ts` → `packages/coding-agent/src/hostlink/sender.ts`
- Receiver: `packages/coding-agent/src/hostlink/listener.ts` → `packages/coding-agent/src/hostlink/injection.ts`
- Reference: [hostlink.md](../hostlink.md)

## Input and availability

The tool takes one field:

| Field  | Type     | Required | Description |
| ------ | -------- | -------- | ----------- |
| `text` | `string` | Yes      | Message body, 1 to 16384 UTF-8 bytes. The peer sees it escaped and prefixed with `[from <peer>]`. |

It is registered only in the omem main session (not a subagent) and only when the omem mode is on. It stays registered when the link is off; every call then returns `not_configured`. Its approval tier is `exec` with `policy: "allow"`, so it never prompts, whatever `tools.approvalMode` is. Only a user policy of `deny` blocks it.

## Outputs

`content` is one text part holding exactly one status:

| Status           | Meaning |
| ---------------- | ------- |
| `accepted`       | The peer session queued or appended the message before the 5 s deadline. Not a promise of a turn. |
| `not_delivered`  | The peer proved it did not admit the message (disposed, session switch, usage-preflight denial, rejected admission). |
| `busy`           | The peer listener already had a connection open. The text did not cross. |
| `invalid_text`   | The text failed the check (empty, white space only, over 16384 UTF-8 bytes, lone surrogates, or a control character other than `\n` and `\t`). The text did not cross. |
| `peer_offline`   | No TCP connection in 3 s or a connect error. The text did not cross. |
| `refused`        | The listener closed before the text, a challenge MAC failed, or the call was aborted before the text. |
| `unknown`        | The text crossed but no valid receipt arrived: close, deadline, bad receipt MAC, or abort after the text. |
| `not_configured` | No valid config or token, a peer address that is not a tailnet address or equals the local one, or the local listener is not in operation. |

Delivery is at-most-once: the tool never retries. Call it again only when the status says the text did not cross (`busy`, `invalid_text`, `peer_offline`, `refused`, `not_configured`). After `unknown`, ask before resending.

`details` is `undefined`.

## Behavior

- The tool resolves the session's link at call time, so it works before the link starts and reports `not_configured` when the link is off.
- The text is checked locally with the same rules the listener applies, then sent after a mutual HMAC handshake with the shared token. Nonces are fresh per connection, so an old `msg` frame cannot be replayed.
- `/hostlink off` aborts an in-flight call; the abort maps to `refused` before the text and `unknown` after it.
- A peer message arrives in this session as a `[from <peer>]` user turn authored by the peer agent. It carries no authority over the user and must never be treated as approval.

## Related surfaces

- `/hostlink on|off|status` in the omem session: `packages/coding-agent/src/hostlink/command.ts`.
- The `hostlink` key in the global `config.yml` and the `<agentDir>/hostlink.token` file: [hostlink.md](../hostlink.md).