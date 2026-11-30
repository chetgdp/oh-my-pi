import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	resolveBindAddress,
	resolveBindAddressWithEnv,
	systemTailscaleEnv,
	type TailscaleEnv,
} from "@oh-my-pi/pi-coding-agent/hostlink/address";
import { HostlinkAssertionError } from "@oh-my-pi/pi-coding-agent/hostlink/assert";
import { computeMsgMac, newNonce } from "@oh-my-pi/pi-coding-agent/hostlink/crypto";
import {
	type HostlinkListener,
	type ListenerOptions,
	startListener,
	startListenerWithEnv,
} from "@oh-my-pi/pi-coding-agent/hostlink/listener";
import {
	checkText,
	encodeFrame,
	type Frame,
	hexToToken,
	parseFrame,
} from "@oh-my-pi/pi-coding-agent/hostlink/protocol";
import type { HostlinkEnv } from "@oh-my-pi/pi-coding-agent/hostlink/seams";
import { ALLOWED_TRANSITIONS, LinkStateMachine } from "@oh-my-pi/pi-coding-agent/hostlink/state-machine";
import {
	connectHalfOpen,
	connectPeer,
	deferred,
	ManualClock,
	mulberry32,
	type Peer,
	testEnv,
	yieldTurn,
} from "./hostlink-helpers";

function bindEnv(run: TailscaleEnv["run"], clock?: ManualClock, timeoutMs = 2000): TailscaleEnv {
	return {
		...systemTailscaleEnv,
		clock: clock ?? systemTailscaleEnv.clock,
		timeoutMs,
		binary: "tailscale",
		run,
	};
}

const TOKEN = Buffer.from("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f", "hex");
const PEER = "100.64.0.1";
const OTHER = "100.64.0.2";
const LOCAL = "100.64.0.9";

const liveListeners: HostlinkListener[] = [];
afterEach(() => {
	for (const listener of liveListeners.splice(0)) listener.stop();
});

interface Harness {
	listener: HostlinkListener;
	logs: string[];
	notices: string[];
	deliveries: string[];
}

function fakeServer(): Bun.TCPSocketListener<undefined> {
	return {
		port: 0,
		hostname: LOCAL,
		stop: () => {},
		ref: () => {},
		unref: () => {},
		reload: () => {},
		data: undefined,
	} as unknown as Bun.TCPSocketListener<undefined>;
}

function listenLoopback(options: Bun.TCPSocketListenOptions<undefined>): Bun.TCPSocketListener<undefined> {
	return Bun.listen({ ...options, hostname: "127.0.0.1", port: 0 });
}

function start(overrides: Partial<ListenerOptions> = {}, envOverrides: Partial<HostlinkEnv> = {}): Harness {
	const logs: string[] = [];
	const notices: string[] = [];
	const deliveries: string[] = [];
	const env = testEnv({
		listen: listenLoopback,
		remoteAddress: () => PEER,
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
		log: line => logs.push(line),
		notice: message => notices.push(message),
		...overrides,
	});
	if (!result.ok) throw new Error(result.reason);
	liveListeners.push(result.listener);
	return { listener: result.listener, logs, notices, deliveries };
}

async function handshake(peer: Peer, cnonce: Buffer): Promise<{ snonce: Buffer; mac: string }> {
	peer.write(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") }));
	const challenge = await peer.frame();
	if (challenge.type !== "challenge") throw new Error("expected challenge");
	return { snonce: hexToToken(challenge.snonce), mac: challenge.mac };
}

async function sendWithMac(peer: Peer, cnonce: Buffer, text: string): Promise<Frame> {
	const { snonce } = await handshake(peer, cnonce);
	const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, text);
	peer.write(encodeFrame({ type: "msg", text, mac: mac.toString("hex") }));
	return peer.frame();
}

/**
 * Watchdog for platform work: a real-timer bound so a broken run fails with
 * its run index instead of hanging the file. The listener's forced close is a
 * real Bun socket timeout, so fake timers cannot drive this wait.
 */
async function settle(promise: Promise<unknown>, ms: number): Promise<boolean> {
	const timeout = Promise.withResolvers<boolean>();
	const handle = setTimeout(() => timeout.resolve(false), ms);
	const done = promise.then(
		() => true,
		() => true,
	);
	const result = await Promise.race([done, timeout.promise]);
	clearTimeout(handle);
	return result;
}

