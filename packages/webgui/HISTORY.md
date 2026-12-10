# Web GUI history

Dated, append-only record of what shipped.

## 2026-09-21

Waves A-C landed: the full stack from RPC-beside-TUI in the coding-agent
through the daemon relay to the browser client, with 120 tests across 19
files (unit + integration).

### omp RPC beside the TUI (`packages/coding-agent`)

- `src/modes/rpc/rpc-server.ts`: `serveRpc` -- the protocol body extracted
  from `runRpcMode`. Per-connection `RpcFrameEncoder`, `RpcOutputWriter`,
  dispatcher, pending-request map, `RpcSubagentRegistry`,
  `session.subscribe` listener; unsubscribes on input EOF. Options:
  `onReady`, `onShutdown`, `onWriteFailure`. Returns `RpcServerHandle`
  (`{ closed, close }`).
- `src/modes/rpc/rpc-mode.ts`: `runRpcMode` is now a thin stdio wrapper
  that calls `serveRpc` with `claimRpcInput()` / `process.stdout`. It
  uses `onReady` to install extension UI context and call
  `initializeExtensions`.
- `src/modes/rpc/rpc-registry.ts`: `publishRpcHost`, `listRpcHosts`,
  `readRpcHost`. Registry dir `~/.omp/run/rpc-hosts/`, one JSON file per
  process (mode 0600, temp+rename), 32-byte hex bearer token,
  `sun_path` overflow fallback.
- `src/modes/rpc/rpc-socket.ts`: `startRpcSocketServer` -- `net.Server`
  on the registry endpoint. Auth line contract (C), then `serveRpc` per
  connection. `RpcServeFn` type alias for the injected `serveRpc`.
- `src/modes/rpc/rpc-serve-controller.ts`: `RpcServeController` -- the
  interactive-mode hook. Starts/stops the socket server, calls registry
  `update` on session change.
- `src/config/settings-schema.ts`: `rpc.serve` (boolean, default false,
  Interaction tab, Collab group).
- `src/main.ts`: lazily imports `serveRpc` only when `rpc.serve` is on;
  passes it to `InteractiveMode.init({ rpcServe })`.
- Tests: `test/rpc-registry.test.ts`, `test/rpc-socket.test.ts`.

### Daemon (`packages/webgui/src/server/`)

- `index.ts`: `createServer`, route dispatch.
- `live.ts`: `GET /api/live` -- registry walk, strips `token`/`endpoint`.
- `past.ts`: `GET /api/past`, `GET /api/past/:id` -- list and preview.
  Accepts a session id or a file path; ids resolved across all projects.
- `launch.ts`: `POST /api/launch`, `POST /api/past/:id/resume` -- tmux
  new-window per contract H (`fish -C 'omp ...'`).
- `tmux.ts`: argv builder for tmux commands.
- `shutdown.ts`: `POST /api/live/:instanceId/shutdown` -- connects to the
  RPC socket, sends `shutdown`, waits for close.
- `relay.ts`: `GET /ws/:instanceId` -- WebSocket-to-Unix-socket relay,
  auth line (C), bytes copied verbatim both ways.
- `static.ts`: serves `dist/`, SPA fallback, path-traversal guard.
- `options.ts`: `HOST`/`PORT` env binding.
- Scripts: `serve`, `dev` (`WEBGUI_DEV=1`), `build`,
  `attach` (`scripts/attach.ts`).
- Root scripts: `webgui` (`bun --cwd=packages/webgui run serve`),
  `webgui:build`.

### Browser (`packages/webgui/src/`)

- `App.tsx`: hash route `#/s/<instanceId>`.
- `main.tsx`: entry point.
- `lib/rpc-client.ts`: WebSocket transport, reconnect with backoff,
  `onResync` callback for state replacement after reconnect.
- `lib/session-store.ts`, `lib/transcript-model.ts`,
  `lib/subagent-model.ts`, `lib/session-actions.ts`,
  `lib/sessions-api.ts`: client-side state and API wrappers.
- `lib/dom.ts`: browser global accessors (`document`, `window`) for
  type-safe use without the DOM lib.
- `browser-globals.d.ts`: ambient declarations for browser APIs not
  covered by bun-types.
- `components/shell/AppShell.tsx`, `components/shell/HeaderBar.tsx`,
  `components/shell/Composer.tsx`, `components/shell/SessionList.tsx`.
- `components/transcript/Transcript.tsx`.
- `components/agents/AgentDrawer.tsx`.

### Tests

120 tests across 19 files: `test/live.test.ts`, `test/past.test.ts`,
`test/launch.test.ts`, `test/tmux.test.ts`, `test/shutdown.test.ts`,
`test/relay.test.ts`, `test/static.test.ts`, `test/endpoints.test.ts`,
`test/rpc-client.test.ts`, `test/session-store.test.ts`,
`test/transcript-model.test.ts`, `test/subagent-model.test.ts`,
`test/session-actions.test.ts`, `test/sessions-api.test.ts`.
Coding-agent side: `test/rpc-registry.test.ts`,
`test/rpc-socket.test.ts`.

### Decisions made during implementation

a. `serveRpc` takes an `onReady` callback (`RpcServeOptions.onReady`)
   that receives the connection's internal `RpcExtensionUIContext` and
   pending-request plumbing. The stdio wrapper (`runRpcMode`) uses it to
   install extension UI context and call `initializeExtensions`. Socket
   connections omit `onReady`, so extension UI requests are never emitted
   to browser clients.

b. `serveRpc` is injected into `startRpcSocketServer` via
   `RpcSocketServerOptions.serve` (typed as `RpcServeFn = typeof serveRpc`)
   and lazily imported in `main.ts` only when `rpc.serve` is on. A static
   value edge from `interactive-mode.ts` to `rpc-server.ts` would create
   an import cycle: `interactive-mode.ts` -> `rpc-server.ts` ->
   `slash-commands/acp-builtins.ts` -> `builtin-registry.ts`
   (`BUILTIN_SLASH_COMMANDS_INTERNAL` evaluated at module scope, TDZ if
   the cycle has not finished). The injection via `rpc-socket.ts`
   type-only import (`import type { serveRpc }`) plus runtime parameter
   breaks the cycle.

c. The webgui package type-checks without the DOM lib because the
   coding-agent RPC type graph is only valid against bun-types (the
   tab-worker global `document` stub conflicts, `BodyInit` strictness
   differs). Browser globals are accessed through `src/lib/dom.ts`
   (runtime accessors) and `src/browser-globals.d.ts` (ambient type
   declarations for APIs not in bun-types).

d. `GET /api/past/:id` and `POST /api/past/:id/resume` accept either a
   session id or a file path. Ids are resolved across all projects
   (`resolvePastSessionPath` in `src/server/past.ts`).

e. `rpc.serve` lives in the Interaction tab, Collab group
   (`src/config/settings-schema.ts`). No `TAB_GROUPS` change was needed.

### E2E on the host (T23), local surface only

Daemon on `127.0.0.1:18081`, managed Chromium at 390x844, omp started via
`POST /api/launch` into tmux session 0.

Verified: live/past listing separated in the switcher; attach shows the
transcript identical to `tmux capture-pane`; prompts from the browser stream
in both clients; launch returns `{windowId, instanceId}` in under 1 s and the
entry appears in `/api/live`; resume of a past session by id opens a new
window and shows history via `get_messages`; shutdown returns 204, the omp
process exits, the tmux window survives with a fish prompt; daemon restart
with the tab open reconnects in about 8 s with the transcript intact; no
horizontal overflow at 390 px.

Not verified here: phone over Tailscale, iOS keyboard inset, steer/abort
mid-turn (short answers finished before intervention), network-level drops.

Defects found by the run and fixed:

- `serveRpc().close()` called `cancel()` on the still-locked input stream;
  the unhandled rejection took the whole omp process down whenever a socket
  client disconnected (contract D). `rpc-server.ts`, regression test in
  `test/rpc-socket.test.ts`.
- Launch used `fish -c 'omp'`, so the window closed with omp (contract H).
  Now `fish -C`, which drops into an interactive shell afterwards
  (`packages/webgui/src/server/tmux.ts`).
- `tmux new-window -t 0` fails when window 0 exists; target is now `0:`.
- Composer imported the `ThinkingLevel` value from the pi-agent-core barrel,
  which pulled bun-only modules into the browser bundle; it now imports the
  leaf module `@oh-my-pi/pi-agent-core/thinking`.
- `import.meta.main` in `src/server/index.ts` did not pass the tmux runner,
  so `/api/launch` returned 500.
- JSX text used `\u` escapes literally in `SessionList.tsx`.

### Phone E2E over Tailscale (T23), verified

User-confirmed on the phone via the Tailscale-served daemon on 8081 after
enabling `rpc: serve: true` in `~/.omp/agent/config.yml`. Setup pitfall
recorded in NOTES.md: `~/.omp/agent/settings.json` is a legacy source and
is not read as live config.

### Task list as executed (waves A-D)

Moved here from TASKS.md when all 24 tasks landed. Anchors are symbol names
and line numbers in the 2026-09-21 tree at planning time; they may have
drifted. Contract letters refer to PLAN.md "Contracts".

## omp (`packages/coding-agent`)

### T1 serveRpc
- Files: `src/modes/rpc/rpc-mode.ts` → new `src/modes/rpc/rpc-server.ts`.
- Depends: none.
- Move the body of `runRpcMode` (~821-1725) into `serveRpc(session, transport, options)`. `transport = { input: ReadableStream<Uint8Array>; output: Writable }`. Per call: own `RpcFrameEncoder`, `RpcOutputWriter`, dispatcher, pending-request map, `RpcSubagentRegistry`, `session.subscribe` listener; unsubscribe on input EOF. Pull out of the body: `PI_NOTIFICATIONS` (~832), writer-failure `process.exit` (~835), `setToolUIContext` install (~1068), `initializeExtensions` (~1072), EOF `disposeAndExit` (~1724), `pi.shutdown` exit. Options carry `onShutdown`, `onWriteFailure`, `uiContext?`. Returns `{ closed: Promise<void>; close(): void }`.
- Check: `rpc-mode.ts` has no dispatch code left. Tests run in T2.

### T2 runRpcMode wrapper
- Files: `src/modes/rpc/rpc-mode.ts`.
- Depends: T1.
- `runRpcMode` keeps its signature. Sets `PI_NOTIFICATIONS`, builds `RpcExtensionUIContext`, calls `initializeExtensions`, calls `serveRpc` with `claimRpcInput()` / `process.stdout`, exits on `closed` as before.
- Check: `test/rpc*.test.ts`, `test/modes/rpc-shutdown-persistence.test.ts`, `test/session/rpc-*.test.ts` pass unchanged. `omp --mode rpc`: `ready`, `get_state`, `prompt`, EOF → exit 0.

### T3 registry
- Files: new `src/modes/rpc/rpc-registry.ts`, `test/rpc-registry.test.ts`.
- Depends: B.
- `publishRpcHost(snapshot, opts) → { endpoint, token, update(snapshot), close() }`. `listRpcHosts(opts) → entry[]`. Copy from `collab/registry.ts` `publishCollabHost` (~419-510): entryId, 32-byte token, `resolveSocketEndpoint` + `sun_path` fallback, chmod, temp+rename, `process.once("exit")` cleanup. `update` rewrites the file atomically. Returns the endpoint path; does not open the `net.Server` (T4 does).
- Check: with `dir` override: file mode 0600; list returns it; `update` changes fields; dead pid pruned; long config root uses fallback dir.

### T4 socket server
- Files: new `src/modes/rpc/rpc-socket.ts`, `test/rpc-socket.test.ts`.
- Depends: T1, T3, C, D.
- `startRpcSocketServer(session, subagentEventBus, { onShutdown }) → { stop() }`. `net.createServer` on the registry endpoint, chmod 0600. Per connection: read one line, C, then `serveRpc(session, { input: Readable.toWeb(socket), output: socket }, { onShutdown, onWriteFailure: destroy socket })`. Track sockets. `stop()`: close server, destroy sockets, registry `close()`.
- Check: two clients get their own `ready` and responses; bad token → error frame + close; one client dropping leaves the other; `stop()` closes all.

### T5 interactive hook
- Files: `src/modes/interactive-mode.ts`, `src/config/settings-schema.ts`.
- Depends: T4, A, E.
- New `RpcServeController` next to `CollabController`: construct ~1349, start ~1645 when `rpc.serve`, `registerSessionChangeCallback` → registry `update`, stop at exit ~5648 and in `createSessionTeardown` ~1430. `onShutdown` → the same exit path `/quit` uses.
- Check: setting on → entry appears; `/new` → file rewritten, connection stays; quit → file and socket gone.

### T6 attach script
- Files: new `packages/webgui/scripts/attach.ts`.
- Depends: T5, B, C.
- Args: instanceId or pid, prompt text. Read registry, connect, C, `negotiate_protocol`, `get_state`, `prompt`; print frames until `agent_end`.
- Check: against omp in tmux: prompt shows in TUI, events print, both show the same answer.

## daemon (`packages/webgui`)

### T7 scaffold
- Files: `package.json`, `tsconfig.json`, `index.html`, `src/main.tsx`, `src/server/index.ts`, `test/`.
- Depends: none.
- Scripts from `collab-web/package.json` (`bun build ./index.html`, `oxlint`, `tsgo`). `private: true`. Import `../collab-web/src/*` read-only. Add to root workspace.
- Check: `bun run check`, `bun test`, `bun run build` → `dist/index.html`.

### T8 live endpoint
- Files: `src/server/live.ts`, `test/live.test.ts`.
- Depends: T3, T7, F.
- `GET /api/live` → `listRpcHosts` minus `token`, `endpoint`.
- Check: fixture dir → entries; dead pid omitted.

### T9 relay
- Files: `src/server/relay.ts`, `test/relay.test.ts`.
- Depends: T4, T7, C, F.
- `/ws/:instanceId`: look up endpoint, `net.connect`, send C, then pipe bytes both ways. Either side closes → close the other. Pause socket when `ws.getBufferedAmount()` exceeds a cap.
- Check: fake socket server that does C then echoes: WS gets `ready`, echo round-trips, server close → WS close.

### T10 past endpoints
- Files: `src/server/past.ts`, `test/past.test.ts`.
- Depends: T7, F.
- Port list/preview from `prototype/webgui-rpc-ui:packages/collab-web/src/server/rpc-bridge.ts` and `test/sessions.test.ts`.
- Check: prototype tests pass on fixture session files.

### T11 launch
- Files: `src/server/tmux.ts`, `src/server/launch.ts`, `test/tmux.test.ts`.
- Depends: T7, T8, F, H.
- `cwd` must be an existing dir else 400. Run H with `Bun.$`, return `windowId`. Poll `listRpcHosts` up to N s for a new entry with that cwd; include `instanceId` if found.
- Check: argv builder matches H exactly; bad cwd → 400.

### T12 resume
- Files: `src/server/launch.ts`.
- Depends: T10, T11.
- Same as T11 with `--resume <id>`. Unknown id → 404.
- Check: argv test; 404.

### T13 shutdown
- Files: `src/server/shutdown.ts`, `test/shutdown.test.ts`.
- Depends: T8, C, D, F.
- Connect, C, send `shutdown`, wait for close or timeout, 204. No tmux.
- Check: fake server records the frame; unknown id → 404.

### T14 static + dev
- Files: `src/server/index.ts`, `src/server/dev.ts`.
- Depends: T7, G.
- Serve `dist/`, SPA fallback, reject paths that resolve outside `dist`. Dev mode via Bun HTML bundler. Bind per G. Route `/api/*`, `/ws/*`.
- Check: `/` → index; `/../etc/passwd` → 404; routes reach T8-T13, T9.

### T15 endpoint tests
- Depends: T8-T14.
- One `Bun.serve` test hitting every route with T3/T10 fixtures.
- Check: `bun test` green.

## browser (`packages/webgui`)

### T16 rpc client
- Files: `src/lib/rpc-client.ts`, `test/rpc-client.test.ts`.
- Depends: T7, F.
- WebSocket transport. Frame codec from `coding-agent/src/modes/rpc/rpc-frame.ts`. On open: `negotiate_protocol`, `get_state`, `get_messages`. Request ids, event stream, connection state. Types from `rpc-types.ts`.
- Check: fake WS: attach sequence, response by id, events, close state.

### T17 transcript
- Files: `src/components/transcript/*`.
- Depends: T16.
- Map `get_messages` + streaming events to collab-web `Transcript`, `Markdown`, `tool-render` props.
- Check: fixture renders text, tool card, streaming message.

### T18 subagents
- Files: `src/components/agents/*`.
- Depends: T16.
- Feed RPC subagent frames to collab-web `AgentDrawer`.
- Check: fixture with two subagents renders both.

### T19 composer
- Files: `src/components/shell/Composer.tsx` (from prototype).
- Depends: T16.
- prompt, steer, follow-up, abort; `get_available_models`, `set_model`, `set_thinking_level`.
- Check: each control sends the right command to a fake client.

### T20 session list
- Files: `src/components/shell/SessionList.tsx` (from prototype `SessionSwitcherModal.tsx`).
- Depends: T8, T10-T13, F.
- Live section, past section. Live → attach. Past → resume. New → cwd input → launch. Shutdown with confirm.
- Check: mocked fetch; sections render; actions hit the right routes.

### T21 reconnect
- Files: `src/lib/rpc-client.ts`.
- Depends: T16, T9.
- On close: backoff, reconnect, rerun attach, replace state from `get_messages`.
- Check: fake WS drop mid-stream, reopen → state equals fresh attach.

### T22 phone layout
- Files: `src/styles/*`, `src/components/shell/shell.css` (from prototype).
- Depends: T17, T19, T20.
- Viewport, keyboard inset, scrollback, header with session name and switcher.
- Check: browser at 390x844: no horizontal overflow; composer above keyboard.

## ops

### T23 phone e2e
- Depends: T5, T9, T15, T20, T21.
- Build, run daemon in its tmux window, `rpc.serve` on, open via Tailscale: attach, prompt, steer, abort, new, resume, shutdown.
- Check: every bullet in PLAN "What it feels like when done (A)".

### T24 records
- Depends: T23.
- `HISTORY.md` entries with file pointers. `NOTES.md` rewritten for what is open.

## Waves

- A: T1, T3, T7, T10, T16, T22
- B: T2, T4, T8, T9, T11, T12, T13, T14, T17, T18, T19
- C: T5, T6, T15, T20, T21
- D: T23, T24


## 2026-09-21 (late): presentation rewrite

The browser client's UI layer was rebuilt. Transport (`rpc-client.ts`),
daemon, and the coding-agent RPC side are unchanged except one dev-mode
routing fix.

### Removed
- All imports from `packages/collab-web`. Copied and owned: Markdown
  (`components/transcript/Markdown.tsx`), tool views
  (`components/transcript/tool-views/`), `styles/tokens.css`, `styles/base.css`.
- `components/shell/{Composer,SessionList,HeaderBar}.tsx`,
  `session-list.css`, `components/agents/AgentDrawer.tsx` and their tests.

### Added
- `lib/route.ts` (`parseRoute`/`routeHash`/`navigate`), `lib/notify.ts`
  (toast store), `lib/layout.ts` (breakpoints), `lib/session-groups.ts`
  (past-session grouping by project and day, display-name fallback).
- `components/shell/{AppShell,TopBar,StatusStrip,ConnectionBanner,Toasts}.tsx`;
  responsive grid in `shell.css` (`minmax(0,1fr)` columns; 720/1100 px).
- `components/composer/{Composer,ModelPicker,ThinkingPicker,SlashAutocomplete,useComposerKeyboard}`.
- `components/sessions/{SessionsScreen,SessionRow,NewSession}.tsx` with
  cancellable polling and refresh on visibility.
