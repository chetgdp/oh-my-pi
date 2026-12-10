/**
 * Call mode controller: mic → AudioWorklet (16 kHz float32) → `/ws/call` on the
 * webgui daemon, which pipes to the local tstt server. Partial and final text reach
 * `onTranscript` listeners (the composer); the controller holds no session logic.
 */
import { callWorkletSource } from "./call-audio";
import { CallTones } from "./call-tones";

export type CallPhase = "connecting" | "listening" | "ending" | "ended" | "error";

export interface CallState {
	phase: CallPhase;
	error: string | null;
	partial: string;
	lastFinal: string;
	/** Mic audio is replaced by silence; the stream stays open so segments still close. */
	muted: boolean;
}

export interface CallSessionOptions {
	/** `ws(s)://host/ws/call` on the session's daemon. */
	url: string;
	protocols: string[];
	/** Authenticated fetch for the daemon; probes the HTTP status after a refused upgrade. */
	probe: (httpUrl: string) => Promise<number>;
	/** Starting the call also turns session voice on; runs once per call. */
	onStart: () => void;
	/** First partial of a segment: the user is talking. */
	onSpeechStart: () => void;
}

export type CallTranscriptEvent = { kind: "partial" | "final"; text: string };

// Narrow browser surfaces (webgui type-checks without the DOM lib).
interface MediaTrack {
	stop(): void;
}
interface MediaStreamLike {
	getTracks(): MediaTrack[];
}
interface AudioNodeLike {
	connect(dest: AudioNodeLike): void;
	disconnect(): void;
}
interface WorkletNodeLike extends AudioNodeLike {
	port: { onmessage: ((ev: { data: ArrayBuffer }) => void) | null };
}
interface CaptureContext {
	readonly destination: AudioNodeLike;
	audioWorklet: { addModule(url: string): Promise<void> };
	createMediaStreamSource(stream: MediaStreamLike): AudioNodeLike;
	createGain(): AudioNodeLike & { gain: { value: number } };
	resume(): Promise<void>;
	close(): Promise<void>;
}
interface CaptureGlobals {
	navigator?: { mediaDevices?: { getUserMedia(c: unknown): Promise<MediaStreamLike> } };
	AudioContext?: new () => CaptureContext;
	AudioWorkletNode?: new (ctx: CaptureContext, name: string) => WorkletNodeLike;
	URL: { createObjectURL(b: Blob): string; revokeObjectURL(u: string): void };
}

const STOP_TIMEOUT_MS = 2000;

interface ServerMessage {
	type?: string;
	text?: string;
	seg?: number;
	message?: string;
	web_default?: string;
}

export class CallSession {
	#opts: CallSessionOptions;
	#state: CallState = { phase: "connecting", error: null, partial: "", lastFinal: "", muted: false };
	#listeners = new Set<() => void>();
	#transcript = new Set<(ev: CallTranscriptEvent) => void>();
	// Kept out of CallState so a 10 Hz meter does not re-render subscribers.
	#level = new Set<(level: number) => void>();
	#ws: WebSocket | null = null;
	#opened = false;
	#ready = false;
	#stream: MediaStreamLike | null = null;
	#ctx: CaptureContext | null = null;
	#node: WorkletNodeLike | null = null;
	#seg: number | null = null;
	#stopped: (() => void) | null = null;
	#prevSessionType: string | undefined;
	#done = false;
	#tones: CallTones | null = null;

	constructor(opts: CallSessionOptions) {
		this.#opts = opts;
	}

	get state(): CallState {
		return this.#state;
	}

	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	#set(patch: Partial<CallState>): void {
		this.#state = { ...this.#state, ...patch };
		for (const l of this.#listeners) l();
	}

	/** Partial text as it grows, then each final (trimmed; empty when the server dropped the segment). */
	onTranscript(listener: (ev: CallTranscriptEvent) => void): () => void {
		this.#transcript.add(listener);
		return () => this.#transcript.delete(listener);
	}

	#emit(ev: CallTranscriptEvent): void {
		for (const l of this.#transcript) l(ev);
	}

