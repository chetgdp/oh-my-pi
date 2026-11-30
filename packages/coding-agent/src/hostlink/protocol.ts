/**
 * Wire format for the host link (cheisms/hostlink/SPEC.md 5.3, 5.4).
 *
 * Each frame is one JSON object on one line. A line over 131072 bytes is not
 * valid, so the buffer never grows past that limit: the length check runs
 * before bytes are appended.
 */

import { isRecord } from "@oh-my-pi/pi-utils";

export const MAX_FRAME_BYTES = 131_072;
export const MAX_TEXT_BYTES = 16_384;

/** A 32-byte nonce or MAC in lowercase hex. */
export const HEX_32_RE = /^[0-9a-f]{64}$/;

export type ReceiptStatus = "accepted" | "not_delivered";
export type ErrorCode = "busy" | "refused" | "invalid_text";

export type Frame =
	| { type: "hello"; cnonce: string }
	| { type: "challenge"; snonce: string; mac: string }
	| { type: "msg"; text: string; mac: string }
	| { type: "receipt"; status: ReceiptStatus; mac: string }
	| { type: "error"; code: ErrorCode };

export type ParseResult = { ok: true; frame: Frame } | { ok: false; reason: string };

export type TextCheck = { ok: true; text: string } | { ok: false; reason: string };

const FRAME_KEYS: Record<Frame["type"], readonly string[]> = {
	hello: ["cnonce", "type"],
	challenge: ["mac", "snonce", "type"],
	msg: ["mac", "text", "type"],
	receipt: ["mac", "status", "type"],
	error: ["code", "type"],
};

const RECEIPT_STATUSES: readonly ReceiptStatus[] = ["accepted", "not_delivered"];
const ERROR_CODES: readonly ErrorCode[] = ["busy", "refused", "invalid_text"];

// ignoreBOM keeps a leading U+FEFF in the text, so JSON.parse rejects it.
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

// C0 (except tab and newline), DEL, and C1. Same set as sanitizeText.
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/u;

export function encodeFrame(frame: Frame): string {
	return `${JSON.stringify(frame)}\n`;
}

function isHex32(value: unknown): value is string {
	return typeof value === "string" && HEX_32_RE.test(value);
}

/**
 * Parse one complete line (without its `\n`). Returns a reason on anything the
 * format does not state, so the caller can answer `refused` and log the code.
 */
export function parseFrame(line: Uint8Array): ParseResult {
	if (line.includes(0x0d)) return { ok: false, reason: "cr" };
	let text: string;
	try {
		text = UTF8.decode(line);
	} catch {
		return { ok: false, reason: "utf8" };
	}
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return { ok: false, reason: "json" };
	}
	if (!isRecord(value)) return { ok: false, reason: "not_object" };
	const kind = value.type;
	if (typeof kind !== "string" || !Object.hasOwn(FRAME_KEYS, kind)) return { ok: false, reason: "type" };
	const frameType = kind as Frame["type"];
	const expected = FRAME_KEYS[frameType];
	if (Object.keys(value).length !== expected.length) return { ok: false, reason: "keys" };
	for (const key of expected) {
		if (!Object.hasOwn(value, key)) return { ok: false, reason: "keys" };
	}
	switch (frameType) {
		case "hello":
			return isHex32(value.cnonce) ? { ok: true, frame: { type: frameType, cnonce: value.cnonce } } : bad("cnonce");
		case "challenge":
			return isHex32(value.snonce) && isHex32(value.mac)
				? { ok: true, frame: { type: frameType, snonce: value.snonce, mac: value.mac } }
				: bad("challenge_field");
		case "msg":
			return typeof value.text === "string" && isHex32(value.mac)
				? { ok: true, frame: { type: frameType, text: value.text, mac: value.mac } }
				: bad("msg_field");
		case "receipt":
			return RECEIPT_STATUSES.includes(value.status as ReceiptStatus) && isHex32(value.mac)
				? { ok: true, frame: { type: frameType, status: value.status as ReceiptStatus, mac: value.mac } }
				: bad("receipt_field");
		case "error":
			return ERROR_CODES.includes(value.code as ErrorCode)
				? { ok: true, frame: { type: frameType, code: value.code as ErrorCode } }
				: bad("error_code");
	}
}

function bad(reason: string): ParseResult {
	return { ok: false, reason };
}

/**
 * The sender and the listener run the same text check (SPEC.md 5.4).
 */
export function checkText(value: unknown): TextCheck {
	if (typeof value !== "string") return { ok: false, reason: "type" };
	if (!value.isWellFormed()) return { ok: false, reason: "ill_formed" };
	if (CONTROL_RE.test(value)) return { ok: false, reason: "control" };
	const bytes = Buffer.byteLength(value, "utf8");
	if (bytes < 1) return { ok: false, reason: "empty" };
	if (bytes > MAX_TEXT_BYTES) return { ok: false, reason: "too_long" };
	if (!/\S/u.test(value)) return { ok: false, reason: "blank" };
	return { ok: true, text: value };
}

export type LineEvent = { kind: "line"; bytes: Uint8Array } | { kind: "invalid"; reason: "line_too_long" };

/**
 * Accumulates bytes until `\n`. Once the pending line would pass
 * MAX_FRAME_BYTES it reports `invalid` and drops everything; the framing is
 * unusable at that point, so later pushes return nothing.
 */
export class LineBuffer {
	#chunks: Uint8Array[] = [];
	#length = 0;
	#broken = false;

	get pendingBytes(): number {
		return this.#length;
	}

	push(chunk: Uint8Array): LineEvent[] {
		if (this.#broken) return [];
		const events: LineEvent[] = [];
		let start = 0;
		for (let i = 0; i < chunk.length; i++) {
			if (chunk[i] !== 0x0a) continue;
			const segment = chunk.subarray(start, i);
			if (this.#length + segment.length > MAX_FRAME_BYTES) {
				this.#reset();
				this.#broken = true;
				events.push({ kind: "invalid", reason: "line_too_long" });
				return events;
			}
			this.#chunks.push(segment.slice());
			this.#length += segment.length;
			events.push({ kind: "line", bytes: this.#take() });
			start = i + 1;
		}
		const rest = chunk.subarray(start);
		if (this.#length + rest.length > MAX_FRAME_BYTES) {
			this.#reset();
			this.#broken = true;
			events.push({ kind: "invalid", reason: "line_too_long" });
			return events;
		}
		if (rest.length > 0) {
			this.#chunks.push(rest.slice());
			this.#length += rest.length;
		}
		return events;
	}

	#take(): Uint8Array {
		const line = this.#chunks.length === 1 ? this.#chunks[0]! : concat(this.#chunks, this.#length);
		this.#reset();
		return line;
	}

	#reset(): void {
		this.#chunks = [];
		this.#length = 0;
	}
}

function concat(chunks: Uint8Array[], length: number): Uint8Array {
	const out = new Uint8Array(length);
	let offset = 0;
	for (const chunk of chunks) {
		out.set(chunk, offset);
		offset += chunk.length;
	}
	return out;
}

/** Decode a validated 32-byte hex field. Call only after `HEX_32_RE` passed. */
export function hexToToken(hex: string): Buffer {
	return Buffer.from(hex, "hex");
}
