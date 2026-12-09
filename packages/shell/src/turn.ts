import type { Frame, HostSocket } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client-socket";
import { assistantText, type Chrome, hasToolCalls, userText } from "./output";
import type { ProgramStatus } from "./program-status";
import { requestChunked } from "./rpc-chunked";

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_INTERRUPTED = 130;

/** Dialog methods that expect an `extension_ui_response`; the rest are fire-and-forget. */
const DIALOG_METHODS: Record<string, true> = { select: true, confirm: true, input: true, editor: true };
const PROMPT_ID = "shell-prompt";
const LAST_ID = "shell-last";
const BOOKMARK_ID = "shell-bookmark";
const REPLAY_ID = "shell-replay";
const REPLAY_NEGOTIATE_ID = "shell-replay-protocol";
const STATE_ID = "shell-state";
const COMPACT_STATE_ID = "shell-compact-state";
const COMPACT_DONE_ID = "shell-compact-done";
const PEER_REPLAY_ID = "shell-peer-replay";
/** `customType` of an incoming hostlink message (coding-agent `HOSTLINK_INCOMING_CUSTOM_TYPE`). */
const HOSTLINK_INCOMING = "hostlink:incoming";

export interface TurnDeps {
	answerUiRequest(req: Record<string, unknown>): Promise<Record<string, unknown>>;
	chrome: Chrome;
	/** Writes final assistant text to stdout now, rendered when stdout is a terminal; resolves once written. */
	writeStdout(text: string): Promise<void>;
	/** Writes builtin command output to stdout unrendered: `shell.render` is a markdown renderer and reflows its columns. */
	writeCommandOutput(text: string): Promise<void>;
	/** Fires on Ctrl-C: the client detaches and exits 130; the agent keeps running, so the pane is free to steer it. */
	interrupt: AbortSignal;
	/** Fires on a second Ctrl-C: stop waiting for the bookmark reply and exit at once. */
	forceExit: AbortSignal;
	/** Stores the session entry id through which this pane has shown output, so the next `?` replays what it missed; null clears it. */
	saveBookmark(leafId: string | null): void;
	/** OSC 7501 root record; reported only once the agent runs, so host-only slash commands leave none. */
	reportStatus(status: ProgramStatus): void;
}

/** Prompt fields sent to an idle host. Plain prompts carry the pane cwd as hidden context. */
export interface PromptRequest {
	message: string;
	context?: { paneCwd: string };
}

/** How a prompt joins a turn that is already running. */
export type BusyBehavior = "steer" | "followUp";

/** Slash prompts go verbatim with no context; others attach the pane cwd out of band. */
export function buildPromptRequest(prompt: string, cwd: string): PromptRequest {
	if (prompt.startsWith("/")) return { message: prompt };
	return { message: prompt, context: { paneCwd: cwd } };
}

/**
 * The frame for the session's current state. The host refuses `context` together with
 * `streamingBehavior`, so a prompt into a running turn goes without the pane cwd.
 */
function promptFrame(id: string, request: PromptRequest, busy: BusyBehavior | null): Frame {
	if (busy === null) return { id, type: "prompt", ...request };
	return { id, type: "prompt", message: request.message, streamingBehavior: busy };
}

/** `/last`: prints the session's last assistant text without starting a turn. */
export async function printLastText(
	socket: HostSocket,
	deps: Pick<TurnDeps, "chrome" | "writeStdout">,
): Promise<number> {
	socket.send({ id: LAST_ID, type: "get_last_assistant_text" });
	for (;;) {
		const frame = await socket.next();
		if (frame === null) {
			deps.chrome.line("omp-shell: host closed the connection");
			return EXIT_FAIL;
		}
		if (frame.type !== "response" || frame.id !== LAST_ID) continue;
		if (frame.success === false) {
			deps.chrome.line(`omp-shell: ${String(frame.error ?? "get_last_assistant_text failed")}`);
			return EXIT_FAIL;
		}
		const text = (frame.data as { text?: unknown } | undefined)?.text;
		if (typeof text !== "string" || text.length === 0) {
			deps.chrome.line("no assistant reply yet");
			return EXIT_FAIL;
		}
		await deps.writeStdout(text.endsWith("\n") ? text : `${text}\n`);
		return EXIT_OK;
	}
}

