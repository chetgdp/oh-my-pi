import { afterEach, describe, expect, it } from "bun:test";
import { computeListenerMac, computeMsgMac, newNonce } from "@oh-my-pi/pi-coding-agent/hostlink/crypto";
import {
	type HostlinkListener,
	type ListenerOptions,
	startListenerWithEnv,
} from "@oh-my-pi/pi-coding-agent/hostlink/listener";
import {
	encodeFrame,
	type Frame,
	hexToToken,
	MAX_FRAME_BYTES,
	parseFrame,
} from "@oh-my-pi/pi-coding-agent/hostlink/protocol";
import type { HostlinkEnv } from "@oh-my-pi/pi-coding-agent/hostlink/seams";
import {
	sendMessage,
	sendMessageWithEnv,
	type SendOptions,
	type SendStatus,
} from "@oh-my-pi/pi-coding-agent/hostlink/sender";
import { connectPeer, deferred, ManualClock, type Peer, startFakeServer, testEnv } from "./hostlink-helpers";

const TOKEN = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
const OTHER_TOKEN = Buffer.from("1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100", "hex");
const PEER = "100.64.0.1";
const OTHER = "100.64.0.2";
const LOCAL = "100.64.0.9";

const liveListeners: HostlinkListener[] = [];
afterEach(() => {
	for (const listener of liveListeners.splice(0)) listener.stop();
});

function loopbackConnect(options: Bun.TCPSocketConnectOptions<undefined>): Promise<Bun.Socket> {
	return Bun.connect({ ...options, hostname: "127.0.0.1" });
}

function clockEnv(clock: ManualClock): Partial<HostlinkEnv> {
	return {
		now: () => clock.now(),
		setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
		clearTimeout: timer => clock.clearTimeout(timer),
	};
}

function send(options: Partial<SendOptions> & Pick<SendOptions, "text">, envOverrides: Partial<HostlinkEnv> = {}) {
	return sendMessageWithEnv(testEnv({ connect: loopbackConnect, nonce: () => newNonce(), ...envOverrides }), {
		token: TOKEN,
		peerAddress: PEER,
		port: 1,
		...options,
	});
}

interface ListenerHarness {
	listener: HostlinkListener;
	deliveries: string[];
}

function startListener(
	overrides: Partial<ListenerOptions> = {},
	envOverrides: Partial<HostlinkEnv> = {},
): ListenerHarness {
	const deliveries: string[] = [];
	const env = testEnv({
		listen: options => Bun.listen({ ...options, hostname: "127.0.0.1", port: 0 }),
		remoteAddress: () => PEER,
		nonce: () => newNonce(),
		...envOverrides,
	});
	const result = startListenerWithEnv(env, {
		token: TOKEN,
		peerAddress: PEER,
		port: 0,
		listenerAddress: LOCAL,
		deliver: async text => {
			deliveries.push(text);
		},
		...overrides,
	});
	if (!result.ok) throw new Error(result.reason);
	liveListeners.push(result.listener);
	return { listener: result.listener, deliveries };
}

function challengeLine(token: Buffer, address: string, cnonce: Buffer, snonce: Buffer): string {
	return encodeFrame({
		type: "challenge",
		snonce: snonce.toString("hex"),
		mac: computeListenerMac(token, address, cnonce, snonce).toString("hex"),
	});
}

