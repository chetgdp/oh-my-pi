import { describe, expect, it } from "bun:test";
import {
	checkText,
	encodeFrame,
	type Frame,
	hexToToken,
	LineBuffer,
	MAX_FRAME_BYTES,
	MAX_TEXT_BYTES,
	parseFrame,
	type ParseResult,
} from "@oh-my-pi/pi-coding-agent/hostlink/protocol";

const NONCE = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
const MAC = "1f1e1d1c1b1a191817161514131211100f0e0d0c0b0a09080706050403020100";

/** Deterministic PRNG so a fuzz failure is reproducible. */
function mulberry32(seed: number): () => number {
	let a = seed >>> 0;
	return () => {
		a = (a + 0x6d2b79f5) >>> 0;
		let t = a;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
	};
}

describe("hostlink frame parser", () => {
	it("round-trips every frame type", () => {
		const frames: Frame[] = [
			{ type: "hello", cnonce: NONCE },
			{ type: "challenge", snonce: NONCE, mac: MAC },
			{ type: "msg", text: "hello <irc>", mac: MAC },
			{ type: "receipt", status: "accepted", mac: MAC },
			{ type: "error", code: "busy" },
		];
		for (const frame of frames) {
			const encoded = encodeFrame(frame);
			expect(encoded.endsWith("\n")).toBe(true);
			const result = parseFrame(Buffer.from(encoded.slice(0, -1)));
			expect(result).toEqual({ ok: true, frame });
		}
	});

	it("rejects everything the wire format does not state", () => {
		const cases: Array<[string, Uint8Array]> = [
			["challenge bad field", Buffer.from(`{"type":"challenge","snonce":"${NONCE}","mac":"${MAC.toUpperCase()}"}`)],
			["carriage return", Buffer.from(`{"type":"hello","cnonce":"${NONCE}"}\r`)],
			["invalid utf8", Buffer.from([0xff, 0xfe])],
			["bad json", Buffer.from("{")],
			["array", Buffer.from("[]")],
			["null", Buffer.from("null")],
			["unknown type", Buffer.from('{"type":"nope"}')],
			["unknown key", Buffer.from(`{"type":"hello","cnonce":"${NONCE}","extra":1}`)],
			["missing key", Buffer.from('{"type":"hello"}')],
			["wrong field type", Buffer.from('{"type":"hello","cnonce":1}')],
			["uppercase hex", Buffer.from('{"type":"hello","cnonce":"' + NONCE.toUpperCase() + '"}')],
			["short hex", Buffer.from(`{"type":"hello","cnonce":"${NONCE.slice(0, 62)}"}`)],
			["long hex", Buffer.from(`{"type":"hello","cnonce":"${NONCE}00"}`)],
			["non-hex", Buffer.from('{"type":"hello","cnonce":"' + "g".repeat(64) + '"}')],
			["bad receipt status", Buffer.from(`{"type":"receipt","status":"ok","mac":"${MAC}"}`)],
			["bad error code", Buffer.from('{"type":"error","code":"nope"}')],
			["msg text not string", Buffer.from(`{"type":"msg","text":1,"mac":"${MAC}"}`)],
		];
		for (const [name, bytes] of cases) {
			const result = parseFrame(bytes);
			expect(result.ok, name).toBe(false);
		}
	});

	it("parses escaped lone surrogates but the text check refuses them", () => {
		const result = parseFrame(Buffer.from(`{"type":"msg","text":"\\ud800","mac":"${MAC}"}`));
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.frame.type).toBe("msg");
		if (result.frame.type !== "msg") return;
		expect(checkText(result.frame.text)).toEqual({ ok: false, reason: "ill_formed" });
	});

	it("decodes a validated hex field to 32 bytes", () => {
		expect(hexToToken(NONCE)).toHaveLength(32);
		expect(hexToToken(NONCE).toString("hex")).toBe(NONCE);
	});
});