/**
 * Runs one prompt on an authenticated socket and returns the process exit code.
 *
 * The session state is read first: an idle session gets a normal prompt with the pane
 * cwd, a running turn gets it as steering or a follow-up. Every step runs inside the
 * one frame loop, so Ctrl-C and host dialogs are handled while any of them is pending.
 */
export async function runTurn(
	socket: HostSocket,
	request: PromptRequest,
	busyBehavior: BusyBehavior,
	deps: TurnDeps,
): Promise<number> {
	const { chrome, interrupt } = deps;
	const interrupted = Promise.withResolvers<"interrupt">();
	const onAbort = () => interrupted.resolve("interrupt");
	if (interrupt.aborted) onAbort();
	interrupt.addEventListener("abort", onAbort, { once: true });

	socket.send({ id: STATE_ID, type: "get_state" });
	chrome.start();
	// Each attempt has its own id, so late frames for a refused attempt cannot end the retry.
	let attempt = 0;
	let promptId: string | null = null;
	let sentBusy = false;
	let refusal: string | null = null;
	const sendPrompt = (busy: boolean) => {
		attempt++;
		promptId = `${PROMPT_ID}-${attempt}`;
		sentBusy = busy;
		socket.send(promptFrame(promptId, request, busy ? busyBehavior : null));
	};
	let reported = false;
	let finished = false;
	let queued = false;
	// `prompt_result` with sessionSettled:false: background work (e.g. subagents) will wake the agent again.
	let pending: Frame | null = null;
	const compactPrompt = /^\/compact(?:\s|$)/i.test(request.message.trim());
	let sawCommandOutput = false;
	let awaitingManualCompact = false;
	let manualCompactEnd: Frame | null = null;
	// A dialog answered after prompt_result must not turn `done` back into `working`.
	const report = (status: ProgramStatus) => {
		if (finished) return;
		reported = true;
		deps.reportStatus(status);
	};
	// Frames during the detach wait can report `working` after the interrupt; the exit must then report idle.
	const detachReport = (status: ProgramStatus) => {
		if (status.state === "idle" && !reported) return;
		report(status);
	};
	const fail = (message: string) => {
		chrome.stop();
		chrome.line(`omp-shell: ${message}`);
		if (reported) report({ state: "error", msg: message });
		return EXIT_FAIL;
	};
	const finishCompaction = (end: Frame): number => {
		chrome.stop();
		if (end.result !== undefined) {
			report({ state: "done" });
			return EXIT_OK;
		}
		if (end.aborted === true) {
			report({ state: "idle" });
			return EXIT_INTERRUPTED;
		}
		const message =
			typeof end.errorMessage === "string" && end.errorMessage.length > 0 ? end.errorMessage : "compaction failed";
		report({ state: "error", msg: message });
		return EXIT_FAIL;
	};
	const live = new LiveView(socket, deps, report);
	try {
		for (;;) {
			const frame = await Promise.race([socket.next(), interrupted.promise]);
			if (frame === "interrupt") return await detach(socket, deps, detachReport, live);
			if (frame === null) return fail("host closed the connection");
			switch (frame.type) {
				case "response": {
					if (frame.id === STATE_ID) {
						if (frame.success === false) return fail(String(frame.error ?? "could not read the session state"));
						const streaming = (frame.data as { isStreaming?: unknown } | undefined)?.isStreaming === true;
						if (promptId === null) sendPrompt(streaming);
						// A turn started between the state read and the prompt (subagent results,
						// goal continuations, queued follow-ups): retry once into that turn.
						else if (streaming && !sentBusy) sendPrompt(true);
						else return fail(refusal ?? "prompt refused");
						break;
					}
					if (frame.id === COMPACT_STATE_ID) {
						if (awaitingManualCompact || manualCompactEnd !== null) break;
						const compacting =
							frame.success === true &&
							(frame.data as { isCompacting?: unknown } | undefined)?.isCompacting === true;
						if (compacting) {
							awaitingManualCompact = true;
							chrome.startCompacting();
							report({ state: "working" });
							break;
						}
						chrome.stop();
						return EXIT_OK;
					}
					if (frame.id === COMPACT_DONE_ID) {
						if (manualCompactEnd !== null) return finishCompaction(manualCompactEnd);
						break;
					}
					if (frame.id !== promptId) break;
					if (frame.success === false) {
						refusal = String(frame.error ?? "prompt refused");
						if (sentBusy) return fail(refusal);
						socket.send({ id: STATE_ID, type: "get_state" });
						break;
					}
					const data = frame.data as Record<string, unknown> | undefined;
					if (data?.agentInvoked === false) {
						// `/compact` runs in the background over RPC and answers before `manual_compaction_start`.
						// Stay attached while it runs; invalid args emit `command_output` before this response and exit.
						if (awaitingManualCompact || manualCompactEnd !== null) break;
						if (compactPrompt && !sawCommandOutput) {
							socket.send({ id: COMPACT_STATE_ID, type: "get_state", light: true });
							break;
						}
						chrome.stop();
						return EXIT_OK;
					}
					break;
				}
				case "command_output":
					if (typeof frame.text === "string") {
						sawCommandOutput = true;
						// Hosts older than the RPC-side strip send theme colour escapes; none may reach a pipe or drive the terminal.
						const clean = Bun.stripANSI(frame.text).replace(/[\x00-\x08\x0b-\x1f\x7f\x9b]/g, "");
						chrome.stop();
						await deps.writeCommandOutput(clean.endsWith("\n") ? clean : `${clean}\n`);
						if (manualCompactEnd !== null) return finishCompaction(manualCompactEnd);
						chrome.start();
					}
					break;
				case "auto_compaction_start":
					chrome.startCompacting();
					break;
				case "auto_compaction_end":
					chrome.stopCompacting();
					break;
				case "manual_compaction_start":
					chrome.startCompacting();
					if (compactPrompt && !awaitingManualCompact) {
						awaitingManualCompact = true;
						report({ state: "working" });
					}
					break;
				case "manual_compaction_end":
					chrome.stopCompacting();
					if (awaitingManualCompact) {
						awaitingManualCompact = false;
						manualCompactEnd = frame;
						// The host emits the result `command_output` right after this event, except on an abort.
						// Probe the queue so we print that line if it arrives, and exit if none is coming.
						socket.send({ id: COMPACT_DONE_ID, type: "get_state", light: true });
					}
					break;
				case "queue_update": {
					const kind = queueKind(frame, request.message);
					if (!queued && kind !== null) {
						queued = true;
						chrome.line(kind);
						report({ state: "working" });
					}
					break;
				}
				case "prompt_result":
					if (frame.id !== promptId) break;
					if (frame.sessionSettled === false) {
						pending = frame;
						break;
					}
					return await finish(frame);
				case "session_settled":
					if (pending !== null) return await finish(pending);
					break;
				default:
					await live.handle(frame);
					break;
			}
		}
	} finally {
		finished = true;
		interrupt.removeEventListener("abort", onAbort);
	}

	/** Prints a reply no `agent_end` carried, and maps the prompt's outcome to an exit code. */
	async function finish(result: Frame): Promise<number> {
		chrome.stop();
		const lastText = live.lastText;
		if (lastText !== null) await deps.writeStdout(lastText.endsWith("\n") ? lastText : `${lastText}\n`);
		// Bookmark the leaf this turn ended on: peer messages that arrive later start new turns
		// this run never streamed, so the next `?` must replay them and their replies.
		if (result.agentInvoked !== false) {
			deps.saveBookmark(await readLeafId(socket, deps.forceExit, frame => live.handle(frame)));
		}
		if (result.status === "completed") {
			report({ state: "done" });
			return EXIT_OK;
		}
		if (result.status === "aborted") {
			report({ state: "idle" });
			return EXIT_INTERRUPTED;
		}
		const error = result.error as Record<string, unknown> | undefined;
		const message = String(error?.message ?? "turn failed");
		report({ state: "error", msg: message });
		// A failed slash command already printed its own text as command_output.
		if (!(result.agentInvoked === false && sawCommandOutput)) chrome.line(`omp-shell: ${message}`);
		return EXIT_FAIL;
	}
}