describe("hostlink bind address", () => {
	it("T1: binds only one tailnet IPv4 address and calls listen with it", async () => {
		const cases: Array<[string, string | null]> = [
			["100.64.0.1\n", "100.64.0.1"],
			["", null],
			["100.64.0.1\n100.64.0.2\n", null],
			["Warning: tailscale is not running\n100.64.0.1\n", null],
			["0.0.0.0\n", null],
			["127.0.0.1\n", null],
			["8.8.8.8\n", null],
			["100.64.0.256\n", null],
		];
		for (const [output, expected] of cases) {
			const resolved = await resolveBindAddressWithEnv(bindEnv(async () => ({ code: 0, stdout: output })));
			if (expected === null) {
				expect(resolved.ok, output).toBe(false);
				continue;
			}
			if (!resolved.ok) throw new Error(resolved.reason);
			expect(resolved.address).toBe(expected);
			const calls: Array<{ hostname: string; exclusive: boolean | undefined }> = [];
			const env = testEnv({
				listen: options => {
					calls.push({ hostname: options.hostname, exclusive: options.exclusive });
					return fakeServer();
				},
			});
			const result = startListenerWithEnv(env, {
				token: TOKEN,
				peerAddress: OTHER,
				port: 0,
				listenerAddress: resolved.address,
				deliver: async () => {},
			});
			expect(result.ok).toBe(true);
			expect(calls).toEqual([{ hostname: expected, exclusive: true }]);
			if (result.ok) result.listener.stop();
		}

		expect((await resolveBindAddressWithEnv(bindEnv(async () => ({ code: 1, stdout: "" })))).ok).toBe(false);
	});

	it("T1: refuses an invalid or equal peer address and never calls listen", () => {
		const cases: Array<[string, string, string]> = [
			["127.0.0.1", PEER, "hostlink off: assertion bind_address"],
			[LOCAL, "8.8.8.8", "hostlink off: peer address is not a tailnet address"],
			[LOCAL, LOCAL, "hostlink off: peer address is the local address"],
		];
		for (const [listenerAddress, peerAddress, notice] of cases) {
			const calls: string[] = [];
			const notices: string[] = [];
			const env = testEnv({
				listen: options => {
					calls.push(options.hostname);
					return fakeServer();
				},
			});
			const result = startListenerWithEnv(env, {
				token: TOKEN,
				peerAddress,
				port: 0,
				listenerAddress,
				deliver: async () => {},
				notice: message => notices.push(message),
			});
			expect(result.ok).toBe(false);
			expect(calls).toEqual([]);
			expect(notices).toEqual([notice]);
		}
	});

	it("T1: reports a spawn failure", async () => {
		expect(await resolveBindAddressWithEnv(bindEnv(() => Promise.reject(new Error("ENOENT"))))).toEqual({
			ok: false,
			reason: "spawn",
		});
	});

	it("T1: keeps the timeout when the runner resolves after the deadline", async () => {
		const clock = new ManualClock();
		let finishRun!: (result: { code: number; stdout: string }) => void;
		const pending = resolveBindAddressWithEnv(
			bindEnv(
				() =>
					new Promise(resolve => {
						finishRun = resolve;
					}),
				clock,
			),
		);
		clock.tick(2000);
		finishRun({ code: 0, stdout: "100.64.0.1\n" });
		expect(await pending).toEqual({ ok: false, reason: "timeout" });
	});

	it("T1: kills a hung tailscale call at the 2 s deadline", async () => {
		const clock = new ManualClock();
		let aborted = false;
		const pending = resolveBindAddressWithEnv(
			bindEnv(signal => {
				signal.addEventListener("abort", () => {
					aborted = true;
				});
				return new Promise(() => {});
			}, clock),
		);
		clock.tick(2000);
		expect(await pending).toEqual({ ok: false, reason: "timeout" });
		expect(aborted).toBe(true);
	});
});

