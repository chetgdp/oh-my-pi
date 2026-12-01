#!/usr/bin/env bun
/**
 * `omp-shell` — the `?` client. One process, one host connection, one turn.
 * input (argv, piped stdin) -> parse -> resolve attachment -> turn -> exit code.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@oh-my-pi/pi-utils";
import { loadHostlinkConfig } from "@oh-my-pi/pi-coding-agent/hostlink/config";
import {
	type ApprovalMode,
	type ChainStep,
	type ExportRequest,
	mergeStdin,
	parseArgv,
	parseExportArgs,
	readPipedStdin,
} from "./commands";
import { transcriptMarkdown } from "./export";
import { type Frame, HostSocket } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client-socket";
import { RpcFrameDecoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";
import type { RpcPlanState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-fork-types";
import helpText from "./help.md" with { type: "text" };
import { Chrome } from "./output";
import { encodePaneKey } from "./pane-key";
import {
	clearPaneState,
	paneClientId,
	paneStateDir,
	readPaneState,
	setPaneBookmark,
	setPanePeerSince,
	setPaneSubagent,
	writePaneState,
} from "./pane-state";
import { readRpcHost } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-registry";
import type { RpcSessionState } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { SessionStats } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { resolveLiveSession, stopRpcSession } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-list";
import { hostKind, hostRow, listLiveHosts, type RpcHostEntry, readLiveHost } from "./registry";
import { listPastSessions, resolvePastSession, sessionRow } from "./sessions";
import { runSetup } from "./setup";
import * as ttyUi from "./tty-ui";
import {
	globalConfig,
	globalConfigPath,
	parseToolLines,
	readGlobalConfig,
	toolLinesOf,
	writeShellSetting,
} from "./config";
import { type ProgramStatus, ttyStatusReporter } from "./program-status";
import { emitOutput, loadRenderCommand, runRenderCommand } from "./render";
import { printSubagentTranscript, subagentRow, type SubagentRow, streamSubagentEvents } from "./subagents";
import { parseToolList, renderToolTable } from "./tools";
import {
	buildPromptRequest,
	EXIT_FAIL,
	EXIT_OK,
	printLastText,
	replayMissed,
	replayPeerMessages,
	runTurn,
	watchRunningTurn,
	type TurnDeps,
} from "./turn";

const EXIT_USAGE = 2;
/** Matches `omp host stop`: how long a stopped session may stay published before `/stop` reports it. */
const STOP_TIMEOUT_MS = 15_000;
const USAGE =
	"usage: ? [/f] <prompt> | ? /attach (/a) [--id <session>] [prompt|/l] | ? /resume (/r) [--all|--id <session>] [prompt|/l] | ? /new (/n) [--omem] [--config <name|file>] [prompt|/l] | ? /last (/l) | ? [/l|/m <model>|--ask|--ask-cached|--write|--yolo]... [/f] <prompt> | ? /u | ? /m [model] | ? /clear (/c) | ? /tools | ? /output [default|N|all] | ? /status (/st) | ? /plan [prompt] | ? /diff [instruction] | ? /export [N|--html [path]] | ? /perms | ? /stop [--id <session>] | ? /sub | ? /main | ? --ask|--ask-cached|--write|--yolo [prompt] | ? /help (/h)   (omp-shell --setup to install ?)";

export interface MainDeps {
	argv: string[];
	stdin: string | null;
	cwd: string;
	paneKey: string | null;
	paneDir: string;
	/** Registry dir override (tests); undefined uses the default. */
	registryDir?: string;
	pickHost(rows: ttyUi.HostRow[]): Promise<ttyUi.HostRow | null>;
	/** `/sub`: picker over the running subagents of the attached session. */
	pickSubagent(rows: SubagentRow[]): Promise<SubagentRow | null>;
	/** null = cancelled, "no-tty" = no terminal to ask on. */
	pickApprovalMode(current: ApprovalMode): Promise<ApprovalMode | null | "no-tty">;
	answerUiRequest(req: Record<string, unknown>): Promise<Record<string, unknown>>;
	printNotice(text: string): void;
	/** `omp host start`; with `resume`, the host for that session file (reused when live); `omem` adds `--omem`; `config` adds `--config <file>`. */
	startHost(cwd: string, resume?: string, omem?: boolean, config?: string): Promise<{ instanceId: string }>;
	/** Sessions root override (tests); undefined uses the default. */
	sessionsRoot?: string;
	/** Global config dir override (tests); undefined uses the omp agent dir. */
	agentDir?: string;
	/** `/status` and `/tools` colors; undefined = auto (the output stream is a tty and NO_COLOR is unset). */
	color?: boolean;
	writeStdout(text: string): Promise<void>;
	/** Builtin command output: preformatted text that goes to stdout without `shell.render`. */
	writeCommandOutput(text: string): Promise<void>;
	chrome: Chrome;
	interrupt: AbortSignal;
	/** Second Ctrl-C: skip the detach bookmark and exit. */
	forceExit: AbortSignal;
	reportStatus(status: ProgramStatus): void;
}

