import { describe, expect, test } from "bun:test";
import { BoxResampler, CALL_SAMPLE_RATE, callWorkletSource } from "../src/lib/call-audio";

function runChunked(inRate: number, input: Float32Array, block: number): Float32Array {
	const r = new BoxResampler(inRate, CALL_SAMPLE_RATE);
	const out = new Float32Array(r.maxOutput(input.length) + 8);
	let n = 0;
	for (let i = 0; i < input.length; i += block) n = r.process(input.subarray(i, i + block), out, n);
	return out.subarray(0, n);
}

function sine(rate: number, freq: number, amp: number, seconds: number): Float32Array {
	const a = new Float32Array(Math.round(rate * seconds));
	for (let i = 0; i < a.length; i++) a[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
	return a;
}

describe("BoxResampler", () => {
	for (const rate of [48000, 44100]) {
		test(`${rate} → 16000 sample count has no drift across 128-sample blocks`, () => {
			// 60 s of worklet render quanta.
			const total = rate * 60;
			const out = runChunked(rate, new Float32Array(total), 128);
			expect(out.length).toBe(Math.floor((total * CALL_SAMPLE_RATE) / rate));
		});

		test(`${rate} → 16000 chunking does not change output`, () => {
			const input = sine(rate, 440, 0.5, 1);
			const whole = runChunked(rate, input, input.length);
			const odd = runChunked(rate, input, 37);
			expect(odd.length).toBe(whole.length);
			for (let i = 0; i < whole.length; i++) expect(Math.abs(odd[i] - whole[i])).toBeLessThan(1e-6);
		});

		test(`${rate} → 16000 keeps a 440 Hz sine's frequency and amplitude`, () => {
			const out = runChunked(rate, sine(rate, 440, 0.5, 2), 128);
			const body = out.subarray(100, out.length - 100);
			let crossings = 0;
			let peak = 0;
			for (let i = 1; i < body.length; i++) {
				if (body[i - 1] < 0 && body[i] >= 0) crossings++;
				peak = Math.max(peak, Math.abs(body[i]));
			}
			const freq = (crossings * CALL_SAMPLE_RATE) / body.length;
			expect(Math.abs(freq - 440)).toBeLessThan(2);
			expect(Math.abs(peak - 0.5)).toBeLessThan(0.01);
		});
	}

	test("worklet source embeds the same resampler", () => {
		const src = callWorkletSource();
		const factory = new Function(`${src.split("class CallCaptureProcessor")[0]}; return BoxResampler;`);
		const Embedded = factory() as typeof BoxResampler;
		const input = sine(48000, 440, 0.5, 0.1);
		const a = new Float32Array(2000);
		const b = new Float32Array(2000);
		const na = new Embedded(48000, CALL_SAMPLE_RATE).process(input, a, 0);
		const nb = new BoxResampler(48000, CALL_SAMPLE_RATE).process(input, b, 0);
		expect(na).toBe(nb);
		expect(Array.from(a.subarray(0, na))).toEqual(Array.from(b.subarray(0, nb)));
	});
});
