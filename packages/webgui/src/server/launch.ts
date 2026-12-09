import * as fs from "node:fs";
import * as path from "node:path";

import { listConfigOverlays, resolveConfigOverlay } from "@oh-my-pi/pi-coding-agent/config/overlays";
import { $which, getAgentDir } from "@oh-my-pi/pi-utils";

import { invalidatePastSessions, loadPastSessionPreview } from "./past";
import { invalidateLiveSessions } from "./live";
import type { DaemonOptions } from "./options";

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

export class LaunchError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
		this.name = "LaunchError";
	}
}

// ---------------------------------------------------------------------------
// Host process
// ---------------------------------------------------------------------------

/** Above the host's own 20 s readiness wait, so its error text reaches us. */
const HOST_START_TIMEOUT_MS = 25_000;

export interface LaunchResult {
	instanceId: string;
	sessionId: string;
	reused: boolean;
}

function resolveOmpBin(opts: DaemonOptions): string {
	const configured = opts.ompBin ?? process.env.WEBGUI_OMP_BIN;
	if (configured) return configured;
	const found = $which("omp");
	if (!found) {
		throw new LaunchError("omp not found on PATH; set WEBGUI_OMP_BIN to the omp binary", 500);
	}
	return found;
}

function parseHostStartOutput(stdout: string): LaunchResult {
	const line = stdout
		.split("\n")
		.map(l => l.trim())
		.findLast(l => l.length > 0);
	let parsed: unknown;
	try {
		parsed = line ? JSON.parse(line) : undefined;
	} catch {
		parsed = undefined;
	}
	const r = parsed as Partial<LaunchResult> | undefined;
	if (!r || typeof r.instanceId !== "string" || typeof r.sessionId !== "string") {
		throw new LaunchError("omp host start printed no host description", 502);
	}
	return { instanceId: r.instanceId, sessionId: r.sessionId, reused: r.reused === true };
}