export async function run(deps: MainDeps): Promise<number> {
	const command = parseArgv(deps.argv, deps.stdin);
	const paneKey = deps.paneKey;
	if (
		command.usage ||
		(command.kind === "prompt" &&
			command.prompt === null &&
			command.mode === undefined &&
			command.steps === undefined)
	) {
		deps.printNotice(USAGE);
		return EXIT_USAGE;
	}
	if (command.kind === "help") {
		await deps.writeCommandOutput(helpText);
		return EXIT_OK;
	}
	if (command.kind === "output") return await runOutput(command.prompt, deps);
	if (command.kind === "status") return await runStatus(deps);
	if (command.kind === "stop") {
		if (command.sessionId === "") {
			deps.printNotice(USAGE);
			return EXIT_USAGE;
		}
		return await runStop(deps, paneKey, command.sessionId);
	}
	let exportRequest: ExportRequest | null = null;
	if (command.kind === "export") {
		exportRequest = parseExportArgs(command.prompt);
		if (exportRequest === null) {
			const words = command.prompt?.split(/\s+/) ?? [];
			if (words.includes("--html") && words.some(word => /^\d+$/.test(word))) {
				deps.printNotice(
					"omp-shell: --html always exports the whole session; a turn count works only for plain text (? /export N)",
				);
				return EXIT_FAIL;
			}
			deps.printNotice("usage: ? /export [N] | ? /export --html [path]   (N: a positive number of turns)");
			return EXIT_FAIL;
		}
		if (exportRequest.html && exportRequest.path !== undefined) {
			// The host resolves a relative path against its own cwd; the user means the pane's.
			const absolute = path.resolve(deps.cwd, exportRequest.path);
			if (/\s/.test(absolute)) {
				deps.printNotice(`omp-shell: the host's /export cannot take a path with spaces: ${absolute}`);
				return EXIT_FAIL;
			}
			exportRequest = { html: true, path: absolute };
		}
	}
	if (command.kind === "diff") {
		const prompt = await diffPrompt(command.prompt, deps);
		if (prompt === null) return EXIT_FAIL;
		command.prompt = prompt;
	}
	if (command.sessionId === "") {
		deps.printNotice(USAGE);
		return EXIT_USAGE;
	}
	if (paneKey === null) {
		deps.printNotice("omp-shell: no tmux pane or tty identifies this shell");
		return EXIT_FAIL;
	}
	if (command.kind === "main") return runMain(deps, paneKey);

	let host: RpcHostEntry | null;
	if (command.kind === "new" && command.listConfigs) {
		const names = listConfigOverlays(deps.agentDir ?? getAgentDir());
		deps.printNotice(
			names.length > 0
				? names.join("\n")
				: `omp-shell: no overlays in ${overlayDir(deps.agentDir ?? getAgentDir())}`,
		);
		return names.length > 0 ? EXIT_OK : EXIT_FAIL;
	}
	if (command.kind === "new") {
		const config =
			command.config === undefined
				? undefined
				: resolveConfigOverlay(command.config, deps.cwd, deps.agentDir ?? getAgentDir());
		if (config === null) {
			deps.printNotice(
				`omp-shell: no config overlay ${command.config} (a file path, or a name in <agent dir>/overlays)`,
			);
			return EXIT_FAIL;
		}
		host = await startAndAttach(deps, paneKey, deps.cwd, undefined, command.omem, config);
	} else if (command.kind === "resume" && command.sessionId !== undefined) {
		host = await resumeById(deps, paneKey, command.sessionId);
	} else if (command.kind === "resume") {
		const sessions = await listPastSessions(deps.cwd, command.all, deps.sessionsRoot);
		if (sessions.length === 0) {
			deps.printNotice(command.all ? "no past sessions" : "no past sessions here (? /r --all for every project)");
			return EXIT_FAIL;
		}
		const picked = await deps.pickHost(sessions.map(sessionRow));
		const session = picked ? sessions.find(entry => entry.path === picked.instanceId) : undefined;
		if (!session) return EXIT_FAIL;
		host = await startAndAttach(deps, paneKey, session.cwd || deps.cwd, session.path, session.omem === true);
	} else if (command.kind === "attach") {
		host =
			command.sessionId !== undefined
				? await attachById(deps, paneKey, command.sessionId)
				: await pickAndAttach(deps, paneKey);
	} else {
		const state = readPaneState(paneKey, deps.paneDir);
		host = state ? await readLiveHost(state.instanceId, deps.registryDir) : null;
		if (!host && state?.sessionId !== undefined) {
			host = await reattachBySession(deps, paneKey, state.sessionId);
			if (host) deps.printNotice(`re-attached to ${describe(host)}`);
		}
		if (!host) {
			deps.printNotice("no session attached");
			host = await pickAndAttach(deps, paneKey);
			if (host) deps.printNotice(`attached to ${describe(host)}`);
		}
	}
	if (!host) return EXIT_FAIL;

	if (command.kind === "sub") {
		return await withHost(deps, paneKey, host, (socket, connected) => runSub(socket, deps, paneKey, connected));
	}
	// `/a`, `/a --id`: attaching means the main session, whatever the pane was bound to before.
	if (command.kind === "attach") setPaneSubagent(paneKey, host.instanceId, null, deps.paneDir);
	const state = readPaneState(paneKey, deps.paneDir);
	const subagent = state?.instanceId === host.instanceId ? state.subagent : undefined;
	if (subagent !== undefined) {
		// `/f` is a main-session queue and has no subagent form; its text must not become a steer.
		if (command.followUp) {
			deps.printNotice(USAGE);
			return EXIT_USAGE;
		}
		const prompt = command.prompt;
		if (
			command.kind === "prompt" &&
			prompt !== null &&
			command.steps === undefined &&
			command.mode === undefined &&
			!prompt.startsWith("/")
		) {
			return await withHost(deps, paneKey, host, (socket, connected) =>
				steerSubagent(socket, deps, paneKey, connected, subagent, prompt),
			);
		}
	}

	if (command.kind === "last") return await withHost(deps, paneKey, host, socket => printLastText(socket, deps));
	const steps = command.steps;
	if (steps !== undefined && (command.prompt !== null || command.kind === "prompt")) {
		const prompt = command.prompt;
		return await withHost(deps, paneKey, host, async (socket, connected) => {
			const turnDeps = {
				...deps,
				saveBookmark: (leafId: string) => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
			};
			if (!(await runChain(socket, steps, turnDeps))) return EXIT_FAIL;
			if (prompt === null) return EXIT_OK;
			return await runTurn(socket, buildPromptRequest(prompt, deps.cwd), command.followUp ? "followUp" : "steer", {
				...turnDeps,
				savePeerSince: peerMark(paneKey, connected.instanceId, deps),
			});
		});
	}
	if (exportRequest?.html) {
		const message = exportRequest.path === undefined ? "/export" : `/export ${exportRequest.path}`;
		return await withHost(deps, paneKey, host, (socket, connected) =>
			runTurn(socket, buildPromptRequest(message, deps.cwd), "steer", {
				...deps,
				saveBookmark: leafId => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
			}),
		);
	}
	if (exportRequest) {
		const turns = exportRequest.turns;
		return await withHost(deps, paneKey, host, socket => printTranscript(socket, turns, deps));
	}
	if (command.kind === "plan") {
		const prompt = command.prompt;
		return await withHost(deps, paneKey, host, (socket, connected) =>
			runPlan(socket, prompt, {
				...deps,
				saveBookmark: leafId => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
				savePeerSince: peerMark(paneKey, connected.instanceId, deps),
			}),
		);
	}
	if (command.kind === "perms") return await withHost(deps, paneKey, host, socket => runPerms(socket, deps));
	if (command.kind === "tools") {
		return await withHost(deps, paneKey, host, (socket, connected) =>
			runTools(socket, {
				...deps,
				saveBookmark: leafId => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
			}),
		);
	}
	const mode = command.mode;
	if (mode !== undefined && command.prompt === null) {
		return await withHost(deps, paneKey, host, async socket =>
			(await setApprovalMode(socket, mode, deps)) ? EXIT_OK : EXIT_FAIL,
		);
	}
	if (command.prompt === null) {
		// TUIs have no shell attachments to register: like the web GUI, the pane just drives the socket.
		const registered = hostKind(host) === "tui" ? null : await registerAttachment(host, paneKey, deps);
		if (registered !== null) {
			// An unregistered pane would never detach; leave it unattached instead.
			clearPaneState(paneKey, deps.paneDir);
			const outdated = registered.includes("Unknown command");
			deps.printNotice(
				outdated
					? `omp-shell: host ${host.instanceId} runs an omp build without attach_shell; restart it with a current omp`
					: `omp-shell: ${registered}`,
			);
			return EXIT_FAIL;
		}
		deps.printNotice(`attached to ${describe(host)}`);
		if (command.last) return await withHost(deps, paneKey, host, socket => printLastText(socket, deps));
		if (steps !== undefined) {
			return await withHost(deps, paneKey, host, async (socket, connected) =>
				(await runChain(socket, steps, {
					...deps,
					saveBookmark: leafId => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
				}))
					? EXIT_OK
					: EXIT_FAIL,
			);
		}
		if (command.kind !== "attach") return EXIT_OK;
		// A running turn is shown live; an idle session leaves the pane attached and the prompt free.
		return await withHost(deps, paneKey, host, (socket, connected) =>
			watchRunningTurn(socket, {
				...deps,
				saveBookmark: leafId => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
			}),
		);
	}
	const request = buildPromptRequest(command.prompt, deps.cwd);
	return await withHost(deps, paneKey, host, async (socket, connected) => {
		if (mode !== undefined && !(await setApprovalMode(socket, mode, deps))) return EXIT_FAIL;
		return await runTurn(socket, request, command.followUp ? "followUp" : "steer", {
			...deps,
			saveBookmark: leafId => setPaneBookmark(paneKey, connected.instanceId, leafId, deps.paneDir),
			savePeerSince: peerMark(paneKey, connected.instanceId, deps),
		});
	});
}

