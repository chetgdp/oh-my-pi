import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Server } from "bun";
import {
	publishRpcHost,
	type RpcHostEntry,
	type RpcHostPublication,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-registry";
import { AuthStore, SESSION_TTL_MS } from "../src/server/auth";
import { createServer } from "../src/server/index";
import type { RelayData } from "../src/server/relay";
import { authFixture, TEST_PASSWORD } from "./auth-fixture";

// Legacy mode trusts any *.ts.net; when the environment pins a tailnet, use it instead of mutating env.
const TAILNET = (Bun.env.WEBGUI_TAILNET ?? "").trim().replace(/^\.+/, "") || "tail1234.ts.net";
const ORIGIN = `https://other.${TAILNET}`;

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "auth-server-test-"));
const registryDir = path.join(tmpBase, "registry");
const distDir = path.join(tmpBase, "dist");
const socketPath = path.join(tmpBase, "fake.sock");
fs.mkdirSync(registryDir, { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

let server: Server<RelayData>;
let base: string;
let auth: AuthStore;
let token: string;
let socketServer: net.Server;
let publication: RpcHostPublication;

beforeAll(async () => {
	socketServer = net.createServer(() => {});
	const listening = Promise.withResolvers<void>();
	socketServer.once("listening", () => listening.resolve());
	socketServer.listen(socketPath);
	await listening.promise;
	publication = publishRpcHost(
		{ sessionId: "s", sessionName: "S", sessionFile: null, cwd: tmpBase, model: null, startedAt: Date.now() },
		{ dir: registryDir },
	);
	for (const f of fs.readdirSync(registryDir).filter(f => f.endsWith(".json"))) {
		const p = path.join(registryDir, f);
		const entry: RpcHostEntry = JSON.parse(fs.readFileSync(p, "utf8"));
		if (entry.instanceId !== publication.entry.instanceId) continue;
		entry.endpoint = socketPath;
		fs.writeFileSync(`${p}.tmp`, JSON.stringify(entry), { mode: 0o600 });
		fs.renameSync(`${p}.tmp`, p);
	}
	({ auth, token } = await authFixture(tmpBase));
	server = createServer({ auth, registryDir, host: "127.0.0.1", port: 0, distDir });
	base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server?.stop(true);
	socketServer?.close();
	publication?.close();
	fs.rmSync(tmpBase, { recursive: true, force: true });
});

function login(password: string, srv = base): Promise<Response> {
	return fetch(`${srv}/api/login`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({ password }),
	});
}

describe("auth gate", () => {
	it("rejects API and WS requests without a token", async () => {
		const res = await fetch(`${base}/api/live`);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "unauthorized" });
		const ws = await fetch(`${base}/ws/${publication.entry.instanceId}`, {
			headers: {
				connection: "Upgrade",
				upgrade: "websocket",
				"sec-websocket-version": "13",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
			},
		});
		expect(ws.status).toBe(401);
		expect(await ws.json()).toEqual({ error: "unauthorized" });
	});

	it("login rejects a wrong password and issues a working token for the right one", async () => {
		const bad = await login("wrong password!!");
		expect(bad.status).toBe(401);
		expect(await bad.json()).toEqual({ error: "invalid password" });

		const ok = await login(TEST_PASSWORD);
		expect(ok.status).toBe(200);
		const body = (await ok.json()) as { token: string; expiresAt: number };
		expect(body.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
		expect(body.expiresAt).toBeGreaterThan(Date.now());
		const live = await fetch(`${base}/api/live`, { headers: { authorization: `Bearer ${body.token}` } });
		expect(live.status).toBe(200);
	});

	it("rate limits repeated failures with Retry-After", async () => {
		const dir = fs.mkdtempSync(path.join(tmpBase, "rl-"));
		const fx = await authFixture(dir);
		const srv = createServer({ auth: fx.auth, registryDir, host: "127.0.0.1", port: 0, distDir });
		try {
			const url = `http://127.0.0.1:${srv.port}`;
			let res: Response | undefined;
			for (let i = 0; i < 4; i++) {
				res = await login("nope nope nope", url);
				if (res.status === 429) break;
			}
			expect(res!.status).toBe(429);
			expect(await res!.json()).toEqual({ error: "rate limited" });
			expect(Number(res!.headers.get("retry-after"))).toBeGreaterThan(0);
		} finally {
			srv.stop(true);
		}
	});

	it("rejects an expired token", async () => {
		let now = Date.now();
		const store = await AuthStore.load(path.join(tmpBase, "expiry", "auth.json"), () => now);
		await store.setPassword(TEST_PASSWORD);
		const issued = await store.issueToken();
		const srv = createServer({ auth: store, registryDir, host: "127.0.0.1", port: 0, distDir });
		try {
			const req = () =>
				fetch(`http://127.0.0.1:${srv.port}/api/live`, { headers: { authorization: `Bearer ${issued.token}` } });
			expect((await req()).status).toBe(200);
			now += SESSION_TTL_MS + 1;
			const res = await req();
			expect(res.status).toBe(401);
			expect(await res.json()).toEqual({ error: "unauthorized" });
		} finally {
			srv.stop(true);
		}
	});

	it("logout revokes the token", async () => {
		const { token: t } = await auth.issueToken();
		const headers = { authorization: `Bearer ${t}` };
		const out = await fetch(`${base}/api/logout`, { method: "POST", headers });
		expect(out.status).toBe(204);
		expect((await fetch(`${base}/api/live`, { headers })).status).toBe(401);
	});

	it("sends CORS headers to a trusted origin on 401 and 200", async () => {
		const denied = await fetch(`${base}/api/live`, { headers: { origin: ORIGIN } });
		expect(denied.status).toBe(401);
		expect(denied.headers.get("access-control-allow-origin")).toBe(ORIGIN);
		const ok = await fetch(`${base}/api/live`, { headers: { origin: ORIGIN, authorization: `Bearer ${token}` } });
		expect(ok.status).toBe(200);
		expect(ok.headers.get("access-control-allow-origin")).toBe(ORIGIN);
	});

	it("preflight allows the authorization header", async () => {
		const res = await fetch(`${base}/api/live`, {
			method: "OPTIONS",
			headers: {
				origin: ORIGIN,
				"access-control-request-method": "GET",
				"access-control-request-headers": "authorization",
			},
		});
		expect(res.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("authorization");
	});
});

describe("websocket auth", () => {
	function connect(protocols: string[]): Promise<{ opened: boolean; protocol: string }> {
		const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws/${publication.entry.instanceId}`, protocols);
		const done = Promise.withResolvers<{ opened: boolean; protocol: string }>();
		ws.onopen = () => {
			const protocol = ws.protocol;
			ws.close();
			done.resolve({ opened: true, protocol });
		};
		ws.onerror = () => done.resolve({ opened: false, protocol: "" });
		return done.promise;
	}

	it("accepts the token subprotocol and selects only omp-webgui", async () => {
		const r = await connect(["omp-webgui", `omp-auth.${token}`]);
		expect(r.opened).toBe(true);
		expect(r.protocol).toBe("omp-webgui");
		expect(r.protocol).not.toContain(token);
	});

	it("fails before open with a bad token", async () => {
		const r = await connect(["omp-webgui", "omp-auth.not-a-real-token"]);
		expect(r.opened).toBe(false);
	});
});

describe("auth.json", () => {
	it("is 0600 and holds no plaintext token or password", () => {
		const file = path.join(tmpBase, "auth", "auth.json");
		expect(fs.statSync(file).mode & 0o777).toBe(0o600);
		const text = fs.readFileSync(file, "utf8");
		expect(text).not.toContain(token);
		expect(text).not.toContain(TEST_PASSWORD);
	});
});