async function runHostStart(opts: DaemonOptions, args: string[]): Promise<LaunchResult> {
	const bin = resolveOmpBin(opts);
	let proc: Bun.Subprocess<"ignore", "pipe", "pipe">;
	try {
		proc = Bun.spawn([bin, "host", "start", ...args], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
			timeout: HOST_START_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
	} catch (err) {
		throw new LaunchError(`cannot run ${bin}: ${err instanceof Error ? err.message : String(err)}`, 500);
	}
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	invalidateLiveSessions();
	invalidatePastSessions();
	if (exitCode !== 0) {
		const detail = stderr.trim() || (proc.signalCode ? `killed by ${proc.signalCode}` : `exit ${exitCode}`);
		throw new LaunchError(`omp host start failed: ${detail}`, 502);
	}
	return parseHostStartOutput(stdout);
}

// ---------------------------------------------------------------------------
// Config overlays
// ---------------------------------------------------------------------------

export function listOverlays(opts: DaemonOptions): string[] {
	return listConfigOverlays(opts.agentDir ?? getAgentDir());
}

/** `--config` args for a bare overlay name; only listed names pass so a browser can never name a file. */
function configArgs(opts: DaemonOptions, config: string | undefined): string[] {
	if (config === undefined) return [];
	const agentDir = opts.agentDir ?? getAgentDir();
	if (!listConfigOverlays(agentDir).includes(config)) throw new LaunchError("unknown config overlay", 400);
	const file = resolveConfigOverlay(config, agentDir, agentDir);
	if (!file) throw new LaunchError("unknown config overlay", 400);
	return ["--config", file];
}

// ---------------------------------------------------------------------------
// Core functions
// ---------------------------------------------------------------------------

export async function launchSession(
	opts: DaemonOptions,
	body: { cwd: string; omem?: boolean; config?: string; initialPrompt?: string; appendSystemPrompt?: string },
): Promise<LaunchResult> {
	const { cwd } = body;
	if (!path.isAbsolute(cwd)) {
		throw new LaunchError("cwd must be an absolute path", 400);
	}
	try {
		const stat = fs.statSync(cwd);
		if (!stat.isDirectory()) {
			throw new LaunchError("cwd is not a directory", 400);
		}
	} catch (err) {
		if (err instanceof LaunchError) throw err;
		throw new LaunchError("cwd does not exist", 400);
	}
	const args = ["--cwd", cwd, ...configArgs(opts, body.config)];
	if (body.initialPrompt !== undefined) args.push("--prompt", body.initialPrompt);
	if (body.appendSystemPrompt !== undefined) args.push("--append-system-prompt", body.appendSystemPrompt);
	if (body.omem === true) args.push("--omem");
	return runHostStart(opts, args);
}

/** A live host for the session is reused as-is; `config` only applies when a new host starts. */
export async function resumeSession(opts: DaemonOptions, id: string, config?: string): Promise<LaunchResult> {
	const extra = configArgs(opts, config);
	const preview = await loadPastSessionPreview(id, {
		sessionsDir: opts.sessionsDir,
	});
	if (!preview) {
		throw new LaunchError("session not found", 404);
	}
	return runHostStart(opts, ["--resume", preview.path, ...extra]);
}

// ---------------------------------------------------------------------------
// HTTP route handler
// ---------------------------------------------------------------------------

const RESUME_PATTERN = /^\/api\/past\/([^/]+)\/resume$/;

export async function handleLaunchRequest(req: Request, url: URL, opts: DaemonOptions): Promise<Response | null> {
	const json = (body: unknown, status: number) =>
		new Response(JSON.stringify(body), {
			status,
			headers: { "content-type": "application/json" },
		});

	if (url.pathname === "/api/overlays") {
		if (req.method !== "GET") return json({ error: "method not allowed" }, 405);
		return json({ overlays: listOverlays(opts) }, 200);
	}

	// POST /api/launch
	if (req.method === "POST" && url.pathname === "/api/launch") {
		let body: { cwd: string; omem?: boolean; config?: string };
		try {
			const raw: unknown = await req.json();
			if (!raw || typeof raw !== "object" || typeof (raw as Record<string, unknown>).cwd !== "string") {
				return json({ error: "missing cwd" }, 400);
			}
			const omem = (raw as Record<string, unknown>).omem;
			if (omem !== undefined && typeof omem !== "boolean") {
				return json({ error: "omem must be a boolean" }, 400);
			}
			const config = (raw as Record<string, unknown>).config;
			if (config !== undefined && typeof config !== "string") {
				return json({ error: "config must be a string" }, 400);
			}
			body = raw as { cwd: string; omem?: boolean; config?: string };
		} catch {
			return json({ error: "invalid JSON" }, 400);
		}
		try {
			// Only cwd, the omem toggle and a listed overlay name cross the HTTP boundary: prompt fields are app-side capabilities,
			// and an append prompt path from a browser could read any file into the session.
			return json(await launchSession(opts, { cwd: body.cwd, omem: body.omem === true, config: body.config }), 200);
		} catch (err) {
			if (err instanceof LaunchError) {
				return json({ error: err.message }, err.status);
			}
			throw err;
		}
	}

	// POST /api/past/:id/resume
	const resumeMatch = url.pathname.match(RESUME_PATTERN);
	if (req.method === "POST" && resumeMatch) {
		const id = decodeURIComponent(resumeMatch[1]);
		let config: string | undefined;
		const text = await req.text();
		if (text.trim()) {
			let raw: unknown;
			try {
				raw = JSON.parse(text);
			} catch {
				return json({ error: "invalid JSON" }, 400);
			}
			if (!raw || typeof raw !== "object") return json({ error: "invalid body" }, 400);
			const value = (raw as Record<string, unknown>).config;
			if (value !== undefined && typeof value !== "string") {
				return json({ error: "config must be a string" }, 400);
			}
			config = value;
		}
		try {
			return json(await resumeSession(opts, id, config), 200);
		} catch (err) {
			if (err instanceof LaunchError) {
				return json({ error: err.message }, err.status);
			}
			throw err;
		}
	}

	return null;
}
