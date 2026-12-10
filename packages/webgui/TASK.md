# Tasks
Finished work lives in HISTORY.md

## Current List

## Open

### arch
- session host system design
    - protocol revisions (HTTP vs QUIC?)
    - attach to networked computers with shell 
    - host should talk like omp2 controller: keep detached host, publish snapshot + patch stream, version handshake, owner-only socket / mTLS. shell, webgui, tui become thin views. fixes stale transcript cache class of bugs (omp2 ADR 0005, `git show upstream/omp2:docs/adr/0005-controller-actor-separation.md`)
- change default shell, add REPLs?
- omem mode more stuff (map, fork)

### ux

#### call mode
- first version done 2026-12-09 (HISTORY.md "Call mode"). Open:
  - replace tstt with Otis as the speech server: proposal and checks for the Otis agent in `~/Code/voice-ml/otis/docs/streaming-server-proposal.md`; the webgui needs no change
  - Wren drops the last segments of some replies (server side, `stale_batch_close`): `~/Code/voice-ml/wren/docs/issue-truncated-speech.md`. Rule out the webgui barge-in `/stop` and active claims first
  - barge-in uses Wren's global stop, not this session's channel

#### this is all "new UX"
- https://webdev.teknium.io/ idk but make it nice
- new desktop transcrkpt design, intelligent columns, text and tools
- actual UX designed for agentic harness, all new synthesis of existing harnesses and human-ai-computer interfaces. 
- advanced gui ideas (web3d, clear design)
    - immediate mode raylib gui
    - rune? https://github.com/anomalyco/rune
    - 3d gui?
    - html components as responses rather than markdown
- shader in bg tab still mode

#### Shell Mode (mostly done)
- shell mode: refine per-tool kaomoji (`TOOL_KAOMOJI` in `packages/shell/src/spinner.ts`, preview with `bun scripts/preview_kaomoji.ts`); grep uses the pacing face, maybe move it to `wait` and give grep a search face


### fork
- lotus design

## Deferred
- transcript cache: entries rewritten in place on load, fork, and rewrite paths (`session-manager.ts:3652`, `:3708`, migrations) can leave a stale cached copy until the next branch change; the cache handles only the general append case
- css skin: dark (graphite), fonts and desktop layout done 2026-10-02; light theme still the old brand palette
- achieve parity with TUI (depends on the feature, maybe prio /tree and /fork?)
- Pele math labels (`math` resolver with KaTeX): `$$` labels show raw TeX; none of 2385 sessions with mermaid fences had math in a fence. Plan and risks (sync measure, iOS `foreignObject`) in the 2026-10-24 session
- bug: input sent to a tmux TUI omp with `send-keys` (from the omem session) was missing from both TUI and GUI, though stored and acted on. Seen once at f8fb1051ab (2026-11-06, session 01a1ae29); the log has `serveRpc run loop failed: RPC output closed` around it. Not reproduced at 6503945362 in 3 variants (idle with bash job, 430-char text, subagents running). Part 2 RPC control avoids this path.
