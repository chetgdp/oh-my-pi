import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Server } from "bun";
import type { SocketData } from "../src/server/call";
import { createServer } from "../src/server/index";
import { authFixture } from "./auth-fixture";

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "webgui-call-"));

/** Fake tstt: says hello, then echoes every frame back unchanged. */
let stt: Server<undefined>;
let server: Server<SocketData>;
let token: string;
let wsBase: string;
/** Resolvers waiting for the fake tstt to see an upstream socket close. */
const sttClosed: (() => void)[] = [];
let sttOpen = 0;
let sttMaxOpen = 0;

interface CallClient {
	ws: WebSocket;
	next: () => Promise<string | ArrayBuffer>;
}

beforeAll(async () => {
	stt = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req, s) {
			return s.upgrade(req, { data: undefined }) ? undefined : new Response("no", { status: 400 });
		},
		websocket: {
			open(ws) {
				sttOpen++;
				sttMaxOpen = Math.max(sttMaxOpen, sttOpen);
				ws.send(JSON.stringify({ type: "hello", models: ["m"], default: "m", web_default: "m", config: {} }));
			},
			message(ws, msg) {
				ws.send(msg);
			},
			close() {
				sttOpen--;
				sttClosed.shift()?.();
			},
		},
	});
	process.env.WEBGUI_STT_URL = `ws://127.0.0.1:${stt.port}/ws`;
	const fx = await authFixture(tmpBase);
	token = fx.token;
	server = createServer({
		auth: fx.auth,
		host: "127.0.0.1",
		port: 0,
		distDir: tmpBase,
		registryDir: path.join(tmpBase, "registry"),
		sessionsDir: path.join(tmpBase, "sessions"),
	});
	wsBase = `ws://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server.stop(true);
	stt.stop(true);
	delete process.env.WEBGUI_STT_URL;
	fs.rmSync(tmpBase, { recursive: true, force: true });
});

/** Opens a call socket and resolves with it and its frame queue once the hello arrived. */
async function openCall(): Promise<CallClient> {
	const ws = new WebSocket(`${wsBase}/ws/call`, ["omp-webgui", `omp-auth.${token}`]);
	ws.binaryType = "arraybuffer";
	const frames: (string | ArrayBuffer)[] = [];
	const waiters: ((f: string | ArrayBuffer) => void)[] = [];
	ws.onmessage = ev => {
		const w = waiters.shift();
		if (w) w(ev.data);
		else frames.push(ev.data);
	};
	const next = (): Promise<string | ArrayBuffer> => {
		if (frames.length > 0) return Promise.resolve(frames.shift()!);
		const { promise, resolve } = Promise.withResolvers<string | ArrayBuffer>();
		waiters.push(resolve);
		return promise;
	};
	const hello = await next();
	expect(JSON.parse(hello as string).type).toBe("hello");
	return { ws, next };
}

function closed(ws: WebSocket): Promise<CloseEvent> {
	const { promise, resolve } = Promise.withResolvers<CloseEvent>();
	ws.addEventListener("close", resolve);
	return promise;
}

describe("/ws/call", () => {
	it("rejects upgrades without a key", async () => {
		const res = await fetch(`http://127.0.0.1:${server.port}/ws/call`, {
			headers: {
				upgrade: "websocket",
				connection: "upgrade",
				"sec-websocket-version": "13",
				"sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
			},
		});
		expect(res.status).toBe(401);
	});

	it("pipes text and binary frames unchanged both ways", async () => {
		const { ws, next } = await openCall();
		expect(ws.protocol).toBe("omp-webgui");
		ws.send(JSON.stringify({ type: "start", model: "m" }));
		expect(await next()).toBe(JSON.stringify({ type: "start", model: "m" }));
		const audio = new Float32Array([0.5, -0.25, 1, 0]);
		ws.send(audio);
		const echoed = await next();
		expect(echoed).toBeInstanceOf(ArrayBuffer);
		expect(Array.from(new Float32Array(echoed as ArrayBuffer))).toEqual(Array.from(audio));
		const done = closed(ws);
		ws.close();
		await done;
	});

	it("a new call replaces an open one without overlapping stt sessions", async () => {
		while (sttOpen > 0) {
			const gone = Promise.withResolvers<void>();
			sttClosed.push(gone.resolve);
			await gone.promise;
		}
		sttMaxOpen = 0;
		const first = await openCall();
		const firstClosed = closed(first.ws);
		const second = await openCall();
		expect((await firstClosed).code).toBe(4000);
		// tstt serves one session; the replacement may connect only after the old one closed.
		expect(sttMaxOpen).toBe(1);
		second.ws.send("ping");
		expect(await second.next()).toBe("ping");
		const done = closed(second.ws);
		second.ws.close();
		await done;
	});

	it("closes the browser with 1011 when stt is down", async () => {
		const saved = process.env.WEBGUI_STT_URL;
		const dead = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("x") });
		const deadPort = dead.port;
		dead.stop(true);
		process.env.WEBGUI_STT_URL = `ws://127.0.0.1:${deadPort}/ws`;
		try {
			const ws = new WebSocket(`${wsBase}/ws/call`, ["omp-webgui", `omp-auth.${token}`]);
			const ev = await closed(ws);
			expect(ev.code).toBe(1011);
			expect(ev.reason).toBe("stt unavailable");
		} finally {
			process.env.WEBGUI_STT_URL = saved;
		}
	});
});