- `components/transcript/Transcript.tsx` virtualized with
  `@tanstack/react-virtual`; rows under `components/transcript/rows/`.
- `components/agents/{AgentsPanel,AgentRow}.tsx` with tree indentation from
  `parentToolCallId`.
- Store: `stats` and `commands` in `SessionSnapshot`; `echoUser()` for the
  pending prompt row; atomic resync. `transcript-model.ts`: developer rows,
  `prependEntries`, `pendingUser`, stream cleared on assistant
  `message_end`. `session-actions.ts`: stats/commands/messages-page/
  subagents helpers; data-URL to `ImageContent` conversion.
- Build: `--splitting`; katex is loaded with `import()` on the first math
  token (entry 0.60 MB + 0.27 MB katex chunk, was one 0.88 MB file).
- `src/server/index.ts`: dev mode no longer shadows `/api/*`, `/ws/*`,
  `/healthz` with the HTML catch-all.

### Defects found by driving a live session and fixed
- Shell grid used `1fr`, so the top bar's min-content width pushed the
  whole layout to 416 px at a 390 px viewport.
- Title showed the raw instanceId; now session name, else cwd basename
  (from `/api/live`), else instanceId.
- Sessions sheet stayed open after hash navigation; routing now owns it.
- User prompt was invisible until the session echoed it (several seconds);
  now echoed locally.
- Tool card rendered twice between assistant `message_end` and
  `turn_end` because the stream was retained alongside the committed entry.
- Composer images were dropped by `App.handleSend`.
- Expand-all toggle only seeded per-card state; now authoritative until a
  per-card tap overrides it.
- `lazy()` around the whole Markdown component deferred all Markdown, and
  without `--splitting` Bun inlined the import anyway.

### Verification
Headless Chromium at 390, 820, and 1280 px against a live tmux session:
no horizontal overflow at 390 px; pending prompt visible within 0.7 s;
streaming text grows every 250 ms; single tool card while running; model
picker; expand-all; katex chunk fetched only after a math message.
`bun run check` clean; 185 tests across 21 files.

Test approach note: a subagent's first composer test used happy-dom plus
React fiber internals and mutated globals; replaced with pure-function
tests (`enterSubmits`, `resolveSendMode`, `matchingCommands`) and SSR
assertions. `happy-dom` was removed again.

## 2026-09-21 (late): iPhone home-screen mode

Reported: in standalone mode the composer sat under the home indicator and
focusing it scrolled the whole app off the top. Fixed by iteration against
the device; each step below was tried and observed.

- `viewport-fit=cover` (to get `env(safe-area-inset-bottom)`) moved the
  layout viewport origin to the screen top without growing it, leaving a
  status-bar-height hole under the composer regardless of
  `apple-mobile-web-app-status-bar-style`. Removed. Home-indicator
  clearance is a fixed 42px on `.cmp-composer`, gated by
  `html[data-standalone="true"]` set in `main.tsx` from
  `navigator.standalone` / `display-mode: standalone` (the media query
  alone did not apply on the device), and suppressed while
  `data-keyboard="true"`.
- `apple-mobile-web-app-capable` is required: with a non-Safari default
  browser, a home-screen bookmark without it opens in that browser.
- `.sh-app` is `position: fixed; top: 0; bottom: 0`. `useViewportHeight`
  (`App.tsx`) applies `visualViewport` height/offset and sets
  `data-keyboard` only while a textarea/input has focus; iOS misreports
  `visualViewport` at rest in standalone mode.
- `src/server/static.ts`: `Cache-Control: no-cache` on `index.html`,
  `immutable` on hashed assets. The home-screen app had been serving a
  stale bundle across several attempts.

## 2026-09-21 (late): status strip spacing, stuck stream fix, session shutdown, top bar refinement

- **Stuck streaming and thinking state:** `SessionStore` retained initial `sessionState.isStreaming = true` across turn completion because `agent_end` did not update `sessionState`. Fixed by resetting `isStreaming: false` on `agent_end` and re-fetching state on completion/config events.
- **Status strip mobile overflow:** Redesigned into left and right groups with `justify-content: space-between`. Truncated model name with ellipsis, removed redundant `tok` suffix, added pulsing indicator dot, and pinned the tools toggle to the right. Total width fits 375px+ screens without clipping.
- **Live session shutdown:** Added `shutdown` command handling in `rpc-server.ts` and `rpc-types.ts`, triggering graceful interactive mode exit. Updated `shutdown.ts` to handle response frames and reduced socket timeout to 5s. Added `idleTimeout: 30` to `Bun.serve`.
- **Top bar polish:** Tapping title now toggles the Info sheet (which displays the full un-truncated title). Tapping the connection dot opens a popover showing connection details and a manual reconnect button instead of firing toasts. Subagents button moved to the far right using a `Bot` icon with an active count badge.
- **Toast hardening:** Fixed raw `\u2715` escape to Lucide `X`, capped active toasts to 3, deduplicated repeated notices, and auto-dismissed error toasts after 8s.

## 2026-09-21 (late): subagent tree rendering, new session button, shutdown error handling

- **Subagents panel empty on active runs:**
  1. `AgentsPanel.tsx` filtered root agents strictly with `if (!node.snapshot.parentId)`. Top-level subagents spawned from the main session carry `parentToolCallId` (`call_...`), which caused them to be excluded as roots. Fixed to classify an agent as a root when its `parentId` is not present in the agent tree.
  2. `SessionStore` (`src/lib/session-store.ts`) omitted `fetchSubagents()` on initial attach and turn completion (`turn_end`/`agent_end`). Added initial and turn-end queries to sync active and completed subagents.
- **Sessions screen header:** Replaced text "New" button with a 44×44px `+` button in `SessionsScreen.tsx` (and styled in `sessions.css`), which flips to `×` when the creation form is active.
- **Graceful shutdown error handling:** Wrapped `shutdownLiveSession` in `src/server/shutdown.ts` with try/catch to return a clean 500 Response instead of crashing Bun with an unhandled rejection when stopping an older omp process.

## 2026-09-22: slash command support in webgui

- **`command_output` frame handling:** `transcript-model.ts` now handles
  `command_output` frames from the RPC server, rendering them as developer
  (system) rows in the transcript. Previously these were silently dropped.
- **`prompt_result` frame handling:** `transcript-model.ts` clears the
  optimistic `pendingUser` bubble on `prompt_result { agentInvoked: false }`,
  preventing stuck user messages when a slash command executes locally.
- **App.tsx prompt cleanup:** `handleSend` clears `pendingUser` when the
  prompt response indicates non-agent work or on send failure.
- **`session_info_update` frame:** `session-store.ts` re-fetches session
  state on `session_info_update` (title changes from `/rename`, `/new`).
- **`/new` and `/clear` text-mode handlers:** Added headless `handle`
  implementations in `builtin-lifecycle.ts` so these commands execute over
  RPC instead of falling through to the LLM as prompt text.
  `/new` calls `session.newSession()`, `/clear` calls
  `session.resetSessionContext()`.
- **RPC frame types:** Added `RpcCommandOutputFrame`,
  `RpcSessionInfoUpdateFrame`, `RpcConfigUpdateFrame` to `rpc-types.ts`
  and included them in `RpcSessionEventFrame`.
- Tests: 194 across 21 files (webgui), 88 across 1 file (acp-builtins).

## 2026-09-22: model roles and agent model assignment

- **RPC (`packages/coding-agent`):** `get_model_roles`, `set_model_role
  { role, selector | null }`, `get_agents`, `set_agent_model { agent,
  selector | null }`; `set_model` accepts `persist` and `thinkingLevel`.
  Builders in `src/modes/rpc/rpc-model-config.ts` reuse `getKnownRoleIds`,
  `resolveRoleModelFull`, `roleCandidatePool`, `discoverAgents`,
  `resolveAgentModelSelection`. Writes go through `Settings.setModelRole` /
  `settings.set("task.agentModelOverrides")` + `flush()`, so they get the
  same per-key merge against external edits as the TUI. `config_update`
  carries `modelRoles: true` / `agents: true` after mutations. Tests:
  `test/rpc-model-config.test.ts`.
- **Webgui:** route `#/s/<id>/models`; `components/models/` with
  `ModelsScreen` (roles with source badges global/project/fallback/active,
  agents with declared/override/effective model), and `ModelPickerSheet`,
  the single picker for active model (This session / Set as default),
  roles, and agent overrides. Replaces `composer/ModelPicker.tsx` and
  `ThinkingPicker.tsx`. Store carries `roles`/`agents`, refetched on
  `config_update`. Models button in the top bar.
- **Composer:** textarea height recomputed from a `text` effect, so it
  shrinks back after send (was stuck at the grown height).
- Verified against a fresh omp launched via `/api/launch`: role set/clear
  and agent override set/clear round-trip to `config.yml` and back into
  the UI via `config_update`; bad selector rejected with an error toast.
- Tests: 221 across 23 files (webgui), 16 across 2 files (rpc-model-config,
  rpc-socket).

## 2026-09-23: model-config parity (item 5, W0-W3)

- **Design (W0):** contracts I..N in PLAN.md. Per-capability commands, no
  generic settings write; no single `get_model_config` frame, instead
  `get_model_roles` / `get_agents` grew fields and `get_model_browser` was
  added. Active-model explanation is `RpcSessionState.modelSource`
  (`role | temporary | ephemeral | fallback`); context promotion has no
  public session state and is not reported. Login, fallback-chain editor,
  cross-client `config_update` push, and selector preview moved to
  TASK.md "Deferred" as separate features.
- **RPC (`packages/coding-agent/src/modes/rpc/`):** `success`/`errorResponse`
  moved to `rpc-response.ts`; handlers split into `rpc-model-config.ts`
  (`set_model_role {persist, storage}`, `delete_model_role`,
  `set_cycle_order`, `set_model_tag`, `cycle_role_model`, `buildModelRoles`
  with `provenance`/`custom`/`autoSelected`/`tag`/`cycleOrder`/`modelTags`),
  `rpc-model-browser.ts` (`get_model_browser`, `refresh_models`),
  `rpc-agents.ts` (`buildAgents` with `serviceTier`/`prewalk`/`advisor`/
  `isDefaultTaskAgent`/`precedence`; `set_agent_enabled`,
  `set_agent_service_tier`, `set_agent_prewalk`, `set_agent_advisor`).
  `AgentSession.modelSource` getter plus `SessionManager.
  getLastModelChangeEntry()`. Default-role writes mirror the TUI hub's
  shadowing rules (`selector-controller.ts` `onAssign`/`onUnassign`).
  `resolveRoleAssignments` is imported read-only from
  `@oh-my-pi/pi-tui/overlays/model-browser`; nothing moved out of the TUI.
  Tests: `rpc-model-roles`, `rpc-model-browser`, `rpc-model-source`,
  `rpc-agents` (64 across 7 RPC files).
- **Webgui data (W2):** action wrappers for every command; store gains
  `browser`, `applyRoles`/`applyAgent`/`applyBrowser`, refetch on
  `config_update {models}` and on `model_changed`.
- **Webgui UI (W3):** `components/models/` rebuilt: `useModelsHub` hook
  (state + RPC), `ModelsScreen` with Active / Roles / Agents / Providers,
  `ActiveSection` (cycle Prev/Next, explanation line, streaming hint),
  `RolesSection` + `RoleRow` + `CycleOrderEditor` (scope badge, session-only
  provenance, auto badge, tags, new/delete custom roles), `AgentsSection` +
  `AgentRow` (enable switch, tier select, prewalk/advisor segments,
  precedence expander), `ProvidersSection` (auth/discovery, refresh),
  `ModelPickerSheet` rewritten on `RpcModelBrowserResult` (recent-first,
  role chips, TPS/TTFT, kind tabs, locked rows, scope row, keyboard + focus
  trap). Props contracts in `contract.ts`. `Composer` takes its own
  `ComposerModel` type. Tests: 284 across 27 files.
- **E2E:** fresh omp launched through the daemon; every new command driven
  over the socket. Caught and fixed: session-only clear wiped the persisted
  role; `:level` selectors double-suffixed; full catalog exceeded the 1 MiB
  frame cap (browser now lists authenticated providers' models plus
  referenced locked models). Hub rendered once headless at 390px.
- **Verification & Polish (W4):** human review pass completed.
  Desktop model hub capped at 900px with horizontal single-line role rows
  at >= 720px; fine-pointer 28px delete button on desktop. Added `auto`
  mode option to the model picker sheet thinking level options.
  Added official collab-web gradient favicon SVG to `index.html`.
  Fixed transcript auto-scroll snapping to bottom on newly submitted
  user messages. Enabled global `Ctrl+P` / `Shift+Ctrl+P` (and Cmd+P on macOS)
  shortcuts to cycle role models forward and backward over RPC.

## 2026-09-23: provider login from the phone (D1)

- **RPC (`packages/coding-agent/src/modes/rpc/rpc-login.ts`):**
  `get_login_status`, `login_start`, `login_input`, `login_cancel`,
  `logout` (contract O). `RpcLoginController` holds one flow per
  connection, maps `oauth.login` callbacks to `login_event` frames
  (`auth`/`progress`/`prompt`/`manual_input`/`done`/`failed`), always
  offers `onManualCodeInput`, aborts on `login_cancel` and on socket
  close. `BACKGROUND_COMMANDS` in `rpc-server.ts` adds the three login
  commands to the `bash` background path so the serial queue keeps
  flowing. Upstream `login` / `get_login_providers` untouched. Tests:
  `test/rpc-login.test.ts` (fake provider via `registerOAuthProvider`).
  `test/rpc-model-browser.test.ts` fake registry gained
  `hasConfiguredAuth`/`hasConcreteAuth` (was failing after the last
  upstream sync).
- **Webgui:** actions and `loginStatus`/`login` store slices driven by
  `login_event`; reconnect marks an in-flight login cancelled.
  `LoginSheet` (open sign-in page, copy link, progress, paste field for
  the dead redirect page's address, masked prompt input, cancel/done/
  failed states, focus trap). Locked provider rows and locked picker rows
  open it, replacing the "No API key" toast. Providers section lists
  stored accounts with a confirm-then-Log-out control. `lib/dom.ts` gained
  a clipboard typing.
- **E2E over the socket against a fresh omp:** status, pre-URL prompt
  answered, unknown requestId refused, `auth` with device code, duplicate
  start refused, cancel -> `failed {cancelled:true}`, loopback provider
  emits `manual_input`, `get_state` answered mid-login. Completed login
  and iPhone pass pending.
- Tests: 312 across 28 files (webgui); 17 across rpc-login + rpc-model-browser.

## 2026-09-24: settings changes reach every tab (D3)

- **RPC (`packages/coding-agent/src/modes/rpc/rpc-config-feed.ts`):**
  `subscribeConfigUpdates(settings, output)` listens to
  `Settings.onEffectiveChange`, maps the changed path to `modelRoles` /
  `agents` flags, gathers a burst in one microtask, sends one
  `config_update`. `serveRpc` subscribes per connection and unsubscribes
  in `cleanup()`. The TUI and every tab share one Settings object, so a
  change from any of them reaches all tabs.
- Command handlers in `rpc-model-config.ts` and `rpc-agents.ts` no
  longer send `config_update` and lost their `output` parameter.
  `models: true` (login, refresh) unchanged.
- Tests: `test/rpc-config-feed.test.ts` (direct `setModelRole`, agents
  path, burst, unrelated path, two subscribers, unsubscribe, one frame
  per handler call). Handler tests dropped their `config_update`
  asserts. `test/rpc-socket.test.ts` stub session gained
  `onEffectiveChange`.
- Live: fresh omp, two socket connections; `set_model_role` on A gave
  one `config_update` on both A and B.
- Real check: model changed in the TUI of a fresh omp showed up on the
  phone without reattach.
- Not covered: another omp process changing settings (file stays
  correct, this process shows the old value until it reloads); login
  done in the TUI (auth storage, not Settings).

## 2026-09-24: protocol v3 (history paging and streaming deltas)

Design in PIPELINE.md. The browser log is the saved session entries of the
current branch.

### omp (`packages/coding-agent`)

- `src/modes/rpc/rpc-v3-types.ts`: wire contract. Events `msg_start`,
  `block_start`, `delta`, `block_end`, `msg_end` (assistant streams only),
  `entry`, `branch {leafId}`, `tool_output {text, replace?}`; `history`
  command and result.
- `src/modes/rpc/rpc-v3.ts`: per-connection translator and `history`
  handler. Newest page first, limit 50 (max 200), `live` streams on the
  newest page, `branch_changed` only when `before`/`leafId` is off the
  current branch. Secrets restored at the boundary. `agent_end`/`turn_end`
  payloads stripped on v3.
- `src/modes/rpc/rpc-server.ts`, `rpc-frame.ts`, `rpc-types.ts`: `ready`
  lists `[1, 2, 3]`; `negotiate_protocol` accepts 3; the `history` answer
  is written in the snapshot tick. v1/v2 output unchanged.
- `src/session/session-manager.ts`: synchronous `onEntry` and
  `onLeafChange` listeners, notified on every leaf move.
- `test/rpc-v3.test.ts`.

### webgui

- `rpc-client.ts`: negotiates v3; `incompatible` state and the banner
  "This omp is too old, restart it" for older omp; `history()`.
- `transcript-model.ts`: v3 reducer; rows keyed by entry id, rows born live
  keep `live:<sid>`; frozen error/aborted rows survive `agent_end`.
- `session-store.ts`: newest page on attach, resync and branch; older pages
  on demand (`loadOlder`); halving retry on transport-limit errors.
- `Transcript.tsx`: scroll anchoring on prepend; memoized finished rows;
  virtualizer measures on the next animation frame (fixes the
  ResizeObserver loop error on expand/collapse all tools).
- Removed the `get_messages`/`message_update` transcript path and
  `getMessagesPage`.

Verified: webgui 337 tests, coding-agent `rpc-*`/`session-manager*` tests;
E2E against a fresh omp in headless Chromium at 390px (history load,
streaming, mid-stream attach in a second tab, incompatible banner on a
pre-v3 omp).

## 2026-09-24 (late): bug fixes from real use

Found by the user driving this session from the phone and desktop.

- **First word stutter** (`f36d1468aa`). pi-ai buffers the provider `start`
  event by reference during auth-retry (`packages/ai/src/stream.ts`
  ~1566), so it arrives already holding later deltas. `rpc-v3.ts`
  `#handleMessageStart` now sends `msg_start` with empty content; block
  frames carry all text. Upstream buffering left as is.
- **Queue** (`3813d41451`). RPC `abort {clearQueue?}` clears the queue
  before aborting (TUI Esc order) and returns the cleared messages; webgui
  Stop restores them into the composer. Pending rows hold `{text, images}`
  and match arriving user entries by text (oldest as fallback), which
  fixed a duplicated row after an out-of-order prompt and the missing
  image-only pending row. Relay decodes socket chunks as a UTF-8 stream
  but stays verbatim: an attempted line-splitting relay broke the
  handshake, because `rpc-client` splits on `\n` itself.
- **Scroll jump on history paging** (`d3a223191d`). Virtualizer had no
  `getItemKey`, plus a hand-rolled rAF scroll correction and first-measure
  corrections above the fold: 1500-1700px jumps per page and up to 14
  reverse kicks. Now `getItemKey`, `anchorTo: "end"` (tanstack handles iOS
  momentum), no first-measure correction above the viewport, prefetch at
  1500px. Verified on iPhone.
- **iOS one-tap send** (`d5c30a5c19`). Composer buttons cancel `mousedown`
  so the textarea keeps focus; the keyboard no longer closes and eats the
  first tap.
