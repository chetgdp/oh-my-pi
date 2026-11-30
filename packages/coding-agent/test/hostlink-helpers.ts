import * as net from "node:net";
import { type Clock, type ClockTimer, systemClock } from "@oh-my-pi/pi-coding-agent/hostlink/clock";
import { type Frame, LineBuffer, parseFrame } from "@oh-my-pi/pi-coding-agent/hostlink/protocol";
import type { HostlinkEnv } from "@oh-my-pi/pi-coding-agent/hostlink/seams";

/** Starts from the production environment; each override is a test seam. */
export function testEnv(overrides: Partial<HostlinkEnv> = {}): HostlinkEnv {
	return {
		...systemClock,
		listen: options => Bun.listen(options),
		connect: options => Bun.connect(options),
		remoteAddress: socket => socket.remoteAddress.replace(/^::ffff:/, ""),
		nonce: () => Buffer.alloc(32),
		...overrides,
	};
}

/** One event-loop turn: lets a socket data event and its microtasks run. */
export function yieldTurn(): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setImmediate(resolve);
	return promise;
}

/** Deterministic PRNG so a property or fuzz failure is reproducible. */
export function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

interface ManualTimer {
	id: number;
	at: number;
	callback: () => void;
	cancelled: boolean;
}

export class ManualClock implements Clock {
	#now = 0;
	#nextId = 1;
	#timers: ManualTimer[] = [];

	now(): number {
		return this.#now;
	}

	setTimeout(callback: () => void, ms: number): ClockTimer {
		const timer: ManualTimer = { id: this.#nextId++, at: this.#now + ms, callback, cancelled: false };
		this.#timers.push(timer);
		return { id: timer.id };
	}

	clearTimeout(timer: ClockTimer): void {
		const found = this.#timers.find(candidate => candidate.id === timer.id);
		if (found) found.cancelled = true;
	}

	tick(ms: number): void {
		const target = this.#now + ms;
		for (;;) {
			const due = this.#timers
				.filter(timer => !timer.cancelled && timer.at <= target)
				.sort((a, b) => a.at - b.at || a.id - b.id)[0];
			if (!due) break;
			this.#now = due.at;
			due.cancelled = true;
			due.callback();
		}
		this.#now = target;
	}
}

/** A socket peer that yields complete lines and frames in arrival order. */
export class Peer {
	#buffer = new LineBuffer();
	#lines: string[] = [];
	#raw = "";
	#wake: Array<() => void> = [];
	#dataWaiters: Array<() => void> = [];
	#closed = Promise.withResolvers<void>();
	#isClosed = false;

	constructor(readonly socket: Bun.Socket) {}

	get closed(): Promise<void> {
		return this.#closed.promise;
	}

	get rawText(): string {
		return this.#raw;
	}

	get isClosed(): boolean {
		return this.#isClosed;
	}

	push(chunk: Uint8Array): void {
		this.#raw += Buffer.from(chunk).toString("latin1");
		for (const event of this.#buffer.push(chunk)) {
			if (event.kind === "line") this.#lines.push(Buffer.from(event.bytes).toString("utf8"));
		}
		const waiters = this.#dataWaiters;
		this.#dataWaiters = [];
		for (const resolve of waiters) resolve();
		this.#notify();
	}

	nextData(): Promise<void> {
		return new Promise(resolve => this.#dataWaiters.push(resolve));
	}

	finish(): void {
		this.#isClosed = true;
		this.#closed.resolve();
		this.#notify();
	}

	write(data: string): void {
		this.socket.write(data);
	}

	writeBytes(data: Uint8Array): void {
		this.socket.write(data);
	}

	end(): void {
		this.socket.end();
	}

	async line(): Promise<string> {
		while (this.#lines.length === 0) {
			if (this.#isClosed) throw new Error("peer closed before a line");
			await this.#wait();
		}
		return this.#lines.shift()!;
	}

	async frame(): Promise<Frame> {
		const parsed = parseFrame(Buffer.from(await this.line()));
		if (!parsed.ok) throw new Error(`bad frame: ${parsed.reason}`);
		return parsed.frame;
	}

	#wait(): Promise<void> {
		return new Promise(resolve => this.#wake.push(resolve));
	}

	#notify(): void {
		const wake = this.#wake;
		this.#wake = [];
		for (const resolve of wake) resolve();
	}
}

export async function connectPeer(port: number): Promise<Peer> {
	const { promise, resolve } = Promise.withResolvers<Peer>();
	let peer: Peer | undefined;
	await Bun.connect({
		hostname: "127.0.0.1",
		port,
		socket: {
			open(socket) {
				peer = new Peer(socket);
				resolve(peer);
			},
			data(_socket, chunk) {
				peer?.push(chunk);
			},
			close() {
				peer?.finish();
			},
			error() {
				peer?.finish();
			},
		},
	});
	return promise;
}

export interface HalfOpenClient {
	readonly socket: net.Socket;
	/** Bytes received before the listener closed its side. */
	received(): string;
	/** True once the client saw the listener's FIN (`end`), false on a reset. */
	readonly sawFin: boolean;
	/** Resolves on the first data chunk. */
	readonly firstData: Promise<void>;
	/** Resolves when the listener sends FIN. */
	readonly ended: Promise<void>;
	/** Resolves when the connection is fully gone. A reset counts. */
	readonly closed: Promise<void>;
	destroy(): void;
}

/**
 * Node's `net` supports `allowHalfOpen`; `Bun.connect` does not expose it.
 * This client never sends FIN, so only the listener can end the connection.
 */
export async function connectHalfOpen(port: number): Promise<HalfOpenClient> {
	const socket = net.connect({ host: "127.0.0.1", port, allowHalfOpen: true });
	const chunks: Buffer[] = [];
	let sawFin = false;
	const firstData = Promise.withResolvers<void>();
	const ended = Promise.withResolvers<void>();
	const closed = Promise.withResolvers<void>();
	socket.on("data", chunk => {
		chunks.push(Buffer.from(chunk));
		firstData.resolve();
	});
	socket.on("end", () => {
		sawFin = true;
		ended.resolve();
	});
	socket.on("close", () => closed.resolve());
	const connected = Promise.withResolvers<void>();
	socket.once("connect", () => {
		socket.on("error", () => {
			// A reset still ends in `close`.
		});
		connected.resolve();
	});
	socket.once("error", error => connected.reject(error));
	await connected.promise;
	return {
		socket,
		received: () => Buffer.concat(chunks).toString("utf8"),
		get sawFin(): boolean {
			return sawFin;
		},
		firstData: firstData.promise,
		ended: ended.promise,
		closed: closed.promise,
		destroy: () => socket.destroy(),
	};
}

export interface FakeServer {
	readonly port: number;
	stop(): void;
}

export function startFakeServer(handler: (peer: Peer) => void): FakeServer {
	const peers = new Map<Bun.Socket, Peer>();
	const server = Bun.listen({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			open(socket) {
				const peer = new Peer(socket);
				peers.set(socket, peer);
				handler(peer);
			},
			data(socket, chunk) {
				peers.get(socket)?.push(chunk);
			},
			close(socket) {
				peers.get(socket)?.finish();
				peers.delete(socket);
			},
			error(socket) {
				peers.get(socket)?.finish();
				peers.delete(socket);
			},
		},
	});
	return { port: server.port, stop: () => server.stop(true) };
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	const { promise, resolve } = Promise.withResolvers<T>();
	return { promise, resolve };
}
