/**
 * Mic capture for call mode: context-rate float32 → 16 kHz mono float32 chunks.
 *
 * `BoxResampler` is the single resampling implementation. The AudioWorklet runs
 * it verbatim: its source is embedded via `toString()`, so it MUST NOT reference
 * any symbol outside its own body.
 */

export const CALL_SAMPLE_RATE = 16000;
/** ~100 ms at 16 kHz. */
export const CALL_CHUNK_SAMPLES = 1600;

/**
 * Area-averaging (box filter) resampler for downsampling. Each output sample is the
 * mean of the input over its exact span of `inRate / outRate` input samples, with
 * fractional edge weights; the partial span carries across `process` calls, so
 * chunked input yields exactly `floor(totalIn * outRate / inRate)` samples, no drift.
 */
export class BoxResampler {
	// Spans are counted in integer units (1 input sample = outRate, 1 output = inRate),
	// so the carried position is exact and cannot drift over long calls.
	inRate: number;
	outRate: number;
	acc: number;
	need: number;

	constructor(inRate: number, outRate: number) {
		if (!Number.isInteger(inRate) || !Number.isInteger(outRate) || outRate <= 0 || inRate < outRate) {
			throw new Error("BoxResampler only downsamples between integer rates");
		}
		this.inRate = inRate;
		this.outRate = outRate;
		this.acc = 0;
		this.need = inRate;
	}

	/** Writes resampled output for `input` into `out` from `offset`; returns the new offset. */
	process(input: Float32Array, out: Float32Array, offset: number): number {
		const inRate = this.inRate;
		const step = this.outRate;
		let acc = this.acc;
		let need = this.need;
		let o = offset;
		for (let i = 0; i < input.length; i++) {
			const x = input[i];
			if (need > step) {
				acc += x * step;
				need -= step;
				continue;
			}
			// This sample completes the current output; its remainder starts the next.
			acc += x * need;
			out[o++] = acc / inRate;
			const rest = step - need;
			acc = x * rest;
			need = inRate - rest;
		}
		this.acc = acc;
		this.need = need;
		return o;
	}

	/** Upper bound of output samples produced by `process` for `n` input samples. */
	maxOutput(n: number): number {
		return Math.ceil((n * this.outRate) / this.inRate) + 1;
	}
}

/** Worklet processor source; loaded from a Blob URL so it needs no build entry. */
export function callWorkletSource(): string {
	return `const BoxResampler = (${BoxResampler.toString()});
class CallCaptureProcessor extends AudioWorkletProcessor {
	constructor() {
		super();
		this.r = new BoxResampler(sampleRate, ${CALL_SAMPLE_RATE});
		this.buf = new Float32Array(${CALL_CHUNK_SAMPLES} + 512);
		this.n = 0;
		this.mono = new Float32Array(128);
	}
	process(inputs) {
		const input = inputs[0];
		if (!input || input.length === 0) return true;
		const len = input[0].length;
		let src = input[0];
		if (input.length > 1) {
			if (this.mono.length < len) this.mono = new Float32Array(len);
			const m = this.mono;
			const k = 1 / input.length;
			for (let i = 0; i < len; i++) {
				let s = 0;
				for (let c = 0; c < input.length; c++) s += input[c][i];
				m[i] = s * k;
			}
			src = m.subarray(0, len);
		}
		if (this.buf.length - this.n < this.r.maxOutput(len)) {
			const grown = new Float32Array(this.buf.length * 2);
			grown.set(this.buf.subarray(0, this.n));
			this.buf = grown;
		}
		this.n = this.r.process(src, this.buf, this.n);
		if (this.n >= ${CALL_CHUNK_SAMPLES}) {
			const chunk = this.buf.slice(0, this.n);
			this.n = 0;
			this.port.postMessage(chunk.buffer, [chunk.buffer]);
		}
		return true;
	}
}
registerProcessor("call-capture", CallCaptureProcessor);
`;
}