- **Busy state, lost prompts, revived subagents** (`7db19c5986`). A busy
  plain prompt got success and then an error the client dropped; now one
  immediate error, prompts carry `streamingBehavior: "steer"` (TUI
  parity), failed sends restore the draft (`rpc-client` `onLateError`).
  First attach never fetched `get_state`, so a reload mid-tool-call showed
  an idle composer; `turn_end` no longer clears `working`. Subagent
  snapshot state moved to one `RpcSubagentTracker` per process bus, so a
  reconnect sees running and revived agents; the turn-end refetch merges
  instead of replacing.

Verified: webgui 357 tests, coding-agent `rpc-*` 222; live repros on fresh
omps (session-only non-Antigravity models) in headless Chromium; phone
checks by the user for scroll, one-tap send, steer, queue, stop.

## 2026-09-24 (night): session controls, todos, GUI tmux

- Back arrow (`.tb-back`) shows at all widths.
- Session controls: rename by tapping the title (`session_info_update`
  frame on name change), rewind on user rows (`branch`), delete past
  sessions (`DELETE /api/past/:id`: 400 bad id, 404, 409 live), Retry
  button (`/retry` works over RPC).
- Todos: status strip progress, `#/s/<id>/todos` panel with tap to set
  (`set_todos` now persists a user-edit entry), transcript tree card;
  consecutive todo calls merge into one card keyed by the first call;
  tree rails continue through wrapped lines; completed tasks strike
  through.
- GUI launches go to tmux session `ompgui`, tagged `@ompgui`, and run
  `fish -C 'omp …; exit'` so the window closes with omp; `/api/live`
  reports `origin` and rows show a GUI badge.
- Stop restoring queued messages verified by the user.
- Fix: the rename hook threw on stub sessions without
  `onSessionNameChanged`, before `ready`; 4 `rpc-socket` tests timed out.
  Guarded in `rpc-server.ts`.
- `research/` untracked and git-ignored.

Verified: webgui 419 tests, coding-agent `rpc-*` 226; each feature live
in headless Chromium at 390px and 1280px; the user checked every item by
hand. Commits `2a13df5616`, `37ce60849b`.

## 2026-09-25: mermaid diagrams

- ` ```mermaid ` fences render as SVG (`Markdown.tsx`). mermaid loads on
  the first closed fence, like katex; results cache by source (max 100)
  and rows re-render when a diagram settles. Unclosed (streaming) and
  invalid fences show their source. `securityLevel: "strict"`;
  `suppressErrorRendering` stops mermaid appending its error SVG to
  `<body>`.
- Tap a diagram: `MermaidViewer.tsx`, full screen, `@panzoom/panzoom`
  loaded on open; pinch or wheel zoom, drag pan, close button or Esc.
  Pinch focal drift (148px) fixed by making the transformed stage fill the
  viewport; measured 2px after with CDP two-finger touch events.
- Entry bundle unchanged at 0.69MB; mermaid is ~1.5MB of lazy chunks.

Verified: webgui 419 tests; throwaway harness (valid, invalid, unclosed
fences) and live session at 390px in headless Chromium; the user checked
tap, zoom and pinch on the phone. Commit `dcf3a75793`.

## 2026-09-25: parity package 3 (touch and composer ergonomics)

- Copy button (`CopyButton.tsx`) on Markdown fences and on `CodeBlock`,
  `Output`, `DiffBlock`; diffs copy new-side text. Not on inline code.
- Prompt history (`lib/prompt-history.ts`): up/down buttons and
  ArrowUp/ArrowDown on the first/last caret line; unsent draft restored
  past the newest entry.
- Top bar session actions menu: Compact, Handoff, Clear context, New
  session, each behind a confirm. Clear sends prompt `/clear`, which RPC
  runs via the builtin `handle` (`resetSessionContext`).

Verified: webgui 455 tests; live omp at 390px in headless Chromium: copy
to clipboard, history recall and draft restore, clear context (3
messages dropped), new session, compact error toast. Handoff checked by
unit test only.

## 2026-09-25: top bar fixes

- Rename input 15px to 16px: iOS zoomed on focus and stayed zoomed.
- Connection popover anchors to the top bar's right edge (was the dot,
  so it ran off the left edge at 390px); capped at viewport width.

Verified: webgui 455 tests; popover on screen at 390px in headless
Chromium; the user confirmed both on the iPhone.

## 2026-09-25: iOS resume reload

- Cause of the visible hard reload on reopen: the daemon on 8081 ran in
  dev mode (`bun --hot`). Bun's HMR client reloads the page when its
  `/_bun/hmr` socket drops, which iOS does on every suspend. Dev mode
  also serves unbundled modules (the "many files"). Production
  (`webgui:build` + `webgui`) has no HMR socket.
- Reconnect no longer rebuilds the transcript: `resetTranscriptForResync`
  keeps saved row keys; live keys carry a connection epoch
  (`live:<epoch>:<sid>`) because sids restart per connection;
  `applyHistoryPage` reuses entry objects by id, keeps loaded older
  pages on the same branch, replaces only on branch change; the store
  emits once after the history settles.
- `ConnectionBanner` overlays the transcript (no layout shift) and shows
  connecting/reconnecting only after 1s; closed/incompatible at once.

Verified: webgui 472 tests; headless Chromium at 390px: closing the
session socket kept 21 of 22 row DOM nodes, no banner, same page;
closing `/_bun/hmr` navigated the page (the reported reload).

## 2026-09-26: usage screen and context indicator

- Status strip: context shown as `N% / window` (e.g. `1% / 1M`), was
  never rendered (read `{used,total}`, real shape `{tokens,
  contextWindow, percent}`); colours at 10/25/50% (user's thresholds,
  `lib/context-usage.ts`). Cumulative token total removed.
- RPC (coding-agent, `modes/rpc/rpc-usage.ts`): `get_usage_reports`
  (`raw` stripped, shared quotas collapsed, `active` computed
  server-side, `refresh` invalidates the UsageService cache, empty on
  failure), `get_reset_credits`, `redeem_reset_credit`; all off the
  serial command queue.
- Usage screen `#/s/<id>/usage` from the ⋮ menu: context bar, session
  tokens and cost, provider limits per account with percent and reset
  countdown, reset credits with a confirmed Redeem.

Verified: webgui 488 tests, coding-agent `rpc-*` 236; fresh omp at
390px in headless Chromium: strip `1% / 1M`, menu to usage screen,
Codex, Antigravity and Anthropic limits with reset times, Refresh, reset
credits listed; the user confirmed the screen after restarting omp.
Redeem not exercised live (spends a real credit).

## 2026-09-26: plan mode

- RPC (coding-agent, `modes/rpc/rpc-plan.ts`, `RpcPlanCoordinator`):
  `get_plan_state`, `set_plan_mode`, `approve_plan {reviewId, action:
  execute|compact|refine, feedback?}`; pushes `plan_state` on every
  change (TUI, phone or agent) and `plan_review` when a plan awaits
  approval, re-sent on attach, `null` once answered. Types in
  `rpc-types.ts`. Refused when `plan.enabled` is false; stale
  `reviewId` is an error.
- TUI-hosted sessions (every webgui session): the phone answer picks the
  matching choice in the TUI's own review overlay
  (`answerPlanReview`), so `InteractiveMode.#approvePlan` runs
  unchanged. First answer wins; the other side closes. Headless hosts
  compact with `internalGuidance`; compaction failure still executes,
  only cancellation skips. Agent-facing text in
  `prompts/system/plan-mode-{approved,refine}-result.md`.
- Webgui: plan chip in the status strip (hidden when unavailable or on
  hosts without the RPC), `components/plan/PlanReviewSheet.tsx` with
  rendered plan, Approve and execute / Approve and compact / Refine
  (16px textarea), 42px home-indicator clearance when standalone.
- Fix: silent aborts (plan approval, TTSR) rendered as "ABORTED
  `__omp.silent_abort__`" with Retry; `transcript-model.ts` now skips
  them via `@oh-my-pi/pi-ai/error/flags` (new export, ~2.5KB).
- Fix: older omp hosts raised "get_plan_state: Unknown command" on
  attach; now ignored.

Verified: webgui 514 tests, coding-agent `rpc-*` 325; live QA on fresh
sessions at 390px (4 parallel agents): execute, compact (32K to 24K then
executed), refine with and without text, TUI/phone toggle sync both
ways, answer in TUI closes phone sheet, reload and navigate-back restore
the sheet, mid-stream toggle, Esc during review; user confirmed execute
and compact on iPhone. Not exercised: plan model role switch (no `plan`
role configured), real iOS keyboard with the refine box.

## 2026-09-26: iOS zoom, connection banner, live session titles

- Every input, textarea and select computes >= 16px (base rule in
  `styles/base.css`; cwd input, model picker search, InfoPanel rename
  raised from 13-15px). User confirmed no focus zoom on iPhone.
- Fix: sessions list showed "WebSocket disconnected from host" with no
  session attached (`EMPTY_SNAPSHOT` is `closed`); `App.tsx` renders
  `ConnectionBanner` only when a store exists.
- Fix: live rows on the sessions list kept the title and model from omp
  startup. `RpcServeController` now rewrites the registry entry on
  rename, auto-title, model change and session switch; `startedAt` is
  fixed at controller start (it drifted on every rewrite). Registry
  write failures are logged, not thrown into those callbacks.
  `rpc-registry.ts` shares one temp+rename writer for publish and
  update. Regression test `test/rpc-serve-session.test.ts`.
- Fix: the sidebar kept the old title after a rename until the next
  session switch. `SessionsScreen` takes `currentSessionName` and shows
  it on the attached row at once (the registry poll runs every 10s), and
  reloads the list when it changes. Test `test/sessions-screen.test.tsx`.

Verified: webgui 515 tests, coding-agent `rpc-*` 250; user confirmed
the renamed title on the live list.

## 2026-09-26: sessions menu, live recaps

- `#/` shows only the sessions menu: no sidebar or inspector at any
  width. `AppShell` adds `sh-app--solo` (one grid column) when both side
  slots are absent.
- Registry entries carry `sessionFile`; older entries parse as `null`.
  Recaps are read with upstream `listSessionRecaps` from `session-index.ts`.
- `/api/live` adds `recap {text, createdAt} | null`: the latest recap,
  dropped once the session file mtime passes it (recaps never write the
  JSONL). `sessionFile` is stripped from the response. Test
  `test/live-recap.test.ts`.
- Live sessions: green label with count, green-tinted cards with a left
  strip, recap in an inset box; on desktop an equal-height card grid
  (min 320px columns) with a small Stop button. Past rows are flat,
  muted list lines.
- `※ recap` is a TUI status line, never a transcript entry (TASK item 6).

Verified: webgui 520 tests, coding-agent `rpc-*` 253; headless Chromium
at 1500px and 390px with a mocked `/api/live`. Not verified end to end
with a real recap on a live card.

## 2026-09-27: home-screen icon

- iOS showed a generic home-screen icon: `apple-touch-icon` pointed at
  `favicon.svg`, which iOS ignores. Added `apple-touch-icon.png` (180px,
  rendered from `favicon.svg` with square corners; iOS rounds them).

Verified: production build emits the PNG and the dev daemon serves it.
Not verified on an iPhone.

## 2026-09-27: status bar color, keyboard after re-add

- iOS status bar matches the top bar: `theme-color` metas in
  `index.html` per `prefers-color-scheme` (`#16111c` dark, `#ffffff`
  light), hex copies of `--bg-raised`; comment in `tokens.css`.
- Re-adding the home-screen app for the new icon left text fields
  focusable but the keyboard never appeared, home-screen app only. Not
  our code (keyboard path unchanged, bundle hashes identical across
  builds): WebKit bug 279904. Restarting the iPhone fixed it. Recorded in
  NOTES.md.

Verified by the user on iPhone: status bar color, typing after restart.

## 2026-09-27: parity re-audit, production build

- `parity.md` rewritten from a per-group re-verification against current
  code: 58 of 116 in-scope rows Done, 35 Partial, 23 Missing; a numbered
  83-item gap list to 100% (including 25 uninventoried items); 10 N/A
  rows listed separately and excluded from totals. PLAN item 6 points at it.
- Production build was broken: `bun build ./index.html` put a mermaid
  chunk in the script tag, so `dist` rendered a blank page. Replaced by
  `scripts/build.ts` (entry `src/main.tsx`, production React, katex
  dedupe plugin, generated `index.html` with `modulepreload`, build-time
  brotli/gzip, size log).
- `static.ts`: `serveStatic(req, distDir)`; serves `.br`/`.gz` by
  `Accept-Encoding` with `Vary`; direct `/index.html` no longer
  `immutable`; ETag/304 on `index.html`; direct `.br`/`.gz` URLs 404.
- Initial load 549KB raw / 136KB brotli (was 459KB of mermaid code with
  the app never loading; a correct old entry would have been ~800KB
  uncompressed).
- Tests: `test/build.test.ts` (runs the build in a subprocess; in-process
  `Bun.build` broke later dev-mode HTML bundling in the same process),
  `test/static.test.ts` extended.

Verified: webgui 543 tests serial and `--parallel`, `bun run check`;
production daemon on a spare port mounted the app in headless Chromium
with live sessions, entry served `br` + immutable, `/index.html`
`no-cache` + ETag. Not verified on an iPhone.

## 2026-09-27: plan mode leftovers verified

User confirmed live: the plan (Architect) role model switches on enter
and approve, and the refine textarea works with the real iOS keyboard.

## 2026-09-27: live recaps verified

User confirmed a real `※ recap` shows on a live session card end to end.

## 2026-09-27: mermaid ELK only on request

- Mermaid 12 defaults every diagram to the ELK layout, so the first
  diagram in a session fetched the 1.5MB (344KB brotli) elkjs chunk.
  `Markdown.tsx` now initializes mermaid with `layout: "dagre"` (12KB
  brotli chunk); diagrams with `layout: elk` or `flowchart-elk` still
  load ELK on demand. No agent-written diagram in 2,586 local session
  files asked for ELK.

Verified: webgui 543 tests, `bun run check`; production daemon in headless
Chromium: plain flowchart fetched the dagre chunk and not ELK, a
`layout: elk` diagram fetched ELK; rendered flowchart screenshot at 390px.
Not verified on an iPhone.

## 2026-09-28

Two upstream rebases (592, then 473 upstream commits), resolved
upstream-first. Our Opus 5.5 tool_choice rule, the Bun 1.3.14 legacy-pi
loader workaround, and the `<notation>` prompt tag rename were dropped
because upstream fixed the same problems. Adapted to upstream: `rpc.serve`
and the model/task settings moved to the new settings registry; upstream
prompt results, `session_settled`, `open_session`, event filter and
`messageId` ported into `rpc-server.ts`; `rpc-plan.ts` moved to the
registry (`cfgPlanEnabled`).

Fixed: queued messages cleared by Stop came back from omp but not into
the composer. `App.tsx` had lost `restoredDraft={snap.restoredDraft}` on
`Composer` in the prompt-history change.

Verified: webgui 543 tests and `check`; coding-agent `bun check`; RPC plus
session-manager tests 298; fingerprint test. E2E on a throwaway omp:
attach, streaming, steer, stop, `/retry`, plan approve, session-only role
change pushed to a second connection, rename, launch, shutdown. The
composer restore fix is not verified live.

## 2026-09-28: agent reactions and iMessage user bubble

- Agent reactions (TUI parity): an assistant reply that opens with an
  emoji lifts it onto the preceding user bubble as a tapback badge.
  Derived from persisted text via `splitReaction` from
  `@oh-my-pi/pi-tui/chat/reaction`; nothing stored. A partial emoji is
  withheld while streaming. Always on: the GUI cannot read
  `tui.reactions`. Code: `transcript-model.ts` (`UserItem.reaction`),
  `UserRow.tsx`, `test/reactions.test.ts`.
- User bubble restyled as an iMessage sent bubble (`transcript.css`,
  `tokens.css`). Wrap fix: `overflow-wrap: break-word` instead of
  `anywhere`, one 75% width cap, `min-width: 0` on the wrapper, no
  `pre-wrap` on user prose (doubled breaks with Marked `breaks: true`).

Verified: webgui 564 tests and `check`, production build, coding-agent
`bun check`; live session at 390px, confirmed by the user.
- Magic words (`ultrathink`, `orchestrate`, `workflowz`, `jevify`) glow
  with the TUI's hue sweeps in user bubbles: `src/lib/magic-words.ts`
  rewrites rendered HTML, skipping code, pre, links, and attributes, with
  the TUI's word boundaries. The word list is a copy; all words glow
  because the GUI cannot see which are enabled. See PLAN.md "Shared UX
  package". Test: `test/magic-words.test.ts`.

## 2026-09-28: loading and unreachable states

- `index.html`: inline HTML/CSS spinner in `#root` ("Loading ompgui…"),
  shown before any JS; after 8s a "Slow network or server down?" line
  with Reload. React replaces it on mount.
- `rpc-client.ts`: a failed first connect now retries with the same
  backoff (state `connecting`); `incompatible` and `close()` stay
  terminal. Attempt count exposed.
- `sessions-api.ts`: 10s `AbortSignal.timeout` on every request; timeouts
  and network errors throw instead of reading as empty lists.
- `SessionsScreen`: "Loading sessions…" spinner; on failure a "Server
  unreachable" card with reason and Retry, no duplicate toast.
- Transcript: "Loading history…"/"Connecting…" spinner until the first
  history page (`historyLoaded` in the store snapshot); spinner row while
  older pages load. TopBar shows the connection label on touch when not
  connected.

Verified: webgui 574 tests, `check`, production build. Headless 390px:
JS blocked shows the shell (hint hidden at 0.3s); `/api` blocked shows the
unreachable card only; a never-opening WebSocket shows "Connecting…"
instead of "no activity yet". Not verified: auto-recovery after a real
daemon restart. Confirmed working by the user on 2026-09-29.

## 2026-09-29: faster session open

Measured before: the browser sent 11 requests at once; omp answers them
in order, so history arrived at about 350ms behind about 790KB of model
data (roles 306KB, browser 273KB, 3 settings reloads from disk).

- `session-store.ts`: history is the first request; `get_state` once;
  `get_available_commands` only if the host did not push it. Model roles,
  browser, agents and login status are deferred to `ensure*` calls
  (models screen, picker) and an idle prefetch. Listener calls coalesce
  per animation frame. An older page that overlaps loaded entries is
  rejected.
- `rpc-client.ts`: in-flight dedupe for read-only request types.
- `settings.ts` (coding-agent): `reloadFromDisk` skips unchanged files;
  `force` option.
- `rpc-v3.ts` (coding-agent): history `limit` outside 1 to 200 is an
  error instead of a clamp.

Verified: webgui 583 tests and `check`; coding-agent `bun check`, rpc,
session-manager and settings tests (464). Live, 3 runs, this session:
history at 50 to 58ms after the click, 88KB inbound before it; model
requests sent after idle (about 280ms); models screen shows data. Host
changes need an omp restart. Confirmed faster by the user on 2026-09-29.

## 2026-09-29: injected rule rows in the transcript

- `transcript-model.ts`: `custom_message` entries with
  `customType: "ttsr-injection"` (rule interrupts) render as a developer
  toggle row labelled "rule interrupt: <names>" that expands to the rule
  text. `ttsr_injection` entries render as a "rules: <names>" marker,
  except directly after an interrupt, which already names them. Other
  `custom_message` types stay hidden. Live and history use the same
  entries (v3 `entry` frames), so no protocol change.
- `DeveloperRow`: optional `label`; labelled rows hide the preview.

Verified: webgui 584 tests and `check`. Live, this session: "rule
interrupt: doe" and "rule interrupt: pair" rows expand to wrapped rule
text; the reminder marker shows; no duplicate marker after interrupts.
Confirmed working by the user on 2026-09-29.

## 2026-09-29: live sessions ordered by activity, unread badges

- `server/live.ts`: each live entry carries `lastActivityAt` (session
  file mtime, fallback `startedAt`) and `assistantCount` (assistant
  message entries in the JSONL, null without a file). One stat per entry
  per poll; counts cached per file by (mtimeMs, size), appended bytes
  read from the last newline, shrink forces a rescan. Sorted newest
  activity first.