/** `savePeerSince` for a prompt turn on `instanceId`. */
function peerMark(paneKey: string, instanceId: string, deps: MainDeps): (leafId: string) => void {
	return leafId => setPanePeerSince(paneKey, instanceId, leafId, deps.paneDir);
}

/**
 * Chain steps in order on one connection; false at the first failure, after its notice.
 * `/model` output goes to stderr: in a chain, stdout carries only replies.
 */
async function runChain(
	socket: HostSocket,
	steps: readonly ChainStep[],
	deps: MainDeps & { saveBookmark(leafId: string): void },
): Promise<boolean> {
	for (const step of steps) {
		if (step.kind === "last") {
			if ((await printLastText(socket, deps)) !== EXIT_OK) return false;
		} else if (step.kind === "mode") {
			if (!(await setApprovalMode(socket, step.mode, deps))) return false;
		} else {
			// A failed `/model` ends with a prompt_result error, which runTurn maps to a non-zero exit.
			const code = await runTurn(socket, buildPromptRequest(`/model ${step.model}`, deps.cwd), "steer", {
				...deps,
				writeCommandOutput: async text => {
					for (const line of text.replace(/\n+$/, "").split("\n")) deps.printNotice(line);
				},
			});
			if (code !== EXIT_OK) return false;
		}
	}
	return true;
}

const APPROVAL_GET_ID = "shell-approval-get";
const APPROVAL_SET_ID = "shell-approval-set";
const APPROVAL_FORCED = "omp-shell: host runs with --yolo/--auto-approve; approval mode cannot change";

/** Session-only override over `set_approval_mode`; false after printing the host's error. */
async function setApprovalMode(socket: HostSocket, mode: ApprovalMode, deps: MainDeps): Promise<boolean> {
	const set = (await requestData(socket, { id: APPROVAL_SET_ID, type: "set_approval_mode", mode }, deps)) as {
		mode?: unknown;
	} | null;
	if (set === null) return false;
	deps.printNotice(`perms: ${typeof set.mode === "string" ? set.mode : mode}`);
	return true;
}

/** `/perms`: picker of the four approval modes, the current one preselected; a forced host gets no picker. */
async function runPerms(socket: HostSocket, deps: MainDeps): Promise<number> {
	const current = (await requestData(socket, { id: APPROVAL_GET_ID, type: "get_approval_mode" }, deps)) as {
		mode?: ApprovalMode;
		forced?: boolean;
	} | null;
	if (!current?.mode) return EXIT_FAIL;
	if (current.forced) {
		deps.printNotice(APPROVAL_FORCED);
		return EXIT_FAIL;
	}
	const picked = await deps.pickApprovalMode(current.mode);
	if (picked === "no-tty") {
		deps.printNotice("omp-shell: no tty for the picker; use ? --ask, --ask-cached, --write or --yolo");
		return EXIT_FAIL;
	}
	if (picked === null) return EXIT_OK;
	return (await setApprovalMode(socket, picked, deps)) ? EXIT_OK : EXIT_FAIL;
}

/**
 * `/tools`: the host's `/tools` output, captured instead of printed, as a table on stdout.
 * The host has no RPC call that lists tools, so this runs its slash command.
 */
async function runTools(socket: HostSocket, deps: MainDeps & { saveBookmark(leafId: string): void }): Promise<number> {
	let captured = "";
	const code = await runTurn(socket, buildPromptRequest("/tools", deps.cwd), "steer", {
		...deps,
		writeCommandOutput: async text => {
			captured += text;
		},
	});
	if (code !== EXIT_OK) return code;
	const rows = parseToolList(captured);
	if (rows.length === 0) {
		deps.printNotice(captured.trim() || "no tools are available");
		return EXIT_OK;
	}
	const color = deps.color ?? (process.stdout.isTTY === true && !Bun.env.NO_COLOR);
	await deps.writeCommandOutput(renderToolTable(rows, color));
	return EXIT_OK;
}

const DEFAULT_DIFF_INSTRUCTION = "summarize this diff";

/**
 * `/diff [instruction]`: instruction, then the pane cwd's uncommitted diff, then piped stdin.
 * Null (after a notice) when there is no repository or nothing to diff.
 */
async function diffPrompt(instruction: string | null, deps: MainDeps): Promise<string | null> {
	// Loaded here, not at the top: the native module is only needed by `/diff`.
	const vcs = await import("@oh-my-pi/pi-natives/vcs");
	const repo = vcs.repo(deps.cwd);
	if (!repo) {
		deps.printNotice(`omp-shell: ${deps.cwd} is not in a repository`);
		return null;
	}
	const diff = (await repo.uncommittedDiff([])).replace(/\s+$/, "");
	if (diff.length === 0) {
		deps.printNotice("omp-shell: no uncommitted changes");
		return null;
	}
	return mergeStdin(`${instruction ?? DEFAULT_DIFF_INSTRUCTION}\n\n${diff}`, deps.stdin);
}

const EXPORT_ID = "shell-export";

const EXPORT_NEGOTIATE_ID = "shell-export-protocol";
const EXPORT_TOO_LARGE = "omp-shell: transcript too large to export (over 64 MiB)";

/**
 * `/export [N]`: the active branch as markdown on stdout, unrendered; no turn.
 * `get_entries` of a long session exceeds the 1 MiB v1 frame, so this connection
 * negotiates protocol v2 and reassembles `rpc_chunk` frames (up to 64 MiB).
 */
async function printTranscript(socket: HostSocket, turns: number | undefined, deps: MainDeps): Promise<number> {
	const negotiated = (await requestData(
		socket,
		{ id: EXPORT_NEGOTIATE_ID, type: "negotiate_protocol", protocolVersion: 2 },
		deps,
	)) as { protocolVersion?: unknown } | null;
	if (negotiated?.protocolVersion !== 2) {
		if (negotiated !== null) deps.printNotice("omp-shell: the host did not accept RPC protocol v2");
		return EXIT_FAIL;
	}
	socket.send({ id: EXPORT_ID, type: "get_entries" });
	const decoder = new RpcFrameDecoder();
	let response: Frame | undefined;
	try {
		while (response === undefined) {
			const raw = await socket.next();
			if (raw === null) {
				deps.printNotice("omp-shell: host closed the connection");
				return EXIT_FAIL;
			}
			const frame = decoder.push(raw) as Frame | undefined;
			if (frame?.type === "response" && frame.id === EXPORT_ID) response = frame;
		}
	} catch (error) {
		deps.printNotice(`omp-shell: ${error instanceof Error ? error.message : String(error)}`);
		return EXIT_FAIL;
	}
	if (response.success === false) {
		const error = String(response.error ?? "get_entries failed");
		deps.printNotice(error.includes("transport limit") ? EXPORT_TOO_LARGE : `omp-shell: ${error}`);
		return EXIT_FAIL;
	}
	const data = response.data as { entries?: unknown; leafId?: unknown } | undefined;
	if (!data || !Array.isArray(data.entries)) return EXIT_FAIL;
	const text = transcriptMarkdown(data.entries, typeof data.leafId === "string" ? data.leafId : null, turns);
	if (text.length === 0) {
		deps.printNotice("the session has no transcript yet");
		return EXIT_FAIL;
	}
	await deps.writeCommandOutput(text);
	return EXIT_OK;
}

