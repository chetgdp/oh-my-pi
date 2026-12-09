import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { handleLaunchRequest } from "../src/server/launch";
import type { DaemonOptions } from "../src/server/options";
import { writeFakeOmp } from "./fake-omp";

const HOST = { instanceId: "inst-1", sessionId: "sess-1", reused: false };

let tmp: string;
let agentDir: string;

beforeEach(() => {
	tmp = fs.mkdtempSync(path.join(os.tmpdir(), "launch-overlays-"));
	agentDir = path.join(tmp, "agent");
	fs.mkdirSync(path.join(agentDir, "overlays"), { recursive: true });
	fs.writeFileSync(path.join(agentDir, "overlays", "b.json"), "{}");
	fs.writeFileSync(path.join(agentDir, "overlays", "a.yml"), "");
	fs.writeFileSync(path.join(agentDir, "overlays", "notes.txt"), "");
});

afterEach(() => {
	fs.rmSync(tmp, { recursive: true, force: true });
});

function call(opts: DaemonOptions, method: string, pathname: string, body?: string): Promise<Response | null> {
	const req = new Request(`http://localhost${pathname}`, { method, body });
	return handleLaunchRequest(req, new URL(req.url), opts);
}

function writeSession(): void {
	const dir = path.join(tmp, "sessions", "proj");
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "s.jsonl"),
		`${JSON.stringify({ type: "session", version: 3, id: "sess-1", timestamp: "2026-01-01T00:00:00.000Z", cwd: tmp })}\n`,
	);
}

describe("GET /api/overlays", () => {
	test("lists sorted bare names", async () => {
		const resp = await call({ agentDir }, "GET", "/api/overlays");
		expect(resp?.status).toBe(200);
		expect(await resp?.json()).toEqual({ overlays: ["a", "b"] });
	});

	test("missing dir is an empty list", async () => {
		const resp = await call({ agentDir: path.join(tmp, "none") }, "GET", "/api/overlays");
		expect(await resp?.json()).toEqual({ overlays: [] });
	});
});

describe("POST /api/launch config", () => {
	test("bare name passes --config with the absolute file", async () => {
		const omp = writeFakeOmp(path.join(tmp, "bin"), { stdout: JSON.stringify(HOST) });
		const resp = await call(
			{ agentDir, ompBin: omp.bin },
			"POST",
			"/api/launch",
			JSON.stringify({ cwd: tmp, config: "a" }),
		);
		expect(resp?.status).toBe(200);
		expect(omp.calls()).toEqual([
			["host", "start", "--cwd", tmp, "--config", path.join(agentDir, "overlays", "a.yml")],
		]);
	});

	test.each(["../x.yml", "/etc/passwd", "a.yml", "nope", "~/a"])("%p is rejected without spawning", async config => {
		const omp = writeFakeOmp(path.join(tmp, "bin"), { stdout: JSON.stringify(HOST) });
		const resp = await call(
			{ agentDir, ompBin: omp.bin },
			"POST",
			"/api/launch",
			JSON.stringify({ cwd: tmp, config }),
		);
		expect(resp?.status).toBe(400);
		expect(await resp?.json()).toEqual({ error: "unknown config overlay" });
		expect(omp.calls()).toEqual([]);
	});

	test("non-string config is 400", async () => {
		const omp = writeFakeOmp(path.join(tmp, "bin"), { stdout: JSON.stringify(HOST) });
		const resp = await call(
			{ agentDir, ompBin: omp.bin },
			"POST",
			"/api/launch",
			JSON.stringify({ cwd: tmp, config: 1 }),
		);
		expect(resp?.status).toBe(400);
		expect(await resp?.json()).toEqual({ error: "config must be a string" });
		expect(omp.calls()).toEqual([]);
	});
});

describe("POST /api/past/:id/resume config", () => {
	test("empty body resumes without --config", async () => {
		writeSession();
		const omp = writeFakeOmp(path.join(tmp, "bin"), { stdout: JSON.stringify(HOST) });
		const opts = { agentDir, ompBin: omp.bin, sessionsDir: path.join(tmp, "sessions") };
		const resp = await call(opts, "POST", "/api/past/sess-1/resume");
		expect(resp?.status).toBe(200);
		expect(omp.calls()).toEqual([["host", "start", "--resume", path.join(tmp, "sessions", "proj", "s.jsonl")]]);
	});

	test("config body adds --config", async () => {
		writeSession();
		const omp = writeFakeOmp(path.join(tmp, "bin"), { stdout: JSON.stringify(HOST) });
		const opts = { agentDir, ompBin: omp.bin, sessionsDir: path.join(tmp, "sessions") };
		const resp = await call(opts, "POST", "/api/past/sess-1/resume", JSON.stringify({ config: "b" }));
		expect(resp?.status).toBe(200);
		expect(omp.calls()).toEqual([
			[
				"host",
				"start",
				"--resume",
				path.join(tmp, "sessions", "proj", "s.jsonl"),
				"--config",
				path.join(agentDir, "overlays", "b.json"),
			],
		]);
	});

	test("path config is rejected without spawning", async () => {
		writeSession();
		const omp = writeFakeOmp(path.join(tmp, "bin"), { stdout: JSON.stringify(HOST) });
		const opts = { agentDir, ompBin: omp.bin, sessionsDir: path.join(tmp, "sessions") };
		const resp = await call(opts, "POST", "/api/past/sess-1/resume", JSON.stringify({ config: "/etc/passwd" }));
		expect(resp?.status).toBe(400);
		expect(omp.calls()).toEqual([]);
	});
});
