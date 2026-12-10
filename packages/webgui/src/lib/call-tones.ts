/**
 * Call mode cues, synthesized with oscillators so they cost no download:
 * a ring that repeats until the speech server is ready, a rising chime when
 * the call is answered, and a falling chime when it ends.
 */

// Narrow browser surfaces (webgui type-checks without the DOM lib).
interface ParamLike {
	setValueAtTime(v: number, t: number): void;
	linearRampToValueAtTime(v: number, t: number): void;
	exponentialRampToValueAtTime(v: number, t: number): void;
}
interface NodeLike {
	connect(dest: NodeLike): void;
}
interface OscLike extends NodeLike {
	type: string;
	frequency: ParamLike;
	start(t: number): void;
	stop(t: number): void;
}
interface ToneContext {
	readonly currentTime: number;
	readonly destination: NodeLike;
	createOscillator(): OscLike;
	createGain(): NodeLike & { gain: ParamLike };
	resume(): Promise<void>;
	close(): Promise<void>;
}

/** Quiet enough to sit under Wren speech and to be removed by mic echo cancellation. */
const PEAK = 0.08;
const RING_PERIOD_MS = 1600;
const RING_NOTES: readonly [number, number][] = [
	[0, 880],
	[0.18, 880],
];
const ANSWER_NOTES: readonly [number, number][] = [
	[0, 523.25],
	[0.11, 783.99],
];
const END_NOTES: readonly [number, number][] = [
	[0, 783.99],
	[0.13, 523.25],
	[0.26, 392],
];
const NOTE_S = 0.14;
/** Close the context after the last end note has decayed. */
const END_CLOSE_MS = 600;

export class CallTones {
	#ctx: ToneContext | null;
	#ring: Timer | null = null;
	#finished = false;

	/** Must run inside the tap handler: iOS starts audio only from a user gesture. */
	constructor() {
		const g = globalThis as unknown as { AudioContext?: new () => ToneContext };
		this.#ctx = g.AudioContext ? new g.AudioContext() : null;
		this.#ctx?.resume().catch(() => {});
	}

	ring(): void {
		if (!this.#ctx || this.#ring || this.#finished) return;
		this.#play(RING_NOTES);
		this.#ring = setInterval(() => this.#play(RING_NOTES), RING_PERIOD_MS);
	}

	answered(): void {
		if (this.#finished) return;
		this.#stopRing();
		this.#play(ANSWER_NOTES);
	}

	/** Plays the end chime once, then releases the context. */
	ended(): void {
		if (this.#finished) return;
		this.#finished = true;
		this.#stopRing();
		this.#play(END_NOTES);
		const ctx = this.#ctx;
		this.#ctx = null;
		if (ctx) setTimeout(() => ctx.close().catch(() => {}), END_CLOSE_MS);
	}

	#stopRing(): void {
		clearInterval(this.#ring ?? undefined);
		this.#ring = null;
	}

	#play(notes: readonly [number, number][]): void {
		const ctx = this.#ctx;
		if (!ctx) return;
		const t0 = ctx.currentTime + 0.01;
		for (const [offset, freq] of notes) {
			const t = t0 + offset;
			const osc = ctx.createOscillator();
			osc.type = "sine";
			osc.frequency.setValueAtTime(freq, t);
			const env = ctx.createGain();
			env.gain.setValueAtTime(0.0001, t);
			env.gain.linearRampToValueAtTime(PEAK, t + 0.01);
			env.gain.exponentialRampToValueAtTime(0.0001, t + NOTE_S);
			osc.connect(env);
			env.connect(ctx.destination);
			osc.start(t);
			osc.stop(t + NOTE_S + 0.02);
		}
	}
}