const PLAN_STATE_ID = "shell-plan-state";
const PLAN_SET_ID = "shell-plan-set";

/** A response's data, or null after printing its error. */
async function requestData(socket: HostSocket, frame: Frame, deps: MainDeps): Promise<unknown> {
	socket.send(frame);
	const response = await socket.response(String(frame.id));
	if (response === null) {
		deps.printNotice("omp-shell: host closed the connection");
		return null;
	}
	if (response.success === false) {
		deps.printNotice(`omp-shell: ${String(response.error ?? `${String(frame.type)} failed`)}`);
		return null;
	}
	return response.data ?? null;
}

/**
 * `/plan [prompt]`: the TUI `/plan` toggle over `set_plan_mode`. On: turn it off (the TUI
 * drops the prompt then too). Off: turn it on and send the prompt as the first plan-mode
 * turn; a paused plan mode without a prompt is cleared instead, like the TUI's third toggle.
 */
async function runPlan(
	socket: HostSocket,
	prompt: string | null,
	deps: MainDeps & Pick<TurnDeps, "saveBookmark" | "savePeerSince">,
): Promise<number> {
	const current = (await requestData(socket, { id: PLAN_STATE_ID, type: "get_plan_state" }, deps)) as {
		state?: RpcPlanState;
	} | null;
	if (!current?.state) return EXIT_FAIL;
	const enable = !current.state.enabled && !(current.state.paused && prompt === null);
	const set = (await requestData(socket, { id: PLAN_SET_ID, type: "set_plan_mode", enabled: enable }, deps)) as {
		state?: RpcPlanState;
	} | null;
	if (!set?.state) return EXIT_FAIL;
	const file = set.state.planFilePath;
	deps.printNotice(set.state.enabled ? `plan mode: on${file ? ` (${file})` : ""}` : "plan mode: off");
	if (prompt === null) return EXIT_OK;
	if (!enable) {
		deps.printNotice("omp-shell: plan mode was on; the prompt was not sent");
		return EXIT_FAIL;
	}
	return await runTurn(socket, buildPromptRequest(prompt, deps.cwd), "steer", deps);
}

/** `/output [default|N|all]`: show or set `shell.toolLines`, the result lines under each tool line. */
async function runOutput(arg: string | null, deps: MainDeps): Promise<number> {
	if (arg === null) {
		const lines = toolLinesOf(await readGlobalConfig(deps.agentDir));
		deps.printNotice(`tool result lines: ${lines} (? /output default|N|all to change)`);
		return EXIT_OK;
	}
	const lines = parseToolLines(arg);
	if (lines === null) {
		deps.printNotice(`omp-shell: /output takes default, a line count (0 or more) or all, not "${arg}"`);
		return EXIT_USAGE;
	}
	await writeShellSetting("toolLines", lines, deps.agentDir);
	deps.printNotice(`tool result lines: ${lines}`);
	return EXIT_OK;
}

const STATUS_ID = "status";
const STATUS_STATS_ID = "shell-stats";
/** `/status` label column: the longest label (`toolLines`) plus three spaces. */
const STATUS_LABEL_WIDTH = "toolLines".length + 3;

const BOLD = "\x1b[1m";
const DIM = "\x1b[2m";
const RED = "\x1b[31m";
const GREEN = "\x1b[32m";
const YELLOW = "\x1b[33m";
const CYAN = "\x1b[36m";
const RESET = "\x1b[0m";

/** Style of a `/status` value; null keeps it plain. */
function statusValueStyle(label: string, value: string): string | null {
	if (label === "none" || (label === "key" && value.startsWith("none "))) return DIM;
	if (label === "state") return value === "settled" ? GREEN : YELLOW;
	if (label === "bookmark") return value === "pending" ? YELLOW : DIM;
	if (label === "context") {
		const percent = Number(/\((\d+)%\)$/.exec(value)?.[1] ?? 0);
		return percent >= 80 ? RED : percent >= 50 ? YELLOW : null;
	}
	return null;
}

/** Formats `/status` rows; escapes only when `color`, and always added after the width math. */
function statusPrinter(color: boolean) {
	const paint = (style: string, text: string) => (color ? `${style}${text}${RESET}` : text);
	return {
		header: (name: string) => paint(BOLD, name),
		row(label: string, value: string): string {
			const pad = " ".repeat(Math.max(0, STATUS_LABEL_WIDTH - label.length));
			const style = statusValueStyle(label, value);
			let shown = style ? paint(style, value) : value;
			if (label === "attached" && value.endsWith(" (tui)")) shown = `${value.slice(0, -5)}${paint(CYAN, "(tui)")}`;
			return `  ${paint(DIM, label)}${pad}${shown}`;
		},
	};
}

/**
 * `/status` (`/st`): shell settings, the pane binding, and one `get_state` and
 * `get_session_stats` of the attached session. Read-only: no turn, no prompt, no
 * picker, no bookmark replay.
 */
