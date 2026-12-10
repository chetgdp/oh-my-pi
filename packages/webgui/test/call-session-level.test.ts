import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CallSession } from "../src/lib/call-session";

type PortHandler = ((ev: { data: ArrayBuffer }) => void) | null;

class FakeWebSocket {
	static CONNECTING = 0;
	static OPEN = 1;
	static CLOSED = 3;
	static last: FakeWebSocket | null = null;
	readyState = FakeWebSocket.OPEN;
	binaryType = "blob";
	sent: unknown[] = [];
	onopen: (() => void) | null = null;
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	onclose: ((ev: { code: number; reason: string }) => void) | null = null;
	constructor() {
		FakeWebSocket.last = this;
	}
	send(data: unknown): void {
		this.sent.push(data);
	}
	close(): void {
		this.readyState = FakeWebSocket.CLOSED;
	}
}

const param = { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} };
const node = () => ({ connect() {}, disconnect() {} });

class FakeAudioContext {
	currentTime = 0;
	destination = node();
	audioWorklet = { addModule: async () => {} };
	createMediaStreamSource = node;
	createGain() {
		return { ...node(), gain: { ...param, value: 1 } };
	}
	createOscillator() {
		return { ...node(), type: "", frequency: param, start() {}, stop() {} };
	}
	async resume() {}
	async close() {}
}

let port: { onmessage: PortHandler };
class FakeWorkletNode {
	port: { onmessage: PortHandler } = { onmessage: null };
	connect() {}
	disconnect() {}
	constructor() {
		port = this.port;
	}
}

const KEYS = ["navigator", "AudioContext", "AudioWorkletNode", "WebSocket"] as const;
const g = globalThis as unknown as Record<string, unknown>;
let saved: Record<string, PropertyDescriptor | undefined>;
let savedUrl: { create: unknown; revoke: unknown };

beforeEach(() => {
	saved = {};
	for (const k of KEYS) saved[k] = Object.getOwnPropertyDescriptor(globalThis, k);
	const define = (k: string, value: unknown) =>
		Object.defineProperty(globalThis, k, { value, configurable: true, writable: true });
	define("navigator", { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } });
	define("AudioContext", FakeAudioContext);
	define("AudioWorkletNode", FakeWorkletNode);
	define("WebSocket", FakeWebSocket);
	savedUrl = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
	URL.createObjectURL = () => "blob:worklet";
	URL.revokeObjectURL = () => {};
});

afterEach(() => {
	for (const k of KEYS) {
		const d = saved[k];
		if (d) Object.defineProperty(globalThis, k, d);
		else delete g[k];
	}
	URL.createObjectURL = savedUrl.create as typeof URL.createObjectURL;
	URL.revokeObjectURL = savedUrl.revoke as typeof URL.revokeObjectURL;
	FakeWebSocket.last = null;
});

function sineChunk(): ArrayBuffer {
	const a = new Float32Array(1600);
	for (let i = 0; i < a.length; i++) a[i] = 0.3 * Math.sin((2 * Math.PI * 440 * i) / 16000);
	return a.buffer;
}

async function startedSession(): Promise<{ session: CallSession; ws: FakeWebSocket }> {
	const session = new CallSession({
		url: "ws://localhost/ws/call",
		protocols: [],
		probe: async () => 0,
		onStart() {},
		onSpeechStart() {},
	});
	await session.start();
	const ws = FakeWebSocket.last;
	if (!ws) throw new Error("no websocket");
	ws.onopen?.();
	ws.onmessage?.({ data: JSON.stringify({ type: "ready" }) });
	return { session, ws };
}

async function close(session: CallSession, ws: FakeWebSocket): Promise<void> {
	ws.readyState = FakeWebSocket.CLOSED;
	await session.hangUp();
}

describe("CallSession mute and level", () => {
	test("sends real audio and reports a positive level", async () => {
		const { session, ws } = await startedSession();
		const levels: number[] = [];
		session.onLevel(l => levels.push(l));
		const chunk = sineChunk();
		port.onmessage?.({ data: chunk });
		expect(levels).toHaveLength(1);
		expect(levels[0]).toBeGreaterThan(0.5);
		expect(ws.sent.at(-1)).toBe(chunk);
		await close(session, ws);
	});

	test("muted sends same-length silence and a zero level", async () => {
		const { session, ws } = await startedSession();
		const levels: number[] = [];
		session.onLevel(l => levels.push(l));
		session.setMuted(true);
		const chunk = sineChunk();
		port.onmessage?.({ data: chunk });
		const sent = ws.sent.at(-1);
		expect(sent).toBeInstanceOf(ArrayBuffer);
		expect(sent).not.toBe(chunk);
		const samples = new Float32Array(sent as ArrayBuffer);
		expect(samples.length).toBe(1600);
		expect(samples.every(s => s === 0)).toBe(true);
		expect(levels).toEqual([0]);

		session.setMuted(false);
		port.onmessage?.({ data: chunk });
		expect(ws.sent.at(-1)).toBe(chunk);
		expect(levels[1]).toBeGreaterThan(0);
		await close(session, ws);
	});

	test("setMuted toggles state and notifies subscribers", async () => {
		const { session, ws } = await startedSession();
		let calls = 0;
		session.subscribe(() => calls++);
		expect(session.state.muted).toBe(false);
		session.setMuted(true);
		expect(session.state.muted).toBe(true);
		expect(calls).toBe(1);
		session.setMuted(false);
		expect(session.state.muted).toBe(false);
		expect(calls).toBe(2);
		await close(session, ws);
	});
});