/**
 * Renders the events every live turn shares: tools, dialogs, replies, compaction.
 * Owns the reply printed at `agent_end`, so a prompt's own finish can flush what no `agent_end` carried.
 */
class LiveView {
	lastText: string | null = null;
	readonly #socket: HostSocket;
	readonly #deps: TurnDeps;
	readonly #report: (status: ProgramStatus) => void;
	/** Text-only replies already seen this run, so `agent_end` does not print one twice. */
	readonly #streamedReplies: string[] = [];

	constructor(socket: HostSocket, deps: TurnDeps, report: (status: ProgramStatus) => void) {
		this.#socket = socket;
		this.#deps = deps;
		this.#report = report;
	}

	/** Writes the held reply; the spinner shares the terminal, so stop it for the write and resume after. */
	async #flushText(): Promise<void> {
		if (this.lastText === null) return;
		const text = this.lastText;
		this.lastText = null;
		const { chrome } = this.#deps;
		chrome.stop();
		await this.#deps.writeStdout(text.endsWith("\n") ? text : `${text}\n`);
		chrome.start();
	}

	async handle(frame: Frame): Promise<void> {
		const { chrome } = this.#deps;
		switch (frame.type) {
			case "auto_compaction_start":
				chrome.startCompacting();
				break;
			case "auto_compaction_end":
				chrome.stopCompacting();
				break;
			case "agent_start":
				this.#report({ state: "working" });
				break;
			case "message_end": {
				const peer = hostlinkText(frame.message);
				if (peer !== null) chrome.peerMessage(peer);
				const text = assistantText(frame.message);
				if (text !== null) {
					if (hasToolCalls(frame.message)) {
						chrome.interimText(text);
						break;
					}
					this.#streamedReplies.push(text);
					// A second text-only reply in the same run would overwrite the first, so print it first.
					if (this.lastText !== null) await this.#flushText();
					this.lastText = text;
				}
				break;
			}
			case "agent_end":
				// Each run's reply prints when the run ends: background work can wake the agent
				// for more runs before the session settles, and every reply answers something.
				if (Array.isArray(frame.messages)) {
					const replies = frame.messages
						.filter(message => !hasToolCalls(message))
						.map(message => assistantText(message))
						.filter((text): text is string => text !== null);
					let consumed = 0;
					while (consumed < replies.length && replies[consumed] === this.#streamedReplies[consumed]) consumed++;
					for (const text of replies.slice(consumed)) {
						if (this.lastText !== null) await this.#flushText();
						this.lastText = text;
					}
				}
				this.#streamedReplies.length = 0;
				await this.#flushText();
				break;
			case "tool_execution_start":
				chrome.tool(String(frame.toolName ?? "tool"), frame.args, callId(frame.toolCallId));
				break;
			case "tool_execution_end":
				chrome.toolResult(
					frame.result,
					frame.isError === true,
					String(frame.toolName ?? ""),
					callId(frame.toolCallId),
				);
				break;
			case "extension_ui_request":
				handleUiRequest(this.#socket, frame, this.#deps, this.#report);
				break;
		}
	}
}

/**
 * Ctrl-C: bookmark the leaf so the next `?` replays what this pane missed; the agent keeps running.
 * Frames that arrive before the leaf answer render as usual, so everything up to the bookmark is on screen.
 */
async function detach(
	socket: HostSocket,
	deps: TurnDeps,
	report: ((status: ProgramStatus) => void) | null,
	live: LiveView | null,
): Promise<number> {
	const waiting = () => {
		deps.chrome.stop();
		deps.chrome.status("waiting to close (Ctrl-C again to exit now)");
	};
	waiting();
	const leafId = await readLeafId(socket, deps.forceExit, async frame => {
		// A detaching pane answers no dialogs; the TUI or the next `?` can.
		if (live !== null && frame.type !== "extension_ui_request") await live.handle(frame);
		waiting();
	});
	deps.chrome.stop();
	const lastText = live?.lastText ?? null;
	if (lastText !== null) await deps.writeStdout(lastText.endsWith("\n") ? lastText : `${lastText}\n`);
	if (leafId !== null) deps.saveBookmark(leafId);
	deps.chrome.line("detached; the agent keeps running");
	report?.({ state: "idle" });
	return EXIT_INTERRUPTED;
}

/** Tool calls a bare attach shows from a running turn before streaming the rest. */
const WATCH_TOOL_CALLS = 3;
/** Entries fetched to find them: tool calls interleave with results and assistant text. */
const WATCH_ENTRY_LIMIT = 50;
const WATCH_STATE_ID = "shell-watch-state";
const WATCH_ENTRIES_ID = "shell-watch-entries";

/**
 * Bare `? /a`: an idle session returns at once; a running turn shows its last tool
 * calls with their results, then streams until `agent_end` without sending a prompt.
 */
export async function watchRunningTurn(socket: HostSocket, deps: TurnDeps): Promise<number> {
	const { chrome, interrupt } = deps;
	const interrupted = Promise.withResolvers<"interrupt">();
	const onAbort = () => interrupted.resolve("interrupt");
	if (interrupt.aborted) onAbort();
	interrupt.addEventListener("abort", onAbort, { once: true });
	let finished = false;
	const report = (status: ProgramStatus) => {
		if (!finished) deps.reportStatus(status);
	};
	const closed = () => {
		chrome.stop();
		chrome.line("omp-shell: host closed the connection");
		return EXIT_FAIL;
	};
	try {
		// `response` holds live frames back, so events from before the history print stream after it.
		socket.send({ id: WATCH_STATE_ID, type: "get_state" });
		const state = await Promise.race([socket.response(WATCH_STATE_ID), interrupted.promise]);
		if (state === "interrupt") return EXIT_INTERRUPTED;
		if (state === null) return closed();
		if (state.success === false) {
			chrome.line(`omp-shell: ${String(state.error ?? "could not read the session state")}`);
			return EXIT_FAIL;
		}
		if ((state.data as { isStreaming?: unknown } | undefined)?.isStreaming !== true) return EXIT_OK;

		socket.send({ id: WATCH_ENTRIES_ID, type: "get_entries", limit: WATCH_ENTRY_LIMIT });
		const entries = await Promise.race([socket.response(WATCH_ENTRIES_ID), interrupted.promise]);
		if (entries === "interrupt") return await detach(socket, deps, null, null);
		if (entries === null) return closed();
		let opener: { text: string; id?: string } | null = null;
		if (entries.success !== false) {
			const list = (entries.data as { entries?: unknown } | undefined)?.entries;
			// Older hosts ignore `limit` and send the whole session.
			if (Array.isArray(list)) {
				const recent = list.slice(-WATCH_ENTRY_LIMIT);
				opener = lastUserMessage(recent);
				if (opener !== null) chrome.userMessage(opener.text, opener.id);
				printRecentToolCalls(recent, deps);
			}
		}

		// A wire `message_start` may hold the opener the entry fetch already printed, or a
		// later user message from another client; each message prints once either way.
		const replayedUsers = opener === null ? [] : [opener.text];
		const live = new LiveView(socket, deps, report);
		report({ state: "working" });
		chrome.start();
		for (;;) {
			const frame = await Promise.race([socket.next(), interrupted.promise]);
			if (frame === "interrupt") return await detach(socket, deps, report, live);
			if (frame === null) {
				closed();
				report({ state: "error", msg: "host closed the connection" });
				return EXIT_FAIL;
			}
			if (frame.type === "message_start" && frameMessage(frame)?.role === "user") {
				printLiveUser(frame.message, replayedUsers, deps);
			} else {
				replayedUsers.length = 0;
				if (frame.type === "manual_compaction_start") chrome.startCompacting();
				else if (frame.type === "manual_compaction_end") chrome.stopCompacting();
				else await live.handle(frame);
			}
			if (frame.type === "agent_end") {
				chrome.stop();
				deps.saveBookmark(null);
				report({ state: "done" });
				return EXIT_OK;
			}
		}
	} finally {
		finished = true;
		interrupt.removeEventListener("abort", onAbort);
	}
}

/** The last non-synthetic user message in `entries` with its entry id, as the turn that began elsewhere. */
function lastUserMessage(entries: readonly unknown[]): { text: string; id?: string } | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i];
		const message = entryMessage(entry);
		if (message?.role !== "user") continue;
		if (message.synthetic === true) return null;
		const text = userText(message);
		if (text === null) return null;
		const id = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).id : undefined;
		return { text, id: typeof id === "string" && id.length > 0 ? id : undefined };
	}
	return null;
}

