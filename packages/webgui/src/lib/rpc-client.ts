/**
 * Browser-side RPC client for the coding agent WebSocket relay.
 *
 * Speaks NDJSON over WebSocket. Protocol v2 chunked frames are reassembled
 * with a minimal browser-safe decoder (the server-side RpcFrameDecoder uses
 * Node Buffer/util which are unavailable here).
 */

import type {
	RpcServerCommand,
	RpcServerResponse,
	RpcServerSessionState,
	RpcChunkFrame,
	RpcServerSessionEventFrame,
	RpcExtensionUIResponse,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { RpcV3HistoryCommand, RpcV3HistoryResult } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-v3-types";
import { type JobInfo, isJobInfo } from "./job-store";
import { SUBAGENT_SUBSCRIBE_COMMAND } from "./subagent-model";

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type RpcConnectionState = "connecting" | "ready" | "reconnecting" | "closed" | "incompatible";

/** Minimal WebSocket-compatible interface used by the client. */
export interface RpcSocketLike {
	send(data: string): void;
	close(code?: number, reason?: string): void;
	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
	binaryType?: string;
}

export interface RpcWebClientOptions {
	url: string;
	/** Injection seam for tests -- returns a WebSocket-compatible object. */
	createSocket?: (url: string, protocols: string[] | undefined) => RpcSocketLike;
	/** WebSocket subprotocols, read on every (re)connect so a fresh session key applies. */
	protocols?: () => string[];
	/** The socket closed without ever opening (e.g. rejected with 401 before upgrade). */
	onConnectFailure?: () => void;
	/** When enabled, automatically reconnect on unexpected socket close. */
	reconnect?: {
		enabled: boolean;
		/** Base delay in ms before first reconnect attempt. Default 500. */
		baseDelayMs?: number;
		/** Maximum delay in ms. Default 15000. */
		maxDelayMs?: number;
	};
	/**
	 * Hash of the slash-command catalog the caller has cached, read at every (re)connect.
	 * Sent as `?commands=` so the host skips pushing an unchanged catalog.
	 */
	commandsHash?: () => string | undefined;
	/** Stable per-browser client id sent as `?cid=`; defaults to {@link browserClientId}. */
	clientId?: string;
}

const CLIENT_ID_STORAGE_KEY = "omp.webgui.clientId";
let cachedClientId: string | undefined;

/**
 * Per-browser id the host uses to recognise this browser as the same driver
 * across reconnects and tabs. Persisted in localStorage; falls back to a
 * per-page id when storage is unavailable.
 */
export function browserClientId(): string {
	if (cachedClientId) return cachedClientId;
	let id: string | null = null;
	try {
		id = globalThis.localStorage?.getItem(CLIENT_ID_STORAGE_KEY) ?? null;
		if (!id || !/^[A-Za-z0-9._:-]{1,128}$/.test(id)) {
			id = `web-${crypto.randomUUID()}`;
			globalThis.localStorage?.setItem(CLIENT_ID_STORAGE_KEY, id);
		}
	} catch {
		id ??= `web-${crypto.randomUUID()}`;
	}
	cachedClientId = id;
	return id;
}

/**
 * Extract the success-response union member whose `command` field equals
 * the given command type string.
 */
export type RpcResponseFor<T extends RpcServerCommand["type"]> = Extract<
	RpcServerResponse,
	{ command: T; success: true }
>;

export type RpcSessionEvent = RpcServerSessionEventFrame;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class RpcClientClosedError extends Error {
	constructor() {
		super("RPC client closed");
		this.name = "RpcClientClosedError";
	}
}

export class RpcCommandError extends Error {
	readonly code: string | undefined;
	readonly command: string;

	constructor(command: string, message: string, code?: string) {
		super(`${command}: ${message}`);
		this.name = "RpcCommandError";
		this.command = command;
		this.code = code;
	}
}
export class RpcIncompatibleError extends Error {
	constructor(message = "This omp is too old, restart it") {
		super(message);
		this.name = "RpcIncompatibleError";
	}
}

export class RpcTimeoutError extends Error {
	constructor(command: string) {
		super(`${command}: timed out`);
		this.name = "RpcTimeoutError";
	}
}

// ---------------------------------------------------------------------------
// Minimal browser-safe v2 chunk reassembly
//
// The canonical RpcFrameDecoder in coding-agent uses Node Buffer. We
// replicate only the reassembly logic using browser APIs (atob, TextDecoder,
// Uint8Array).
// ---------------------------------------------------------------------------

const MAX_RPC_FRAME_BYTES = 1024 * 1024;
const MAX_RPC_REASSEMBLED_BYTES = 64 * 1024 * 1024;
const RPC_CHUNK_PAYLOAD_BYTES = 256 * 1024;

function isRpcChunkFrame(value: unknown): value is RpcChunkFrame {
	return typeof value === "object" && value !== null && (value as Record<string, unknown>).type === "rpc_chunk";
}

interface PendingChunks {
	chunkId: string;
	count: number;
	byteLength: number;
	nextIndex: number;
	chunks: Uint8Array[];
	receivedBytes: number;
}

function isSafeInt(n: unknown): boolean {
	return Number.isSafeInteger(n);
}

class BrowserFrameDecoder {
	#pending: PendingChunks | undefined;

	push(value: unknown): object | undefined {
		if (!isRpcChunkFrame(value)) {
			if (this.#pending) throw new Error("rpc chunk sequence interrupted");
			if (typeof value !== "object" || value === null) throw new Error("rpc frame must be an object");
			return value as object;
		}
		const { chunkId, index, count, byteLength, data } = value;
		if (
			typeof chunkId !== "string" ||
			chunkId.length === 0 ||
			!isSafeInt(index) ||
			!isSafeInt(count) ||
			!isSafeInt(byteLength) ||
			index < 0 ||
			count < 2 ||
			count > Math.ceil(MAX_RPC_REASSEMBLED_BYTES / RPC_CHUNK_PAYLOAD_BYTES) ||
			index >= count ||
			byteLength < MAX_RPC_FRAME_BYTES ||
			byteLength > MAX_RPC_REASSEMBLED_BYTES
		)
			throw new Error("invalid rpc chunk metadata");

		const binary = atob(data);
		const bytes = new Uint8Array(binary.length);
		for (let i = 0; i < binary.length; i++) {
			bytes[i] = binary.charCodeAt(i);
		}

		if (bytes.byteLength > RPC_CHUNK_PAYLOAD_BYTES) throw new Error("rpc chunk payload exceeds the transport limit");

		if (!this.#pending) {
			if (index !== 0) throw new Error("rpc chunk sequence must start at index 0");
			this.#pending = {
				chunkId,
				count,
				byteLength,
				nextIndex: 0,
				chunks: [],
				receivedBytes: 0,
			};
		}
		const pending = this.#pending;
		if (
			pending.chunkId !== chunkId ||
			pending.count !== count ||
			pending.byteLength !== byteLength ||
			pending.nextIndex !== index
		)
			throw new Error("rpc chunk sequence mismatch");

		pending.chunks.push(bytes);
		pending.receivedBytes += bytes.byteLength;
		pending.nextIndex++;
		if (pending.receivedBytes > pending.byteLength) throw new Error("rpc chunk sequence exceeds declared length");
		if (pending.nextIndex < pending.count) return undefined;
		if (pending.receivedBytes !== pending.byteLength) throw new Error("rpc chunk sequence length mismatch");

		this.#pending = undefined;
		const merged = new Uint8Array(pending.receivedBytes);
		let offset = 0;
		for (const chunk of pending.chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		const decoded = new TextDecoder("utf-8", { fatal: true }).decode(merged);
		const frame: unknown = JSON.parse(decoded);
		if (typeof frame !== "object" || frame === null) throw new Error("rpc frame must be an object");
		return frame as object;
	}
}

// ---------------------------------------------------------------------------
// Streaming deflate-raw downstream (relay `?z=deflate-raw`)
//
// The relay keeps one deflate stream per socket and sync-flushes it per binary
// frame, so later frames reference earlier ones; one decompressor must see every
// frame in order. Bun's built-in permessage-deflate cannot carry a usable window.
// ---------------------------------------------------------------------------

function deflateRawSupported(): boolean {
	if (typeof DecompressionStream !== "function") return false;
	try {
		new DecompressionStream("deflate-raw");
		return true;
	} catch {
		return false;
	}
}

interface StreamInflater {
	push(data: unknown): void;
	close(): void;
}

function toBytes(data: unknown): Uint8Array<ArrayBuffer> | undefined {
	if (data instanceof ArrayBuffer) return new Uint8Array(data);
	if (ArrayBuffer.isView(data) && data.buffer instanceof ArrayBuffer) {
		return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
	}
	return undefined;
}

function createStreamInflater(onText: (text: string) => void, onError: () => void): StreamInflater {
	const stream = new DecompressionStream("deflate-raw");
	const writer = stream.writable.getWriter();
	const reader = stream.readable.getReader();
	const decoder = new TextDecoder("utf-8");
	let done = false;
	const stop = (): void => {
		if (done) return;
		done = true;
		writer.abort().catch(() => {});
		reader.cancel().catch(() => {});
	};
	const fail = (): void => {
		if (done) return;
		stop();
		onError();
	};
	void (async () => {
		try {
			for (;;) {
				const { done: ended, value } = await reader.read();
				if (ended || done) return;
				const text = decoder.decode(value, { stream: true });
				if (text.length > 0) onText(text);
			}
		} catch {
			fail();
		}
	})();
	return {
		push(data) {
			if (done) return;
			const bytes = toBytes(data);
			if (!bytes) {
				fail();
				return;
			}
			writer.write(bytes).catch(fail);
		},
		close: stop,
	};
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DEFAULT_TIMEOUT_MS = 30_000;

// ---------------------------------------------------------------------------
// RpcWebClient
// ---------------------------------------------------------------------------

interface PendingRequest {
	resolve: (response: RpcServerResponse) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
}

const DEDUPE_ALLOWLIST: Record<string, true> = {
	get_state: true,
	get_session_stats: true,
	get_subagents: true,
	get_plan_state: true,
	get_model_roles: true,
	get_model_browser: true,
	get_agents: true,
	get_login_status: true,
	get_available_commands: true,
};

function dedupeKey(command: Record<string, unknown>): string {
	const { id: _, ...params } = command;
	return JSON.stringify(params);
}
const SETTLED_ID_LIMIT = 256;

export class RpcWebClient {
	#opts: RpcWebClientOptions;
	#state: RpcConnectionState = "closed";
	#ws: RpcSocketLike | null = null;
	#lineBuffer = "";
	#frameDecoder = new BrowserFrameDecoder();
	#requestId = 0;
	#pending = new Map<string, PendingRequest>();
	#eventListeners: Array<(event: RpcSessionEvent) => void> = [];
	#stateListeners: Array<(state: RpcConnectionState) => void> = [];
	#resyncListeners: Array<(state: RpcServerSessionState) => void> = [];
	#lateErrorListeners: Array<(error: RpcCommandError) => void> = [];
	#settledIds = new Set<string>();
	#dedupeInflight = new Map<string, Promise<RpcServerResponse>>();
	#sessionState: RpcServerSessionState | null = null;
	#sessionStateReceivedAt: number | null = null;
	#intentionalClose = false;
	#reconnectTimer: ReturnType<typeof setTimeout> | undefined;
	/** Epoch ms the pending reconnect timer fires; null when none is scheduled. */
	#nextRetryAt: number | null = null;
	#reconnectAttempt = 0;
	#suspended = false;
	/** Set after a compressed stream fails to decode so a broken browser does not reconnect into the same failure. */
	#compressionDisabled = false;

	#sentCommandsHash: string | undefined;

	constructor(opts: RpcWebClientOptions) {
		this.#opts = opts;
	}

	/** Catalog hash the current socket presented; a host that matched it sends no `available_commands_update`. */
	get sentCommandsHash(): string | undefined {
		return this.#sentCommandsHash;
	}

	get state(): RpcConnectionState {
		return this.#state;
	}

	get sessionState(): RpcServerSessionState | null {
		return this.#sessionState;
	}

	/** Date.now() when `sessionState` arrived; host start times in it are re-based on this. */
	get sessionStateReceivedAt(): number | null {
		return this.#sessionStateReceivedAt;
	}

	get reconnectAttempt(): number {
		return this.#reconnectAttempt;
	}

	get nextRetryAt(): number | null {
		return this.#nextRetryAt;
	}

	get attemptCount(): number {
		return this.#reconnectAttempt;
	}

	connect(): Promise<void> {
		if (this.#state === "incompatible") {
			return Promise.reject(new RpcIncompatibleError("Client is in incompatible state"));
		}
		if (this.#state !== "closed") {
			return Promise.reject(new Error("already connected or connecting"));
		}
		this.#intentionalClose = false;
		this.#reconnectAttempt = 0;
		return this.#openSocket(false);
	}
	reconnectNow(): void {
		if (this.#reconnectTimer !== undefined) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = undefined;
			this.#nextRetryAt = null;
		}
		if (this.#state === "incompatible") {
			return;
		}
		if (this.#state === "closed") {
			this.#intentionalClose = false;
			this.#reconnectAttempt = 0;
			this.#openSocket(true).catch(() => {});
		} else if (this.#state === "reconnecting") {
			this.#openSocket(true).catch(() => {});
		}
	}

	get suspended(): boolean {
		return this.#suspended;
	}

	/**
	 * Drops the socket without scheduling a reconnect so a backgrounded page stops
	 * receiving the event stream; `resume()` reattaches through the resync path.
	 * Refused while requests are in flight, since closing would reject them.
	 */
	suspend(): boolean {
		if (this.#state !== "ready" || !this.#ws || this.#pending.size > 0) return false;
		const ws = this.#ws;
		this.#suspended = true;
		// Detach first so the socket's own close event is ignored as stale.
		this.#ws = null;
		this.#lineBuffer = "";
		this.#dedupeInflight.clear();
		this.#setState("reconnecting");
		ws.close();
		return true;
	}

	resume(): void {
		if (!this.#suspended) return;
		this.#reconnectAttempt = 0;
		this.#openSocket(true).catch(() => {});
	}

	#openSocket(isReconnect: boolean): Promise<void> {
		if (!isReconnect || this.#sessionState === null) {
			this.#setState("connecting");
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();

		const commandsHash = this.#opts.commandsHash?.();
		this.#sentCommandsHash = commandsHash;
		const compressed = !this.#compressionDisabled && deflateRawSupported();
		const params: string[] = [`cid=${encodeURIComponent(this.#opts.clientId ?? browserClientId())}`];
		if (commandsHash) params.push(`commands=${encodeURIComponent(commandsHash)}`);
		if (compressed) params.push("z=deflate-raw");
		const url =
			params.length > 0
				? `${this.#opts.url}${this.#opts.url.includes("?") ? "&" : "?"}${params.join("&")}`
				: this.#opts.url;
		const protocols = this.#opts.protocols?.();
		const ws: RpcSocketLike = this.#opts.createSocket
			? this.#opts.createSocket(url, protocols)
			: new WebSocket(url, protocols);
		if (compressed) ws.binaryType = "arraybuffer";

		this.#suspended = false;
		this.#ws = ws;
		this.#lineBuffer = "";
		this.#frameDecoder = new BrowserFrameDecoder();

		let readyReceived = false;
		let opened = false;
		let inflater: StreamInflater | undefined;
		ws.addEventListener("open", () => {
			opened = true;
		});

		const handleText = (text: string): void => {
			if (this.#ws !== ws) return;
			this.#lineBuffer += text;

			const lines = this.#lineBuffer.split("\n");
			this.#lineBuffer = lines.pop()!;

			for (const line of lines) {
				const trimmed = line.trim();
				if (trimmed.length === 0) continue;
				let parsed: unknown;
				try {
					parsed = JSON.parse(trimmed);
				} catch {
					continue;
				}

				if (!readyReceived) {
					if (
						typeof parsed === "object" &&
						parsed !== null &&
						(parsed as Record<string, unknown>).type === "ready"
					) {
						readyReceived = true;
						this.#runAttachSequence(parsed, isReconnect).then(resolve, err => {
							if (this.#state === "incompatible") {
								if (isReconnect) {
									resolve();
								} else {
									reject(err);
								}
								return;
							}
							if (this.#opts.reconnect?.enabled) {
								this.#scheduleReconnect();
								resolve();
							} else {
								this.#cleanup();
								reject(err);
							}
						});
					}
					continue;
				}

				let frame: object | undefined;
				try {
					frame = this.#frameDecoder.push(parsed);
				} catch {
					continue;
				}
				if (frame) this.#dispatchFrame(frame);
			}
		};

		ws.addEventListener("message", ev => {
			if (this.#ws !== ws) {
				inflater?.close();
				return;
			}
			if (typeof ev.data === "string" || !compressed) {
				handleText(typeof ev.data === "string" ? ev.data : String(ev.data));
				return;
			}
			inflater ??= createStreamInflater(handleText, () => {
				if (this.#ws !== ws) return;
				this.#compressionDisabled = true;
				ws.close();
			});
			inflater.push(ev.data);
		});

		ws.addEventListener("error", () => {
			if (this.#state === "incompatible" || this.#ws !== ws) return;
			if (!readyReceived) {
				if (this.#opts.reconnect?.enabled) {
					this.#scheduleReconnect();
					resolve();
				} else {
					this.#cleanup();
					reject(new Error("WebSocket error before ready"));
				}
			}
		});

		ws.addEventListener("close", () => {
			inflater?.close();
			if (this.#ws === ws && !opened && this.#state !== "incompatible") this.#opts.onConnectFailure?.();
			if (this.#state === "incompatible" || this.#ws !== ws) return;
			if (!readyReceived) {
				if (this.#opts.reconnect?.enabled) {
					this.#scheduleReconnect();
					resolve();
				} else {
					this.#cleanup();
					reject(new Error("WebSocket closed before ready"));
				}
			} else {
				this.#handleUnexpectedClose();
			}
		});

		return promise;
	}

	close(): void {
		this.#intentionalClose = true;
		if (this.#reconnectTimer !== undefined) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = undefined;
			this.#nextRetryAt = null;
		}
		if (this.#ws) {
			this.#ws.close();
		}
		this.#cleanup();
	}

	request<T extends RpcServerCommand["type"]>(
		command: Extract<RpcServerCommand, { type: T }>,
		timeoutMs = DEFAULT_TIMEOUT_MS,
	): Promise<RpcResponseFor<T>> {
		if (this.#state === "closed" || !this.#ws) {
			return Promise.reject(new RpcClientClosedError());
		}

		if (DEDUPE_ALLOWLIST[command.type]) {
			const key = dedupeKey(command as unknown as Record<string, unknown>);
			const inflight = this.#dedupeInflight.get(key);
			if (inflight) return inflight as Promise<RpcResponseFor<T>>;

			const result = this.#sendRequest<T>(command, timeoutMs);
			this.#dedupeInflight.set(key, result as Promise<RpcServerResponse>);
			const cleanup = () => {
				this.#dedupeInflight.delete(key);
			};
			result.then(cleanup, cleanup);
			return result;
		}

		return this.#sendRequest(command, timeoutMs);
	}

	/** Fire-and-forget frame the host never acknowledges (dialog answers). False when the socket is gone. */
	sendUIResponse(response: RpcExtensionUIResponse): boolean {
		if (this.#state !== "ready" || !this.#ws) return false;
		this.#ws.send(JSON.stringify(response) + "\n");
		return true;
	}

	#sendRequest<T extends RpcServerCommand["type"]>(
		command: Extract<RpcServerCommand, { type: T }>,
		timeoutMs: number,
	): Promise<RpcResponseFor<T>> {
		const id = String(++this.#requestId);
		const payload = { ...command, id };
		this.#ws!.send(JSON.stringify(payload) + "\n");

		const { promise, resolve, reject } = Promise.withResolvers<RpcResponseFor<T>>();

		const timer =
			timeoutMs > 0
				? setTimeout(() => {
						this.#pending.delete(id);
						reject(new RpcTimeoutError(command.type));
					}, timeoutMs)
				: undefined;

		this.#pending.set(id, {
			resolve: resolve as (r: RpcServerResponse) => void,
			reject,
			timer,
		});

		return promise;
	}
	history(
		opts: { before?: string; after?: string; leafId?: string; limit?: number } = {},
	): Promise<RpcV3HistoryResult> {
		const command: RpcV3HistoryCommand = {
			type: "history",
			...(opts.before !== undefined ? { before: opts.before } : {}),
			...(opts.after !== undefined ? { after: opts.after } : {}),
			...(opts.leafId !== undefined ? { leafId: opts.leafId } : {}),
			...(opts.limit !== undefined ? { limit: opts.limit } : {}),
		};
		return this.request(command as unknown as Extract<RpcServerCommand, { type: "history" }>).then(resp => {
			const historyResp = resp as unknown as { data: RpcV3HistoryResult };
			return historyResp.data;
		});
	}

	/** Running and host-retained settled background jobs of this session (v3 `get_jobs`). */
	getJobs(): Promise<JobInfo[]> {
		return this.#jobCommand({ type: "get_jobs" }).then(data => {
			if (!data || typeof data !== "object" || !("jobs" in data) || !Array.isArray(data.jobs)) return [];
			const jobs: unknown[] = data.jobs;
			return jobs.filter(isJobInfo);
		});
	}

	/** Start `job_output` frames for a job; resolves with its current output tail. */
	jobSubscribe(jobId: string): Promise<string> {
		return this.#jobCommand({ type: "job_subscribe", jobId }).then(data =>
			data && typeof data === "object" && "text" in data && typeof data.text === "string" ? data.text : "",
		);
	}

	jobUnsubscribe(jobId: string): Promise<void> {
		return this.#jobCommand({ type: "job_unsubscribe", jobId }).then(() => {});
	}

	/** Stop a running job; it settles through `job_update` with state `cancelled`. Rejects with the host error (`unknown_job`). */
	jobCancel(jobId: string): Promise<void> {
		return this.#jobCommand({ type: "job_cancel", jobId }).then(() => {});
	}

	/** Route this session's `wren` speech to a webgui channel; null restores active-client routing. */
	setVoiceChannel(channel: string | null): Promise<void> {
		// v3-only command outside the shared v1 command union.
		const wire = { type: "set_voice_channel", channel } as unknown as RpcServerCommand;
		return this.request(wire).then(() => {});
	}

	#jobCommand(command: {
		type: "get_jobs" | "job_subscribe" | "job_unsubscribe" | "job_cancel";
		jobId?: string;
	}): Promise<unknown> {
		// v3-only commands outside the shared v1 command union; the reply shape is checked by the callers.
		const wire = command as unknown as RpcServerCommand;
		return this.request(wire).then(resp => ("data" in resp ? resp.data : undefined));
	}

	onEvent(listener: (event: RpcSessionEvent) => void): () => void {
		this.#eventListeners.push(listener);
		return () => {
			const idx = this.#eventListeners.indexOf(listener);
			if (idx !== -1) this.#eventListeners.splice(idx, 1);
		};
	}

	onStateChange(listener: (state: RpcConnectionState) => void): () => void {
		this.#stateListeners.push(listener);
		return () => {
			const idx = this.#stateListeners.indexOf(listener);
			if (idx !== -1) this.#stateListeners.splice(idx, 1);
		};
	}

	onResync(listener: (state: RpcServerSessionState) => void): () => void {
		this.#resyncListeners.push(listener);
		return () => {
			const idx = this.#resyncListeners.indexOf(listener);
			if (idx !== -1) this.#resyncListeners.splice(idx, 1);
		};
	}

	/** Error responses that arrive after their request already settled. */
	onLateError(listener: (error: RpcCommandError) => void): () => void {
		this.#lateErrorListeners.push(listener);
		return () => {
			const idx = this.#lateErrorListeners.indexOf(listener);
			if (idx !== -1) this.#lateErrorListeners.splice(idx, 1);
		};
	}

	#rememberSettled(id: string): void {
		this.#settledIds.add(id);
		if (this.#settledIds.size > SETTLED_ID_LIMIT) {
			const oldest = this.#settledIds.values().next().value;
			if (oldest !== undefined) this.#settledIds.delete(oldest);
		}
	}

	async #runAttachSequence(readyFrame: unknown, isReconnect: boolean): Promise<void> {
		const ready = readyFrame as { supportedProtocolVersions?: number[] } | undefined;
		const supportsV3 = Array.isArray(ready?.supportedProtocolVersions) && ready.supportedProtocolVersions.includes(3);

		if (!supportsV3) {
			const err = new RpcIncompatibleError("Host does not support protocol version 3");
			this.#handleIncompatible(err);
			throw err;
		}

		try {
			await this.request({
				type: "negotiate_protocol",
				protocolVersion: 3,
				// Tool results are read from the toolResult `entry`; this skips the copy in `tool_execution_end`.
				capabilities: ["tool_result_in_entry"],
			} as Extract<RpcServerCommand, { type: "negotiate_protocol" }>);
		} catch (err) {
			if (err instanceof RpcCommandError) {
				const error = new RpcIncompatibleError(err.message);
				this.#handleIncompatible(error);
				throw error;
			}
			throw err;
		}

		this.#setState("ready");

		// The UI never reads systemPrompt or dumpTools (about 40KB), so skip them on every attach.
		const stateResp = await this.request({
			type: "get_state",
			light: true,
		} as Extract<RpcServerCommand, { type: "get_state" }>);
		const typedStateResp = stateResp as { data: RpcServerSessionState };
		this.#sessionState = typedStateResp.data;
		this.#sessionStateReceivedAt = Date.now();

		// Subscribe to subagent frames (ignore errors -- server may not support it)
		this.request(SUBAGENT_SUBSCRIBE_COMMAND).catch(() => {});

		if (isReconnect) {
			this.#reconnectAttempt = 0;
			for (const listener of this.#resyncListeners) {
				listener(this.#sessionState);
			}
		}
	}

	#handleIncompatible(err: Error): void {
		if (this.#reconnectTimer !== undefined) {
			clearTimeout(this.#reconnectTimer);
			this.#reconnectTimer = undefined;
			this.#nextRetryAt = null;
		}
		this.#setState("incompatible");
		if (this.#ws) {
			this.#ws.close();
			this.#ws = null;
		}
		for (const entry of this.#pending.values()) {
			clearTimeout(entry.timer);
			entry.reject(err);
		}
		this.#pending.clear();
		this.#dedupeInflight.clear();
	}

	#dispatchFrame(frame: object): void {
		const record = frame as Record<string, unknown>;
		if (record.type === "response") {
			const resp = frame as RpcServerResponse;
			const id = resp.id;
			if (id != null) {
				const entry = this.#pending.get(id);
				if (entry) {
					this.#pending.delete(id);
					if (entry.timer) clearTimeout(entry.timer);
					this.#rememberSettled(id);
					if (resp.success === false) {
						entry.reject(new RpcCommandError(resp.command, resp.error, resp.code));
					} else {
						entry.resolve(resp);
					}
					return;
				}
				// The host can answer a request twice (e.g. `prompt` acks, then its
				// background run fails); dropping the second frame loses the message.
				if (resp.success === false && this.#settledIds.has(id)) {
					const err = new RpcCommandError(resp.command, resp.error, resp.code);
					for (const listener of this.#lateErrorListeners) listener(err);
				}
			}
			return;
		}

		// Subsequent ready frames are informational
		if (record.type === "ready") return;

		for (const listener of this.#eventListeners) {
			listener(frame as RpcSessionEvent);
		}
	}

	#setState(state: RpcConnectionState): void {
		if (this.#state === state) return;
		this.#state = state;
		for (const listener of this.#stateListeners) {
			listener(state);
		}
	}

	#cleanup(): void {
		this.#ws = null;
		this.#lineBuffer = "";
		if (this.#state !== "incompatible") {
			this.#setState("closed");
		}

		const err = new RpcClientClosedError();
		for (const entry of this.#pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(err);
		}
		this.#pending.clear();
		this.#dedupeInflight.clear();
	}

	#handleUnexpectedClose(): void {
		if (this.#state === "incompatible") return;
		// Reject pending requests
		const err = new RpcClientClosedError();
		for (const entry of this.#pending.values()) {
			if (entry.timer) clearTimeout(entry.timer);
			entry.reject(err);
		}
		this.#pending.clear();
		this.#dedupeInflight.clear();
		this.#ws = null;
		this.#lineBuffer = "";

		if (this.#intentionalClose) {
			this.#setState("closed");
			return;
		}
		const rc = this.#opts.reconnect;
		if (!rc || !rc.enabled) {
			this.#setState("closed");
			return;
		}

		if (this.#sessionState !== null) {
			this.#setState("reconnecting");
		} else {
			this.#setState("connecting");
		}
		this.#scheduleReconnect();
	}
	#scheduleReconnect(): void {
		if (this.#state === "incompatible") return;
		if (this.#intentionalClose) {
			this.#setState("closed");
			return;
		}
		// A socket drop mid-attach reaches here twice (close handler and the failed attach); keep one timer.
		if (this.#reconnectTimer !== undefined) return;
		const rc = this.#opts.reconnect!;
		const base = rc.baseDelayMs ?? 500;
		const max = rc.maxDelayMs ?? 15_000;
		const delay = Math.min(max, base * 2 ** this.#reconnectAttempt) * (0.5 + Math.random() * 0.5);
		this.#reconnectAttempt++;
		this.#nextRetryAt = Date.now() + delay;
		this.#reconnectTimer = setTimeout(() => {
			this.#reconnectTimer = undefined;
			this.#nextRetryAt = null;
			if (this.#intentionalClose || this.#state === "incompatible") {
				return;
			}
			this.#openSocket(true).catch(() => {});
		}, delay);
	}
}