async function runStatus(deps: MainDeps): Promise<number> {
	const config = await readGlobalConfig(deps.agentDir);
	const render = config?.shell?.render;
	// Loaded here, not at the top: render-utils costs ~100ms and every other `?` skips it.
	const print = statusPrinter(deps.color ?? (process.stderr.isTTY === true && !Bun.env.NO_COLOR));
	const statusRow = print.row;
	const [{ shortenPath }, { truncateMiddle }] = await Promise.all([
		import("@oh-my-pi/pi-coding-agent/utils/render-utils"),
		import("@oh-my-pi/pi-tui/text/width"),
	]);
	deps.printNotice(print.header("shell"));
	deps.printNotice(statusRow("config", shortenPath(globalConfigPath(deps.agentDir))));
	deps.printNotice(statusRow("toolLines", String(toolLinesOf(config))));
	deps.printNotice(statusRow("render", typeof render === "string" && render.trim() ? render : "unset"));
	deps.printNotice(statusRow("status", config?.terminal?.programStatus === false ? "off" : "on"));
	deps.printNotice(print.header("pane"));
	const unattached = () => {
		deps.printNotice(print.header("session"));
		deps.printNotice(statusRow("none", "no session attached (? /a to pick one)"));
		return EXIT_OK;
	};
	if (deps.paneKey === null) {
		deps.printNotice(statusRow("key", "none (no tmux pane or tty identifies this shell)"));
		return unattached();
	}
	deps.printNotice(statusRow("key", deps.paneKey));
	const state = readPaneState(deps.paneKey, deps.paneDir);
	if (!state) return unattached();
	const entry = readRpcHost(state.instanceId, deps.registryDir === undefined ? undefined : { dir: deps.registryDir });
	deps.printNotice(statusRow("attached", `${state.instanceId}${entry ? ` (${hostKind(entry)})` : ""}`));
	deps.printNotice(statusRow("session", state.sessionId ?? entry?.sessionId ?? "unknown"));
	deps.printNotice(statusRow("bookmark", state.bookmark === undefined ? "none" : "pending"));
	if (state.subagent) deps.printNotice(statusRow("subagent", `${state.subagent.id} (${state.subagent.agent})`));
	const host = await readLiveHost(state.instanceId, deps.registryDir);
	if (!host) {
		deps.printNotice(`omp-shell: attached instance ${state.instanceId} is not running`);
		return EXIT_FAIL;
	}
	const opened = await HostSocket.open(host.endpoint, {
		type: "auth",
		token: host.token,
		surface: "shell",
		clientId: paneClientId(deps.paneKey),
		attachment: deps.paneKey,
	});
	if (!opened.ok) {
		deps.printNotice(`omp-shell: ${opened.error}`);
		return EXIT_FAIL;
	}
	try {
		opened.socket.send({ id: STATUS_ID, type: "get_state", light: true });
		for (;;) {
			const frame = await opened.socket.next();
			if (frame === null) {
				deps.printNotice("omp-shell: host closed the connection");
				return EXIT_FAIL;
			}
			if (frame.type !== "response" || frame.id !== STATUS_ID) continue;
			if (frame.success === false) {
				deps.printNotice(`omp-shell: ${String(frame.error ?? "get_state failed")}`);
				return EXIT_FAIL;
			}
			const columns = process.stderr.columns || 80;
			const shortFile = (file: string) => {
				const short = shortenPath(file);
				const slash = short.lastIndexOf("/") + 1;
				// Row: indent + label column + value, kept under the terminal width; only the basename is cut.
				const room = columns - 1 - 2 - STATUS_LABEL_WIDTH - slash;
				return short.slice(0, slash) + truncateMiddle(short.slice(slash), Math.max(16, room));
			};
			deps.printNotice(print.header("session"));
			// An older host answers "Unknown command" to either request: the row is omitted.
			opened.socket.send({ id: APPROVAL_GET_ID, type: "get_approval_mode" });
			const approval = await opened.socket.response(APPROVAL_GET_ID);
			opened.socket.send({ id: STATUS_STATS_ID, type: "get_session_stats" });
			const stats = await opened.socket.response(STATUS_STATS_ID);
			const rows = sessionRows(
				frame.data as Partial<RpcSessionState>,
				host,
				shortenPath,
				shortFile,
				stats?.success === true ? stats.data : null,
			);
			const perms = approval?.success === true ? (approval.data as { mode?: unknown; forced?: unknown }) : null;
			if (typeof perms?.mode === "string") {
				rows.push(["perms", `${perms.mode}${perms.forced === true ? " (forced by --yolo)" : ""}`]);
			}
			for (const [label, value] of rows) deps.printNotice(statusRow(label, value));
			return EXIT_OK;
		}
	} finally {
		opened.socket.close();
	}
}

function sessionRows(
	state: Partial<RpcSessionState>,
	host: RpcHostEntry,
	shortenPath: (file: string) => string,
	shortFile: (file: string) => string,
	stats: unknown,
): Array<[string, string]> {
	const rows: Array<[string, string]> = [["name", state.sessionName || "(unnamed)"]];
	const model = state.model ? `${state.model.provider}/${state.model.id}` : "none";
	rows.push(["model", `${model}${state.thinkingLevel ? ` (thinking ${state.thinkingLevel})` : ""}`]);
	rows.push(["cwd", shortenPath(host.cwd)]);
	rows.push(["file", state.sessionFile ? shortFile(state.sessionFile) : "none"]);
	const usage = state.contextUsage;
	rows.push([
		"context",
		usage && typeof usage.tokens === "number"
			? `${usage.tokens.toLocaleString("en-US")} / ${usage.contextWindow.toLocaleString("en-US")} tokens (${Math.round(usage.percent)}%)`
			: "unknown",
	]);
	const usageRows = sessionUsageRows(stats);
	for (const row of usageRows) rows.push(row);
	const queued = state.queuedMessageCount ? `, ${state.queuedMessageCount} queued` : "";
	rows.push(["messages", `${state.messageCount ?? 0}${queued}`]);
	const tasks = (state.todoPhases ?? []).flatMap(phase => phase.tasks);
	if (tasks.length > 0) {
		const done = tasks.filter(task => task.status === "completed").length;
		const current = tasks.find(task => task.status === "in_progress");
		rows.push(["todos", `${done}/${tasks.length} done${current ? ` (now: ${current.content})` : ""}`]);
	}
	const busy = state.isCompacting ? "busy (compacting)" : state.isStreaming ? "busy (running)" : null;
	rows.push(["state", busy ?? (state.isSettled === false ? "idle, background work pending" : "settled")]);
	return rows;
}

/**
 * `get_session_stats` -> the `tokens` and `cost` rows. Each splits the session by
 * usage category, then gives the total the host reports. A host that predates
 * the command sends no stats (no rows); one without `costBreakdown` shows the
 * dollar total alone, since a provider may bill a lump sum.
 */
function sessionUsageRows(stats: unknown): Array<[string, string]> {
	if (typeof stats !== "object" || stats === null) return [];
	const data = stats as Partial<SessionStats>;
	const rows: Array<[string, string]> = [];
	const tokens = data.tokens;
	if (tokens !== undefined) {
		const parts = [`in ${tokens.input.toLocaleString("en-US")}`, `out ${tokens.output.toLocaleString("en-US")}`];
		const cache = (tokens.cacheRead ?? 0) + (tokens.cacheWrite ?? 0);
		if (cache > 0) parts.push(`cache ${cache.toLocaleString("en-US")}`);
		parts.push(`total ${tokens.total.toLocaleString("en-US")}`);
		rows.push(["tokens", parts.join(" · ")]);
	}
	if (typeof data.cost === "number" && Number.isFinite(data.cost)) {
		const parts: string[] = [];
		const breakdown = data.costBreakdown;
		if (breakdown !== undefined) {
			parts.push(`in $${breakdown.input.toFixed(4)}`, `out $${breakdown.output.toFixed(4)}`);
			const cache = breakdown.cacheRead + breakdown.cacheWrite;
			if (cache > 0) parts.push(`cache $${cache.toFixed(4)}`);
		}
		parts.push(`total $${data.cost.toFixed(4)}`);
		if (typeof data.premiumRequests === "number" && data.premiumRequests > 0) {
			parts.push(`${data.premiumRequests.toLocaleString("en-US")} premium`);
		}
		const credits = data.credits?.cost;
		if (typeof credits === "number" && credits > 0) parts.push(`${credits.toLocaleString("en-US")} credits`);
		rows.push(["cost", parts.join(" · ")]);
	}
	return rows;
}