/** Prints a user message the live stream exposes, unless the entry fetch before it already did. */
function printLiveUser(message: unknown, replayed: string[], deps: Pick<TurnDeps, "chrome">): void {
	const text = userText(message);
	if (text === null) return;
	if (typeof message === "object" && message !== null && (message as Record<string, unknown>).synthetic === true)
		return;
	const at = replayed.indexOf(text);
	if (at >= 0) replayed.splice(at, 1);
	else deps.chrome.userMessage(text);
}

/** The `message` of a frame or entry-shaped value; null when absent. */
function frameMessage(frame: unknown): Record<string, unknown> | null {
	if (typeof frame !== "object" || frame === null) return null;
	const message = (frame as Record<string, unknown>).message;
	return typeof message === "object" && message !== null ? (message as Record<string, unknown>) : null;
}

/** Last tool calls in `entries` with their results, in session order; results match by `toolCallId`. */
function printRecentToolCalls(entries: readonly unknown[], deps: Pick<TurnDeps, "chrome">): void {
	const calls: { id: unknown; name: string; args: unknown }[] = [];
	const results = new Map<unknown, Record<string, unknown>>();
	for (const entry of entries) {
		const message = entryMessage(entry);
		if (message === null) continue;
		if (message.role === "toolResult") {
			results.set(message.toolCallId, message);
		} else if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (typeof block !== "object" || block === null) continue;
				const b = block as Record<string, unknown>;
				if (b.type === "toolCall") calls.push({ id: b.id, name: String(b.name ?? "tool"), args: b.arguments });
			}
		}
	}
	for (const call of calls.slice(-WATCH_TOOL_CALLS)) {
		deps.chrome.tool(call.name, call.args, callId(call.id));
		const result = call.id === undefined ? undefined : results.get(call.id);
		if (result) {
			deps.chrome.toolResult(result, result.isError === true, String(result.toolName ?? ""), callId(call.id));
		}
	}
}