	setMuted(muted: boolean): void {
		if (this.#state.muted === muted) return;
		this.#set({ muted });
	}

	/** Input level 0..1 once per captured chunk (~100 ms); 0 while muted. */
	onLevel(listener: (level: number) => void): () => void {
		this.#level.add(listener);
		return () => this.#level.delete(listener);
	}

	#fail(message: string): void {
		if (this.#done) return;
		this.#set({ phase: "error", error: message });
		this.#teardown();
	}

	async start(): Promise<void> {
		this.#opts.onStart();
		this.#tones = new CallTones();
		this.#tones.ring();
		const g = globalThis as unknown as CaptureGlobals;
		const gum = g.navigator?.mediaDevices;
		if (!gum || !g.AudioContext || !g.AudioWorkletNode) {
			this.#fail("Microphone capture is not supported in this browser");
			return;
		}
		// WebKit refuses capture while the page's audio session is "playback" (set by Wren voice).
		const session = audioSession();
		if (session) {
			this.#prevSessionType = session.type;
			session.type = "play-and-record";
		}
		try {
			this.#stream = await gum.getUserMedia({
				audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
			});
		} catch (err) {
			const name = err instanceof Object && "name" in err ? String(err.name) : "";
			this.#fail(
				name === "NotAllowedError" ? "Microphone access denied" : `Microphone unavailable (${name || "unknown"})`,
			);
			return;
		}
		if (this.#done) return this.#teardown();
		const ctx = new g.AudioContext();
		this.#ctx = ctx;
		const url = g.URL.createObjectURL(new Blob([callWorkletSource()], { type: "text/javascript" }));
		try {
			await ctx.audioWorklet.addModule(url);
			await ctx.resume();
		} catch {
			this.#fail("Audio capture failed to start");
			return;
		} finally {
			g.URL.revokeObjectURL(url);
		}
		if (this.#done) return this.#teardown();
		const node = new g.AudioWorkletNode(ctx, "call-capture");
		this.#node = node;
		node.port.onmessage = ev => {
			const muted = this.#state.muted;
			const level = muted ? 0 : chunkLevel(ev.data);
			for (const l of this.#level) l(level);
			if (!this.#ready || this.#ws?.readyState !== WebSocket.OPEN) return;
			// Silence instead of no data: the server's endpointing needs a continuous stream.
			this.#ws.send(muted ? new ArrayBuffer(ev.data.byteLength) : ev.data);
		};
		const src = ctx.createMediaStreamSource(this.#stream);
		src.connect(node);
		// The graph only pulls a node that reaches the destination; mute it.
		const mute = ctx.createGain();
		mute.gain.value = 0;
		node.connect(mute);
		mute.connect(ctx.destination);
		this.#connect();
	}

	#connect(): void {
		const ws = new WebSocket(this.#opts.url, this.#opts.protocols);
		ws.binaryType = "arraybuffer";
		this.#ws = ws;
		ws.onopen = () => {
			this.#opened = true;
		};
		ws.onmessage = ev => {
			if (typeof ev.data !== "string") return;
			let msg: ServerMessage;
			try {
				msg = JSON.parse(ev.data) as ServerMessage;
			} catch {
				return;
			}
			this.#onMessage(ws, msg);
		};
		ws.onclose = ev => {
			this.#stopped?.();
			if (this.#done) return;
			if (!this.#opened) {
				void this.#explainRefusal();
				return;
			}
			if (ev.code === 1011) this.#fail("Speech server unavailable");
			else if (ev.code === 1000) this.#end();
			else this.#fail(`Call disconnected${ev.reason ? `: ${ev.reason}` : ""}`);
		};
	}

	async #explainRefusal(): Promise<void> {
		const u = new URL(this.#opts.url);
		u.protocol = u.protocol === "wss:" ? "https:" : "http:";
		let status = 0;
		try {
			status = await this.#opts.probe(u.toString());
		} catch {
			// Network failure: generic message below.
		}
		if (status === 401) this.#fail("Not authorized");
		else if (status === 409) this.#fail("Call already active");
		else this.#fail("Could not connect to call server");
	}

	#onMessage(ws: WebSocket, msg: ServerMessage): void {
		switch (msg.type) {
			case "hello":
				ws.send(JSON.stringify({ type: "start", model: msg.web_default }));
				break;
			case "ready":
				this.#ready = true;
				this.#set({ phase: "listening" });
				this.#tones?.answered();
				break;
			case "partial":
				if (msg.seg !== this.#seg) {
					this.#seg = msg.seg ?? null;
					this.#opts.onSpeechStart();
				}
				this.#set({ partial: msg.text ?? "" });
				this.#emit({ kind: "partial", text: msg.text ?? "" });
				break;
			case "final": {
				this.#seg = null;
				const text = (msg.text ?? "").trim();
				this.#set({ partial: "", ...(text ? { lastFinal: text } : undefined) });
				// An empty final still ends the segment: the composer drops its partial and resumes the timer.
				this.#emit({ kind: "final", text });
				break;
			}
			case "stopped":
				this.#stopped?.();
				break;
			case "error":
				this.#fail(msg.message ? `Speech server: ${msg.message}` : "Speech server error");
				break;
		}
	}

	/** Hang up: flush with `stop`, wait up to 2 s for `stopped`, then close. */
	async hangUp(): Promise<void> {
		if (this.#done) return;
		this.#tones?.ended();
		const ws = this.#ws;
		this.#ready = false;
		this.#releaseAudio();
		if (ws && ws.readyState === WebSocket.OPEN) {
			this.#set({ phase: "ending" });
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#stopped = resolve;
			const timer = setTimeout(resolve, STOP_TIMEOUT_MS);
			ws.send(JSON.stringify({ type: "stop" }));
			await promise;
			clearTimeout(timer);
		}
		this.#end();
	}

	#end(): void {
		if (this.#done) return;
		this.#set({ phase: "ended", partial: "" });
		this.#teardown();
	}

	#releaseAudio(): void {
		if (this.#node) {
			this.#node.port.onmessage = null;
			this.#node.disconnect();
			this.#node = null;
		}
		for (const t of this.#stream?.getTracks() ?? []) t.stop();
		this.#stream = null;
		this.#ctx?.close().catch(() => {});
		this.#ctx = null;
		const session = audioSession();
		if (session && this.#prevSessionType !== undefined) session.type = this.#prevSessionType;
		this.#prevSessionType = undefined;
	}

	#teardown(): void {
		this.#done = true;
		this.#tones?.ended();
		this.#ready = false;
		this.#releaseAudio();
		const ws = this.#ws;
		this.#ws = null;
		if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) ws.close(1000);
	}
}

/** RMS scaled so normal speech lands around 0.5-1. */
function chunkLevel(buf: ArrayBuffer): number {
	const samples = new Float32Array(buf);
	if (samples.length === 0) return 0;
	let sum = 0;
	for (const s of samples) sum += s * s;
	return Math.min(1, Math.sqrt(sum / samples.length) * 4);
}

interface AudioSessionLike {
	type: string;
}

function audioSession(): AudioSessionLike | undefined {
	const nav: unknown = globalThis.navigator;
	if (!nav || typeof nav !== "object" || !("audioSession" in nav)) return undefined;
	const s = nav.audioSession;
	return s && typeof s === "object" && "type" in s ? (s as AudioSessionLike) : undefined;
}