const SUBAGENT_LIST_ID = "shell-subagents";
const SUBAGENT_SUBSCRIBE_ID = "shell-subagent-subscribe";
const SUBAGENT_OFF_ID = "shell-subagent-off";
const SUBAGENT_MESSAGES_ID = "shell-subagent-messages";
const SUBAGENT_STEER_ID = "shell-subagent-steer";

/** `/main`: drop the `? /sub` binding; plain prompts go to the main session again. */
function runMain(deps: MainDeps, paneKey: string): number {
	const state = readPaneState(paneKey, deps.paneDir);
	if (!state?.subagent) {
		deps.printNotice("already on main");
		return EXIT_OK;
	}
	setPaneSubagent(paneKey, state.instanceId, null, deps.paneDir);
	deps.printNotice("back to main");
	return EXIT_OK;
}

/** Subagents a `get_subagents` answer lists; null after the host's error. */
async function listSubagents(socket: HostSocket, deps: MainDeps): Promise<unknown[] | null> {
	const data = (await requestData(socket, { id: SUBAGENT_LIST_ID, type: "get_subagents" }, deps)) as {
		subagents?: unknown;
	} | null;
	if (data === null) return null;
	return Array.isArray(data.subagents) ? data.subagents : [];
}

function snapshotId(snapshot: unknown): string | null {
	if (typeof snapshot !== "object" || snapshot === null) return null;
	const id = (snapshot as Record<string, unknown>).id;
	return typeof id === "string" ? id : null;
}

/** `/sub`: pick one running subagent, bind the pane to it, replay its transcript, stream its events. */
async function runSub(socket: HostSocket, deps: MainDeps, paneKey: string, host: RpcHostEntry): Promise<number> {
	const snapshots = await listSubagents(socket, deps);
	if (snapshots === null) return EXIT_FAIL;
	const rows: SubagentRow[] = [];
	for (const snapshot of snapshots) {
		const row = subagentRow(snapshot);
		if (row !== null) rows.push(row);
	}
	if (rows.length === 0) {
		deps.printNotice("no running subagents");
		return EXIT_OK;
	}
	const picked = await deps.pickSubagent(rows);
	if (picked === null) return EXIT_FAIL;
	const binding = { id: picked.id, agent: picked.agent };
	return await withSubagentEvents(socket, picked.id, deps, async () => {
		// The picker can stay open while the subagent ends. Subscribed first, so a roster
		// that still lists it guarantees its terminal lifecycle frame reaches this stream.
		const live = await listSubagents(socket, deps);
		if (live === null) return EXIT_FAIL;
		if (!live.some(snapshot => snapshotId(snapshot) === picked.id)) {
			deps.printNotice(`subagent ${picked.id} ended`);
			return EXIT_FAIL;
		}
		setPaneSubagent(paneKey, host.instanceId, binding, deps.paneDir);
		deps.printNotice(`attached to subagent ${picked.id}`);
		const transcript = await requestData(
			socket,
			{ id: SUBAGENT_MESSAGES_ID, type: "get_subagent_messages", subagentId: picked.id },
			deps,
		);
		if (transcript === null) return EXIT_FAIL;
		await printSubagentTranscript(transcript, deps);
		deps.chrome.setSubagent(picked.id);
		return await streamSubagentEvents(socket, picked.id, deps);
	});
}

/**
 * A plain prompt while bound: steer the subagent, never the main session. The
 * roster is read first so a subagent that ended gets no message at all.
 */
async function steerSubagent(
	socket: HostSocket,
	deps: MainDeps,
	paneKey: string,
	host: RpcHostEntry,
	binding: { id: string; agent: string },
	prompt: string,
): Promise<number> {
	const snapshots = await listSubagents(socket, deps);
	if (snapshots === null) return EXIT_FAIL;
	if (!snapshots.some(snapshot => snapshotId(snapshot) === binding.id)) {
		return endSubagent(deps, paneKey, host.instanceId, binding);
	}
	return await withSubagentEvents(socket, binding.id, deps, async () => {
		const outcome = await commandOk(
			socket,
			{ id: SUBAGENT_STEER_ID, type: "steer_subagent", subagentId: binding.id, message: prompt },
			deps,
		);
		// A rejected steer (the subagent is not running or pending) means the binding is stale.
		if (outcome === "closed") return EXIT_FAIL;
		if (outcome === "rejected") return endSubagent(deps, paneKey, host.instanceId, binding);
		deps.chrome.setSubagent(binding.id);
		return await streamSubagentEvents(socket, binding.id, deps);
	});
}

/** Clears a binding whose subagent is gone; the text was never sent. */
function endSubagent(
	deps: MainDeps,
	paneKey: string,
	instanceId: string,
	binding: { id: string; agent: string },
): number {
	setPaneSubagent(paneKey, instanceId, null, deps.paneDir);
	deps.printNotice(`subagent ${binding.id} ended; back to main`);
	return EXIT_FAIL;
}

/**
 * Subscribes this connection to one subagent's events and turns the level off
 * again before the connection closes; other clients keep their own subscriptions.
 */
async function withSubagentEvents(
	socket: HostSocket,
	id: string,
	deps: MainDeps,
	body: () => Promise<number>,
): Promise<number> {
	const subscribed = await requestData(
		socket,
		{ id: SUBAGENT_SUBSCRIBE_ID, type: "set_subagent_subscription", level: "events", ids: [id], omitPartial: true },
		deps,
	);
	if (subscribed === null) return EXIT_FAIL;
	try {
		return await body();
	} finally {
		socket.send({ id: SUBAGENT_OFF_ID, type: "set_subagent_subscription", level: "off" });
		await socket.response(SUBAGENT_OFF_ID);
	}
}

/** One command whose success carries no data; `rejected` after printing the host's error. */
async function commandOk(socket: HostSocket, frame: Frame, deps: MainDeps): Promise<"ok" | "rejected" | "closed"> {
	socket.send(frame);
	const response = await socket.response(String(frame.id));
	if (response === null) {
		deps.printNotice("omp-shell: host closed the connection");
		return "closed";
	}
	if (response.success === false) {
		deps.printNotice(`omp-shell: ${String(response.error ?? `${String(frame.type)} failed`)}`);
		return "rejected";
	}
	return "ok";
}

/**
 * Sends `attach_shell` so a pane attached without a prompt still detaches
 * when another surface drives. Returns an error message, or null on success.
 */
async function registerAttachment(host: RpcHostEntry, paneKey: string, deps: MainDeps): Promise<string | null> {
	const auth = {
		type: "auth",
		token: host.token,
		surface: "shell",
		clientId: paneClientId(paneKey),
		attachment: paneKey,
	} as const;
	let opened = await HostSocket.open(host.endpoint, auth);
	// The host refuses a detached pane once; the user just picked this host, so that refusal is already answered.
	if (!opened.ok && opened.code === "attachment_detached") opened = await HostSocket.open(host.endpoint, auth);
	if (!opened.ok) return opened.error;
	try {
		opened.socket.send({ id: "attach", type: "attach_shell" });
		for (let i = 0; i < 10_000; i++) {
			const frame = await opened.socket.next();
			if (frame === null) return "host closed the connection";
			if (frame.type === "response" && frame.id === "attach") {
				if (frame.success !== true) return String(frame.error ?? "attach_shell failed");
				await replayBookmark(opened.socket, deps, paneKey, host);
				return null;
			}
		}
		return "no attach_shell response";
	} finally {
		opened.socket.close();
	}
}