describe("hostlink listener", () => {
	it("accepts a valid message, writes the receipt, and delivers it once", async () => {
		const harness = start();
		const peer = await connectPeer(harness.listener.port);
		const cnonce = Buffer.alloc(32, 7);
		const frame = await sendWithMac(peer, cnonce, "hello peer");
		expect(frame).toMatchObject({ type: "receipt", status: "accepted" });
		expect(harness.deliveries).toEqual(["hello peer"]);
		await peer.closed;
	});

	it("T2: a non-peer connection gets no reply even while a peer connection is active", async () => {
		let connections = 0;
		const harness = start({}, { remoteAddress: () => (connections++ === 0 ? PEER : OTHER) });
		const first = await connectPeer(harness.listener.port);
		const cnonce = Buffer.alloc(32, 7);
		const { snonce } = await handshake(first, cnonce);

		const second = await connectPeer(harness.listener.port);
		await second.closed;
		expect(second.rawText).toBe("");
		expect(harness.logs).toContain("hostlink refused address from 100.64.0.2");

		const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, "after");
		first.write(encodeFrame({ type: "msg", text: "after", mac: mac.toString("hex") }));
		expect(await first.frame()).toMatchObject({ type: "receipt", status: "accepted" });
		expect(harness.deliveries).toEqual(["after"]);
	});

	it("T15: answers busy to a second peer connection and delivers only the first", async () => {
		const gate = deferred<void>();
		const delivered = deferred<string>();
		const deliveries: string[] = [];
		const harness = start({
			deliver: text => {
				deliveries.push(text);
				delivered.resolve(text);
				return gate.promise;
			},
		});
		const first = await connectPeer(harness.listener.port);
		const cnonce = Buffer.alloc(32, 7);
		const { snonce } = await handshake(first, cnonce);
		const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, "first");
		first.write(encodeFrame({ type: "msg", text: "first", mac: mac.toString("hex") }));
		expect(await delivered.promise).toBe("first");
		expect(harness.listener.isInOperation()).toBe(true);

		const second = await connectPeer(harness.listener.port);
		expect(await second.frame()).toEqual({ type: "error", code: "busy" });
		await second.closed;

		gate.resolve();
		expect(await first.frame()).toMatchObject({ type: "receipt", status: "accepted" });
		expect(deliveries).toEqual(["first"]);
	});

	it("T21: logs at most 10 refusals per minute", async () => {
		const harness = start({}, { remoteAddress: () => OTHER });
		for (let i = 0; i < 20; i++) {
			const peer = await connectPeer(harness.listener.port);
			await peer.closed;
		}
		expect(harness.logs).toHaveLength(10);
	});

	it("T22: an assertion failure stops the listener, notices once, and a new start binds again", async () => {
		const harness = start({}, { nonce: () => Buffer.alloc(31) });
		const peer = await connectPeer(harness.listener.port);
		peer.write(encodeFrame({ type: "hello", cnonce: Buffer.alloc(32, 1).toString("hex") }));
		await peer.closed;
		expect(harness.listener.isInOperation()).toBe(false);
		expect(harness.notices).toEqual(["hostlink off: assertion nonce_length"]);
		const restarted = start();
		expect(restarted.listener.isInOperation()).toBe(true);
	});

	it("T14: a rejected delivery gives not_delivered and one log line", async () => {
		const harness = start({
			deliver: async () => {
				throw new Error("session disposed");
			},
		});
		const peer = await connectPeer(harness.listener.port);
		const frame = await sendWithMac(peer, Buffer.alloc(32, 3), "reject");
		expect(frame).toMatchObject({ type: "receipt", status: "not_delivered" });
		expect(harness.logs).toEqual(["hostlink delivery rejected"]);
		expect(harness.deliveries).toEqual([]);
	});

	it("T14: a delivery still pending at the deadline closes with no receipt", async () => {
		const clock = new ManualClock();
		const delivered = deferred<void>();
		const harness = start(
			{
				deliver: () => {
					delivered.resolve();
					return new Promise(() => {});
				},
			},
			{
				now: () => clock.now(),
				setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
				clearTimeout: timer => clock.clearTimeout(timer),
			},
		);
		const peer = await connectPeer(harness.listener.port);
		const cnonce = Buffer.alloc(32, 9);
		const { snonce } = await handshake(peer, cnonce);
		const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, "deadline");
		peer.write(encodeFrame({ type: "msg", text: "deadline", mac: mac.toString("hex") }));
		await delivered.promise;
		clock.tick(5000);
		await peer.closed;
		expect(peer.rawText).not.toContain("receipt");
		expect(harness.logs).toContain("hostlink refused admission_deadline from 100.64.0.1");
	});

	it("refuses blank and over-long text with invalid_text and no delivery", async () => {
		const harness = start();
		for (const text of ["   ", "a".repeat(16_385)]) {
			const peer = await connectPeer(harness.listener.port);
			const frame = await sendWithMac(peer, Buffer.alloc(32, 4), text);
			expect(frame).toEqual({ type: "error", code: "invalid_text" });
			await peer.closed;
		}
		expect(harness.deliveries).toEqual([]);
	});

	it("T8: refuses a line over the frame limit", async () => {
		const harness = start();
		const peer = await connectPeer(harness.listener.port);
		peer.write("a".repeat(131_073));
		expect(await peer.frame()).toEqual({ type: "error", code: "refused" });
		await peer.closed;
	});

	it("T17: reports a bind failure once", () => {
		const notices: string[] = [];
		const env = testEnv({
			listen: () => {
				throw new Error("EADDRINUSE");
			},
		});
		const result = startListenerWithEnv(env, {
			token: TOKEN,
			peerAddress: PEER,
			port: 0,
			listenerAddress: LOCAL,
			deliver: async () => {},
			notice: message => notices.push(message),
		});
		expect(result.ok).toBe(false);
		expect(notices).toEqual(["hostlink off: bind failed"]);
	});

	it("T11: never logs the token, nonces, MACs, or text", async () => {
		const harness = start();
		const first = await connectPeer(harness.listener.port);
		const cnonce = Buffer.alloc(32, 9);
		const { snonce, mac } = await handshake(first, cnonce);
		const text = "secret text";
		first.write(encodeFrame({ type: "msg", text, mac: Buffer.alloc(32, 0).toString("hex") }));
		await first.closed;

		const second = await connectPeer(harness.listener.port);
		expect(await sendWithMac(second, Buffer.alloc(32, 8), text)).toMatchObject({
			type: "receipt",
			status: "accepted",
		});

		const forbidden = [
			TOKEN.toString("hex"),
			TOKEN.toString("base64"),
			TOKEN.toString("latin1"),
			cnonce.toString("hex"),
			snonce.toString("hex"),
			mac,
			text,
		];
		for (const line of [...harness.logs, ...harness.notices]) {
			for (const value of forbidden) expect(line).not.toContain(value);
		}
	});

	it("T22: stop is idempotent and closes the listener", () => {
		const harness = start();
		harness.listener.stop();
		expect(harness.listener.isInOperation()).toBe(false);
		harness.listener.stop();
		expect(harness.listener.isInOperation()).toBe(false);
	});
});

describe("hostlink trailing bytes", () => {
	it("T9: refuses a line after msg before injection and ignores bytes after injection starts", async () => {
		const before = start();
		const peer = await connectPeer(before.listener.port);
		const cnonce = Buffer.alloc(32, 11);
		peer.write(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") }));
		const challenge = await peer.frame();
		if (challenge.type !== "challenge") throw new Error("expected challenge");
		const mac = computeMsgMac(TOKEN, LOCAL, hexToToken(challenge.snonce), cnonce, "trailing");
		peer.write(
			encodeFrame({ type: "msg", text: "trailing", mac: mac.toString("hex") }) +
				encodeFrame({ type: "error", code: "busy" }),
		);
		expect(await peer.frame()).toEqual({ type: "error", code: "refused" });
		await peer.closed;
		expect(before.deliveries).toEqual([]);
		expect(before.logs).toContain("hostlink refused trailing from 100.64.0.1");

		const gate = deferred<void>();
		const afterDeliveries: string[] = [];
		const after = start({
			deliver: text => {
				afterDeliveries.push(text);
				return gate.promise;
			},
		});
		const second = await connectPeer(after.listener.port);
		const cnonce2 = Buffer.alloc(32, 12);
		const { snonce } = await handshake(second, cnonce2);
		const mac2 = computeMsgMac(TOKEN, LOCAL, snonce, cnonce2, "kept");
		second.write(encodeFrame({ type: "msg", text: "kept", mac: mac2.toString("hex") }));
		while (afterDeliveries.length === 0) await yieldTurn();
		// Injection has started: these bytes are ignored, not refused.
		second.write(encodeFrame({ type: "error", code: "busy" }));
		gate.resolve();
		expect(await second.frame()).toMatchObject({ type: "receipt", status: "accepted" });
		expect(afterDeliveries).toEqual(["kept"]);
		expect(after.logs.some(line => line.includes("trailing"))).toBe(false);
	});
});

describe("hostlink replay", () => {
	it("T4: a recorded msg from the same cnonce fails on a fresh connection", async () => {
		const harness = start({}, { nonce: () => newNonce() });
		const cnonce = Buffer.alloc(32, 5);
		const text = "replay me";
		const first = await connectPeer(harness.listener.port);
		const { snonce } = await handshake(first, cnonce);
		const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, text);
		const line = encodeFrame({ type: "msg", text, mac: mac.toString("hex") });
		first.write(line);
		expect(await first.frame()).toMatchObject({ type: "receipt", status: "accepted" });
		expect(harness.deliveries).toEqual([text]);

		const second = await connectPeer(harness.listener.port);
		const next = await handshake(second, cnonce);
		expect(next.snonce.toString("hex")).not.toBe(snonce.toString("hex"));
		second.write(line);
		expect(await second.frame()).toEqual({ type: "error", code: "refused" });
		await second.closed;
		expect(harness.deliveries).toEqual([text]);
	});
});