- `lib/unread.ts`: per-device seen counts in localStorage `webgui.seen`
  keyed by sessionId. First sighting sets a baseline (no badge); opening
  or viewing a session marks it seen; entries for gone sessions pruned.
- Live cards: red iOS-style badge top-right (`99+` cap), Stop pill
  bottom-right at every width, meta reads "active X ago".

Verified: webgui 597 tests and `check`; `/api/live` against real hosts
returned sorted entries with counts. Confirmed working by the user on
2026-09-29.

## 2026-09-29: Agent Hub

Agent Hub screen at parity with the TUI hub.

- New lazy-loaded `components/agent-hub/*` full screen (`#/s/<id>/hub[/<agent>]`,
  Alt+A, TopBar Bot button): tree/list roster with filter, detail panel,
  transcript tab (1s byte-cursor poll while open), steer, kill (confirm), revive.
- `lib/agent-hub-model.ts`: pure roster state (`get_agent_roster`,
  `agent_registry` frames, progress merge), tree building with orphan/cycle
  roots, totals, transcript cursor with reset handling.
- `session-store`: `setHubOpen` toggles `set_agent_roster_subscription` and
  re-subscribes after reconnect.
- `subagent-model`: nesting fixed. Parent now derives from the dot-nested agent
  id (it used `parentToolCallId`, so nothing nested); new agents take their
  status from progress instead of always "running".
- Task card agent links open the Hub at that agent.
- Task cards update live while running: v3 `tool_output` frames carry
  `details` for `task` (250ms throttle, 256KB cap), and nested
  `extractedToolData.task` / `inflightTaskDetails` render recursively
  (depth 8, cycle guard, 4 rows + `… N more`).
- Hub rows label agents by id (`A>B>C`); the definition name is a chip.
- Transcript cursor fixes: the client rewinds to byte 0 when the session
  file changes instead of freezing; the host returns `fileId` and a 64-byte
  `sentinel` and restarts from 0 when either no longer matches, so atomic
  rewrites no longer yield mid-line reads.
- coding-agent RPC: `get_agent_roster`, `set_agent_roster_subscription`,
  `kill_agent`, `revive_agent`, `steer_agent` (`rpc-agent-roster.ts`);
  `get_subagent_messages` resolves registry ids.

## 2026-09-29: Focused agent view

TUI focus-agent parity: a subagent's session renders in the main transcript view.

- Route `#/s/<id>/agent/<agentId>`; `lib/focus-model.ts` (history cursor,
  raw `subagent_event` folding, detach rules, command gating, Esc semantics)
  and `session-store` `focusAgent`/`unfocus`/`focus` snapshot.
- Entry points: task-card agent links (also nested cards inside a focused
  view) and Agent Hub Enter focus the agent; advisors and aborted agents still
  open the in-hub transcript.
- Composer: dimmed while focused, Esc clears then returns to Main, refused
  commands keep the draft, empty submit/Stop interrupts the agent, no image
  attach. Status strip shows ghost icon, agent id, its model, context and cost.
- Host RPC (coding-agent): `set_subagent_subscription` `ids`, `interrupt_agent`,
  `steer_agent` `mode`.
- Browser smoke against a live omp: focus from a task card, nested link to
  a deeper agent, live bash output, steer, Esc semantics, Hub Enter, reload
  deep link, auto-detach on kill. Smoke found two bugs fixed here: a deep link
  before the handshake reported "gone", and hub-to-agent navigation left the
  roster subscription off so detach never fired.

## 2026-09-29: Pinned subagents list replaces the Agents panel

- Removed `components/agents/AgentsPanel|AgentRow|agents.css`, the narrow
  Agents overlay, `toAgentsPanelData`/`buildChildrenMap`; `#/s/<id>/agents`
  now routes to the hub.
- Desktop inspector shows `PinnedSubagents` (TUI pinned HUD: running agents,
  model badge, id, role chip, description or 40-char task preview, 3 rows
  then expander, click focuses, "Open Agent Hub" header button).
- Bot button no longer hidden at desktop widths.

## 2026-09-29: Hub desktop layout

- On desktop the Hub fills all width right of the sessions sidebar.
  `AppShell` emits `sh-app--no-inspector` (2-track grid, 300px + 1fr) when a
  sidebar has no inspector; the 3-track grid left an empty 360px column.
- Tree/detail split `minmax(360px, 40%)` / `1fr`; header totals one line;
  role chips no longer truncate (the id label shrinks first); Children
  render inline.

## 2026-09-29: coding-agent RPC for the focused view

- `set_subagent_subscription` takes `ids` so level `events` forwards raw
  events for the focused agent only.
- `interrupt_agent { agentId }` aborts the current turn (not kill).
- `steer_agent` takes `mode: "steer" | "followUp"`.
- `test/rpc-agent-roster.test.ts` now drives `serveRpc` handlers.

## 2026-09-29: Pinned subagents list as hub cards

- Each agent is a TUI Agent Hub card: status dot, name, `TYPE · model level`; task; cost, duration, req, tools, tok, age.
- Model uses `resolvedModelIdentity` (no `:level` suffix), as the TUI does.
- No 3-row collapse; finished agents stay until dismissed with X (per session, localStorage `webgui.pinnedDismissed`); a revived agent reappears.
- The store holds the roster subscription while the list is visible (`setPinnedOpen`: the desktop inspector or the subagents page); finished roster entries carry no task or thinking level, and the type falls back to `displayName`.
- Below 1100px the Bot button opens the same card list as a page (`#/s/<id>/subagents`: `← Subagents [Open Agent Hub]`); a card opens the agent in the main view, and ← there returns to Main.
- Top-bar ← returns to the session's main view from every panel (agent view, hub, subagents, info, models, todos, usage); only the main view goes back to the sessions list.

## 2026-09-30: Focused agent gaps (todos, images, in-flight replay)

- Todos: the focused agent's list is derived from its polled entries with the TUI rule (`getLatestTodoPhasesFromEntries`); `FocusStatusStrip` shows the closed/total chip and opens a read-only `TodoPanel` at `#/s/<id>/agent/<agentId>/todos`. Never sends `set_todos` (acts on Main).
- Images: `steer_agent` takes `images?: ImageContent[]`; image-only sends allowed, malformed images rejected. The focused composer sends, echoes, and restores images on error.
- In-flight replay: `set_subagent_subscription {level:"events", ids}` returns `snapshots` (partial `streamMessage`, cached `tool_execution_update`s) for live agents, parked agents not revived. The host subscribes before snapshotting in one synchronous turn; the webgui replays through `applyFocusSnapshot`, guarded by `focusSubscribeToken`.
- Verified live on a fresh omp (390px): focusing mid-bash showed the running card with partial output at once; image-only RPC steer and a composer image send both reached the agent.
- Limit: a tool that never emitted an update is not in the host cache and appears at its first update or result.

## 2026-10-01: Focused agent export parity

- `/export` while focused: `gateFocusedSubmit` permits `/export` (returning `{ kind: "export" }`); `App.tsx` calls `POST /api/live/:instanceId/export { agentId }`, receives HTML attachment, and initiates browser download via `triggerBlobDownload` anchor helper. `/btw` remains refused with updated guidance ("/btw is not available in the web UI yet").
- Daemon endpoint: `POST /api/live/:instanceId/export` authenticates over Unix socket, sends `export_html` with outputPath in `<configRoot>/run/exports/`, streams HTML attachment, and ensures cleanup of exported file.
- Coding-agent RPC: `export_html` gains `agentId?: string` support (live session exports via `session.exportToHtml`, parked agent exports via `exportFromFile` without reviving). Over socket connections, `outputPath` is strictly confined within `<configRoot>/run/exports/` preventing arbitrary file writes.

## 2026-10-02: Focused subagent running tool replay (starts cache)

- Start cache & snapshot: `AgentSession` tracks active `tool_execution_start` events alongside updates (same lifecycle: deleted on end, cleared on session reset). `set_subagent_subscription` returns `activeToolStarts` in snapshots.
- Webgui in-flight replay: `applyFocusSnapshot` replays starts before updates; tools that started before focus but never emitted an update show running cards immediately upon focus. Replay is idempotent with live frames and skips tools whose results are already loaded in transcript entries.

## 2026-10-02: /btw history, follow-ups and branch

- History and prompt-context helpers moved into `session/btw-history.ts`, shared by the TUI `BtwController` and RPC `RpcBtwController`; one history per agent across TUI and web.
- RPC: `btw_start` gains `followUpOf`; new `btw_history` and `btw_branch` (Main only). `BtwSheet` shows the thread, follow-up input, history, copy and Branch.
- Fix: Main btw state used agent id "main", so follow-ups failed with "Unknown agent: main"; now `MAIN_AGENT_ID`. Removed `as any` casts on btw history records (`interrupted` records show as cancelled).

## 2026-10-02: Tier-1 fixes

- Subagent cards (desktop inspector and narrow Subagents page) list newest first (`pinnedRows`, descending `createdAt`, id tiebreak).
- Transcript keeps a 16px gutter above the composer when scrolled to the end (virtualizer `paddingEnd` + `scrollPaddingEnd`, main and focused views).
- Markdown tables scroll horizontally inside `.tr-table-wrap` instead of breaking words; narrow tables still fill the width. Tables render through a marked block extension because pi-utils marked dispatches tables there, not through `renderer.table`.
- Mobile Subagents page: long task descriptions truncate at the card edge instead of overflowing it and scrolling the page sideways (`min-width: 0` / `max-width: 100%` down the card chain, `overflow: hidden` on `.pa-row`).

## 2026-10-02: Composer drafts

- `lib/drafts.ts` (`createDraftStore`): composer text and images and the Agent Hub steer box survive navigation, session switches, reload and iOS kill. Keys `instanceId:agent` and `instanceId:hub:<agentId>`. In-memory map read at mount; IndexedDB `webgui-drafts` via idb-keyval (images as Blobs), loaded after first render and filling only empty boxes. Expire after 1 day, newest 20 kept. Cleared only after a successful send.
- Verified by the user in their own browser, one step at a time: in-tab navigation, reload, images, hub. Expiry covered by unit tests (`test/drafts.test.ts`, fake-indexeddb); not yet checked by the user.
- A first attempt awaited the IndexedDB load before render and remounted the composer per key; session open took about 40s in the user's browser and it was reverted. Do not reintroduce either.

## 2026-10-02: IosevkaTerm mono font

- Monospace text uses IosevkaTerm: the installed Nerd Font if present, else a bundled subset (about 18KB per weight, fetched only when needed). Regenerate with `scripts/subset-font.ts`.
- Verified in headless Chromium: with the font installed no woff2 is requested; forcing the bundled face fetches it once (200). Bundled and installed faces render alike at 390px, ligatures and box drawing included. Verified by the user on the phone.

## 2026-10-02: Atkinson Hyperlegible Next UI font

- `--font-ui` is Atkinson Hyperlegible Next (`@fontsource/atkinson-hyperlegible-next`, Latin, 400/500/600/700, 48KB total), registered in `lib/fonts.ts` next to the mono face; each weight downloads on first use and is cached.
- No italic face is bundled; italics (session recaps) are synthesized by the browser.
- Shortlist from a side-by-side test (same mock UI, IosevkaTerm inline code), kept in case we switch. Sizes are Latin, four weights, woff2:
  - Iosevka Aile, 60KB (own subset of the v34.9.0 release; quasi-proportional, same shapes as IosevkaTerm)
  - Iosevka Etoile, 62KB (own subset; slab-serif sibling of Aile)
  - Space Grotesk, 51KB (`@fontsource/space-grotesk`)
  - Recursive, 92KB (`@fontsource/recursive`)
  - Atkinson Hyperlegible Next, 48KB (chosen)
  - Public Sans, 57KB (`@fontsource/public-sans`)
- Rejected in the same test: Inter, IBM Plex Sans, Geist, Source Sans 3, DM Sans, Manrope, and the previous system stack (SF Pro).

## 2026-10-02: Graphite dark theme

- Dark tokens are untinted grays (chroma 0); `--accent` is off-white with near-black `--accent-fg`; focus ring gray; user bubble raised gray; status colors muted. Light theme unchanged. iOS dark `theme-color` is `#141414`.
- Picked from a token-override preview against the live daemon (variants: current, graphite, slate hue 250, stone hue 70).
- Component CSS no longer hardcodes colors or references undefined custom properties (their raw Tailwind-blue fallbacks always rendered); about 170 replacements across 14 files. Text on `--accent` fills uses `--accent-fg`, and text on `--err` fills uses `--bg`.

## 2026-10-02: Collapsible side columns, neutral sidebar cards

- The sessions sidebar and the inspector each have a panel toggle at the top; collapsed, the column becomes a 52px rail holding only the toggle. State per column in localStorage (`webgui.sidebarCollapsed`, `webgui.inspectorCollapsed`); content stays mounted. Widths are `--sh-sidebar-w` / `--sh-inspector-w` on `.sh-app`.
- Desktop sidebar cards (`.ses-sidebar` only): recap hidden, no green tint or edge; the current session is a lighter fill with a `--fg` left bar and full-contrast title, others muted. The phone sessions page is unchanged.
- Sidebar head shows "ompgui" left of the toggle (hidden when collapsed); the current session's dot is `--ok` green.
- Desktop text is about 6.7% larger: every px `font-size` is `calc(Npx * var(--font-scale))`, and `--font-scale` is 1.0667 at `(min-width: 720px) and (pointer: fine)`, 1 elsewhere, so phones and tablets are unchanged.
- Collapsed sidebar shows a rail of live sessions: a 36px button per session with its first letter, a status dot (green for the current one), a red unread dot, and the session name as the hover title. Clicking switches session.
- Desktop Subagents panel: "Clear all" in the header dismisses every finished agent at once (same per-session store as the X); running agents stay, and the button hides when nothing is dismissible. The phone Subagents page is unchanged.
- Desktop composer while busy is one row: input, attach, Steer/Queue send, the Steer|Queue toggle and Stop (CSS only, `(min-width: 720px) and (pointer: fine)`); the composer drops from 113px to 63px. Phones keep the two-row layout.
- 2026-10-04: list hover and selected fills are tokens per theme (`--bg-hover`, `--bg-selected`); light-mode hover on session cards was nearly invisible (0.98 on white), now 0.965, selected 0.93.

## 2026-10-05: Wire data reduction

- Measured on a fresh omp (Haiku, 5 turns): about 22KB raw per turn; attach pulled about 677KB, of which 600KB was model data.
- WebSocket relay uses permessage-deflate with a dedicated compressor (server context takeover); per-turn bytes about 9x smaller.
- `bun run webgui:watch` (`build.ts --watch --serve`): rebuilds the production `dist/` on save and runs the server with `--hot`; the phone gets the 161KB brotli bundle and a 304 on resume. Builds go to `dist.next/` and swap in.
- Model roles, model browser, agents, and login status load only when the models screen or a picker opens; attach dropped to about 58KB.
- Transcript cache in IndexedDB (`lib/transcript-cache.ts`), keyed by sessionId, newest 200 entries, 10 sessions, 7 days, 2MB per session. omp `history {after}` returns only newer entries; a reload with nothing new costs 150 bytes instead of 8KB.
- Sessions whose entries carry restored secrets are never cached (omp flags `secrets: true` on history and entry frames).
- Deferred: entries rewritten in place on load, fork, and rewrite paths can leave a stale cached copy (TASK.md).

## 2026-10-05: App mounts for product frontends

- Product UIs mount into the daemon from `<configRoot>/webgui/apps.json` (PLAN.md contracts P, Q); first user is maska (`/Users/work/IC/maska/ui/`, served at `/maska/`). webgui keeps no product code.
- Package exports `lib/*`, `components/*`, `styles/*`, `app` let a mounted app reuse the RPC client, stores and components.
- Launch takes an optional initial prompt, passed to omp as a quoted argument through the fish launch (tested with quotes, `$`, `;`, backticks, newlines).
- Host and Origin checks (contract G) block DNS rebinding and cross-site WebSocket or write requests. The first version allowed only loopback and broke Tailscale serve access; `*.ts.net` and `WEBGUI_ALLOWED_HOSTS` fixed it.
- `WebguiAppContext` provides `listSessions()` (sessions rooted inside app root, newest first) and `listSubagentResults(sessionId)` (top-level subagent outputs and tasks with strict id and containment validation).

## 2026-10-06: Wren voice
- Status-strip voice toggle and a read-aloud button on user and assistant rows; the browser calls Wren over CORS at `https://pq9.time-phrygian.ts.net:8765`, no token.
- With voice on, touching the page claims Wren's active client, so `wren say` plays on whichever device was touched last (phone or Mac).
- iPhone fixes: voice no longer restores "on" after reload (it polled and dropped audio with no unlocked AudioContext, and the tap turned it off); audio session set to `playback`; interrupted contexts resumed; claim checks the server instead of a cached flag.

## 2026-10-07: Streaming render cost (perf steps 1-2)
- Measured first (headless Chrome via CDP, fake RPC host, synthetic sessions; reports kept outside the repo). Reducers and server were cheap; the cost was whole-App re-renders and one forced layout per streamed frame.
- Store reuses the snapshot object and notifies only when a snapshot field changed (`session-store.ts`). App props and handlers are memoized; `Composer` and `SpeakButton` are `memo`.
- Transcript: stable `getItemKey`, scroll-to-bottom only on row-count change, short-page check gated on count; removed the unused `prevScrollHeightRef`. Pinned-to-bottom re-pins on virtualizer total size (layout effect) and on a `ResizeObserver` on the last row, with no layout reads.
- Result vs HEAD (1000-entry stream): forced layouts 590 to 54, `getMaxScrollOffset` 122 to 4.5 ms, scripting about 13-21% lower. Text-heavy stream still forces about one layout per text frame. Commit count unchanged (every frame is a real change).

## 2026-10-07: Server lookups, flatten cache, per-block Markdown (perf steps 3-5)
- `/api/live` result cached 2s per daemon options with in-flight dedupe; `invalidateLiveSessions()` runs after launch, resume and shutdown. `ps` tree cached the same way and skipped when every host pid is a pane. Recaps for all live sessions in one query.
- Bare session ids (`/api/past/:id`, delete, resume, app subagent results) resolve by filename glob `*_<id>.jsonl` plus a header id check; full scan only as fallback, so a 404 stays authoritative. No cache to invalidate.
- `flattenEntries` caches rows from saved entries per entries array; each frame rebuilds only live streams, tail tools and pending rows.
- Transcript pins with ResizeObservers on the virtual space and last row; virtualizer `scrollEndThreshold: -1` and end padding moved onto the last row, removing the per-resize `scrollHeight` reads.
- Markdown renders per top-level block; finished blocks keep their DOM nodes and only changed blocks are patched (`markdown-blocks.ts`). Sanitization and renderer unchanged.
- HEAD vs after (headless Chrome, medians): forced layouts 586-1784 to 10-15 per stream; scripting 2087 to 1611 ms (1000 entries), 3125 to 1322 ms (20k text), 18293 to 6077 ms (60k text); 60k text frame max 33 to 17 ms. `/api/live` with tmux 22 ms to 0.06 ms cached (19 ms per scan); bare-id lookup at 5000 sessions 67 to 2 ms, resume p95 about 8 s to 0.26 s.

## 2026-10-07 (inner loop, remaining items)