function entryMessage(entry: unknown): Record<string, unknown> | null {
	if (typeof entry !== "object" || entry === null) return null;
	const e = entry as Record<string, unknown>;
	if (e.type !== "message" || typeof e.message !== "object" || e.message === null) return null;
	return e.message as Record<string, unknown>;
}

/**
 * `get_state` leaf id; null on a second Ctrl-C, a closed socket, a failure, or a host without `leafId`.
 * Every other frame goes to `onFrame` while the answer is pending.
 */
export async function readLeafId(
	socket: HostSocket,
	forceExit: AbortSignal,
	onFrame: (frame: Frame) => Promise<void>,
): Promise<string | null> {
	if (forceExit.aborted) return null;
	const forced = Promise.withResolvers<"force">();
	const onForce = () => forced.resolve("force");
	forceExit.addEventListener("abort", onForce, { once: true });
	try {
		socket.send({ id: BOOKMARK_ID, type: "get_state" });
		for (;;) {
			const frame = await Promise.race([socket.next(), forced.promise]);
			if (frame === "force" || frame === null) return null;
			if (frame.type !== "response" || frame.id !== BOOKMARK_ID) {
				await onFrame(frame);
				continue;
			}
			if (frame.success === false) return null;
			const leafId = (frame.data as { leafId?: unknown } | undefined)?.leafId;
			return typeof leafId === "string" && leafId.length > 0 ? leafId : null;
		}
	} finally {
		forceExit.removeEventListener("abort", onForce);
	}
}