async function listensHandshake(peer: Peer, cnonce: Buffer): Promise<{ snonce: Buffer; mac: string }> {
	peer.write(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") }));
	const challenge = await peer.frame();
	if (challenge.type !== "challenge") throw new Error("expected challenge");
	return { snonce: hexToToken(challenge.snonce), mac: challenge.mac };
}

describe("hostlink handshake", () => {
	it("T3: a relay to self gets no text and the sender never sends msg", async () => {
		const seen: Frame[] = [];
		const server = startFakeServer(async peer => {
			const hello = await peer.frame();
			seen.push(hello);
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, OTHER, cnonce, Buffer.alloc(32, 3)));
			const next = await peer.frame().catch(() => undefined);
			if (next) seen.push(next);
		});
		expect(await send({ port: server.port, text: "relay" })).toBe("refused");
		expect(seen.map(frame => frame.type)).toEqual(["hello"]);
		server.stop();
	});

	it("T4: refuses every bad message MAC", async () => {
		const harness = startListener();
		const cnonce = Buffer.alloc(32, 5);
		const badMacs: Array<[string, string]> = [
			["wrong", Buffer.alloc(32, 0).toString("hex")],
			["empty", ""],
			["short", "0".repeat(63)],
			["long", "0".repeat(65)],
			["uppercase", "A".repeat(64)],
			["non-hex", "g".repeat(64)],
		];
		for (const [name, mac] of badMacs) {
			const peer = await connectPeer(harness.listener.port);
			await listensHandshake(peer, cnonce);
			peer.write(encodeFrame({ type: "msg", text: "x", mac }));
			expect(await peer.frame(), name).toEqual({ type: "error", code: "refused" });
			await peer.closed;
		}

		const nonString = await connectPeer(harness.listener.port);
		await listensHandshake(nonString, cnonce);
		nonString.write(`${JSON.stringify({ type: "msg", text: "x", mac: 1 })}\n`);
		expect(await nonString.frame()).toEqual({ type: "error", code: "refused" });
		await nonString.closed;

		const oldMsg = await connectPeer(harness.listener.port);
		oldMsg.write(encodeFrame({ type: "msg", text: "x", mac: Buffer.alloc(32, 0).toString("hex") }));
		expect(await oldMsg.frame()).toEqual({ type: "error", code: "refused" });
		await oldMsg.closed;

		const second = await connectPeer(harness.listener.port);
		const { snonce } = await listensHandshake(second, cnonce);
		const text = "first";
		const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, text).toString("hex");
		second.write(encodeFrame({ type: "msg", text, mac }) + encodeFrame({ type: "msg", text, mac }));
		expect(await second.frame()).toEqual({ type: "error", code: "refused" });
		await second.closed;

		expect(harness.deliveries).toEqual([]);
	});

	it("T5: a listener without the token gets no text and no msg frame", async () => {
		const seen: Frame[] = [];
		const server = startFakeServer(async peer => {
			const hello = await peer.frame();
			seen.push(hello);
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(OTHER_TOKEN, PEER, cnonce, Buffer.alloc(32, 4)));
			const next = await peer.frame().catch(() => undefined);
			if (next) seen.push(next);
		});
		expect(await send({ port: server.port, text: "no token" })).toBe("refused");
		expect(seen.map(frame => frame.type)).toEqual(["hello"]);
		server.stop();
	});

	it("T6: a wrong receipt MAC gives unknown", async () => {
		const server = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			const snonce = Buffer.alloc(32, 3);
			peer.write(challengeLine(TOKEN, PEER, cnonce, snonce));
			const msg = await peer.frame();
			if (msg.type !== "msg") return;
			peer.write(encodeFrame({ type: "receipt", status: "accepted", mac: Buffer.alloc(32, 0).toString("hex") }));
		});
		expect(await send({ port: server.port, text: "receipt" })).toBe("unknown");
		server.stop();
	});

	it("T7: a reflected MAC of another label is refused in both directions", async () => {
		const harness = startListener();
		const peer = await connectPeer(harness.listener.port);
		const cnonce = Buffer.alloc(32, 6);
		const { mac } = await listensHandshake(peer, cnonce);
		peer.write(encodeFrame({ type: "msg", text: "reflected", mac }));
		expect(await peer.frame()).toEqual({ type: "error", code: "refused" });
		await peer.closed;
		expect(harness.deliveries).toEqual([]);

		const server = startFakeServer(async fake => {
			const hello = await fake.frame();
			if (hello.type !== "hello") return;
			const clientNonce = hexToToken(hello.cnonce);
			const snonce = Buffer.alloc(32, 4);
			fake.write(challengeLine(TOKEN, PEER, clientNonce, snonce));
			const msg = await fake.frame();
			if (msg.type !== "msg") return;
			const reflected = computeMsgMac(TOKEN, PEER, snonce, clientNonce, msg.text);
			fake.write(encodeFrame({ type: "receipt", status: "accepted", mac: reflected.toString("hex") }));
		});
		expect(await send({ port: server.port, text: "reflected" })).toBe("unknown");
		server.stop();
	});
});