/** Auth, with one detach recovery: notice, picker, re-attach, then the held action. */
async function withHost(
	deps: MainDeps,
	paneKey: string,
	first: RpcHostEntry,
	action: (socket: HostSocket, host: RpcHostEntry) => Promise<number>,
): Promise<number> {
	let host = first;
	for (let attempt = 0; attempt < 2; attempt++) {
		const opened = await HostSocket.open(host.endpoint, {
			type: "auth",
			token: host.token,
			surface: "shell",
			clientId: paneClientId(paneKey),
			attachment: paneKey,
		});
		if (opened.ok) {
			try {
				await replayBookmark(opened.socket, deps, paneKey, host);
				return await action(opened.socket, host);
			} finally {
				opened.socket.close();
			}
		}
		if (opened.code !== "attachment_detached" || attempt > 0) {
			deps.printNotice(`omp-shell: ${opened.error}`);
			return EXIT_FAIL;
		}
		deps.printNotice(`pane detached from ${opened.instanceId ?? host.instanceId}`);
		clearPaneState(paneKey, deps.paneDir);
		const picked = await pickAndAttach(deps, paneKey);
		if (!picked) return EXIT_FAIL;
		host = picked;
	}
	throw new Error("unreachable: detach recovery is bounded to one retry");
}

/**
 * Prints what this pane missed since Ctrl-C detached it, once: the bookmark is
 * cleared before the fetch so a failing replay or command never repeats it.
 * Without a bookmark, prints the hostlink messages that arrived since the last `?`.
 */
async function replayBookmark(socket: HostSocket, deps: MainDeps, paneKey: string, host: RpcHostEntry): Promise<void> {
	const state = readPaneState(paneKey, deps.paneDir);
	if (state?.instanceId !== host.instanceId) return;
	if (state.bookmark === undefined) {
		if (state.peerSince === undefined) return;
		setPanePeerSince(paneKey, host.instanceId, null, deps.paneDir);
		// A session that moved on (`/new`, branch switch) has no peer gap to show.
		if ((await replayPeerMessages(socket, state.peerSince, deps)) === "failed") {
			deps.chrome.line("omp-shell: could not read hostlink messages since the last prompt");
		}
		return;
	}
	setPaneBookmark(paneKey, host.instanceId, null, deps.paneDir);
	const outcome = await replayMissed(socket, state.bookmark, deps);
	if (outcome === "unknown_since") deps.chrome.line("omp-shell: the session moved on; nothing to replay since detach");
	else if (outcome === "failed") deps.chrome.line("omp-shell: could not replay what this pane missed");
}

/** Starts (or, for a live `resume`, reuses) a host and attaches the pane to it. */
async function startAndAttach(
	deps: MainDeps,
	paneKey: string,
	cwd: string,
	resume?: string,
	omem?: boolean,
	config?: string,
): Promise<RpcHostEntry | null> {
	let started: { instanceId: string };
	try {
		started = await deps.startHost(cwd, resume, omem, config);
	} catch (error) {
		deps.printNotice(`omp-shell: ${error instanceof Error ? error.message : String(error)}`);
		return null;
	}
	// `host start --resume` answers with whatever live process holds the session, including a TUI,
	// which the pane then drives over its socket.
	const host = await readLiveHost(started.instanceId, deps.registryDir);
	if (!host) {
		const holder = readRpcHost(
			started.instanceId,
			deps.registryDir === undefined ? undefined : { dir: deps.registryDir },
		);
		deps.printNotice(
			holder && hostKind(holder) === "tui"
				? "omp-shell: the TUI holding that session does not answer on its socket"
				: `omp-shell: host ${started.instanceId} did not come up`,
		);
		return null;
	}
	writePaneState(paneKey, host.instanceId, deps.paneDir, host.sessionId);
	return host;
}

async function pickAndAttach(deps: MainDeps, paneKey: string): Promise<RpcHostEntry | null> {
	const hosts = await listLiveHosts(deps.registryDir);
	if (hosts.length === 0) {
		deps.printNotice("no live sessions (? /n to start one)");
		return null;
	}
	const picked = await deps.pickHost(hosts.map(hostRow));
	const host = picked ? hosts.find(entry => entry.instanceId === picked.instanceId) : undefined;
	if (!host) return null;
	writePaneState(paneKey, host.instanceId, deps.paneDir, host.sessionId);
	return host;
}

/** `printNotice` flattens newlines; candidate lists need one session per line. */
function printMultiline(deps: MainDeps, text: string): void {
	for (const line of text.split("\n")) deps.printNotice(line);
}

/** `/a --id`: the live session (TUI or host) whose session id equals or uniquely starts with `query`. */
async function attachById(deps: MainDeps, paneKey: string, query: string): Promise<RpcHostEntry | null> {
	const match = resolveLiveSession(await listLiveHosts(deps.registryDir), query);
	if (!match.ok) {
		printMultiline(deps, `omp-shell: ${match.error}`);
		return null;
	}
	writePaneState(paneKey, match.entry.instanceId, deps.paneDir, match.entry.sessionId);
	return match.entry;
}

/** `/r --id`: a live session with that id is attached as is; otherwise the past session is resumed in a host. */
async function resumeById(deps: MainDeps, paneKey: string, query: string): Promise<RpcHostEntry | null> {
	const live = await listLiveHosts(deps.registryDir);
	const liveMatch = resolveLiveSession(live, query);
	if (liveMatch.ok) {
		writePaneState(paneKey, liveMatch.entry.instanceId, deps.paneDir, liveMatch.entry.sessionId);
		return liveMatch.entry;
	}
	if (live.some(entry => entry.sessionId?.startsWith(query))) {
		printMultiline(deps, `omp-shell: ${liveMatch.error}`);
		return null;
	}
	const past = await resolvePastSession(query, deps.sessionsRoot);
	if (!past.ok) {
		printMultiline(deps, `omp-shell: ${past.error}`);
		return null;
	}
	return await startAndAttach(
		deps,
		paneKey,
		past.session.cwd || deps.cwd,
		past.session.path,
		past.session.omem === true,
	);
}

/**
 * The bound instance is gone (e.g. a TUI took the session over and shut its host down):
 * rebinds to the one live process now serving the same session id, keeping the bookmark.
 */
async function reattachBySession(deps: MainDeps, paneKey: string, sessionId: string): Promise<RpcHostEntry | null> {
	const matches = (await listLiveHosts(deps.registryDir)).filter(entry => entry.sessionId === sessionId);
	// The session lock allows one writer; several entries means the registry is mid-handover, so let the user pick.
	if (matches.length !== 1) return null;
	const host = matches[0]!;
	writePaneState(paneKey, host.instanceId, deps.paneDir, host.sessionId);
	return host;
}

function describe(host: RpcHostEntry): string {
	const label = host.sessionName ? `${host.sessionName} (${host.instanceId})` : host.instanceId;
	return hostKind(host) === "tui" ? `${label} [tui]` : label;
}

/**
 * `/stop`: abort and shut down one live session, never implicitly the pane's own: the picker
 * lists it first, marked, so closing another session is one step. `--id` skips the picker.
 */
