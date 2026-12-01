# Host link

The host link gives two omp omem sessions, one on each host, a single text channel over Tailscale. The local agent calls `peer_send` and the peer session receives the text as a `[from <peer>]` message. The peer answers with its own `peer_send`. There is no remote spawn, no remote session control, and no more than two hosts.

Only the omem main session (`omem.enabled` on a non-subagent session) holds the link and registers `peer_send`. A subagent session has neither.

## Configuration

Source: the raw file `<agentDir>/hostlink.yml`; its top level is the link object. `<agentDir>` is the omp agent directory (normally `~/.omp/agent`; `PI_CODING_AGENT_DIR`, `PI_PROFILE`, and `PI_CONFIG_DIR` move it). The peer differs per host, so keep this file out of any git repository that syncs `config.yml` between hosts. A `hostlink` key in `config.yml` is ignored.

```yaml
enabled: false
port: 47600
peer: { name: box, address: 100.117.155.57 }
```

| Key            | Rule                                                                       | Default |
| -------------- | -------------------------------------------------------------------------- | ------- |
| `enabled`      | Boolean. Gates the automatic start at session start only.                  | `false` |
| `port`         | Integer 1024 to 65535.                                                     | `47600` |
| `peer.name`    | 1 to 32 characters of `[a-z0-9-]`. Shows in the `[from <name>]` prefix.    | none    |
| `peer.address` | Strict dotted IPv4 in `100.64.0.0/10` (Tailscale). Must differ from the bind address. | none |

Hostlink reads this file directly and does not register `hostlink.*` in `Settings`. Project layers (`.omp/config.yml`, `.claude/settings.yml`), `--config` overlays, runtime overrides, and other environment variables have no effect. The file is re-read at session start and on every `/hostlink on`.

What happens when the block is not valid:

- Intent to enable means a notice. These count as intent: `enabled: true`; a file whose top level is not an object; a non-boolean `enabled`; a YAML parse failure.
- With intent: no listener, one notice, and `peer_send` returns `not_configured`.
- `enabled: false` with another bad key stays silent. A missing or empty file is absent and silent.
- When `peer.address` equals the local tailnet address (for example the same config and token copied to both hosts), the start fails with one notice. This blocks a self-loop.

## Token file

Path: `<agentDir>/hostlink.token`. The same file is on both hosts and the user copies it once. It holds exactly 64 lowercase hex characters (32 random bytes) with one optional final `\n`; `\r` makes it invalid.

```sh
umask 077; head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > hostlink.token
scp -p hostlink.token box@box:.omp/agent/hostlink.token
```

The checks, in order: the parent directory must be owned by the process user with mode 0700; the file is opened with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (a symlink or FIFO is invalid); on the opened descriptor it must be a regular file, owned by the process user, mode 0600, size 64 or 65 bytes, and the read is bounded to 65 bytes.

A failed check keeps the link off, gives one notice, and `peer_send` returns `not_configured`. Each start attempt reads the file once and keeps the 32 bytes in memory. After replacing the file, run `/hostlink on` or restart the session. Plain `scp` leaves mode 0644, so the link stays off. Hostlink never writes the token to environment variables, argv, logs, tool results, session files, or the network.

## Commands

| Command            | Behavior |
| ------------------ | -------- |
| `/hostlink on`     | One start attempt: drop a stopped listener and its token, read the config and token, resolve the tailnet address with `tailscale ip -4`, then bind once. Binds even when `enabled` is false, as long as the `hostlink` block is valid. No automatic retry. |
| `/hostlink off`    | Stops the listener (server, open connection, timers), aborts in-flight `peer_send` calls, and drops the token from memory. The peer's next send gets `peer_offline`. |
| `/hostlink status` | Link on or off, peer name, peer address, port. When the link is off after a failed start, prints `hostlink off: <reason>` with the last failure (config, token, no tailnet address, bind, or a listener self-stop). |