describe("hostlink sender statuses", () => {
	it("returns invalid_text before connecting", async () => {
		let connected = false;
		const status = await send(
			{ port: 1, text: " \t" },
			{
				connect: async () => {
					connected = true;
					throw new Error("must not connect");
				},
			},
		);
		expect(status).toBe("invalid_text");
		expect(connected).toBe(false);
	});

	it("returns not_configured for a wrong token or a non-tailnet peer address", async () => {
		expect(await send({ port: 1, text: "x", token: Buffer.alloc(31) })).toBe("not_configured");
		expect(await send({ port: 1, text: "x", peerAddress: "8.8.8.8" })).toBe("not_configured");
	});

	it("returns peer_offline at the 3 s connect deadline and when connect rejects", async () => {
		const clock = new ManualClock();
		const pending = send({ port: 1, text: "x" }, { ...clockEnv(clock), connect: () => new Promise(() => {}) });
		clock.tick(3000);
		expect(await pending).toBe("peer_offline");

		expect(await send({ port: 1, text: "x" }, { connect: () => Promise.reject(new Error("ECONNREFUSED")) })).toBe(
			"peer_offline",
		);
	});

	it("refuses a malformed first frame and a non-challenge first frame", async () => {
		const malformed = startFakeServer(peer => {
			peer.write("not json\n");
		});
		expect(await send({ port: malformed.port, text: "x" })).toBe("refused");
		malformed.stop();

		const nonChallenge = startFakeServer(peer => {
			peer.write(encodeFrame({ type: "hello", cnonce: Buffer.alloc(32, 1).toString("hex") }));
		});
		expect(await send({ port: nonChallenge.port, text: "x" })).toBe("refused");
		nonChallenge.stop();
	});

	it("maps error frames before the text and gives unknown after it", async () => {
		const cases: Array<["busy" | "refused" | "invalid_text", SendStatus]> = [
			["busy", "busy"],
			["refused", "refused"],
			["invalid_text", "refused"],
		];
		for (const [code, expected] of cases) {
			const server = startFakeServer(peer => {
				peer.write(encodeFrame({ type: "error", code }));
			});
			expect(await send({ port: server.port, text: "x" }), code).toBe(expected);
			server.stop();
		}

		const afterText = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 7)));
			await peer.frame();
			peer.write(encodeFrame({ type: "error", code: "busy" }));
		});
		expect(await send({ port: afterText.port, text: "x" })).toBe("unknown");
		afterText.stop();
	});

	it("treats an unexpected frame after the text as unknown", async () => {
		const server = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 13)));
			await peer.frame();
			peer.write(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") }));
		});
		expect(await send({ port: server.port, text: "x" })).toBe("unknown");
		server.stop();
	});
});

describe("hostlink deadlines", () => {
	it("T16: a silent listener gives refused before the text and unknown after it", async () => {
		const accepted = deferred<void>();
		const silent = startFakeServer(() => accepted.resolve());
		const clock = new ManualClock();
		const before = send({ port: silent.port, text: "before" }, clockEnv(clock));
		await accepted.promise;
		clock.tick(10_000);
		expect(await before).toBe("refused");
		silent.stop();

		const sent = deferred<void>();
		const after = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 8)));
			const msg = await peer.frame();
			if (msg.type === "msg") sent.resolve();
		});
		const clock2 = new ManualClock();
		const later = send({ port: after.port, text: "after" }, clockEnv(clock2));
		await sent.promise;
		clock2.tick(10_000);
		expect(await later).toBe("unknown");
		after.stop();
	});
});