export type ReplayOutcome = "replayed" | "unknown_since" | "too_large" | "failed";

export interface ReplayResult {
	outcome: ReplayOutcome;
	/** Id of the last entry fetched, null when none came. */
	lastId: string | null;
	/** Texts of the user messages the replay printed. */
	users: string[];
}

/**
 * Prints the session entries after `since` the way a live turn would have:
 * reply text on stdout, text before tool calls and tools as chrome lines. User
 * and non-message entries are skipped; the pane typed the prompts itself.
 * The slice can exceed one v1 frame, so it uses the same v2 chunked transfer as
 * `/export`; only a closed socket is worth retrying with the same bookmark.
 * `socket` must be a dedicated connection that ends after this call, because the
 * replay negotiates v2 and drops frames read before the reply.
 */
export async function replayMissed(
	socket: HostSocket,
	since: string,
	deps: Pick<TurnDeps, "chrome" | "writeStdout">,
): Promise<ReplayResult> {
	const reply = await requestChunked(socket, REPLAY_NEGOTIATE_ID, { id: REPLAY_ID, type: "get_entries", since });
	if (reply.kind !== "response") return { outcome: "failed", lastId: null, users: [] };
	const frame = reply.response;
	if (frame.success === false) {
		if (frame.code === "unknown_since") return { outcome: "unknown_since", lastId: null, users: [] };
		if (String(frame.error ?? "").includes("transport limit"))
			return { outcome: "too_large", lastId: null, users: [] };
		return { outcome: "failed", lastId: null, users: [] };
	}
	const entries = (frame.data as { entries?: unknown } | undefined)?.entries;
	if (!Array.isArray(entries) || entries.length === 0) return { outcome: "replayed", lastId: null, users: [] };
	await printTranscriptEntries(entries, deps);
	const users: string[] = [];
	for (const entry of entries) {
		const message = entryMessage(entry);
		if (message?.role !== "user" || message.synthetic === true) continue;
		const text = userText(message);
		if (text !== null) users.push(text);
	}
	const last = entries[entries.length - 1] as { id?: unknown } | null;
	return { outcome: "replayed", lastId: typeof last?.id === "string" ? last.id : null, users };
}