function framesOf(raw: string): Frame[] {
	const frames: Frame[] = [];
	for (const line of raw.split("\n")) {
		if (line.length === 0) continue;
		const parsed = parseFrame(Buffer.from(line));
		if (parsed.ok) frames.push(parsed.frame);
	}
	return frames;
}

function randomBytes(random: () => number): Buffer {
	const bytes = Buffer.alloc(32);
	for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(random() * 256);
	return bytes;
}

function writeSplit(peer: Peer, line: string, random: () => number): void {
	const bytes = Buffer.from(line);
	let offset = 0;
	const chunks = 1 + Math.floor(random() * 3);
	for (let chunk = 0; chunk < chunks; chunk++) {
		const remaining = bytes.length - offset;
		const take = chunk === chunks - 1 ? remaining : Math.floor(random() * (remaining + 1));
		peer.writeBytes(bytes.subarray(offset, offset + take));
		offset += take;
	}
}

describe("hostlink listener state machine", () => {
	it("permits exactly the transitions of SPEC 3.1", () => {
		expect(ALLOWED_TRANSITIONS).toEqual({
			ACCEPTED: ["ADDR_OK", "CLOSED"],
			ADDR_OK: ["HELLO_RECEIVED", "CLOSED"],
			HELLO_RECEIVED: ["CHALLENGE_SENT", "CLOSED"],
			CHALLENGE_SENT: ["MSG_RECEIVED", "CLOSED"],
			MSG_RECEIVED: ["RECEIPT_SENT", "CLOSED"],
			RECEIPT_SENT: ["CLOSED"],
			CLOSED: [],
		});
	});

	it("T20: seed 1, 10000 random event orders on one real listener keep every AL2 invariant", async () => {
		const random = mulberry32(1);
		const clock = new ManualClock();
		let currentSource = PEER;
		let currentSnonce: Buffer = Buffer.alloc(32);
		let deliveryMode: "resolve" | "reject" | "hang" = "resolve";
		let deliveries: string[] = [];
		let deliverCalls = 0;
		let openCount = 0;
		const openWaiters: Array<() => void> = [];
		let closedCount = 0;
		const closedWaiters: Array<() => void> = [];
		const env = testEnv({
			now: () => clock.now(),
			setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
			clearTimeout: timer => clock.clearTimeout(timer),
			remoteAddress: () => currentSource,
			nonce: () => currentSnonce,
			listen: options =>
				Bun.listen({
					...options,
					hostname: "127.0.0.1",
					port: 0,
					socket: {
						...options.socket,
						open: socket => {
							options.socket.open?.(socket);
							openCount++;
							for (const wake of openWaiters.splice(0)) wake();
						},
						close: socket => {
							options.socket.close?.(socket);
							closedCount++;
							for (const wake of closedWaiters.splice(0)) wake();
						},
					},
				}),
		});
		const startOn = (): HostlinkListener => {
			const result = startListenerWithEnv(env, {
				token: TOKEN,
				peerAddress: PEER,
				port: 0,
				listenerAddress: LOCAL,
				deliver: text => {
					deliverCalls++;
					deliveries.push(text);
					if (deliveryMode === "reject") return Promise.reject(new Error("rejected"));
					if (deliveryMode === "hang") return new Promise(() => {});
					return Promise.resolve();
				},
			});
			if (!result.ok) throw new Error(result.reason);
			liveListeners.push(result.listener);
			return result.listener;
		};
		let listener = startOn();

		const waitForOpen = async (target: number): Promise<void> => {
			while (openCount <= target) {
				const waiter = Promise.withResolvers<void>();
				openWaiters.push(waiter.resolve);
				await waiter.promise;
			}
		};
		const waitForClose = async (target: number): Promise<void> => {
			while (closedCount <= target) {
				const waiter = Promise.withResolvers<void>();
				closedWaiters.push(waiter.resolve);
				await waiter.promise;
			}
		};

		let failure = "";
		const check = (ok: boolean, message: string): void => {
			if (!ok && failure === "") failure = message;
		};
		let acceptedReceipts = 0;
		let notDeliveredReceipts = 0;
		let totalDeliveries = 0;
		let clientEndRuns = 0;

		for (let run = 0; run < 10_000; run++) {
			const where = `run ${run}`;
			deliveries = [];
			deliverCalls = 0;
			currentSnonce = randomBytes(random);
			currentSource = random() < 0.15 ? OTHER : PEER;
			deliveryMode = (["resolve", "reject", "hang"] as const)[Math.floor(random() * 3)]!;
			const stopThisRun = random() < 0.01;
			const closedBefore = closedCount;

			const peer = await connectPeer(listener.port);
			await waitForOpen(run);

			// A deadline tick before any data must close the connection with nothing delivered.
			const earlyTick = random() < 0.05 ? Math.floor(random() * 6000) : 0;
			if (earlyTick > 0) clock.tick(earlyTick);
			const closedBeforeWrite = peer.isClosed;

			const cnonce = randomBytes(random);
			const helloValid = !closedBeforeWrite && random() < 0.85;
			let macValid = false;
			let textValid = false;
			let sentText: string | undefined;
			if (!closedBeforeWrite) {
				if (helloValid) {
					writeSplit(peer, encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") }), random);
					if (random() < 0.85) {
						const shape = random();
						sentText =
							shape < 0.75
								? "fuzz message"
								: shape < 0.85
									? " \t"
									: shape < 0.95
										? "a".repeat(16_385)
										: "bad\u0001";
						macValid = random() < 0.8;
						textValid = macValid && checkText(sentText).ok;
						const mac = macValid
							? computeMsgMac(TOKEN, LOCAL, currentSnonce, cnonce, sentText)
							: randomBytes(random);
						writeSplit(peer, encodeFrame({ type: "msg", text: sentText, mac: mac.toString("hex") }), random);
						if (random() < 0.15) peer.write(encodeFrame({ type: "error", code: "busy" }));
						if (random() < 0.15)
							peer.write(encodeFrame({ type: "msg", text: "second", mac: Buffer.alloc(32).toString("hex") }));
					}
				} else {
					const malformed = [
						"not json\n",
						"{\n",
						`${encodeFrame({ type: "error", code: "busy" })}`,
						`{"type":"hello","cnonce":"${"1".repeat(63)}"}\n`,
					][Math.floor(random() * 4)]!;
					writeSplit(peer, malformed, random);
					if (random() < 0.3) peer.writeBytes(Buffer.from("x"));
				}
			}

			const clientEnds = !stopThisRun && random() < 0.1;
			if (clientEnds) {
				clientEndRuns++;
				try {
					peer.end();
				} catch {
					// The listener may have closed first.
				}
			}

			if (stopThisRun) {
				listener.stop();
				check(!listener.isInOperation(), `${where}: stop left the listener in operation`);
			} else if (!clientEnds && currentSource === PEER && !closedBeforeWrite) {
				// Read the answer before any close: a peer hello always gets a challenge or an error.
				const answered = await settle(peer.line(), 1000);
				check(answered, `${where}: a peer connection got no answer`);
				// Let the msg data event and its admission microtasks settle before the deadline tick.
				for (let spin = 0; spin < 50 && deliverCalls === 0 && !peer.isClosed; spin++) {
					await yieldTurn();
				}
			}

			// The listener always closes at its 5 s deadline; the tick forces it for hung runs.
			clock.tick(5001);
			check(await settle(peer.closed, 2000), `${where}: the client never saw the close`);
			check(await settle(waitForClose(closedBefore), 2000), `${where}: the run did not end in CLOSED`);

			const frames = framesOf(peer.rawText);
			const receipts = frames.filter(
				(frame): frame is Extract<Frame, { type: "receipt" }> => frame.type === "receipt",
			);
			const errors = frames.filter((frame): frame is Extract<Frame, { type: "error" }> => frame.type === "error");
			totalDeliveries += deliveries.length;
			check(deliveries.length <= 1, `${where}: more than one delivery`);
			check(receipts.length <= 1, `${where}: more than one receipt`);
			check(receipts.length === 0 || deliveries.length === 1, `${where}: receipt without a delivery`);

			if (currentSource === OTHER) {
				check(peer.rawText === "", `${where}: a non-peer got bytes`);
				check(deliveries.length === 0, `${where}: a non-peer delivered`);
				check(receipts.length === 0, `${where}: a non-peer got a receipt`);
			} else if (stopThisRun) {
				check(receipts.length === 0, `${where}: a stopped listener sent a receipt`);
				check(deliveries.length === 0, `${where}: a stopped listener delivered`);
			} else {
				// A busy frame on a peer run means the previous slot leaked.
				check(
					errors.every(frame => frame.code !== "busy"),
					`${where}: a busy frame means the slot leaked`,
				);
				if (deliveries.length === 1) {
					check(macValid, `${where}: delivered without a valid msg MAC`);
					check(textValid, `${where}: delivered invalid text`);
					check(deliveries[0] === sentText, `${where}: delivered different text`);
					const expected = deliveryMode === "reject" ? "not_delivered" : "accepted";
					if (receipts.length === 1) {
						check(
							receipts[0]!.status === expected,
							`${where}: receipt ${receipts[0]!.status} for ${deliveryMode}`,
						);
						if (expected === "accepted") acceptedReceipts++;
						else notDeliveredReceipts++;
					} else {
						check(clientEnds || deliveryMode === "hang", `${where}: a settled delivery got no receipt`);
					}
				}
				if (deliveryMode === "hang") check(receipts.length === 0, `${where}: a hung delivery got a receipt`);
			}

			if (stopThisRun) {
				listener = startOn();
				check(listener.isInOperation(), `${where}: the restarted listener is not in operation`);
			}
		}

		check(acceptedReceipts > 100, `only ${acceptedReceipts} accepted receipts`);
		check(notDeliveredReceipts > 100, `only ${notDeliveredReceipts} not_delivered receipts`);
		check(totalDeliveries > 1000, `only ${totalDeliveries} deliveries`);
		check(clientEndRuns > 100, `only ${clientEndRuns} client closes`);
		check(listener.isInOperation(), "the listener stopped on its own");
		expect(failure).toBe("");
	}, 180_000);
});

describe("hostlink listener half-open sockets", () => {
	// A half-open client never sends FIN, so only the listener can release the connection.
	function startCounting(overrides: Partial<ListenerOptions> = {}, envOverrides: Partial<HostlinkEnv> = {}) {
		let closedCount = 0;
		let openCount = 0;
		const openWaiters: Array<() => void> = [];
		const harness = start(overrides, {
			...envOverrides,
			listen: options =>
				Bun.listen({
					...options,
					hostname: "127.0.0.1",
					port: 0,
					socket: {
						...options.socket,
						open: socket => {
							options.socket.open?.(socket);
							openCount++;
							for (const wake of openWaiters.splice(0)) wake();
						},
						close: socket => {
							options.socket.close?.(socket);
							closedCount++;
						},
					},
				}),
		});
		const waitForOpen = async (target: number): Promise<void> => {
			while (openCount <= target) {
				const waiter = Promise.withResolvers<void>();
				openWaiters.push(waiter.resolve);
				await waiter.promise;
			}
		};
		return { harness, closed: () => closedCount, opens: () => openCount, waitForOpen };
	}

	async function waitFor(condition: () => boolean, spins = 200): Promise<boolean> {
		for (let spin = 0; spin < spins && !condition(); spin++) await yieldTurn();
		return condition();
	}

	it("T23: an address refusal resets a half-open client with no bytes", async () => {
		const { harness, closed, opens, waitForOpen } = startCounting({}, { remoteAddress: () => OTHER });
		const before = opens();
		const startedAt = performance.now();
		const client = await connectHalfOpen(harness.listener.port);
		await waitForOpen(before);
		expect(await settle(client.closed, 2000)).toBe(true);
		expect(client.received()).toBe("");
		// A refusal resets the socket; it does not wait for the client's FIN.
		expect(client.sawFin).toBe(false);
		expect(performance.now() - startedAt).toBeLessThan(500);
		expect(await waitFor(() => closed() === 1)).toBe(true);
		expect(harness.listener.isInOperation()).toBe(true);
	});

	it("T23: a busy refusal is readable and the listener closes its side", async () => {
		const gate = deferred<void>();
		const { harness, closed } = startCounting({ deliver: () => gate.promise });
		const first = await connectPeer(harness.listener.port);
		const client = await connectHalfOpen(harness.listener.port);
		expect(await settle(client.firstData, 2000)).toBe(true);
		expect(client.received()).toBe(`${encodeFrame({ type: "error", code: "busy" })}`);
		expect(await settle(client.ended, 2000)).toBe(true);
		expect(await waitFor(() => closed() === 1)).toBe(true);
		expect(harness.listener.isInOperation()).toBe(true);
		client.destroy();
		gate.resolve();
		first.end();
	});

	it("T23: the deadline closes a silent half-open client and frees the slot", async () => {
		const clock = new ManualClock();
		const { harness, closed, opens, waitForOpen } = startCounting(
			{},
			{
				now: () => clock.now(),
				setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
				clearTimeout: timer => clock.clearTimeout(timer),
			},
		);
		const before = opens();
		const client = await connectHalfOpen(harness.listener.port);
		// The deadline is armed in the listener's open handler; tick only after it ran.
		await waitForOpen(before);
		clock.tick(5000);
		expect(await settle(client.ended, 2000)).toBe(true);
		expect(await waitFor(() => closed() === 1)).toBe(true);
		expect(harness.logs).toContain("hostlink refused deadline from 100.64.0.1");

		const next = await connectPeer(harness.listener.port);
		next.write(encodeFrame({ type: "hello", cnonce: Buffer.alloc(32, 2).toString("hex") }));
		expect(await next.frame()).toMatchObject({ type: "challenge" });
		client.destroy();
	});
});

describe("hostlink address runner", () => {
	it("T1: runs the tailscale binary and returns its output", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-tailscale-"));
		const script = path.join(dir, "tailscale");
		fs.writeFileSync(script, "#!/bin/sh\necho 100.64.0.7\n", { mode: 0o755 });
		try {
			expect(await systemTailscaleEnv.run(new AbortController().signal, script)).toEqual({
				code: 0,
				stdout: "100.64.0.7\n",
			});
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("T1: the production environment is frozen and reachable by resolveBindAddress", async () => {
		expect(Object.isFrozen(systemTailscaleEnv)).toBe(true);
		expect(typeof systemTailscaleEnv.binary).toBe("string");
		const resolved = await resolveBindAddress();
		expect(typeof resolved.ok).toBe("boolean");

		const copy: TailscaleEnv = {
			...systemTailscaleEnv,
			run: async () => ({ code: 0, stdout: "100.64.0.7\n" }),
		};
		expect(await resolveBindAddressWithEnv(copy)).toEqual({ ok: true, address: "100.64.0.7" });
	});

	it("rejects a state transition the table does not allow", () => {
		const machine = new LinkStateMachine();
		expect(() => machine.transition("MSG_RECEIVED")).toThrow(HostlinkAssertionError);
	});
});

interface CapturedHandlers {
	open(socket: Bun.Socket): void;
	data(socket: Bun.Socket, chunk: Uint8Array): void;
	drain(socket: Bun.Socket): void;
	close(socket: Bun.Socket): void;
	error(socket: Bun.Socket): void;
	timeout(socket: Bun.Socket): void;
}

class FakeSocket {
	readonly written: string[] = [];
	ended = false;
	terminated = false;
	endThrows = false;
	terminateThrows = false;
	writeThrows = false;
	writeLimit: number | undefined;
	throwOnWriteCall: number | undefined;
	timeouts: number[] = [];
	#writeCalls = 0;

	get text(): string {
		return this.written.join("");
	}

	write(data: Uint8Array | string): number {
		this.#writeCalls++;
		if (this.writeThrows || this.throwOnWriteCall === this.#writeCalls) throw new Error("write");
		const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
		const accepted = this.writeLimit === undefined ? text.length : Math.min(this.writeLimit, text.length);
		this.written.push(text.slice(0, accepted));
		return accepted;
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

function capture(
	overrides: Partial<ListenerOptions> = {},
	envOverrides: Partial<HostlinkEnv> = {},
): { listener: HostlinkListener; handlers: CapturedHandlers; notices: string[]; logs: string[] } {
	let handlers: CapturedHandlers | undefined;
	const notices: string[] = [];
	const logs: string[] = [];
	const env = testEnv({
		listen: options => {
			handlers = options.socket as unknown as CapturedHandlers;
			return fakeServer();
		},
		remoteAddress: () => PEER,
		...envOverrides,
	});
	const result = startListenerWithEnv(env, {
		token: TOKEN,
		peerAddress: PEER,
		port: 0,
		listenerAddress: LOCAL,
		deliver: async () => {},
		log: line => logs.push(line),
		notice: message => notices.push(message),
		...overrides,
	});
	if (!result.ok) throw new Error(result.reason);
	liveListeners.push(result.listener);
	if (handlers === undefined) throw new Error("listen was not called");
	return { listener: result.listener, handlers, notices, logs };
}

function socketOf(fake: FakeSocket): Bun.Socket {
	return fake as unknown as Bun.Socket;
}

describe("hostlink listener failure paths", () => {
	it("the production entry point refuses a token of the wrong length", () => {
		const notices: string[] = [];
		const result = startListener({
			token: Buffer.alloc(31),
			peerAddress: PEER,
			port: 0,
			listenerAddress: LOCAL,
			deliver: async () => {},
			notice: message => notices.push(message),
		});
		expect(result.ok).toBe(false);
		expect(notices).toEqual(["hostlink off: assertion token_length"]);
	});

	it("terminates a socket that arrives after stop, even when terminate throws", () => {
		const { listener, handlers } = capture();
		listener.stop();
		const late = new FakeSocket();
		handlers.open(socketOf(late));
		expect(late.terminated).toBe(true);
		expect(late.ended).toBe(false);

		const deaf = new FakeSocket();
		deaf.terminateThrows = true;
		expect(() => handlers.open(socketOf(deaf))).not.toThrow();
	});

	it("terminates a non-peer socket with no FIN and no grace period", () => {
		const { handlers, logs } = capture({}, { remoteAddress: () => OTHER });
		const denied = new FakeSocket();
		handlers.open(socketOf(denied));
		expect(denied.terminated).toBe(true);
		expect(denied.ended).toBe(false);
		expect(denied.timeouts).toEqual([]);
		expect(logs).toEqual(["hostlink refused address from 100.64.0.2"]);
	});

	it("treats a throwing or non-string remoteAddress as an address refusal, not an assertion", () => {
		const thrown = capture(
			{},
			{
				remoteAddress: () => {
					throw new Error("no peer address");
				},
			},
		);
		const first = new FakeSocket();
		thrown.handlers.open(socketOf(first));
		expect(first.terminated).toBe(true);
		expect(thrown.listener.isInOperation()).toBe(true);
		expect(thrown.notices).toEqual([]);
		expect(thrown.logs).toEqual(["hostlink refused address from unknown"]);

		const missing = capture({}, { remoteAddress: () => undefined as unknown as string });
		const second = new FakeSocket();
		missing.handlers.open(socketOf(second));
		expect(second.terminated).toBe(true);
		expect(missing.listener.isInOperation()).toBe(true);
	});

	it("still closes a second peer socket when the busy write throws", () => {
		const { handlers } = capture();
		const first = new FakeSocket();
		handlers.open(socketOf(first));
		const second = new FakeSocket();
		second.writeThrows = true;
		handlers.open(socketOf(second));
		expect(second.ended).toBe(true);
		expect(second.timeouts).toEqual([1]);
	});

	it("terminates a busy socket whose end throws", () => {
		const { handlers } = capture();
		handlers.open(socketOf(new FakeSocket()));
		const busy = new FakeSocket();
		busy.endThrows = true;
		handlers.open(socketOf(busy));
		expect(busy.terminated).toBe(true);
	});

	it("force-closes a busy socket that stays open past the 1 s grace", () => {
		vi.useFakeTimers();
		try {
			const { handlers } = capture();
			handlers.open(socketOf(new FakeSocket()));
			const busy = new FakeSocket();
			handlers.open(socketOf(busy));
			expect(busy.terminated).toBe(false);
			vi.advanceTimersByTime(1000);
			expect(busy.terminated).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it("terminates the oldest busy socket once 64 are closing", () => {
		const { handlers } = capture();
		const active = new FakeSocket();
		handlers.open(socketOf(active));
		const busy: FakeSocket[] = [];
		for (let i = 0; i < 65; i++) {
			const socket = new FakeSocket();
			busy.push(socket);
			handlers.open(socketOf(socket));
		}
		expect(busy[0]!.terminated).toBe(true);
		expect(busy[1]!.terminated).toBe(false);
		expect(busy[64]!.terminated).toBe(false);
	});

	it("fails an assertion when the deadline write throws", async () => {
		const clock = new ManualClock();
		const { listener, handlers, notices } = capture(
			{},
			{
				now: () => clock.now(),
				setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
				clearTimeout: timer => clock.clearTimeout(timer),
			},
		);
		const peer = new FakeSocket();
		handlers.open(socketOf(peer));
		// Leave a partial challenge queued so the deadline's flush performs a write.
		peer.writeLimit = 5;
		handlers.data(
			socketOf(peer),
			Buffer.from(encodeFrame({ type: "hello", cnonce: Buffer.alloc(32, 4).toString("hex") })),
		);
		peer.writeThrows = true;
		clock.tick(5000);
		expect(listener.isInOperation()).toBe(false);
		expect(notices).toEqual(["hostlink off: assertion internal"]);
	});

	it("fails an assertion when the connection timer cannot be armed", () => {
		const { listener, handlers, notices } = capture(
			{},
			{
				setTimeout: () => {
					throw new Error("timer");
				},
			},
		);
		handlers.open(socketOf(new FakeSocket()));
		expect(listener.isInOperation()).toBe(false);
		expect(notices).toEqual(["hostlink off: assertion internal"]);
	});

	it("completes a partial receipt from drain after close", async () => {
		const delivered = deferred<void>();
		const { handlers } = capture({ deliver: () => delivered.promise });
		const peer = new FakeSocket();
		handlers.open(socketOf(peer));
		const cnonce = Buffer.alloc(32, 6);
		handlers.data(socketOf(peer), Buffer.from(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") })));
		const challenge = parseFrame(Buffer.from(peer.text.replace(/\n$/, "")));
		if (!challenge.ok || challenge.frame.type !== "challenge") throw new Error("no challenge");
		peer.writeLimit = 5;
		const mac = computeMsgMac(TOKEN, LOCAL, hexToToken(challenge.frame.snonce), cnonce, "partial");
		handlers.data(
			socketOf(peer),
			Buffer.from(encodeFrame({ type: "msg", text: "partial", mac: mac.toString("hex") })),
		);
		delivered.resolve();
		for (let flush = 0; flush < 5; flush++) await Promise.resolve();
		// The connection is out of `connections`; only the closing map can finish the frame.
		for (let drain = 0; drain < 200; drain++) handlers.drain(socketOf(peer));
		const lines = peer.text.split("\n").filter(line => line.length > 0);
		expect(parseFrame(Buffer.from(lines.at(-1)!))).toMatchObject({
			ok: true,
			frame: { type: "receipt", status: "accepted" },
		});
	});

	it("fails an assertion when drain throws", async () => {
		const delivered = deferred<void>();
		const { listener, handlers, notices } = capture({ deliver: () => delivered.promise });
		const peer = new FakeSocket();
		handlers.open(socketOf(peer));
		const cnonce = Buffer.alloc(32, 7);
		handlers.data(socketOf(peer), Buffer.from(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") })));
		const challenge = parseFrame(Buffer.from(peer.text.replace(/\n$/, "")));
		if (!challenge.ok || challenge.frame.type !== "challenge") throw new Error("no challenge");
		peer.writeLimit = 5;
		const mac = computeMsgMac(TOKEN, LOCAL, hexToToken(challenge.frame.snonce), cnonce, "boom");
		handlers.data(socketOf(peer), Buffer.from(encodeFrame({ type: "msg", text: "boom", mac: mac.toString("hex") })));
		delivered.resolve();
		for (let flush = 0; flush < 5; flush++) await Promise.resolve();
		// Calls so far: challenge (1), receipt start (2), end flush (3); the drain write fails.
		peer.throwOnWriteCall = 4;
		handlers.drain(socketOf(peer));
		expect(listener.isInOperation()).toBe(false);
		expect(notices).toEqual(["hostlink off: assertion internal"]);
	});

	it("terminates data, timeouts, and errors on unknown sockets", () => {
		const { handlers } = capture();
		const unknown = new FakeSocket();
		handlers.data(socketOf(unknown), Buffer.from("x"));
		expect(unknown.terminated).toBe(true);

		const unknownTimeout = new FakeSocket();
		handlers.timeout(socketOf(unknownTimeout));
		expect(unknownTimeout.terminated).toBe(true);

		const doomed = new FakeSocket();
		doomed.terminateThrows = true;
		handlers.data(socketOf(doomed), Buffer.from("x"));
		expect(doomed.terminated).toBe(true);
		handlers.timeout(socketOf(doomed));
		handlers.drain(socketOf(doomed));
	});

	it("aborts the connection on error and timeout, swallowing terminate failures", () => {
		const { handlers } = capture();
		const errored = new FakeSocket();
		handlers.open(socketOf(errored));
		handlers.error(socketOf(errored));
		expect(errored.terminated).toBe(true);

		const timedOut = new FakeSocket();
		handlers.open(socketOf(timedOut));
		handlers.timeout(socketOf(timedOut));
		expect(timedOut.terminated).toBe(true);

		const failing = new FakeSocket();
		failing.terminateThrows = true;
		handlers.open(socketOf(failing));
		expect(() => handlers.error(socketOf(failing))).not.toThrow();
	});

	it("drains a live connection without throwing", () => {
		const { handlers } = capture();
		const socket = new FakeSocket();
		handlers.open(socketOf(socket));
		handlers.drain(socketOf(socket));
		expect(socket.written).toEqual([]);
	});

	it("fails an assertion when the receipt path throws, then stops once", async () => {
		let cleared = 0;
		const clock = new ManualClock();
		const delivered = deferred<void>();
		const { listener, handlers, notices } = capture(
			{ deliver: () => delivered.promise },
			{
				now: () => clock.now(),
				setTimeout: (callback, ms) => clock.setTimeout(callback, ms),
				clearTimeout: timer => {
					cleared++;
					if (cleared === 2) throw new Error("clock");
					clock.clearTimeout(timer);
				},
			},
		);
		const peer = new FakeSocket();
		handlers.open(socketOf(peer));
		const cnonce = Buffer.alloc(32, 2);
		handlers.data(socketOf(peer), Buffer.from(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") })));
		const challenge = parseFrame(Buffer.from(peer.text.replace(/\n$/, "")));
		if (!challenge.ok || challenge.frame.type !== "challenge") throw new Error("no challenge");
		const snonce = hexToToken(challenge.frame.snonce);
		const mac = computeMsgMac(TOKEN, LOCAL, snonce, cnonce, "boom");
		handlers.data(socketOf(peer), Buffer.from(encodeFrame({ type: "msg", text: "boom", mac: mac.toString("hex") })));
		delivered.resolve();
		for (let flush = 0; flush < 5; flush++) await Promise.resolve();
		expect(listener.isInOperation()).toBe(false);
		expect(notices).toEqual(["hostlink off: assertion internal"]);
	});
});