describe("hostlink cut points and abort", () => {
	it("T17: cuts before the text give refused and cuts after it give unknown", async () => {
		const beforeHello = startFakeServer(peer => peer.end());
		expect(await send({ port: beforeHello.port, text: "cut" })).toBe("refused");
		beforeHello.stop();

		const inChallenge = startFakeServer(async peer => {
			await peer.frame();
			peer.write('{"type":"challenge"');
			peer.end();
		});
		expect(await send({ port: inChallenge.port, text: "cut" })).toBe("refused");
		inChallenge.stop();

		const beforeMsg = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			peer.write(
				encodeFrame({
					type: "challenge",
					snonce: Buffer.alloc(32, 10).toString("hex"),
					mac: Buffer.alloc(32, 0).toString("hex"),
				}),
			);
			peer.end();
		});
		expect(await send({ port: beforeMsg.port, text: "cut" })).toBe("refused");
		beforeMsg.stop();

		const inMsg = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 11)));
			await peer.nextData();
			peer.end();
		});
		expect(await send({ port: inMsg.port, text: "cut" })).toBe("unknown");
		inMsg.stop();

		const beforeReceipt = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 14)));
			await peer.frame();
			peer.end();
		});
		expect(await send({ port: beforeReceipt.port, text: "cut" })).toBe("unknown");
		beforeReceipt.stop();

		const inReceipt = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 12)));
			await peer.frame();
			peer.write('{"type":"receipt","status":"accepted"');
			peer.end();
		});
		expect(await send({ port: inReceipt.port, text: "cut" })).toBe("unknown");
		inReceipt.stop();
	});

	it("an aborted signal gives refused before the text and unknown after it", async () => {
		let connected = false;
		const already = new AbortController();
		already.abort();
		expect(
			await send(
				{ port: 1, text: "x", signal: already.signal },
				{
					connect: async () => {
						connected = true;
						throw new Error("must not connect");
					},
				},
			),
		).toBe("refused");
		expect(connected).toBe(false);

		const sent = deferred<void>();
		const afterText = startFakeServer(async peer => {
			const hello = await peer.frame();
			if (hello.type !== "hello") return;
			const cnonce = hexToToken(hello.cnonce);
			peer.write(challengeLine(TOKEN, PEER, cnonce, Buffer.alloc(32, 15)));
			const msg = await peer.frame();
			if (msg.type === "msg") sent.resolve();
		});
		const controller = new AbortController();
		const pending = send({ port: afterText.port, text: "x", signal: controller.signal });
		await sent.promise;
		controller.abort();
		expect(await pending).toBe("unknown");
		afterText.stop();

		const accepted = deferred<void>();
		const silent = startFakeServer(() => accepted.resolve());
		const beforeText = new AbortController();
		const waiting = send({ port: silent.port, text: "x", signal: beforeText.signal });
		await accepted.promise;
		beforeText.abort();
		expect(await waiting).toBe("refused");
		silent.stop();
	});

	it("delivers accepted and not_delivered through the real listener", async () => {
		const harness = startListener();
		expect(await send({ port: harness.listener.port, peerAddress: LOCAL, text: "round trip" })).toBe("accepted");
		expect(harness.deliveries).toEqual(["round trip"]);

		const rejecting = startListener({
			deliver: async () => {
				throw new Error("session disposed");
			},
		});
		expect(await send({ port: rejecting.listener.port, peerAddress: LOCAL, text: "nope" })).toBe("not_delivered");
		expect(rejecting.deliveries).toEqual([]);
	});
});

class FakeClientSocket {
	readonly written: string[] = [];
	ended = false;
	terminated = false;
	terminateThrows = false;
	endThrows = false;
	timeouts: number[] = [];

	write(data: Uint8Array | string): number {
		const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
		this.written.push(text);
		return text.length;
	}

	end(): void {
		this.ended = true;
		if (this.endThrows) throw new Error("end");
	}

	terminate(): void {
		this.terminated = true;
		if (this.terminateThrows) throw new Error("terminate");
	}

	timeout(seconds: number): void {
		this.timeouts.push(seconds);
	}
}

interface ConnectHandlers {
	open(socket: Bun.Socket): void;
	data(socket: Bun.Socket, chunk: Uint8Array): void;
	drain(): void;
	close(): void;
	error(): void;
	timeout(socket: Bun.Socket): void;
}

function fakeSenderEnv(clock: ManualClock, socket: FakeClientSocket) {
	let handlers: ConnectHandlers | undefined;
	const env = testEnv({
		...clockEnv(clock),
		connect: options => {
			handlers = options.socket as unknown as ConnectHandlers;
			return Promise.resolve(socket as unknown as Bun.Socket);
		},
	});
	return {
		env,
		handlers: () => {
			if (handlers === undefined) throw new Error("connect was not called");
			return handlers;
		},
	};
}