/** Recent entries scanned for the last user prompt; older hostlink traffic is not replayed. */
const PEER_REPLAY_LIMIT = 200;

/**
 * Prints the hostlink traffic after the last user prompt: peer messages and this session's
 * `peer_send` calls, so an attach shows the same slice the transcript would.
 */
export async function replayPeerMessages(socket: HostSocket, deps: Pick<TurnDeps, "chrome">): Promise<ReplayOutcome> {
	socket.send({ id: PEER_REPLAY_ID, type: "get_entries", limit: PEER_REPLAY_LIMIT });
	const frame = await socket.response(PEER_REPLAY_ID);
	if (frame === null || frame.success === false) return "failed";
	const entries = (frame.data as { entries?: unknown } | undefined)?.entries;
	if (!Array.isArray(entries)) return "replayed";
	let start = 0;
	for (let i = entries.length - 1; i >= 0; i--) {
		if (entryMessage(entries[i])?.role === "user") {
			start = i + 1;
			break;
		}
	}
	for (const entry of entries.slice(start)) {
		const peer = hostlinkText(entry);
		if (peer !== null) {
			deps.chrome.peerMessage(peer);
			continue;
		}
		const message = entryMessage(entry);
		if (message?.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			const b = block as Record<string, unknown>;
			if (b.type === "toolCall" && b.name === "peer_send") deps.chrome.tool("peer_send", b.arguments);
		}
	}
	return "replayed";
}