async function runStop(deps: MainDeps, paneKey: string | null, query: string | undefined): Promise<number> {
	const hosts = await listLiveHosts(deps.registryDir);
	const bound = paneKey === null ? null : readPaneState(paneKey, deps.paneDir);
	let target: RpcHostEntry | undefined;
	if (query !== undefined) {
		const match = resolveLiveSession(hosts, query);
		if (!match.ok) {
			printMultiline(deps, `omp-shell: ${match.error}`);
			return EXIT_FAIL;
		}
		target = match.entry;
	} else {
		if (hosts.length === 0) {
			deps.printNotice("no live sessions");
			return EXIT_FAIL;
		}
		const isBound = (entry: RpcHostEntry) => entry.instanceId === bound?.instanceId;
		const ordered = [...hosts.filter(isBound), ...hosts.filter(entry => !isBound(entry))];
		const picked = await deps.pickHost(
			ordered.map(entry => (isBound(entry) ? { ...hostRow(entry), attached: true as const } : hostRow(entry))),
		);
		target = picked ? ordered.find(entry => entry.instanceId === picked.instanceId) : undefined;
		if (!target) return EXIT_FAIL;
	}
	const label = describe(target);
	let stopped: boolean;
	try {
		stopped = await stopRpcSession(
			deps.registryDir === undefined ? {} : { dir: deps.registryDir },
			target,
			paneKey === null ? `omp-shell-stop-${process.pid}` : paneClientId(paneKey),
			STOP_TIMEOUT_MS,
		);
	} catch (error) {
		deps.printNotice(`omp-shell: ${error instanceof Error ? error.message : String(error)}`);
		return EXIT_FAIL;
	}
	if (!stopped) {
		deps.printNotice(`omp-shell: ${label} still running after ${STOP_TIMEOUT_MS / 1000}s`);
		return EXIT_FAIL;
	}
	if (paneKey !== null && bound?.instanceId === target.instanceId) clearPaneState(paneKey, deps.paneDir);
	deps.printNotice(`stopped ${label}`);
	return EXIT_OK;
}

const OVERLAY_EXTENSIONS = [".yml", ".yaml", ".json"];

export function overlayDir(agentDir: string): string {
	return path.join(agentDir, "overlays");
}

/** Overlay names in `<agentDir>/overlays`, sorted, extensions stripped. */
export function listConfigOverlays(agentDir: string): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(overlayDir(agentDir));
	} catch {
		return [];
	}
	const names = new Set<string>();
	for (const entry of entries) {
		const ext = path.extname(entry);
		if (OVERLAY_EXTENSIONS.includes(ext)) names.add(entry.slice(0, -ext.length));
	}
	return [...names].sort();
}

/**
 * `--config` value to an absolute overlay file, or null when none exists. A bare name
 * (`ompus`) means `<agentDir>/overlays/ompus.yml|.yaml|.json`; anything with a slash or
 * extension is a path from the pane cwd.
 */
export function resolveConfigOverlay(value: string, cwd: string, agentDir: string): string | null {
	const candidates =
		value.includes("/") || /\.(ya?ml|json)$/.test(value)
			? [path.resolve(cwd, value)]
			: OVERLAY_EXTENSIONS.map(ext => path.join(overlayDir(agentDir), `${value}${ext}`));
	return candidates.find(file => fs.existsSync(file)) ?? null;
}

/** The configured hostlink peer, or undefined when this host has no valid link file. */
function hostlinkPeerName(): string | undefined {
	const result = loadHostlinkConfig(getAgentDir());
	return result.kind === "ok" ? result.config.peer.name : undefined;
}
/** `omp host start --cwd <cwd> [--resume <file>] [--omem] [--config <file>]`; the last stdout line is the JSON result. */
export async function startHostProcess(
	cwd: string,
	resume?: string,
	omem?: boolean,
	config?: string,
): Promise<{ instanceId: string }> {
	const omp = Bun.env.OMP_SHELL_OMP_BIN ?? "omp";
	const argv = [omp, "host", "start", "--cwd", cwd];
	if (resume !== undefined) argv.push("--resume", resume);
	if (omem) argv.push("--omem");
	if (config !== undefined) argv.push("--config", config);
	const child = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (code !== 0) throw new Error(`omp host start failed (${code}): ${stderr.trim()}`);
	const lines = stdout.trim().split("\n");
	const parsed: unknown = JSON.parse(lines[lines.length - 1] ?? "");
	if (typeof parsed !== "object" || parsed === null) throw new Error("omp host start: no JSON result");
	const instanceId = (parsed as Record<string, unknown>).instanceId;
	if (typeof instanceId !== "string") throw new Error("omp host start: result has no instanceId");
	return { instanceId };
}

/** Path of the shell's controlling tty, from the parent process (stdin may be a pipe). */
function controllingTty(): string | undefined {
	const result = Bun.spawnSync(["ps", "-o", "tty=", "-p", String(process.ppid)]);
	const name = result.stdout.toString().trim();
	if (result.exitCode !== 0 || name.length === 0 || name === "?" || name === "??") return undefined;
	return name.startsWith("/dev/") ? name : `/dev/${name}`;
}

async function main(): Promise<never> {
	const argv = process.argv.slice(2);
	if (argv[0] === "--setup" || argv[0] === "--uninstall") process.exit(runSetup(argv));
	const stdin = await readPipedStdin();
	const controller = new AbortController();
	const forceExit = new AbortController();
	process.on("SIGINT", () => {
		if (controller.signal.aborted) forceExit.abort();
		else controller.abort();
	});
	// An unreadable config is reported by the render path; status reporting stays on.
	const config = await globalConfig().catch(() => null);
	const programStatus = config?.terminal?.programStatus !== false;
	const writeRaw = async (raw: string) => {
		await Bun.write(Bun.stdout, raw);
	};
	const code = await run({
		argv,
		stdin,
		cwd: process.cwd(),
		paneKey: encodePaneKey({ tmuxPane: Bun.env.TMUX_PANE, tmuxSocket: Bun.env.TMUX, tty: controllingTty() }),
		paneDir: paneStateDir(),
		pickHost: ttyUi.pickHost,
		pickSubagent: ttyUi.pickSubagent,
		pickApprovalMode: ttyUi.pickApprovalMode,
		answerUiRequest: ttyUi.answerUiRequest,
		printNotice: ttyUi.printNotice,
		startHost: startHostProcess,
		// Awaited per reply so each one is on the terminal before the next run streams; an
		// awaited write also survives process.exit, which can drop pending pipe writes.
		writeStdout: text =>
			emitOutput(text, {
				tty: process.stdout.isTTY === true,
				renderCommand: loadRenderCommand,
				runRender: runRenderCommand,
				writeRaw,
				notice: ttyUi.printNotice,
			}),
		writeCommandOutput: writeRaw,
		chrome: new Chrome({ toolLines: toolLinesOf(config), peerName: hostlinkPeerName() }),
		interrupt: controller.signal,
		forceExit: forceExit.signal,
		reportStatus: programStatus ? ttyStatusReporter() : () => {},
	});
	process.exit(code);
}

if (import.meta.main) await main();