describe("hostlink line buffer", () => {
	it("emits complete lines and keeps the remainder", () => {
		const buffer = new LineBuffer();
		expect(buffer.push(Buffer.from("one\ntw"))).toEqual([{ kind: "line", bytes: Buffer.from("one") }]);
		expect(buffer.pendingBytes).toBe(2);
		expect(buffer.push(Buffer.from("o\nthree"))).toEqual([{ kind: "line", bytes: Buffer.from("two") }]);
		expect(buffer.pendingBytes).toBe(5);
		expect(buffer.push(Buffer.from("\n"))).toEqual([{ kind: "line", bytes: Buffer.from("three") }]);
	});

	it("accepts exactly 131072 bytes and refuses 131073", () => {
		const maxLine = new Uint8Array(MAX_FRAME_BYTES + 1);
		maxLine[MAX_FRAME_BYTES] = 0x0a;
		const exact = new LineBuffer();
		const events = exact.push(maxLine);
		expect(events).toHaveLength(1);
		expect(events[0]?.kind).toBe("line");
		expect(exact.pendingBytes).toBe(0);

		const over = new LineBuffer();
		expect(over.push(new Uint8Array(MAX_FRAME_BYTES).fill(0x61))).toEqual([]);
		expect(over.pendingBytes).toBe(MAX_FRAME_BYTES);
		expect(over.push(new Uint8Array([0x61]))).toEqual([{ kind: "invalid", reason: "line_too_long" }]);
		expect(over.pendingBytes).toBe(0);
		expect(over.push(Buffer.from("ignored\n"))).toEqual([]);
	});

	it("refuses an overflowing line that ends in the same chunk", () => {
		const buffer = new LineBuffer();
		expect(buffer.push(new Uint8Array(MAX_FRAME_BYTES).fill(0x61))).toEqual([]);
		expect(buffer.push(Buffer.from("a\n"))).toEqual([{ kind: "invalid", reason: "line_too_long" }]);
		expect(buffer.pendingBytes).toBe(0);
	});

	it("refuses control characters in text", () => {
		for (const value of ["a\u0000b", "a\u0007b", "a\u007fb", "a\u0085b"]) {
			expect(checkText(value)).toEqual({ ok: false, reason: "control" });
		}
		expect(checkText("a\tb\nc")).toEqual({ ok: true, text: "a\tb\nc" });
	});

	it("rejects a leading BOM", () => {
		const text = `\uFEFF{"type":"hello","cnonce":"${NONCE}"}`;
		expect(parseFrame(Buffer.from(text)).ok).toBe(false);
	});

	it("reports bytes after a msg line as separate lines", () => {
		const buffer = new LineBuffer();
		const events = buffer.push(Buffer.from(`{"type":"error","code":"busy"}\nextra\n`));
		expect(events.filter(event => event.kind === "line")).toHaveLength(2);
	});

	it("T8: fuzz by mutation of valid frames, seed 1, 100000 lines", () => {
		const random = mulberry32(1);
		const baseFrames: Frame[] = [
			{ type: "hello", cnonce: NONCE },
			{ type: "challenge", snonce: NONCE, mac: MAC },
			{ type: "msg", text: "hello", mac: MAC },
			{ type: "receipt", status: "accepted", mac: MAC },
			{ type: "error", code: "busy" },
		];
		const keySets: Record<string, readonly string[]> = {
			hello: ["cnonce", "type"],
			challenge: ["mac", "snonce", "type"],
			msg: ["mac", "text", "type"],
			receipt: ["mac", "status", "type"],
			error: ["code", "type"],
		};
		const wrongValues = [1, true, null, [], {}, "x"];
		let accepted = 0;
		let failure = "";
		const check = (ok: boolean, message: string): void => {
			if (!ok && failure === "") failure = message;
		};

		for (let run = 0; run < 100_000; run++) {
			const base = baseFrames[Math.floor(random() * baseFrames.length)]!;
			const record = JSON.parse(JSON.stringify(base)) as Record<string, unknown>;
			const keys = Object.keys(record).filter(key => key !== "type");
			const mutations = Math.floor(random() * 4);
			for (let mutation = 0; mutation < mutations; mutation++) {
				const key = keys[Math.floor(random() * keys.length)];
				switch (Math.floor(random() * 7)) {
					case 0:
						if (key !== undefined) delete record[key];
						break;
					case 1:
						record[`extra${mutation}`] = wrongValues[Math.floor(random() * wrongValues.length)];
						break;
					case 2:
						if (key !== undefined) {
							record[`renamed${mutation}`] = record[key];
							delete record[key];
						}
						break;
					case 3:
						if (key !== undefined) record[key] = wrongValues[Math.floor(random() * wrongValues.length)];
						break;
					case 4:
						for (const [field, value] of Object.entries(record)) {
							if (typeof value === "string" && /^[0-9a-fA-F]{64}$/.test(value))
								record[field] = value.toUpperCase();
						}
						break;
					case 5:
						if (key !== undefined && typeof record[key] === "string") {
							const value = record[key] as string;
							record[key] = value.length > 1 ? value.slice(0, -1) : `${value}0`;
						}
						break;
					case 6:
						if (key !== undefined && typeof record[key] === "string" && (record[key] as string).length < 70) {
							record[key] = `${record[key]}0`;
						}
						break;
				}
			}

			let text = JSON.stringify(record);
			const shape = Math.floor(random() * 4);
			if (shape === 0) text = `${text}\r`;
			else if (shape === 1) text = ` ${text} `;
			else if (shape === 2) text = `\uFEFF${text}`;
			const bytes = shape === 3 ? Buffer.concat([Buffer.from(text), Buffer.from([0xff])]) : Buffer.from(text);

			const buffer = new LineBuffer();
			let offset = 0;
			const chunks = 1 + Math.floor(random() * 4);
			for (let chunk = 0; chunk < chunks; chunk++) {
				const remaining = bytes.length - offset;
				const take = chunk === chunks - 1 ? remaining : Math.floor(random() * (remaining + 1));
				buffer.push(bytes.subarray(offset, offset + take));
				offset += take;
				check(buffer.pendingBytes <= MAX_FRAME_BYTES, `run ${run}: buffer above the limit`);
			}
			const events = buffer.push(Buffer.from("\n"));
			check(buffer.pendingBytes === 0, `run ${run}: newline left bytes pending`);
			for (const event of events) {
				check(event.kind === "line", `run ${run}: unexpected event kind`);
				if (event.kind !== "line") continue;
				let parsed: ParseResult;
				try {
					parsed = parseFrame(event.bytes);
				} catch (error) {
					check(false, `run ${run}: parseFrame threw ${String(error)}`);
					continue;
				}
				if (!parsed.ok) continue;
				accepted++;
				const frameKeys = Object.keys(parsed.frame).sort();
				check(
					JSON.stringify(frameKeys) === JSON.stringify([...keySets[parsed.frame.type]!].sort()),
					`run ${run}: accepted frame has the wrong key set`,
				);
				const roundTrip = parseFrame(Buffer.from(encodeFrame(parsed.frame).slice(0, -1)));
				check(
					roundTrip.ok && JSON.stringify(roundTrip.frame) === JSON.stringify(parsed.frame),
					`run ${run}: accepted frame does not round-trip`,
				);
			}
		}
		check(accepted > 1000, `only ${accepted} mutated lines stayed valid`);
		expect(failure).toBe("");
	});

	it("T8: deep nesting and every JSON.parse failure are not valid", () => {
		const depth = 20_000;
		const nested = Buffer.from("[".repeat(depth) + "]".repeat(depth));
		expect(() => parseFrame(nested)).not.toThrow();
		expect(parseFrame(nested).ok).toBe(false);
		for (const text of ["", "{", "}", "[", '{"type":', "tru", "nul", '"unterminated']) {
			expect(parseFrame(Buffer.from(text)).ok, text).toBe(false);
		}
	});
});

describe("hostlink text check", () => {
	it("accepts 16384 bytes and refuses 16385", () => {
		expect(checkText("a".repeat(MAX_TEXT_BYTES))).toEqual({ ok: true, text: "a".repeat(MAX_TEXT_BYTES) });
		expect(checkText("a".repeat(MAX_TEXT_BYTES + 1))).toEqual({ ok: false, reason: "too_long" });
	});

	it("refuses empty, blank, ill-formed, and non-string input", () => {
		expect(checkText("")).toEqual({ ok: false, reason: "empty" });
		expect(checkText(" \t\n")).toEqual({ ok: false, reason: "blank" });
		expect(checkText("\ud800")).toEqual({ ok: false, reason: "ill_formed" });
		expect(checkText(42)).toEqual({ ok: false, reason: "type" });
	});

	it("counts bytes, not characters", () => {
		expect(checkText("é".repeat(8192))).toEqual({ ok: true, text: "é".repeat(8192) });
		expect(checkText("é".repeat(8193))).toEqual({ ok: false, reason: "too_long" });
	});
});
