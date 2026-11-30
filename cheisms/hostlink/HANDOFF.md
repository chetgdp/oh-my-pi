# Hostlink handoff (item #43, P1)
## Goal (user words, final scope)
One link between the omem main session on pq9 (Mac) and the omem main session on box (NixOS, 100.117.155.57). The box session is the manager of box. Not other omp sessions, not task-supervisor, not containers, not subagent IRC. User: "it is one link", "radically more simple than what you proposed". Do not widen scope.

## Files
- `SPEC.md` here: draft 3 (uncommitted, unbuilt). Tailnet-IP listener :47600 (no loopback, no tailscale serve), accepts only peer.address, WhoIs owner check, mutual HMAC-SHA256 handshake over 32-byte token (listener proves first), 0600 token file in ~/.omp/agent, never env/wire/containers. `peer_send` tool; statuses accepted/not_delivered/busy/too_large/peer_offline/refused/unknown/not_configured; text escaped (escapeHarnessTags); global config only; 16K/128K limits; 10s/5s deadlines; triggerTurn loop bound 4; AL2 auth (/doe). Tests R1-R22.
- `PROBE.md` here: box probe. pq9 and rootless Podman on box both reached tailnet IP; WhoIs returned afnleafow@gmail.com for both, so WhoIs cannot separate local callers; token is the gate. Loopback refused. Ran as uid 1000 only (uid 1002 read of token untested).
- Reviews: local://hostlink-spec-review.md, -review2.md, -review3.md in the parent session (may not be visible to you; summary below).

## Review 3 (latest, draft 3 not ready)
Critical: relay-to-self (put listener tailnet address in MAC); sendCustomMessage waits for remote turn (check isDisposed/isSessionTransitioning); receipt cannot tell accepted from not_delivered. 8 major, 17 minor. Reviewer recommends deleting WhoIs (adds nothing over peer-address check plus token).
Open questions: port 47600, fork vs extension, host names in MACs, tagged nodes.
Next step offered to user: write draft 4, then a NEW adversarial reviewer (user requires a fresh reviewer each pass, told to follow Simplified Technical English and /doe).

## Code facts (~/TPP/oh-my-pi/packages/coding-agent/src)
- Session RPC: NDJSON, v1/v2/v3 handshake (rpc-server.ts negotiate_protocol). Transport unix socket only: IpcServer.listen rpc-socket.ts:189, client rpc-client-socket.ts:41, registry rpc-registry.ts:88 (<entryId>.sock, 0700 dir), 32-byte token rpc-registry.ts:194-200 with timing-safe auth frame; native crates/pi-natives/src/ipc/unix.rs peer_cred same-uid check.
- omem/session-tools.ts: local registry + local sockets only. Main session marking: sdk.ts:2983.
- IRC (irc/bus.ts, irc/messaging.ts) in-process only. collab/ is human-to-human E2E relay, not the base.

## Environment
- box ssh: `ssh box@box` (che@box denied). omp at ~/.bun/bin/omp 18.18.9, now on PATH (boxhome 67772d, unpushed). Logins copied to box agent.db (backup agent.db.pre-login-copy); dialectic extension copied; Opus call works on box.
- Tailnet Lock on; pq9 is a signer. #42 ACL closed (default policy only user). Task-supervisor allowlist stays.
- box shell is fish: wrap remote commands in `bash -c`.

## User rules
Terse replies. Ask before reading keys/security state. No GPU runs without result. No commits unless asked. Propose plan and wait for go before building.