describe("hostlink sender failure paths", () => {
	it("the production entry point keeps the invalid text fast path", async () => {
		expect(await sendMessage({ token: TOKEN, peerAddress: PEER, port: 1, text: " " })).toBe("invalid_text");
	});

	it("closes a connection that opens after the connect deadline", async () => {
		const clock = new ManualClock();
		const socket = new FakeClientSocket();
		// A terminate that throws must not escape the late-open branch.
		socket.terminateThrows = true;
		const { env, handlers } = fakeSenderEnv(clock, socket);
		const pending = sendMessageWithEnv(env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		clock.tick(3000);
		expect(await pending).toBe("peer_offline");
		expect(() => handlers().open(socket as unknown as Bun.Socket)).not.toThrow();
		// A settled send terminates the late connection instead of holding an fd.
		expect(socket.terminated).toBe(true);

		const second = new FakeClientSocket();
		const other = fakeSenderEnv(new ManualClock(), second);
		const late = sendMessageWithEnv(other.env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		(other.env.clearTimeout as (timer: unknown) => void)({ id: 0 });
		expect(late).toBeDefined();
		second.end();
	});

	it("terminates at the write timeout: refused before the text and unknown after it", async () => {
		const before = new FakeClientSocket();
		// A terminate that throws must not change the status.
		before.terminateThrows = true;
		const beforeEnv = fakeSenderEnv(new ManualClock(), before);
		const pending = sendMessageWithEnv(beforeEnv.env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		beforeEnv.handlers().open(before as unknown as Bun.Socket);
		beforeEnv.handlers().timeout(before as unknown as Bun.Socket);
		expect(await pending).toBe("refused");
		expect(before.terminated).toBe(true);

		const after = new FakeClientSocket();
		const afterEnv = fakeSenderEnv(new ManualClock(), after);
		const pending2 = sendMessageWithEnv(afterEnv.env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		afterEnv.handlers().open(after as unknown as Bun.Socket);
		afterEnv
			.handlers()
			.data(
				after as unknown as Bun.Socket,
				Buffer.from(challengeLine(TOKEN, PEER, Buffer.alloc(32), Buffer.alloc(32, 5))),
			);
		afterEnv.handlers().timeout(after as unknown as Bun.Socket);
		expect(await pending2).toBe("unknown");
		expect(after.terminated).toBe(true);
	});

	it("refuses an over-long line from the listener", async () => {
		const clock = new ManualClock();
		const socket = new FakeClientSocket();
		const { env, handlers } = fakeSenderEnv(clock, socket);
		const pending = sendMessageWithEnv(env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		handlers().open(socket as unknown as Bun.Socket);
		handlers().data(socket as unknown as Bun.Socket, new Uint8Array(MAX_FRAME_BYTES + 1));
		expect(await pending).toBe("refused");
	});

	it("drains through the writer and maps socket errors", async () => {
		const clock = new ManualClock();
		const socket = new FakeClientSocket();
		const { env, handlers } = fakeSenderEnv(clock, socket);
		const pending = sendMessageWithEnv(env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		handlers().open(socket as unknown as Bun.Socket);
		handlers().drain();
		handlers().error();
		expect(await pending).toBe("refused");

		const clock2 = new ManualClock();
		const early = new FakeClientSocket();
		const other = fakeSenderEnv(clock2, early);
		const waiting = sendMessageWithEnv(other.env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" });
		other.handlers().error();
		expect(await waiting).toBe("peer_offline");
	});

	it("turns a synchronous connect throw into peer_offline", async () => {
		const env = testEnv({
			connect: () => {
				throw new Error("boom");
			},
		});
		expect(await sendMessageWithEnv(env, { token: TOKEN, peerAddress: PEER, port: 1, text: "x" })).toBe(
			"peer_offline",
		);
	});
});

interface TransportHandlers {
	open(socket: Bun.Socket): void;
	data(socket: Bun.Socket, chunk: Uint8Array): void;
	drain(socket: Bun.Socket): void;
	close(socket: Bun.Socket): void;
}

/** One end of an in-memory TCP pipe whose writes accept at most `maxWrite` bytes. */
class TransportEnd {
	peer!: TransportEnd;
	handlers!: { data(chunk: Uint8Array): void; drain(): void; close(): void };
	readonly accepted: Buffer[] = [];
	shorts = 0;

	constructor(private readonly maxWrite: number) {}

	asSocket(): Bun.Socket {
		return this as unknown as Bun.Socket;
	}

	write(data: Uint8Array | string): number {
		const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
		const take = Math.min(this.maxWrite, bytes.length);
		this.accepted.push(bytes.subarray(0, take));
		// Deliver on a later microtask: a synchronous peer callback would reenter the
		// writer that is still inspecting this write's return value.
		if (take > 0) {
			const chunk = bytes.subarray(0, take);
			queueMicrotask(() => this.peer.handlers.data(chunk));
		}
		if (take < bytes.length) {
			this.shorts++;
			// The remainder is flushed from the peer's drain event, as on a real socket.
			queueMicrotask(() => this.handlers.drain());
		}
		return take;
	}

	end(): void {
		queueMicrotask(() => this.peer.handlers.close());
	}

	// In-memory pipe: closing and timeouts are observed on the peer side only.
	terminate(): void {}
	timeout(): void {}
}

describe("hostlink short writes", () => {
	it("T24: a 16384-byte quote text through 4 KiB writes is delivered once", async () => {
		const text = '"'.repeat(16_384);
		const deliveries: string[] = [];
		let listenerEnd: TransportEnd | undefined;
		let listenerSocketHandlers: TransportHandlers | undefined;
		const fakeServer = {
			port: 0,
			hostname: LOCAL,
			stop: () => {},
			ref: () => {},
			unref: () => {},
			reload: () => {},
			data: undefined,
		} as unknown as Bun.TCPSocketListener<undefined>;
		const listenerEnv = testEnv({
			listen: options => {
				const handlers = options.socket as unknown as TransportHandlers;
				const end = new TransportEnd(4096);
				end.handlers = {
					data: chunk => handlers.data(end.asSocket(), chunk),
					drain: () => handlers.drain(end.asSocket()),
					close: () => handlers.close(end.asSocket()),
				};
				listenerEnd = end;
				listenerSocketHandlers = handlers;
				return fakeServer;
			},
			remoteAddress: () => PEER,
			nonce: () => newNonce(),
		});
		const started = startListenerWithEnv(listenerEnv, {
			token: TOKEN,
			peerAddress: PEER,
			port: 0,
			listenerAddress: LOCAL,
			deliver: async value => {
				deliveries.push(value);
			},
		});
		if (!started.ok) throw new Error(started.reason);
		liveListeners.push(started.listener);

		let clientHandlers: ConnectHandlers | undefined;
		const clientEnd = new TransportEnd(4096);
		const listenerTransport = listenerEnd;
		if (listenerTransport === undefined) throw new Error("the listener did not bind");
		clientEnd.peer = listenerTransport;
		listenerTransport.peer = clientEnd;
		const senderEnv = testEnv({
			connect: options => {
				clientHandlers = options.socket as unknown as ConnectHandlers;
				const handlers = clientHandlers;
				clientEnd.handlers = {
					data: chunk => handlers.data(clientEnd.asSocket(), chunk),
					drain: () => handlers.drain(),
					close: () => handlers.close(),
				};
				queueMicrotask(() => {
					if (listenerSocketHandlers === undefined) throw new Error("the listener socket is missing");
					listenerSocketHandlers.open(clientEnd.peer.asSocket());
					handlers.open(clientEnd.asSocket());
				});
				return Promise.resolve(clientEnd.asSocket());
			},
			nonce: () => newNonce(),
		});

		expect(await sendMessageWithEnv(senderEnv, { token: TOKEN, peerAddress: LOCAL, port: 0, text })).toBe("accepted");
		expect(deliveries).toEqual([text]);
		expect(listenerEnd).toBeDefined();
		// The msg frame needed more than one write and was still delivered whole.
		expect(clientEnd.shorts).toBeGreaterThan(0);

		let msg: Frame | undefined;
		for (const line of Buffer.concat(clientEnd.accepted).toString("utf8").split("\n")) {
			if (line.length === 0) continue;
			const parsed = parseFrame(Buffer.from(line));
			if (parsed.ok && parsed.frame.type === "msg") msg = parsed.frame;
		}
		if (msg === undefined || msg.type !== "msg") throw new Error("no msg frame crossed");
		expect(msg.text).toBe(text);
		expect(Buffer.byteLength(msg.text, "utf8")).toBe(16_384);
	});
});