/** Text of a hostlink peer message, as a live `custom` message or a `custom_message` entry; null otherwise. */
function hostlinkText(value: unknown): string | null {
	if (typeof value !== "object" || value === null) return null;
	const v = value as Record<string, unknown>;
	if (v.customType !== HOSTLINK_INCOMING) return null;
	if (v.role !== "custom" && v.type !== "custom_message") return null;
	if (typeof v.content === "string") return v.content;
	if (!Array.isArray(v.content)) return null;
	const texts: string[] = [];
	for (const block of v.content) {
		if (typeof block !== "object" || block === null) continue;
		const b = block as Record<string, unknown>;
		if (b.type === "text" && typeof b.text === "string") texts.push(b.text);
	}
	return texts.length > 0 ? texts.join("\n") : null;
}

/** Prints session entries the way a turn shows them: replies on stdout, text before tool calls and tools as chrome lines. */
export async function printTranscriptEntries(
	entries: readonly unknown[],
	deps: Pick<TurnDeps, "chrome" | "writeStdout">,
): Promise<void> {
	for (const entry of entries) await replayEntry(entry, deps);
}

async function replayEntry(entry: unknown, deps: Pick<TurnDeps, "chrome" | "writeStdout">): Promise<void> {
	const peer = hostlinkText(entry);
	if (peer !== null) {
		deps.chrome.peerMessage(peer);
		return;
	}
	const message = entryMessage(entry);
	if (message === null) return;
	if (message.role === "user") {
		if (message.synthetic === true) return;
		const text = userText(message);
		if (text !== null) deps.chrome.userMessage(text, entryId(entry));
	} else if (message.role === "assistant") {
		const text = assistantText(message);
		if (text !== null) {
			if (hasToolCalls(message)) deps.chrome.interimText(text);
			else await deps.writeStdout(text.endsWith("\n") ? text : `${text}\n`);
		}
		if (!Array.isArray(message.content)) return;
		for (const block of message.content) {
			if (typeof block !== "object" || block === null) continue;
			const b = block as Record<string, unknown>;
			if (b.type === "toolCall") deps.chrome.tool(String(b.name ?? "tool"), b.arguments, callId(b.id));
		}
	} else if (message.role === "toolResult") {
		// The message carries `content`/`details` like a live `tool_execution_end` result.
		deps.chrome.toolResult(
			message,
			message.isError === true,
			String(message.toolName ?? ""),
			callId(message.toolCallId),
		);
	}
}

/** Session entry id, used to print one replayed user message once. */
function entryId(entry: unknown): string | undefined {
	const id = typeof entry === "object" && entry !== null ? (entry as Record<string, unknown>).id : undefined;
	return typeof id === "string" && id.length > 0 ? id : undefined;
}

export function callId(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Dialogs are answered off the frame loop so a host `cancel` can still arrive meanwhile. */
function handleUiRequest(
	socket: HostSocket,
	frame: Frame,
	deps: TurnDeps,
	report: (status: ProgramStatus) => void,
): void {
	const method = frame.method;
	if (method === "notify" && typeof frame.message === "string") {
		deps.chrome.line(frame.message);
		return;
	}
	if (method === "cancel") {
		void deps.answerUiRequest(frame);
		return;
	}
	if (typeof method !== "string" || DIALOG_METHODS[method] !== true) return;
	deps.chrome.stop();
	const msg = typeof frame.title === "string" ? frame.title : undefined;
	report({ state: "blocked", kind: method === "confirm" ? "permission" : "question", msg });
	void deps.answerUiRequest(frame).then(
		response => {
			socket.send(response);
			report({ state: "working" });
			deps.chrome.start();
		},
		() => {
			socket.send({ type: "extension_ui_response", id: frame.id, cancelled: true });
			report({ state: "working" });
		},
	);
}

/** Which host queue holds the message: steering is consumed mid-turn, follow-ups after the turn. */
function queueKind(frame: Frame, message: string): "steering" | "queued" | null {
	if (Array.isArray(frame.steering) && frame.steering.includes(message)) return "steering";
	if (Array.isArray(frame.followUp) && frame.followUp.includes(message)) return "queued";
	return null;
}
