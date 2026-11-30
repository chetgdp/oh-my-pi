# Host link probe record (2026-11-27)
Method: a temporary Python TCP listener on box at `100.117.155.57:47123`. For each connection it ran `tailscale whois <ip>` and wrote the output. The listener and the busybox image were removed after the probe.

| Caller | Peer address seen | WhoIs node | WhoIs user | Result |
|---|---|---|---|---|
| pq9, `nc` | 100.92.152.101 | pq9.time-phrygian.ts.net | afnleafow@gmail.com | connected |
| box, rootless Podman busybox `nc` to the tailnet IP | 100.117.155.57 | box | afnleafow@gmail.com | connected |
| box, `nc 127.0.0.1` | none | none | none | no connection (listener bound the tailnet IP only) |

Facts:
- `tailscale whois` ran as uid 1000 (`box`) without root.
- WhoIs identifies the node and its user. It does not identify the process or the unix user on that node.
- The probe ran as `box`. It did not run as uid 1002 (`task-supervisor`).
- Not checked: if pq9 or box are tagged nodes; the JSON form of the output (`--json`).