- `/api/past`: path ids must resolve (realpath) to `<sessions>/<proj>/*.jsonl` or `<proj>/<session>/*.jsonl`, else 404; resume never reaches tmux on rejection. `?all=true` gets a 2s cache, weak ETag/304, gzip (264KB to 14KB in bench; 93KB for 799 real sessions).
- Markdown: incremental lex of the unfinished tail (`markdown-lex.ts`), equal-output property test; 300 frames of 60k chars 458ms to 3.5ms.
- Reducers: position index for entry/toolResult lookups, in-place `entryKeys` on new ids. Transcript cache: in-memory index, savedAt in index, key-only eviction, per-entry size cache; flush 2.1ms to 0.19ms.
- Hub: 1s tick moved to an `<Elapsed>` leaf; HubTranscript polls only while running and visible. Wren: stable snapshot; loop generation fixes disable+enable double loop.
- Protocol: `get_state` `light` (69KB to 2.3KB), turn_end no longer polls plan/subagents (host pushes plan_state), focused subagent events sent with `omitPartial`.
- Dropped: `/api/live` recaps per-session limit (measured 384 rows total, max 16 per session).

## 2026-10-08: Mobile data use

- Relay sends compressed frames (`ws.send(text, true)`) and coalesces upstream chunks per 50ms or 64KB; buffered text flushes on upstream close or error.
- Client: `get_state` and `get_session_stats` debounced 500ms, forced on `agent_end`, at most once per 15s on `turn_end`; handshake `get_state` is `light`; duplicate command fetch on reconnect removed.
- Hidden tab: focused-subagent poll pauses; after 60s hidden the socket is suspended and resynced on return (refused while requests or prompt echoes are pending).
- Protocol: `tool_result_in_entry` capability drops `result` from `tool_execution_end`; `available_commands_update` carries a hash and the connect-time push is skipped when `?commands=<hash>` matches the client cache (`commands-cache.ts`).
- 30 Haiku turns, wire bytes down: median per turn 29.0KB to 11.4KB, total 1.05MB to 0.46MB; warm reload 63KB to 2.5KB; hidden-tab resume 4.8KB. Measured compression is still 1.6x (offline replay predicted 3.3x); open.

## 2026-10-08: Relay stream compression

- Opt-in `?z=deflate-raw` (offered when `DecompressionStream('deflate-raw')` constructs): one deflate-raw stream per socket, sync-flushed per coalesced batch into one binary frame; client decodes with one `DecompressionStream` per socket, fresh per reconnect, and falls back to text after a decode failure. Replay ratio ~7x vs 1.6x from Bun's permessage-deflate, which stays for the text path.
- Cause of the 1.6x: uWS `HttpResponse.h` tests the compression flag with `&`, so every "dedicated"/size option uses the 3KB compressor (window under 400B). Same in Bun 1.3.14 and 1.4.2.
- 30 Haiku turns, wire bytes down: median per turn 11.4KB to 2.4KB, total 462KB to 88KB (7.9x); reconnect after 30s offline 27.8KB to 7.7KB; hidden-tab resume 2.8KB. HTTP `/api/live` polling (117KB over the run) now exceeds WS traffic.
- Bun 1.4.2: the bundle inlines React into the entry and needs no modulepreloads; initial load 164.6KB brotli, total size unchanged. `build.test.ts` asserts the root lookup and that preloads cover the entry's static imports instead of the old chunk layout.

## 2026-10-08: iOS scroll-to-top fix

- Pin-to-bottom wrote `scrollTop = Number.MAX_SAFE_INTEGER`; WebKit types `scrollTop` as int32 (webkit.org/b/188045), so the value wrapped to -1 and every pin threw the transcript to the top (jump button, scroll to end). Now `scrollTo({ top: Number.MAX_SAFE_INTEGER })`, which takes a double and clamps. Verified on iPhone; headless Chrome cannot reproduce it.

## 2026-10-10: Session host sections 1, 2, and 6

- Swap refusal: a host refuses `switch_session`/`open_session` to a session another live host holds and replies to the sender only with `{cancelled: true, movedTo}`; the web client navigates to `movedTo.instanceId`.
- One goal controller per host lifetime; goals continue with no client connected. Plan mode is restored on resume; `plan.defaultOnStartup` is ignored.
- Registry readers probe the socket before trusting or pruning an entry; `/ws`, shutdown, and export return 404 for stale entries.
- Session locks store `pid:startTime`; a TUI takes the lock only with `rpc.serve` on.
- No idle exit: hosts run until shutdown, signal, or crash; the user stops idle hosts. Teardown flushes the session file before it removes the registry entry, socket, and lock; a resume racing a shutdown waits for the lock.

## 2026-10-10: Session host sections 4 and 5

- Auth line identity: clients send `surface`, `clientId`, `attachment`; the relay stamps `surface: "web"` and a per-browser `clientId` (localStorage `omp.webgui.clientId`, `?cid=`).
- The host tracks the driver (`driver_changed`, `get_state.driver`) and detaches shell attachments with `attachment_detached`.
- Dialogs and plan review go to the driver only and move on driver change; only the receiving connection can answer.
- The webgui renders select, confirm, input, and editor dialogs, and shows tool approvals as Approve/Deny (`ExtensionDialogSheet`).

## 2026-10-10: Shell mode (initial)

- `packages/shell` (bin `omp-shell`, `bun link`ed): `?` prompts the host attached to the pane; `? /a` attaches a live host, `? /r [--all]` resumes one of the 10 newest past sessions, `? /n` starts a host in the pane cwd. `omp-shell --setup` binds `?` for fish, bash, zsh and removes giverny's bindings.
- Pane key `tmux.<socket hash>.<n>` or `tty.<name>`; the host refuses a malformed `attachment` with `invalid_attachment` instead of dropping it.
- `attach_shell` RPC: a pane attached without a prompt still detaches when another surface drives.
- `prompt.context.paneCwd`: the pane cwd reaches the model as a hidden `shell-pane-context` custom message; the stored user message is the typed text.
- stdout carries only the final assistant text; stderr gets the giverny kaomoji spinner, tool lines, and up to 8 lines of each tool result (control bytes stripped). Pipes, detach recovery (notice, picker, held prompt), and `/dev/tty` dialogs.
- `omp-install` (fish) builds and installs the compiled binary that `?` and the webgui spawn; `omp-update` runs it (`cheisms/omp-install.md`).

## 2026-10-12: App stop sequence

- `WebguiAppContext.stopSession(instanceId, {timeoutMs?})`: abort, wait for idle, shutdown, for instances whose cwd is inside the app root. Used by the maska UI to stop campaigns.
- A hung abort holds the host's serial queue, so on the deadline the daemon escalates with SIGTERM to the registry pid, guarded by matching `pid` and `startedAt`. `stopLiveSession` (`src/server/shutdown.ts`) returns `{timedOut}`; a host that closes cleanly mid-stop counts as stopped.
- Invalid `timeoutMs` throws RangeError; a deleted instance cwd reports "no longer exists". One deadline timer per stop.
- Tests drive real fake-host sockets and child-process hosts (`test/shutdown.test.ts`, `test/apps.test.ts`).

## 2026-10-14: Rich ask, sidebar stop, folder picker, file completion

- Rich `ask` dialog (`AskDialog.tsx`): per-question pages, radio/checkbox options, recommended badge, preview, "Other" input, review step. The store sends `set_ask_dialog` on every ready. Host side (`packages/coding-agent`): `omp host` sessions now get the `ask` tool (`interactivePrompts`), and the shared host UI context sends the rich form only when every receiving connection opted in (`RpcHostExtensionUIContext`).
- Collapsed session rail shows the first grapheme of the title (`Intl.Segmenter`), so emoji titles no longer render as lone surrogates.
- Stopping the attached session from the desktop sidebar returns to the sessions list (`SessionsScreen` `onShutdown`).
- New session: up to 10 recent folders by last use (`recentCwds`), tappable; typing or Tab opens directory completion from `GET /api/dirs` (`src/server/dirs.ts`), which replaces the recent list while open. Both lists share one style.
- Composer file completion, desktop only (`FileAutocomplete.tsx`): `@` opens fuzzy file search, Tab completes a path, accepting a directory reopens inside it. Backed by `GET /api/live/:id/complete` (`src/server/complete.ts`), which runs the TUI's `CombinedAutocompleteProvider` in the session cwd (one per instance, LRU 32). `@path` attachments are expanded by `AgentSession.prompt`, so they work from the webgui unchanged.

## 2026-10-15: Shell `/last`, aliases, context-aware rendering