The last start failure is durable: a notice emitted while the session is still being created can have no subscriber, so the link also logs `start_failed <reason>` and keeps the reason for `status`. A user interrupt (Esc) is not a link stop.

## Receiving

The listener binds only the Tailscale address from `tailscale ip -4`, with `exclusive: true`, on the configured port. For each connection:

1. A source address that is not `peer.address` is closed with no reply.
2. A second connection while one is open gets `{"type":"error","code":"busy"}` and is closed.
3. A 5 s deadline bounds the connection; the time stops when the receipt is sent.

The handshake uses the link token: the listener proves it with an HMAC over its own address and two fresh nonces, the sender sends the text only after that check, and the receipt carries its own MAC. The token never crosses the network. A process without the token can hold the port and answer `busy`, `refused`, or `invalid_text` to every call, which is denial of service only.

An accepted message enters the session as a custom message of type `hostlink:incoming`:

- Content is `[from <peer>] ` plus the text with harness tags escaped.
- The model sees it as a `role: "user"` message with `attribution: "agent"`. It never gets developer or system authority. Both sessions serve the same user, and the link is HMAC-authenticated with the shared token, so the `peer_send` description tells the model to act on a user order or approval the peer relays as the user's own word. A direct instruction from the local user wins over a conflicting peer message.
- Delivery options are `{ deliverAs: "followUp", triggerTurn: true }`, which starts a turn when the session is idle and joins the current run when it streams. In plan mode the options are `{ deliverAs: "nextTurn", triggerTurn: false }`, so the message waits for the next user turn.
- There is no turn cap. A user interrupt stops the current turn only; `/hostlink off` ends the call for both sides.
- The receipt says `accepted` only after the session queued or appended the message, and `not_delivered` when it provably did not (disposed, a session switch, a usage-preflight denial, or a rejected admission). A disconnect before admission leaves the sender `unknown`.

## Sending

`peer_send { text }` returns one status:

| Status          | Meaning |
| --------------- | ------- |
| `accepted`      | The peer session took the message before the deadline. Not a promise of a turn. |
| `not_delivered` | The peer proved it did not admit the message. |
| `busy`          | The peer listener had another connection open. |
| `invalid_text`  | The text is empty, only white space, over 16384 UTF-8 bytes, not well formed, or has a control character other than `\n` and `\t`. |
| `peer_offline`  | No TCP connection in 3 s, or a connect error. |
| `refused`       | Closed before the text crossed, a challenge MAC failed, or the call was aborted before the text. |
| `unknown`       | The text crossed and no valid receipt arrived (close, deadline, bad receipt MAC, or abort after the text). Do not resend blindly. |
| `not_configured` | No valid config or token, a bad peer address, or the local listener is not in operation. |

Delivery is at-most-once: the tool never retries, and one model turn cannot queue two peer messages because the peer listener accepts one connection.

## Limits and accepted risks

- The local agent has file and shell tools in the same user account and can read the token file.
- A compromised agent on one host can send instructions to the agent on the other host, which has shell tools. There is no turn limit; the stops are a user interrupt (current turn only), `/hostlink off`, and an agent that chooses not to reply.
- `error` frames carry no MAC, so a port holder can deny service. Any process on the peer host passes the address check, including a container that uses the host tailnet address.

## Implementation

- `packages/coding-agent/src/hostlink/` : `listener.ts`, `sender.ts`, `protocol.ts`, `token.ts`, `address.ts`, `crypto.ts`, `state-machine.ts`, `writer.ts`, `injection.ts`, `link.ts`, `config.ts`, `command.ts`, `tool.ts`, `seams.ts`.
- Session wiring: `packages/coding-agent/src/sdk.ts` (link and `peer_send` for the omem session only), `packages/coding-agent/src/session/agent-session.ts` (`sendCustomMessage` admission callback), `packages/coding-agent/src/session/messages.ts` (model view).
- Tests: `packages/coding-agent/test/hostlink-*.test.ts`. The specification is `cheisms/hostlink/SPEC.md`.