- `? /last` prints the session's last assistant reply (`get_last_assistant_text`) without starting a turn; exits 1 with a notice when there is none. Uses the same detach recovery as prompts (`withHost` in `packages/shell/src/main.ts`).
- Shell-side aliases for host slash commands (`HOST_ALIASES` in `src/commands.ts`): `/u` → `/usage`, `/m` → `/model`.
- Setting `shell.render` (`coding-agent/src/modes/rpc/settings.ts`): when stdout is a terminal, `?` output goes through this command (e.g. `glow`); pipes and files get raw text. Read from global `config.yml` only, so a cloned repo's project config cannot run a command on every `?`. Read directly instead of through `Settings`, which cost ~200ms per `?` start (39ms → 49ms measured). Renderer failure or a malformed config prints a notice and the raw text.
- Shell status, next steps and the giverny command review now live in `packages/shell/README.md` (## Status).

## 2026-10-18: iOS scroll fight while streaming

- Transcript pins (`pinToBottom`, new-row pin) skip while a finger is down and until 150ms after the last momentum scroll event; programmatic scroll writes cancel iOS touch and momentum scrolling. Any upward user scroll releases the pin, even inside the 60px at-bottom band.
- New-row and jump-to-bottom pins use `scrollTo` instead of `virtualizer.scrollToIndex`, whose reconcile loop rewrote `scrollTop` every frame for up to 5s and ignored touch.
- `bench/verify-scroll.ts` case 2b: touch drag of 30px mid-stream. Old build drifts 318px (yanked back to bottom), new build 0px. Desktop headless Chrome; iOS momentum itself unverified.

## 2026-10-18: Bottom-anchored transcript (virtualizer removed)

- Scrolling up on iOS shifted the content being read: the virtualizer first-measured rows entering from above (120px estimate vs real size) and iOS Safari has no CSS scroll anchoring to absorb it. `.tr-root` is now `flex-direction: column-reverse` with one `.tr-list` child; scrollTop is 0 at the bottom and negative above, so rows rendering or resizing above the reader move nothing on screen, and pinned streaming follows with no scroll writes.
- `@tanstack/react-virtual` is gone from the transcript (`HubTree.tsx` still uses it). Every row is mounted as a memoized `TranscriptRow` (`.tr-item`, keyed by row id) with `content-visibility: auto; contain-intrinsic-size: auto 120px`. `.tr-item`, not `.tr-row`: row components already use `.tr-row`.
- At bottom: `scrollTop > -60`. Send and jump-to-bottom: `scrollTo({top: 0})`. Load older at `scrollHeight - clientHeight + scrollTop <= 1500`; prepends do not move the view.
- Scrolled up, size changes below the reading position would push it up. One ResizeObserver over rows offsets them (`scrollCompensation`: rows whose bottom edge is at or below the viewport top), with removed rows read in ref cleanup. During touch and until 150ms after the last momentum scroll the correction is held and written once at settle. While touching, scroll events with no downward motion never re-pin. Pinned, the observer only records sizes (no layout reads).
- Jump button sits in a zero-height sticky `.tr-jump-slot` so showing it does not change scrollHeight.
- `bench/verify-scroll.ts`: position helpers work on both scroll conventions; cases 2b/3 measure the top visible row instead of scrollTop; new 5b (prepend keeps position) and 7 (40x150px scroll-up through a synthetic tool-heavy history, 390x664 touch viewport, `overflow-anchor: none`). HEAD build: case 7 14/40 steps shifted, worst 830px; new: 0, worst 0px. All 9 cases pass on the new build.
- Cost, `bench/browser-render.ts` medians, old → new: stream-1000 scripting 894 → 1581ms, rendering 74 → 162ms, painting 26 → 93ms, forced layouts 4 → 3, commits 185 → 167; stream-text scripting 761 → 1198ms; dropped frames 0% and long tasks 0 in both. Loading 1000 rows at once: 19 → 1000 mounted rows, 550 → 23657 DOM nodes, JS heap 6 → 14MB, 2 long tasks (~80ms each) vs none. Real sessions load 50 entries per page.

## 2026-10-18: host and omem session badges

- Live session rows show `host` (was `GUI`) for headless hosts and `omem` for omem memory-mode sessions. `/api/live` `origin` value `gui` renamed to `host`.
- Registry entries carry `omem: true` for omem sessions (`rpc-registry.ts`, written by `rpc-host.ts` and `rpc-serve-controller.ts`); entries from older omp binaries have no tag.

## 2026-10-18: L. Synthesis shell (top bar live line, control center, alert and now strips)

- Prototype "L. Synthesis" (`prototypes/r4.html`) integrated. `TopBar` is title + live line (`lib/live-line.ts`: activity · elapsed · context % · cost; "connecting" until the first session state, then offline with retry countdown; a running tool with no name reads "working"). The ⌄ button opens `ControlCenter`: todos, agents, context (Compact/Handoff, locked while busy), model (opens the models panel) with a thinking segment from `get_available_thinking_levels` (fallback Off/Low/Medium/High; XHigh label), plan mode, voice (Wren), tools expand-all, rename/usage/details/clear/new session.
- One `AlertStrip` under the top bar (`lib/alert-priority.ts`: focus > offline > needs-you > compacting > context ≥85%) replaces `ConnectionBanner` and the focused-agent `.fc-banner`; the focus alert shows "Reviving agent..." or the focus error as detail. Actions: back to main, retry (`reconnectNow`), reopen the dismissed dialog/plan sheet, handoff, compact. Composer placeholder stays on one line (ellipsis).
- Plan review and extension dialog sheets close without answering (backdrop/close → `store.dismissDialogSheet`); the alert strip reopens them.
- `NowStrip` (current todo + running subagents) between transcript and composer below 1100px. AppShell slots: `alert`, `now` (was `statusStrip`).
- Composer is one row; model/thinking pickers moved to the control center; `compacting` routes sends to follow-up. Queued steering/follow-up messages render as removable bubbles in the transcript (`remove_queued_message`).
- Removed: `StatusStrip`/`FocusStatusStrip` (+ TodoChip), `ConnectionBanner`, `VoiceToggle`, their tests, and dead CSS (`ss-*`, `conn-banner`, `fc-banner`, `tb-dot*`, `sh-status-strip`, `us-level-notice`). Context thresholds 70/85.
- Verified: `bun run check`, `bun test` (893 pass), `bench/verify-scroll.ts` all 9 cases pass on the new dist; smoke on a live session at 375x812 (connecting and streaming) and 1200x700.

## 2026-10-19: Host-timed elapsed and live context %

- Top bar elapsed no longer restarts after a reload, reconnect, or mid-run attach. `get_state` now carries `serverNow`, `runStartedAt`, `activeTools[{toolCallId,toolName,startedAt}]` and `compactionStartedAt` (host epoch ms); host dialogs carry `requestedAt` (kept across replay) and plan reviews `requestedAt`. The store re-bases each start on the same response's `serverNow` (`start = receivedAt - (serverNow - startedAt)`), so host/phone clock skew cancels out; only response transit time is lost. Running tools reported by the host show by name before any new tool event arrives (`snapshot.hostTools`). Older hosts: fields absent, client-side stamps as before.
- Context % is live: the host pushes `context_usage {contextUsage}` after `message_end` / `tool_execution_end` / `turn_end` / `agent_end` / `auto_compaction_end`, computed at most once per second per connection (100ms settle so one burst costs one computation, never per streamed token) and sent only when tokens or window change. The store applies it directly and skips the throttled mid-run `get_state` once a host has pushed; `agent_end` still refreshes.
- Server half (`packages/coding-agent` `rpc-activity.ts`, `rpc-server.ts`, `rpc-plan.ts`, `rpc-host-requests.ts`) takes effect only after `omp-install` and restarting the session hosts.

## 2026-10-19: Anchor-based transcript scroll correction

- Scrolled up, the transcript keeps a reading anchor (row at the viewport top, its bottom relative to the viewport bottom, and scrollTop when measured) and restores its position by measurement in ResizeObserver callbacks (rows plus `.tr-list`, so removals report) and on scroll events. Replaces `scrollCompensation` (summed size deltas classified at event time, applied later), which misjudged changes and owed corrections it could not write during touch. The bottom edge, not the top: anchoring the top made rows entering from above (first paint from the 120px `content-visibility` placeholder) read as drift, so after a fresh load every scroll up was pushed back; found on device.
- While a gesture is held (finger down, then 150ms after the last scroll or wheel event) the correction moves `.tr-list` with a bottom margin instead of writing scrollTop (iOS cancels touch and momentum on scroll writes); settle folds margin into scrollTop in one task, so nothing moves on screen. Wheel and trackpad input now hold writes like touch.
- A tap (touchend with no scroll since touchstart) settles immediately instead of arming the 150ms hold. touchend/touchcancel count only with `touches.length === 0` and are listened for on the touchstart target, which still receives them after it leaves the DOM (where they no longer bubble to `.tr-root`).
- Settling inside the 60px band re-pins with `scrollTo({top: 0})`, so no gap hides the tail.
- No correction at commit time: a layout-effect read precedes the frame's own layout, in which content-visibility can skip a row that just grew and restore its last observed size, leaving a commit-time correction wrong by paint (seen as a 60px one-frame jump in case 13).
- `bench/scroll-defect-cases.ts`: cases 8-13. The sampler records once per frame from a ResizeObserver after the app's (what is painted) instead of `requestAnimationFrame`, whose read forced layout before the app's observer and recorded states corrected before paint; case 9 takes its baseline sample before the tap. Case 12 now pins bottom-anchored resize as intended: row shift equals Δheight ±2px with zero app writes.
- Same bench, HEAD dist → new dist: case 8 hold drift -1073 → 0px, settle jump 1073 → 0px; case 9 tapped header -318px for 10 frames → 0px; case 10A 18/40 steps jump (worst 762px) → 0/40, 10B one 6700px step → 0/30; case 11 gap 30px with tail hidden → 0px, pinned; case 12 pass both (shift = Δheight, 0 writes); case 13 5 app writes during wheel → 0, row excess 0px. Cases 1-7 pass. Headless desktop Chrome with synthetic touch events; real iOS touch and momentum unverified.

## 2026-10-20: Pele replaces mermaid; lazy chunks survive rebuilds

- ` ```mermaid ` fences render with Pele 1.6.0 (`pele/lazy`) instead of mermaid. Pele and each diagram type load on the first closed fence of that type; after that, diagrams render synchronously in the markdown pass. Options: `links: false`, `images: false`, a unique `idPrefix` per render, `maxWidth` from the viewport below 720px. A `PeleError` caches the source as shown code; any other error shows the code uncached. `.tr-mermaid` renamed `.tr-diagram`. `mermaid` removed from `package.json` and the root catalog, along with the build's katex dedupe plugin (only mermaid nested a second katex).
- Theme: `--pele-*` variables map to `tokens.css` tokens, so diagrams follow dark and light (mermaid was hard-coded dark) and re-theme without re-rendering.
- Reload bug, reproduced in headless Chromium against a real server and live host: a page loaded before a `webgui:watch` rebuild requested its old lazy chunks (one edit renamed 75 of 92 files); the build's dist swap had deleted them, `static.ts` answered with `index.html` (200 `text/html`), and the module load failed. `Markdown.tsx` kept the rejected `import("mermaid")` promise and cached every failure as `null`, so diagrams stayed as source until reload. Fixes: `scripts/build.ts` hard-links the previous dist's dropped hashed files into the new dist (7 days after being dropped, 256 MB cap, `dist/.replaced-chunks.json`); `static.ts` returns 404 for a missing path with an extension; `lib/lazy-module.ts` (`LazyModule`) never caches a failed import, retries with backoff, and notifies subscribers on success. katex, Pele and each diagram type, panzoom (`MermaidViewer`), and the agent hub (was `React.lazy`, which keeps a rejection forever) all load through it. Same-URL retries depend on whatwg/html#10327: headless Chrome 150 still caches a failed module fetch per document, Chromium enabled the fix on main 2026-09-19.
- Verified after the fix with the same steps: the page from the previous build fetched its carried Pele chunks (200 JS) and rendered both diagrams; the invalid fence stayed code; dark and light screenshots; the full-screen viewer opened with panzoom.
- Sizes (`webgui:build`): initial load 706.2 KB raw / 169.8 KB brotli → 705.4 KB / 169.5 KB; all assets 5990.5 KB / 1500.1 KB brotli → 1780.0 KB / 587.2 KB.
- Tests: `markdown-diagrams.test.tsx` (flowchart SVG, invalid source stays code, failed type load then render in the same mount), `lazy-module.test.ts`, a missing-chunk 404 in `static.test.ts`, chunk carry-over in `build.test.ts`.
- QA: `bun run qa:pele` renders 39 fixtures (every mermaid 12.1.0 type plus two agent-style shapes) with Pele and mermaid@12.1.0 from jsDelivr in headless Chrome, and fails a fixture when a mermaid label is missing in Pele. 34/39 pass; known gaps: c4 type tags, gantt axis dates, info version text, treemap value `58`, xychart y-axis ticks.

## 2026-10-20: Background jobs show as running

- Tool calls the host parked as background jobs (bash auto-background or `async: true`, eval, task) no longer show the green done dot while the job runs. `lib/job-store.ts` tracks per-call job state from v3 `job_update` frames and a `get_jobs` snapshot on every attach/resync; until that snapshot lands, a start result with `details.async.state: "running"` counts as running. `get_jobs` also lists settled jobs the host still retains, so a job cancelled or failed while no page was open shows `cancelled · bg_1 · 35s` with err status after a reload; listed jobs without a `toolCallId` are claimed by the card whose start result carries that job id. Only jobs absent from the snapshot (host restarted, or retention elapsed) stop spinning with the old plain dot.
- The card header shows a spinner and `running · bg_1 · 2m 14s` (host times re-based on the device clock; one shared 1 Hz timer in `tool-views/job-clock.ts`, running only while such a label is mounted). Settled jobs show ok/err and `completed · bg_1 · 2m 14s`; failed and cancelled are err.
- Opening a job card sends `job_subscribe` and renders the `job_output` tail; closing or unmounting sends `job_unsubscribe`. Collapsed cards send nothing; the final tail stays visible after the job settles while the card is open. Subscriptions are resent after a reconnect.
- `ToolRenderHost.jobs` (`ToolJobHost`) carries this into the host-agnostic tool views; exported HTML has no job host and renders as before. Tests: `test/job-status.test.tsx`.

## 2026-10-20: Stop background jobs; output follows the tail

- A running job card shows a `stop` button beside the header (a sibling of the header button, so tapping it never toggles the card; 44px tall on touch screens). It sends v3 `job_cancel {jobId}` via `RpcClient.jobCancel` and `ToolJobHost.cancel`, stays disabled while pending, and shows `job already ended` (`unknown_job`) or `stop failed` inline on error. The card settles through the normal `job_update` as `cancelled · bg_1 · 2m 14s` with err status. Hosts without a cancel path (HTML exports) show no button.
- The job output pane stays pinned to the newest line while scrolled to the bottom, stops following when the reader scrolls up, and resumes at the bottom (`tool-views/follow-tail.ts`).
- The bash `async running` pill is gone for tracked jobs since the header shows the live state; it remains only where no job host exists (exports), reflecting the parked start result. Tests: `test/job-status.test.tsx`.

## 2026-10-20: Side-by-side diffs and code wrap

- Edit/ast-edit diffs render side by side (old | new, line numbers, word-level highlights via jsdiff `diffWordsWithSpace`, skipped above 1000 chars) and re-flow to a unified layout below 720px card width via a container query on one DOM grid. Parser in `src/lib/diff-rows.ts` handles native `+12|text` rows and plain unified diffs.
- Code wraps by default: markdown fences (`.tr-md pre code`), tool output (`.tv-pre`) and diffs soft-wrap (`pre-wrap`, `overflow-wrap: anywhere`). Control Center gains a `Wrap code` toggle (`lib/code-wrap.ts`, `useCodeWrap`); off stores `webgui.codeWrap=0` in localStorage and puts `code-nowrap` on `<html>`, which restores `white-space: pre` with horizontal scroll. HTML exports have no toggle and wrap. The `Output`/`ResultText` `variant` prop and `.tv-pre--wrap` are gone (wrap was their only effect). Toggle row is now `.cc-toggles`, 4 columns. Tests: `test/code-wrap.test.tsx`.

## 2026-10-21: Ask dialog and tool card expand scroll

- Expanding a tool card reveals its header. Pinned rows grow upward, so a body taller than the viewport pushed the header off the top. A click listener on `.tr-root` (runs before React's root handler, so it sees the pre-tap `aria-expanded="false"`) records the card; for 1s the transcript's resize-observer pass (`reanchor`, after the anchor restore) scrolls the header back to 8px below the viewport top when it is above it, unpinning. Headers already in view cause no write. Any user scroll movement, touch or wheel hold cancels it. Bench: `case14_pinned_expand_reveal` in `bench/scroll-defect-cases.ts`.
- Ask dialog missing in the GUI: the cause was in the host, not the webgui. Headless Chromium against the current dist mounts a visible `AskDialog` at 1280px and 390px widths. The failing session (`01a15c73`) was an interactive TUI publishing through `RpcServeController`, which gave clients no shared extension requests. Dialogs ran only in the terminal (`ExtensionUIController`), so the GUI got no `extension_ui_request`. Fixed in coding-agent: `RpcServeController` now routes a shared `RpcHostExtensionRequests`/`RpcHostExtensionUIContext` to attached clients, and `ExtensionUIController` races every TUI dialog against that mirror (ask, approval, select, confirm, input, editor), reusing the collab-guest race. The first answer wins and the other side gets a cancel, and dialogs replay to clients that attach later. Rich `ask` is used while every attached client opted in, and also while none is attached. Running TUI sessions need `omp-install` and a restart. Tests: `packages/coding-agent/test/modes/controllers/extension-ui-rpc-mirror.test.ts`.

## 2026-10-21: Collapsed agent rail

- A collapsed inspector (≥1100px) shows a rail of subagent squares under the expand toggle, like the collapsed session rail: first grapheme of the agent label, status dot (running ok, done warn, parked faint, failed err), title/aria-label `label · status · elapsed`. Running agents first, then most recent activity; a tap focuses the agent (same `onFocusAgent` as the cards). No rail without subagents; below 1100px the inspector is hidden and the NowStrip stays. Rendered by `PinnedSubagents` from existing rows (no polling or timers); CSS keeps the collapsed body visible only when it holds the subagents panel (`:has(> .pa-panel)`), so the todos panel still collapses to the toggle. The store has no per-agent pending-ask state, so there is no needs-you badge on agent tiles.
- Shared `components/rail/RailTile.tsx` + `rail.css` (`railGlyph`, `.rail-item`, `.rail-dot`, `.rail-badge`) now render both rails; the session rail's `.ses-rail-item/-dot/-unread` styles are gone.

## 2026-10-21: Syntax highlighting

- Markdown fences, tool code blocks (read/write/ast-edit by file extension, eval by cell language, generic/yield JSON), the bash command line and diff cells are highlighted with highlight.js (`highlight.js/lib/core` + one lazy chunk per grammar, 28 grammars). `src/lib/highlight.ts` owns the single alias table (`resolveLanguage`, `languageFromPath`; the old `EXT_TO_LANG` and `HLJS_LANG` maps are gone), loads core and grammars through `LazyModule` (failed loads stay plain and retry), and bumps a version that `Markdown` and the tool parts subscribe to, so the first block in a language renders plain and re-renders highlighted once; later blocks highlight synchronously. Unknown languages and inputs over 2000 lines or 100,000 chars stay plain; there is no auto-detect. A page that ships `globalThis.hljs` (the HTML export) is used instead of the lazy chunks, through the same code path (`getHljs` is gone).
- Diffs highlight each side as one text (multi-line tokens survive), flatten the HTML into per-line token runs (`tokenLines`) and split them at jsdiff word boundaries, so a changed word keeps its token color and its add/remove tint.
- Theme: `--syn-*` tokens in `tokens.css` (dark, explicit light and system light), mapped from `.hljs-*` scopes in `styles/syntax.css`; the old export-only palette in `tool-render.css` is gone. User bubbles drop token colors.
- Fence copy button: the 28px top padding band is gone. The button is a 28px icon floating top-right (label hidden; aria-label/title still `Copy`/`Copied`), revealed on hover/focus on fine pointers and always shown on touch; fences reserve 40px right padding so the first line stays readable.
- highlight.js's published types reference `lib.dom`, which this package excludes; `tsconfig.json` `paths` maps `highlight.js/lib/core` and `highlight.js/lib/languages/*` to local declarations in `src/types/`.
- Initial load: 726.9 KB raw / 174.8 KB brotli before, 734.7 KB / 176.8 KB after (highlight.ts alias table and chunk loaders about 4.7 KB minified, CSS about 1.5 KB). Tests: `test/highlight.test.tsx`.

## 2026-10-21: Per-session voice, Esc stop, models in the pull-down

- Voice is per device and session: localStorage `webgui.voice.<sessionKey>`. A session saved on loads `armed`; the first pointerdown/keydown unlocks audio and claims Wren active. A session saved off disables voice. The top bar chip reads `voice on`, `voice: tap`, `voice → <label>` (another client holds active, from `/health`) or `voice off`; a tap toggles. A send from a voice-on session claims active (throttled `claimOnInput`). `shell/VoiceToggle.tsx` and the status-strip toggle are gone. Verified on iPhone: replies play on the phone, and the phone reclaims active from the Mac.
- Voice tool view: the `wren` tool and bash `wren ...` calls (env prefix, `~/.local/bin`, absolute path, `curl` `/speak` fallback, chains of only wren segments joined by `;`, `&&`, `||`, `|`) render a voice card (`$ wren say` plus the spoken text callout). Say cards start expanded regardless of expand-all. Detector in `tool-views/voice.ts`. Tests: `test/wren.test.ts`, `test/voice-call.test.ts`.
- Esc stops the running turn (in the composer when busy; on the page body when busy and no `role=dialog` is open); otherwise Esc behaves as before. `/` on the page focuses the composer. On fine pointers the composer refocuses after an Esc stop and draft restore.
- iOS: a send from a voice-on or armed session on touch sets the textarea readonly briefly and blurs it, closing the keyboard and ending dictation.
- Agent hub tree lists newest siblings first under Main at every level; list mode and `childrenOf` are unchanged.
- Model UI moved into the ControlCenter pull-down: home > Models (Active / Roles / Agents / Providers) > picker | login. `ModelPickerSheet` became `ModelPicker.tsx` and `LoginSheet` became `LoginFlow.tsx`; no floating sheets. Back arrow and Esc pop one level; a handle tap or drag closes the whole sheet and resets to home. Old `#/s/<id>/models` links open the sheet at Models and rewrite the hash. Picker search autofocuses only on fine pointers. The sheet spans the top bar's left/width (transcript column), nested views reach the composer top, the sheet header box matches `.sh-topbar`, and the scrim is untinted but still catches outside taps. Tests: `test/control-center-views.test.tsx`, `test/login-flow.test.tsx`, `test/model-picker.test.tsx`.
- Empty or whitespace-only thinking blocks and `redactedThinking` blocks produce no transcript row.
- Clear draft: Ctrl+C on macOS and iOS, Alt+C on Linux and Windows (Ctrl+C stays copy there) clears composer text and images, matching the TUI. Matches `KeyC` by physical code; ignored with Cmd/Shift or during IME composition. Platform from user agent. `focus-model.ts` `isClearDraftKey`; test in `test/focus-model.test.ts`.

## 2026-10-23: Todos in the now strip

- The now strip renders on desktop too (it was hidden at wide widths), with todos only; running subagents stay in the inspector. The strip hides while typing on touch devices only (`@media (pointer: coarse)`); desktop focus also sets `data-keyboard`.
- The strip and the todo card are one element. Collapsed: one line (ring, `n of N`, current todo, subagent count on phone). Expanded: `TodoTree full`, every phase with its tasks. Transcript `todo` calls are one closed line (summary only; the body shows only an error). `--tv-*` variables now also apply to `.tv-todo-tree` so the tree styles outside a card.
- Not done: the TUI auto-hides a finished list via a persisted `dismissed` todo-HUD entry; RPC does not send that state, so the strip shows "All done" until the next list.
- Tried and removed: a composer mic button using `webkitSpeechRecognition` (works in the home-screen app); iOS asks for mic permission after each reload.

## 2026-10-23: Highlights replaces highlight.js

- Background: [On Highlighting Code](https://pierre.computer/writing/on-highlighting-code) (Pierre Computer, 2026-09-15). Spike on JavaScriptCore (Bun): 23-31x faster than highlight.js on TypeScript blocks from 720 chars to 60 KB.
- Syntax highlighting runs on `@pierre/highlights` 0.2.0 (Apache-2.0, Wasm lexers, every grammar in one module) instead of highlight.js core + 28 grammar chunks. `src/lib/highlight.ts` keeps the `Highlighter` interface, the subscribe/version re-render (first block plain, re-rendered once the chunk lands; failed loads stay plain and retry via `LazyModule`) and the `tokenLines` diff contract. One `LazyModule` loads the library; the per-grammar table, core loader, `src/types/hljs-*.d.ts` shims, tsconfig `paths` and the `highlight.js` dependency (webgui and root catalog) are gone. A page global `hljs` (HTML export) is still used first and the chunk is never requested; `HOST_ALIASES` maps ids hljs lacks (`json5`, `jsonl`, `mdx`, `vue`, `svelte`, `astro`, `toml`, `terraform`).
- Runs: `codeToTokens` with a generated theme that names every token type (`cssVariables: true`, `defaultColor: false`), so each run's color is `var(--hls-<token>)`; that name becomes the span class (`hls-keyword-declaration`, dots and underscores as dashes). Foreground runs get no span. `styles/syntax.css` maps `hls-*` and host `hljs-*` classes to the same `--syn-*` tokens, so dark, light and system light switch without re-render. Plain variables, operators and punctuation inherit the text color. User bubbles drop `hls-*` colors too.
- Languages: the alias table now covers about 60 languages (tsx, jsx, nix, zig, vue, svelte, haskell, elixir, makefile by basename, ...). `.tsx`/`.jsx` resolve to their own grammars. Regressions: `ini`/`cfg` use the TOML grammar (Highlights has no INI); `fish` uses bash as before.
- Limits raised to 20,000 lines / 1,000,000 chars (Highlights is about 25x faster).
- `bunfig.toml` `minimumReleaseAgeExcludes` lists `@pierre/highlights` (0.2.0 is younger than the 3-day gate).
- Initial load: 747.8 KB raw / 181.1 KB brotli before, 746.9 KB / 181.0 KB after. All assets: 1971.2 KB / 651.6 KB brotli, 251 files before; 2088.6 KB / 697.4 KB brotli, 177 files after. The lazy Highlights chunk is 273.5 KB raw / 101.2 KB brotli (inlined base64 Wasm), requested on the first highlightable block.
- Tests: `test/highlight.test.tsx` uses the real library: lazy load and single version bump, failed-load retry, host hljs path with a fake `globalThis.hljs` (no module load), every resolved id is a supported Highlights language, every emitted class across six sample languages is mapped in `syntax.css` or intentionally unstyled, diff word spans keep token classes including a multi-line comment continuation. `bench/verify-scroll.ts`: case2b and case3 fail identically on the pre-change build; all other cases pass.

## 2026-10-24: Bun memory analysis (coding-agent process)

- Runtime memory settings are Bun 1.4.2 defaults. Only CI tests set GC knobs (`scripts/ci-test-ts.ts`); the compiled binary adds bytecode, not memory settings. Live sessions run from source (`bun src/cli.ts`).
- Fresh idle session, dirty footprint (`footprint -p`): source 285 MB, compiled `omp` 245 MB. Most of the JS heap is module code: 2138 modules, ~95 MB `ModuleRecord` of a 143 MB live heap.
- Fixed outside the repo: `~/.omp/agent/tools/wren.ts` value-imported `@oh-my-pi/pi-tui`, which does not resolve from `~/.omp`, so Bun auto-installed the published 18.12.3 graph: 551 extra modules per process, live heap 201 → 143 MB. It now uses `pi.pi.Text`. Any user plugin with a value import of `@oh-my-pi/*` does the same.
- `--smol`: no gain (idle 285 vs 294 MB, resumed session 317 vs 321 MB).
- Growth during work is small and mostly garbage: after forced GC the JS heap stays flat over 33 replayed turns; native malloc +20 MB, JIT code +10-20 MB.
- Subagents: each holds its own JS eval worker (28-42 MB) and Python runner (34-54 MB) until it is parked after `task.agentIdleTtlMs` (7 min); main-session kernels live until the session closes. Not changed.
- Bench: `packages/coding-agent/bench/memory-growth.ts` runs an isolated real TUI against a mock OpenAI-compatible model that replays a profile of past oh-my-pi sessions (`bench/memory-growth/session-profile.json`). Flags include `--profile median|heavy`, `--no-inspect`, `--no-subagents`, `--linger-minutes`, `--agent-idle-ttl-ms`. The inspector adds ~125 MB to the baseline, so compare growth within a run only.
- Not pursued: lazy-loading startup modules (largest groups `session`, `tools`, `modes`, `tui/overlays`, `ai/providers`, `@babel/parser`). Open: resolve plugin `@oh-my-pi/*` imports to the host copy.

## 2026-10-24: Pele 1.10.0

- `pele` 1.6.0 → 1.10.0: fewer edge crossings with subgraphs, CJK label wrapping, sub/superscript, code, kbd and underline in labels, sankey gradients, always-valid SVG XML. 1.10 no longer lets `%%` comments eat the preceding character; fences that relied on it now fail and show as code. The math label option (1.8) is not wired; `$$` labels show TeX source.
- `bunfig.toml` `minimumReleaseAgeExcludes` lists `pele` (1.10.0 is younger than the 3-day gate).
- Verified: `bun run check`, `bun test` (1012 pass), `bun run qa:pele` 34/39 with the same five gaps as 1.6.0 (c4 type tags, gantt axis dates, info version text, treemap value, xychart y ticks); QA report rendered in headless Chrome.
- Sizes (`webgui:build`): initial load 746.9 KB raw / 180.9 KB brotli (unchanged); all assets 2088.6 KB / 697.4 KB brotli → 2115.5 KB / 708.4 KB.

## 2026-10-25: Wren stop and replay

- Message speak buttons now show stop. The button tracked ownership in a ref that every re-render cleared while `speaking` was false, and synthesis takes seconds, so the store notifies from `enable()`/claim reset it before audio arrived. `lib/wren.ts` now owns it: `speakText(text, owner)` sets `owner` and `pending` in `WrenVoiceState`; the first scheduled segment clears `pending`; stop, flush, disable, playback end, a speak error, or 30s with no audio clear both. The epoch flush that `append: false` itself causes keeps a pending owner.
- Voice cards (`wren` tool, bash `wren say`) get a speak/stop button in the header row beside the toggle (owner = tool call id; 44px on touch), so a spoken line can be replayed or stopped while collapsed. Replay re-synthesizes; no audio is stored on the server or client. HTML exports show none.
- Agent-initiated speech (no owner) is stoppable from the top bar: the voice chip becomes `stop` while it plays.
- Tests: `test/wren-playback.test.tsx` (stop state survives re-renders, which failed before; clear paths; timeout; owner handoff; error), `test/voice-replay.test.tsx` (card button, no button on non-say/plain/export cards, chip stop).

## 2026-10-25: Session speech goes to the tab that has it open

- A tab with voice on tells its session host its Wren channel (`set_voice_channel {channel}` over RPC; `null` on voice off or detach; resent after reconnect; ignored by older hosts). `lib/voice-channel.ts` `bindVoiceChannel`, wired per attached client in `App.tsx`.
- Host (coding-agent): the channel lives in memory on the session's `SessionManager`; last setter wins; a disconnect clears only that connection's value. The bash tool adds `WREN_CHANNEL` to each command's env (never the persistent shell env); custom tools get `ctx.voiceChannel`, and `~/.omp/agent/tools/wren.ts` passes it to `wren`. Subagents do not inherit it.
- wren CLI (`~/Code/voice-ml/wren`): `say`, `yell`, `stop`, `pause`, `resume` send `channel` from `WREN_CHANNEL` or `--channel`; unset keeps active-client routing, so TUI sessions still speak through Wren.app. Speech sent to a channel skips the active client, so Wren.app's input-driven auto-claim no longer pulls the agent's speech off the tab.
- Tests: `coding-agent/test/rpc-voice-channel.test.ts` (real serveRpc + BashTool + `printenv`), `webgui/test/voice-channel.test.ts`, wren `CLITests`.

## 2026-10-26: Keyboard height reset after backgrounding

- Leaving the iOS app with the keyboard up left the layout pinned at keyboard height on return: iOS drops the keyboard but keeps the field focused and fires neither `focusout` nor a viewport resize. `useViewportHeight` now blurs the focused field when the page is hidden and recomputes on `visibilitychange` and `pageshow`. The composer is unfocused after return. Verified on iPhone.
- Voice cards read `wren say` text past options (`--channel <id>`, `--host`, `--raw`); the card showed `--channel` before.

## 2026-10-26: Speech follows the last prompt origin

- Each prompt, steer and follow-up from a tab first sends `set_voice_channel` (its channel with voice on, `null` with voice off), even when the binding sent the same value before. `bindVoiceChannel` returns `{ beforePrompt, dispose }`; `App.tsx` `handleSend` calls `beforePrompt()`. Writes are synchronous in call order, so the set precedes the prompt on the socket.
- Host: any local TUI submit (prompts, steers, slash commands) clears the session's channel (`InputController`), so speech returns to Wren.app; RPC prompts leave it alone.
- Verified live: phone, pq9 tab, MacBook Air tab and TUI each received the next `wren say` after sending from them. A tab reloaded but not yet tapped (`voice: tap`) sends `null`.
- Tests: `coding-agent/test/voice-channel-prompt-origin.test.ts`, `webgui/test/voice-channel.test.ts`.

## 2026-10-27: Agent Hub button on the collapsed right rail

- Desktop: the collapsed subagents rail shows an "Open Agent Hub" icon button (`Bot`, `.sh-col-toggle` style) directly under the panel toggle, also when the session has no subagents (`PinnedSubagents.tsx`).
- Verified in Chromium at 1400px: the button appears under the toggle and opens `#/s/<id>/hub`.
- Test: `webgui/test/pinned-subagents.test.tsx`.

## 2026-10-27: No snap to the last speak button

- Phone: letting go with the newest message's speak button partly in view scrolled it fully into view. The at-bottom band (`AT_BOTTOM_PX`, `Transcript.tsx`) was 60px, wider than the 16px end padding below the button, so settle re-pinned and scrolled to the bottom. The band now equals `END_PADDING_PX`. Tradeoff: a release 16-60px above the bottom no longer follows streaming text, and the jump button counts only new rows. Verified on iPhone.
- `bench/scroll-defect-cases.ts` case 11 releases at 10px (inside the new band).

## 2026-10-27: Slash menu keyboard

- The slash command menu's key handler sat on the list `<div>`, which never has focus, so keys went to the textarea and Enter sent the partial text (`/n`). The composer now routes keys to the menu (`slashKeyAction`, `SlashAutocomplete.tsx`), matching the TUI: Up/Down (wrap), PageUp/PageDown, Tab, Enter, Right at end of draft accept, Escape closes. The highlighted row scrolls into view.
- Test: `webgui/test/composer-slash.test.tsx` (real keydown on the textarea).

## 2026-11-05: Gate splash screen

- Cold-start splash (`src/splash/`): the pi gate as a torii in the sea, WebGL2 FFT water, sky and sun/moon for the local hour; the camera dollies through the gate (200 ms hold, 400 ms) and the app appears through the opening. Scene chunk is lazy and hashed (18.3 KB gzip); a sky gradient shows while shaders compile; SVG fallback without WebGL2, crossfade under reduced motion.
- Ends on the first session list (`SessionsScreen`) or a deep-linked session connecting or failing (`src/lib/splash-signal.ts`).
- iOS: `black-translucent` status bar so the scene fills the notch strip.
- Server: a missing `dist/index.html` serves the loading spinner with a 1 s self-reload instead of a text 404.
- Design notes: `cheisms/gate-splash-screen.md`. Tests: `test/splash-signal.test.tsx`, `test/static.test.ts`.

## 2026-11-05: Splash performance pass

- Build-time GLSL minification (`scripts/splash-shaders.ts`, a Bun plugin in `scripts/build.ts`, `@shaderfrog/glsl-parser`): scope-aware renaming of functions, globals and locals, interface names and literals kept. Scene chunk 18.3 to 12.4 KB gzip.
- Shipped panel constants folded into GLSL `const`s, dead foam/Jacobian path and x1 factors removed, FS moved to GLSL ES 3.00.
- `scene()`, `trace()`, the rock traces, the hit/edge `shade()` and the rock normal's `rk()` each have one call site (loops): every call is inlined, and the inlined copies set the Metal pipeline compile time. On a Metal shader-cache miss (first visit, or any shader change) nav to first GL frame 2.8 s to 0.40 s.
- The pipeline warm-up waits on a fence instead of `readPixels`, so the main thread stays free during that compile (longest gap 2.6 s to 30 ms); compile wait polls every 4 ms; the ocean grid is built during the compile and uses 16-bit indices (2 ring bands, 0.67 MB instead of 2.7 MB).
- Frames match the previous build within 1/255, except 1 to 3 raymarch-edge pixels per frame at 2 to 5/255 (accepted). Harness and numbers: `cheisms/gate-splash-screen.md` (Performance pass). Test: `test/splash-shaders.test.ts`.

## 2026-11-05: Shader viewer route

- `/shader` (and `/shader/`) loads `src/splash/viewer.ts` instead of the splash and the app: the splash scene full screen at the start frame with the water running, hour slider with "now", dolly t slider, play/pause of the sim clock; values mirror into `?hour=&t=`. A short message replaces it without WebGL2. The server's SPA fallback already serves `index.html` there.

## 2026-11-05: World hour and Settings screen

- `src/lib/world-setting.ts`: World setting Auto (local clock) or a fixed hour 0..24, `localStorage` `webgui.world` (absent = auto), `?hour=<0-24>` overrides it until a value is picked in Settings (the pick drops the parameter). The splash, the live background and the still image show that hour; a change redraws the live scene at once (also while paused) and re-renders the still (bursts from a slider drag coalesce into one trailing render).
- `appBackground.onLight(cb)` (`src/splash/background.ts`): `WorldLight` { zenith, horizon, key, keyDir (screen radians), luma } from `skyAt()` plus the luma of a 4x4 downscale of the frame just drawn; at most every 2 s while the clock moves the hour, and on every World change; background Off emits a neutral light once.
- Settings screen (`#/settings`, or `#/settings/<session>` from a session, which stays attached and is the back target): `src/components/settings/SettingsScreen.tsx` (lazy chunk, 2.7 KB) with World (follow-clock switch, hour slider with label, Day 12.5 / Night 23 presets) and Background (Auto / Live / Still / Off). The Control Center "Background" tile became a "Settings" tile; the sessions list top bar has a settings button.
- Entry static graph +2,529 B raw / +631 gzip / +577 br; `main.css` +835 B (settings.css).
- Tests: `test/world-setting.test.ts`, settings cases in `test/route.test.ts`, Settings tile in `test/context-actions.test.tsx`.

## 2026-11-06: Clear design prototype on the session list

- `?ui=clear` (URL only) restyles the session list per `cheisms/clear-design.md`. A guarded hook in `main.tsx` lazy-loads `src/lib/world-light.ts`, which injects `src/styles/clear.css` as text, sets `html.ui-clear` and writes the `--world-*` light variables from `appBackground.onLight` into one `<style>` element. No component changes. Entry +80 B gzip.
- Ink: `--world-ink` 0 or 1 with hysteresis (dark above luma 0.39, light below 0.33). `--clear-mid` (ramp peaking at luma 0.36, 0 at 0.11 and 0.61) raises glass tint, outline-button fill and label backing. Bare labels and the title get a feathered backing in the halo colour (55 to 75%); outline buttons a halo-colour fill (25 to 50%). Transitions only after the first light write (`html.clear-lit`). Card blur over Still only.
- Contrast sweep 5 to 23 h passes at 1440 Live and 390 Still: body p5 >= 4.66, labels >= 4.84. Frame cost: clear over Live 0.62 ms/frame, same as the current UI; card blur forced 1.56. Numbers in `cheisms/clear-design.md` (Prototype).

## 2026-11-06: Background and Settings fix pass

- Still renders serialized and numbered (`StillOrder`); an older decode is dropped; light emitted with the image it describes.
- Lost GL context stops the live loop, shows the placeholder, rebuilds the scene on restore; no luma emitted while lost.
- A throwing `onLight` subscriber is isolated (`notifyAll`, rethrown in a microtask; the pi-utils logger is Node-only).
- World-change redraws in Live limited to one per animation frame.
- Picking Live/Auto again restarts Live after the frame-rate guard stepped to a still.
- Settings shows the running mode when `?bg=` or reduced motion overrides the choice; the background setting follows other tabs.
- `settings.css` injected by the lazy Settings chunk; no extra `<link>` in index.html.
- A visible still re-renders every 15 min (`StillRefresh`, `STILL_REFRESH_MS` 15 min, was 30), and at once on return when older.
- `SettingsScreen` reads `browserWindow.document` at call time (order-dependent test failure fixed).
- Tests: new `test/settings-screen.test.tsx`; `test/splash-background.test.ts` adds throttle, still-order, refresh-timer (fake clock) and `notifyAll` cases; `test/world-light.test.ts`.
- Bench: `_bench.mjs` default clear hours add 5.5, 6, 19, 19.5, 20; bgcost UI=clear traces after splash and first light.

## 2026-11-05: Gate scene as the app background

- `src/splash/background.ts` (`appBackground`, lazy chunk with `background-mode.ts` and `background.css` as injected text), `background-setting.ts` (stored setting, entry), `chunks.ts` (shared lazy loaders); `GateScene.setScale()`. The splash fetches the background chunk while it plays and hands its scene over at the end instead of destroying it. Entry +1,299 B raw / +432 gzip / +300 br over the pre-background build.
- Setting Auto / Live / Still / Off (now on the Settings screen, opened from the Control Center "Settings" tile; `localStorage` `webgui.background`), `?bg=live|still|off` override. Auto: live with a fine pointer and a window >= 1024 px, else still; reduced motion: off. No WebGL2 + float targets: off.
- Live: start frame (gate at 60 m), hour from the clock, water at full speed; paused while the tab is hidden or the window unfocused; 10 fps after 30 s without input; the guard steps down after a 2 s window of late frames: half the pixels, then 30 fps, then still.
- Still: the start frame is drawn and `toBlob` (WebP, JPEG where WebP encoding is missing; quality 0.85) is called in the same task, then the GL context is released; re-rendered on return after >= 30 min hidden.
- Readability: `--glass-bg`, `--glass-raised`, `--glass-blur`, `--glass-dense-*` tokens (dark and light). Top bar, sidebar and inspector: 16 px backdrop blur over the still image, a denser tint without blur over the live scene (the blur re-ran every frame: 6.2 vs 1.8 ms GPU-process time per frame at 1728x1117 @2x). Sessions page: no full-window layer, only the cards cover the scene; bare text outside cards (heading, labels, empty/loading/error lines) sits on a small pill in the top-bar tint. Transcripts, the composer and other panels stay solid.
- Test: `test/splash-background.test.ts`. Harness commands `bg`, `bgshots`, `bgcost` in `research/splash/shots/_bench.mjs`; numbers in `cheisms/gate-splash-screen.md` (App background).

## 2026-11-04/05: Shell status, diffs, /output, busy sessions

- OSC 7501 program status for each turn, honouring `terminal.programStatus` (`packages/shell/src/program-status.ts`).
- Edit results show their diff under the tool line, `+` green and `-` red on a terminal.
- After the host detached the pane, one pick re-attaches. A prompt from an unattached pane opens the host picker.
- `/l` alias for `/last`; `/a /l`, `/r /l`, `/n /l` attach first.
- `/output [default|N|all]`: result lines under each tool line (`shell.toolLines`, global config); the default uses the TUI per-tool sizes, now shared from `tui/src/render/preview-limits.ts`. Without a tty the spinner prints the face once, then a dot every few seconds, no escapes.
- Busy sessions: a prompt steers by default, `/f` queues a follow-up; `?` stays attached until `session_settled`; Ctrl-C detaches only, and the next `?` replays the output the pane missed.
- Status and next steps: `packages/shell/README.md` (## Status).

## 2026-11-06: Per-server newspaper session columns (Clear)
- Clear sessions page: one block per server, side by side in server-list order. Inside a block, 300 px session cards fill a column to the bottom of the screen, then continue in the next column (vertical writing mode on the wrapping flex list, `.ses-server-columns`). Phones keep one stack.
- No page title; Settings sits in the header button group with Servers, Resume and New (`onSettings` prop on `SessionsScreen.tsx`).

## 2026-11-09: Direct3D splash compile stall, continuous dolly
- Windows: the main splash shader took ~30 to 40 s through ANGLE's Direct3D 11 backend (FXC); Firefox froze the tab. `GateScene.load()` (`src/splash/scene.ts`) now rejects when `KHR_parallel_shader_compile` is missing and the renderer string contains "Direct3D"; those browsers get the svg splash and no background.
- Compile bench: `src/splash/compile-bench.ts`, loaded from `main.tsx`, times every splash program and main-shader variants.
- The splash dolly is one camera move from the start frame to 6 m past the gate (`BEYOND`), 400 ms; the portal flash and veil are removed. The app fades in as the camera crosses the gate (`appBackground.prepare(canvas)`, `splash-arrive`). The app background uses the same frame: open water, gate behind the camera.
- Splash z-indices are 10000 to 10002; the old values were rounded by the CSS minifier so `#root` never painted above the canvas.
- Details: `cheisms/gate-splash-screen.md` ("Windows / Direct3D 11 compile", "Continuous dolly").

## 2026-11-09: Flat/Clear interface setting, hidden-tab GL release, glass pass
- Settings has an "Interface" section: Flat (default, the original UI: `index.html` spinner, no splash, no scene) or Clear (gate splash, scene background, clear styles). Stored in `localStorage` `webgui.ui`, synced across tabs, applied without reload (`src/lib/ui-setting.ts`; `world-light.ts` `stopClear()`). The `?ui=clear` URL flag is gone. World and Background show only under Clear.
- Live background in a hidden tab: the current frame becomes the still image and the GL context is released (`#liveToStill`); on return a fresh live scene loads behind the still (`#wakeLive`).
- Clear glass pass: `--clear-glass-*` tokens in `src/styles/clear.css`, no `backdrop-filter`, no text or surface shadows. The sessions top bar and the sidebar title are removed.
- Tests: `test/clear-toggle.test.ts`, Interface cases in `test/settings-screen.test.tsx`.

## 2026-11-10: Appearance setting, docked prompts in Clear, message actions
- Settings "Appearance" (Flat only): System / Light / Dark, `localStorage` `webgui.theme` (`src/lib/theme-setting.ts`). An inline script in `index.html` sets `data-theme` before first paint.
- Clear: Ask, approvals, extension dialogs, plan review and /btw dock in the composer slot (`PromptDock.tsx`, `.is-docked`) instead of covering the transcript; the composer stays mounted and hidden so its draft survives. The control center pushes the transcript down; rename and confirms render inline. Flat keeps the modal sheets. Transcript panels use the heavier Glass+ tier.
- Message actions sit inside the message box (`.tr-msg-foot`). User messages lose the speak button; rewind shows only when allowed, as an icon, with "Confirm rewind?" text only while armed.
- Tests: `test/clear-docked-prompts.test.tsx`, `test/context-actions.test.tsx`, cases in `test/usage-screen.test.tsx` and `test/settings-screen.test.tsx`.

## 2026-11-11: Form dialogs over RPC

- `ask` HTML forms render whole in a form sheet (`src/components/dialog/FormDialog.tsx`, `method: "form"`, opt-in `set_form_dialog` sent with `set_ask_dialog` on every ready); checkbox ticks, Other text and inline `fieldError` validation submit as one `formData` answer instead of the field-by-field select fallback. Test: `test/extension-dialog.test.tsx` (form).

## 2026-11-12: omp host list and stop

- `omp host list` prints one JSON line per live session (headless hosts and TUIs serving RPC): `sessionId`, `sessionName`, `cwd`, `kind`, `pid`, `state`. The omem `sessions_list` tool uses the same `listLiveSessions` (`coding-agent/src/modes/rpc/rpc-session-list.ts`). Test: `test/omem-session-tools.test.ts` (sessions_list).
- `omp host stop <id>` and the omem `session_stop` tool: RPC `abort`, then `shutdown`; hosts exit, TUIs close (gated by `exec` approval in the tool); done when the registry entry is gone or the pid exited, error after 15 s. Shared `stopRpcSession`. Tests: `test/omem-session-tools.test.ts` (session_stop).
- Shell: `? /a --id` and `? /r --id` print each candidate session on its own line when the id matches none or several (`printMultiline` in `packages/shell/src/main.ts`). Test: `packages/shell/test/fake-host.test.ts` (ambiguous prefix).
- 2026-11-13: `omp host list` prints a table (shortest unique 8+ char id, names cut by display width, `~` paths), `--json` keeps JSON lines. `omp host stop` takes a unique id prefix and opens a picker on a terminal without an id. The live id resolver moved from omp-shell to `resolveLiveSession` in `coding-agent/src/modes/rpc/rpc-session-list.ts`. Tests: `coding-agent/test/rpc-session-list.test.ts`.
- 2026-11-13: the `omp host stop` picker runs on the alternate screen (`overlay: { fullscreen: true }`, new `overlay` option on pi-tui `selectStandaloneItem`), so the shell lines above it stay; pi-tui standalone pickers otherwise repaint from the top of the screen.

## 2026-11-13: Splash rocks, list scroll follows selection
- The right splash rock pair moved in front of the gate (`rp()` in `src/splash/glsl/main.frag`, z -20); the app background frame now has no rock.
- File completion and the New session folder popup scroll the selected row into view on arrow keys (`FileAutocomplete.tsx`, `NewSession.tsx`). Tests: `test/composer-files.test.tsx`, `test/new-session.test.tsx`.

## 2026-11-18: Arrow-key history only at caret 0
- ArrowUp/ArrowDown recall prompt history only when the caret is collapsed at position 0; otherwise they move the caret through wrapped and multi-line drafts. A recalled entry puts the caret at 0 (`useComposerKeyboard.ts`). Test: `test/composer-files.test.tsx`.

## 2026-11-18/19: WebGPU gate scene

- Windows: the WebGL main shader took ~30 s to link through ANGLE's Direct3D 11 backend (FXC). Bench `/shader?bench=compile` with `?hlsl=1` source dumps (`/api/shader-dump`, `src/server/shader-dump.ts`; test `test/shader-dump.test.ts`) located it; details in `cheisms/gate-splash-screen.md` ("Windows / Direct3D 11 compile").
- WebGPU scene: `src/splash/scene-gpu.ts` (`GpuGateScene`, same API as `GateScene` plus `onLost`), WGSL ports in `src/splash/wgsl/` (main, init, evolve, fft, assemble, ocean, plus a mip pass replacing `generateMipmap`). GLSL unchanged. `chunks.ts` `loadScene()` picks WebGPU when `navigator.gpu` exists, else WebGL; `?backend=webgl` forces the fallback. Shared camera/sea/grid constants in `scene-shared.ts`, so neither chunk carries the other backend's shaders.
- Parity WebGL vs WebGPU (headless Chrome Metal, 4 hours x 4 dolly frames, 390 and 1440): mean diff <= .002/255, isolated pixels only. Windows (RTX 4070, Brave): cold pipeline ~1.4 s vs 30 s link, cached loads instant.
- `/shader?bench=gpu` (`src/splash/gpu-bench.ts`): WebGPU compile timing. `/shader` panel and a Display section at the top of Settings show the scene backend, why WebGPU was skipped, standalone state, viewport vs screen height and top inset.
- Settings scrolls on the phone: `.st-screen` is its own scroll container (the shell slot clips).
- iOS status bar strip: the root background takes the scene's top colour (`--bg-strip`, mean of the frame's top 2%, updated with the scene light), so the strip above the page continues the sky instead of showing white. Flat and Off fall back to the theme colour.

## 2026-11-22: Dimmer sun in the app background
- The sun disc, halo and sun path glare are dimmer in the app background frame (`BGS` .6, `BGK` .35 in `glsl/main.frag` and `wgsl/main.wgsl`), ramped over the first 6 m past the gate so the dolly has no cut.

## 2026-11-30: Hostlink peer bubbles
- `hostlink:incoming` custom messages render as peer bubbles (`PeerRow.tsx`, `PeerItem` kind `"peer"` in `transcript-model.ts`), named from the `[from <name>]` prefix, which is stripped from the text.
- `peer_send` tool calls render as outgoing peer bubbles ("to peer", "sending…" while running, the result text as status, error styling on failure) instead of tool cards.
- Inline code in peer bubbles has its own background for legibility.
- Coding-agent: hostlink settings come from `hostlink.yml` (`hostlink/config.ts`, `docs/hostlink.md`).
- Tests: `test/transcript-model.test.ts`.

## 2026-12-04: Narrow desktop inspector, compact control center, pull lip

- Subagents column on desktop from 720px (`(min-width: 1100px), (min-width: 720px) and (pointer: fine)`, `INSPECTOR_QUERY` in `src/lib/layout.ts`); below 1100px it starts as a rail with its own saved choice (`webgui.inspectorCollapsedNarrow`, `AppShell.tsx`). Touch devices still drop it below 1100px. Commit 018a99c52b.
- Control center fits an iPhone 13 mini (sheet 567px at 375x812, was 772px with 23px cut off): Context is one row (percent, meter, Compact, Handoff), toggles are one-line tiles (Plan, Voice, Tools, Wrap; aria labels keep the full names), Settings moved to the round-button row (its World label is gone), segment and round buttons smaller.
- Open and close by button, Esc or scrim tap run the swipe's own paint path (`play()`/`rest()` in `src/lib/use-sheet-drag.ts`); the var()-based `cc-in`/`cc-out` keyframes are gone. Clip-path transitions with transform so a release retracts the sheet instead of cutting it.
- Pull lip: closed, the sheet's bottom strip (10px, `SHEET_LIP` in `ControlCenter.tsx`) shows under the top bar as `.tb-grabber`; at pointer down the sheet mounts retracted with the same strip at the same spot. Tap or drag the lip opens; mouse presses capture the pointer. Sheet, lip and bar share the bar colour, no sheet shadow, no line between bar and sheet. Tried first: a 64px pull tab (rejected).
- Gesture state hardening: opening or closing clears `pulling`; a new press restarts the gesture; an interrupted settle runs its completion instead of dropping it.

## 2026-12-04: Header spacing, lip touch, per-frame sheet motion

- Closed bar 6px shorter: 2px bottom padding while the lip shows, lip right under the status line.
- Lip tap opens at pointerup, and the synthesized click that follows is dropped (on iOS it landed on the newly mounted sheet). Invisible 18px press band under the pill, middle half of the width.
- Drag-up band under the open sheet 24px to 44px (`HANDLE_HIT_BAND`).
- Chevron and title close looked different from a pill swipe: the menu body flashed over the header. Cause: button closes ran transform and clip-path as CSS transitions, which WebKit runs out of step. Every settle now paints transform and clip together per frame, like a drag (`settle()` in `use-sheet-drag.ts`).
- Flat top bar hover backgrounds only under `(hover: hover)`, so iOS does not keep a grey square on the tapped chevron.

## 2026-12-05: Models screen and picker match the control center

- Picker: thinking level (4x2 `cc-seg`, defaults to `auto` when the model has none) and scope sit above the list; tapping a model applies it and closes, no Confirm button. One-line rows (name, tag, lock, tps and ttft), one shared `PickerRow`. Raw id and role chips removed from rows.
- Models screen sections (Active, Roles, Agents, Providers) use `cc-lbl` headings and `cc-tile` cards; one column on phones, two at 720px and wider. Tapping the Active tile opens the picker (the Pick button is gone).
- Old picker rules moved out of `models.css` into `picker.css`; dead `mps-*` selectors removed from `clear-screens.css`, which now gives the picker and Models `cc-seg` the glass style.
- Active tile in three rows: source with a muted "applies at next request" dot, model name with a thinking pill, role cycle strip with slim arrows inside it (the square arrow buttons are gone).
- Models screen sticky section headers pin flush under the nav and use the sheet colour; before, a 4px strip above them showed scrolled rows and the header read as a dark band.

## 2026-12-05: Main menu panels match the control center

- Main menu header: "Sessions" title removed; the settings, servers, resume and new buttons sit on the left with the sidebar's borderless look, at the same screen spot as in the transcript view (36px with a mouse, 44px on touch). Clear mode no longer pushes them right; dead `.ses-page-title` rules removed.
- New session: no title, picker-style path input, "Recent" `cc-lbl` over one-line folder rows with a check on the selected one, "Mode" `cc-seg` (Normal / omem) instead of the checkbox, full-width Start. On desktop the form is a 480px column.
- Servers panel: "Servers" card of rows (status dot, inline-editable name, URL; local reads "this page"), trash icon to remove, "Add server" heading with full-width button.
- Resume is its own view: the history button swaps the Live list for a search box, `cc-lbl` days and per-folder `cc-tile` cards (always shown, with count and chevron). Rows show name and age; the repeated path is gone. Delete is a trash icon, first tap arms a red "Delete?". On desktop the folder cards flow in 320px columns like the live cards.
- Resume loads a week at a time: `GET /api/past?all=true&days=7&before=<ms>` returns `{ sessions, next }` cut from the cached scan, skipping empty weeks; an IntersectionObserver sentinel loads the next week. `&q=` searches all sessions. The unpaged `?all=true` response is unchanged. Opening Resume went from 1255 sessions (640 KB) to the first week (47 on this machine); New session recents come from the first week too. `listPast` replaced by `listPastPage`.
- Resume, New session and Servers are exclusive: opening one closes the others.
- A spinner sits under the Resume list while older weeks exist and doubles as the load sentinel, so a fast fetch never flashes blank; it becomes "No more sessions" at the end.
- Main menu button bar and the Resume search bar are sticky: after a long scroll the close button and search stay on screen (page and sidebar).

## 2026-12-05: Model picker with the keyboard up

- With the keyboard up the nested sheet runs down to the keyboard (`--viewport-height`) and its top follows `--viewport-offset` like `.sh-app`; before, it stopped short of the composer and the transcript showed through the gap.
- On touch, while the keyboard is up the picker hides Thinking and Scope so search, kind tabs and the model list get the room; before, the fixed settings left the list no height and no model could be picked.
- Pull lip dead after a pill retract is fixed; removed from TASK.md.
- Queued steer and follow-up bubbles sit in `.tr-item` like other rows, so they keep the 12px side inset.
- "Steer delivered" marker removed; the queued bubble disappearing is enough. `nextDeliveredSteers` and its test removed.

## 2026-12-06: Live session cards match the control center

- Cards use the `cc-tile` shape (16px corners). Line 1: status dot, HOST (pink) or new TUI (orange, `--kind-tui`) badge, OMEM, then the model in bold after a "·". Title on line 2, cut at 2 lines.
- Recap uses the left-rule style on every width; the desktop inset box is gone.
- Bottom line: cwd · N replies · age, one line with ellipsis; replaces cwd · model · "active X ago".
- Stop is a 22px power icon bottom-right that arms to a red "Stop?" (same two-tap, 4s disarm), with a 44px hit area. Unread is a matching 22px red squircle top-right.
- Current card is marked by background only; the black left bar is removed. Clear mode gets the same glass as `cc-tile`.
- Kind tags on live cards are full pills (uppercase, no border), with the text box trimmed to cap height so the space above and below the letters is equal.

## 2026-12-06: Upstream v19.4.5 rebase fixes
- `src/lib/html-form-data.ts`: browser-safe copy of coding-agent `tools/html-form/data` (upstream imports `pi-tui` text helpers that pull Bun/Node builtins into the bundle). Form dialogs, todo model, transcript cache and transcript model adapted to upstream; tests updated (`test/extension-dialog.test.tsx`, `test/todo-*.test.ts(x)`; obsolete `test/transcript-cache.test.ts` cases removed).

## 2026-12-07: Paste chips
- A paste over 10 lines or 1000 chars collapses into a chip in the composer (`collapsesPaste`, `PASTE_MAX_LINES`, `PASTE_MAX_CHARS` in coding-agent `ui/composer/paste-limits.ts`, shared with the TUI). The chip shows the first non-blank line and the size (`pasteSummary`).
- On send, typed text comes first, then each paste (`composeMessage`); pastes also go as `richText` paste atoms `{ type: "paste", n, content, wrapped: true }` (`composeRichText` in `src/lib/paste-blocks.ts`), so the TUI shows a chip and the model gets the content wrapped in an `ATT` tag.
- RPC: `prompt`, `steer` and `follow_up` take optional `richText` (`docs/rpc.md`, wire schema, Go/Python/Rust SDKs). Drafts persist pastes (`drafts.ts`).
- Tests: `test/composer-paste.test.tsx`, `test/drafts.test.ts`, coding-agent `test/rpc-rich-text.test.ts`.

## 2026-12-08: Password login

- The daemon has a login. One password per daemon, set with `bun --cwd=packages/webgui run passwd` and stored as an argon2id hash in `~/.omp/webgui/auth.json` (mode 0600). No minimum length; empty is rejected. `--revoke-all` logs out every device; setting a new password does too.
- `POST /api/login` returns a 32-byte session key (base64url), valid 30 days and extended on use; the server keeps only its SHA-384. `POST /api/logout` revokes it. Failed logins per IP are delayed exponentially (429 with `Retry-After`).
- Every `/api/*` and `/ws/*` route needs the key except `/api/login`; the page files and `/healthz` stay public. API calls send `Authorization: Bearer`; WebSockets send it as the `omp-auth.<key>` subprotocol and the server selects only `omp-webgui`, so the key is never echoed. Bearer keys, not cookies, because each machine's `*.ts.net` host is a separate site and Safari blocks third-party cookies.
- The server will not start without a password unless launched with `WEBGUI_NO_AUTH=1`. `WEBGUI_AUTH_FILE` overrides the file location. Password changes apply without a restart.
- Client keeps one key per server in localStorage `webgui.auth`. A 401 opens a login sheet naming that server; the servers panel has log in / log out per server.
- Mounted apps' `/api/<name>/*` routes are gated too; maska's client does not send the key, so its API calls get 401.
- Tests: `test/auth-server.test.ts`, `test/auth-client.test.ts`, `test/login-prompt.test.tsx`; existing server tests log in through `test/auth-fixture.ts`.

## 2026-12-09: Call mode
- Phone button next to send starts a call: the browser records the mic (AudioWorklet, 16 kHz float32), the daemon pipes it over `/ws/call` to a local `tstt serve` (`WEBGUI_STT_URL`, default `ws://127.0.0.1:8766/ws`, one call at a time, 409 otherwise), and the transcript fills the composer box live. Starting a call turns voice on.
- Finished speech waits in a 1 s grace window (`CALL_GRACE_MS`), shown as "sending…" with a draining bar on the call bar and send button; more speech joins the same message. Then it sends as a prompt, or a steer while the agent runs.
- Hold: press the status pill for a momentary hold, tap it to lock; nothing sends while held. Typing pauses auto-send until a manual send. During a call the box scrolls to the newest words.
- The first partial of new speech stops Wren. During a call the audio session is `play-and-record`, since `playback` (set by voice) blocks the mic on iOS.
- Wren no longer replays its last line after a reload: the segment cursor is saved per channel in localStorage and reset when `X-Wren-Instance` changes.
- tstt runs from `~/Library/LaunchAgents/ai.spelabs.tstt.plist` (`--silence-ms 700`).
- Tests: `test/call-relay.test.ts`, `test/call-audio.test.ts`, `test/call-draft.test.ts`, cursor case in `test/wren.test.ts`.

## 2026-12-09: Rewind stacks and touch bubble menu
- Consecutive user bubbles (a call's silent barge-ins leave no assistant rows between them) offer rewind only on the last one; it branches on the first message of the run and restores every text as one composer draft, joined by newlines. A lone message behaves as before.
- Desktop: the rewind glyph hides until the bubble is hovered, then sits in its bottom-right corner (14px icon, 24px target) with a small right reserve; the two-tap confirm stays.
- Touch: holding a bubble for 450 ms opens a menu with Rewind (where offered) and Copy. The hold cancels after a 10px move or a scroll, and the menu closes on an outside tap or Esc.
- Tests: `test/rewind-stack.test.tsx`.

## 2026-12-09: Call mode barge-in
- Speaking within 5 s of an auto-send (`CALL_REOPEN_MS`) interrupts the agent like Esc, then the new speech goes out as its own message. After 5 s, new speech steers.
- The interrupt waits until the last sent message is recorded or queued (`call-interrupt.ts`, at most `CALL_INTERRUPT_WAIT_MS` = 10 s): an abort drops input that is still in the host's input gate or turn setup. Queued messages the abort returns are resent first, each as its own message.
- Call interrupts are silent: `abort_and_restore_queue` takes `silent: true` (coding-agent RPC, reusing the plan-mode silent abort), so no ABORTED/Retry row shows between stacked messages. Esc and Stop are unchanged.
- The "thinking: <level>" line now renders directly above the reply, after the turn's user messages, on every turn; a line from an empty interrupted turn carries forward.
- A new call replaces an open one (close code 4000) and connects to tstt only after the old session closed; a stale socket from a closed app no longer blocks calls.
- Removing a queued message with its ✕ puts the text back in the composer instead of leaving it in the transcript as if sent.
- Long-press menu uses the control center tile look (glass in Clear).
- Tests: `test/call-interrupt.test.ts`, `test/queued-withdraw.test.tsx`, thinking cases in `test/transcript-model.test.ts`, silent case in coding-agent `test/rpc-queued-message.test.ts`.

## 2026-12-09: Wren yell and spoken text
- `wren yell` renders as a voice card with replay, like `wren say` (`isSpokenCommand` in `tool-views/voice.ts`). `--instruct`, `--instruct-reset` and `--temp` are parsed as value options.
- Unquoted shell redirects and their targets (`>`, `2>`, `>>`, `&>`, `<`) are dropped from the spoken text.
- Tests: `test/voice-call.test.ts`.

## 2026-12-09: Call mode composer, tones, floating call bar
- Speech always writes into the composer box: at the caret when the box is focused, else at the end. A live partial owns a range of the box; user edits shift or release it. After `CALL_GRACE_MS` the whole box is sent (`src/lib/call-draft.ts`).
- Hang-up no longer sends the box; only withdrawn queued messages go out (`callDraftHangUp`).
- Pasted images and paste chips in the box go out with the call's speech message.
- Tones synthesized with oscillators (`src/lib/call-tones.ts`, `CallTones`): a ring until the speech server is ready, a rising chime on answer, a falling chime on end.
- The call bar floats over the top of the transcript under the header (portal into `#call-bar-slot` in `App.tsx`). It adds a mute button (mic sends silence so segments still close, `CallSession.setMuted`) and a 20-bar input level waveform (`CallWaveform.tsx`, `onLevel`, ~10 Hz; off under reduced motion).
- Tests: `test/call-draft.test.ts`, `test/composer-call.test.tsx`, `test/call-session-level.test.ts`.

## 2026-12-09: Config overlays on launch and resume
- New session shows a "Config" segment (default plus each overlay) when the server has config overlays; Resume shows "Resume with config". A choice the server lacks falls back to default (`ConfigChooser`, `useOverlays` in `NewSession.tsx`).
- `GET /api/overlays` lists overlay names (`listConfigOverlays`). `/api/launch` and `/api/past/<id>/resume` take an optional `config` name; only listed names pass and become `--config <file>`, otherwise 400. A live host for a resumed session is reused as-is (`src/server/launch.ts`).
- Tests: `test/launch-overlays.test.ts`, `test/sessions-api.test.ts`.

## 2026-12-09: Models route, control center cleanup, thinking in top bar
- Models is its own route again (`#/s/<id>/models`): inline main-area panel on desktop, full overlay on phones, with back (picker or login to Models, then to the transcript), close and Esc. The Model tile closes the control center like the other panel tiles. The nested control center views and `useLegacyControlCenterLink` are removed; control center toggle tiles are centered. `test/control-center-views.test.tsx` removed.
- The control center closes on session or route change.
- Top bar live line shows the thinking level after a "·", `auto · <level>` in auto mode (`thinkingText` in `src/lib/live-line.ts`). Tests: `test/live-line.test.ts`, `test/shell.test.tsx`.

## 2026-12-09: Rule reminders, radius tokens, live card order
- A `rules:` marker followed by its rule-violation reminder row merges into one row labelled `rules: <names>`; developer rows get a chevron and align with thinking rows (`transcript-model.ts`, `DeveloperRow.tsx`). Test: `test/transcript-model.test.ts`.
- Flat stylesheets use the shared `--radius` tokens; `--radius` is 8px (was 6px).
- Firefox: the pull lip press no longer ends on the `pointerleave` fired when the sheet mounts over the lip (captured pointers are ignored in `use-sheet-drag.ts`). Test: `test/control-center-drag.test.tsx`.
- Live session cards: title and recap first, then model and HOST/TUI/OMEM badges; facts in mono; busy dot removed.

## 2026-12-09: Local images in agent replies
- Markdown images and lone `<img>` tags with a host-absolute path load through the daemon and open in a zoom viewer; http(s) and `data:image` URLs render directly; anything else stays text (`Markdown.tsx`, `src/lib/local-file.ts`, `LocalFileContext`, `LocalImageCache`).
- `GET /api/file?path=` (`src/server/file.ts`, behind the bearer gate): png, jpg, gif, webp, svg up to 20 MB, extension checked against magic bytes, symlinks resolved, confined to tmp dirs and live session cwds, otherwise 403.
- Tests: `test/file-route.test.ts`, `test/markdown-local-image.test.tsx`.

## 2026-12-10: Markdown renderer compared with @pierre/words (not adopted)
- Bun, 970 assistant replies (827 KiB) from local sessions. Full render: `pi-utils` marked 14.9 ms, webgui `renderMarkdown` 19.1 ms, Words 0.3.0 2.1 ms. Streaming in 256-char chunks: ours 46.8 ms, Words 7.4 ms.
- Words is 6-9x faster, but ours costs about 0.02 ms per reply, far below one frame. Words adds about 86 KB gzipped, uses its own markup, and duplicates the parser the TUI shares. iOS Safari and DOM cost were not measured.
