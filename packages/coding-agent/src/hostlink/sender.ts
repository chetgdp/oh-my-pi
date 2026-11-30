/**
 * Host link sender (cheisms/hostlink/SPEC.md 4.1, 6.3).
 *
 * One connection per message, at-most-once. The sender sends the text only
 * after the listener proves the token for the peer address. Writes go through
 * `SocketWriter` because Bun's `write` may accept only part of a large frame.
 */

import { isTailnetIpv4 } from "./address";
import { computeListenerMac, computeMsgMac, computeReceiptMac, macsEqual } from "./crypto";
import type { ClockTimer } from "./clock";
import { checkText, encodeFrame, hexToToken, LineBuffer, parseFrame } from "./protocol";
import { CONNECT_TIMEOUT_MS, type HostlinkEnv, SEND_TIMEOUT_MS, systemEnv } from "./seams";
import { SocketWriter } from "./writer";

export type SendStatus =
	| "accepted"
	| "not_delivered"
	| "busy"
	| "invalid_text"
	| "peer_offline"
	| "refused"
	| "unknown"
	| "not_configured";

export interface SendOptions {
	token: Buffer;
	peerAddress: string;
	port: number;
	text: string;
	/** Tool abort stops the wait: `refused` before the text, `unknown` after it. */
	signal?: AbortSignal;
}

export function sendMessage(options: SendOptions): Promise<SendStatus> {
	return sendMessageWithEnv(systemEnv, options);
}

/** Test seam: production wiring cannot select another environment. */
export function sendMessageWithEnv(env: HostlinkEnv, options: SendOptions): Promise<SendStatus> {
	const checked = checkText(options.text);
	if (!checked.ok) return Promise.resolve("invalid_text");
	if (options.token.length !== 32) return Promise.resolve("not_configured");
	if (!isTailnetIpv4(options.peerAddress)) return Promise.resolve("not_configured");
	if (options.signal?.aborted) return Promise.resolve("refused");

	const cnonce = env.nonce();
	const { promise, resolve } = Promise.withResolvers<SendStatus>();
	const buffer = new LineBuffer();
	const timers: ClockTimer[] = [];
	let writer: SocketWriter | undefined;
	let snonce: Buffer | undefined;
	let opened = false;
	let textSent = false;
	let settled = false;

	function finish(status: SendStatus): void {
		if (settled) return;
		settled = true;
		for (const timer of timers) env.clearTimeout(timer);
		options.signal?.removeEventListener("abort", onAbort);
		// Flush any half-written frame, then FIN; a stalled peer is forced shut.
		writer?.end();
		resolve(status);
	}
	function onAbort(): void {
		finish(textSent ? "unknown" : "refused");
	}
	options.signal?.addEventListener("abort", onAbort, { once: true });

	timers.push(
		env.setTimeout(() => {
			if (!opened) finish("peer_offline");
		}, CONNECT_TIMEOUT_MS),
	);
	timers.push(
		env.setTimeout(() => {
			finish(textSent ? "unknown" : "refused");
		}, SEND_TIMEOUT_MS),
	);

	const onWriteFailure = (): void => finish(textSent ? "unknown" : "refused");

	const handleFrame = (bytes: Uint8Array): boolean => {
		const parsed = parseFrame(bytes);
		if (!parsed.ok) {
			finish(textSent ? "unknown" : "refused");
			return false;
		}
		const frame = parsed.frame;
		if (frame.type === "error") {
			if (textSent) finish("unknown");
			else if (frame.code === "busy") finish("busy");
			else finish("refused");
			return false;
		}
		if (snonce === undefined) {
			if (frame.type !== "challenge") {
				finish("refused");
				return false;
			}
			const receivedSnonce = hexToToken(frame.snonce);
			const receivedMac = hexToToken(frame.mac);
			const expected = computeListenerMac(options.token, options.peerAddress, cnonce, receivedSnonce);
			if (!macsEqual(receivedMac, expected)) {
				finish("refused");
				return false;
			}
			snonce = receivedSnonce;
			const mac = computeMsgMac(options.token, options.peerAddress, snonce, cnonce, checked.text);
			textSent = true;
			writer!.write(encodeFrame({ type: "msg", text: checked.text, mac: mac.toString("hex") }));
			return true;
		}
		if (frame.type !== "receipt") {
			finish("unknown");
			return false;
		}
		const receivedMac = hexToToken(frame.mac);
		const expected = computeReceiptMac(options.token, options.peerAddress, cnonce, snonce, frame.status);
		finish(macsEqual(receivedMac, expected) ? frame.status : "unknown");
		return false;
	};

	try {
		env.connect({
			hostname: options.peerAddress,
			port: options.port,
			socket: {
				open(connection) {
					if (settled) {
						// A connect that opens after `peer_offline` must not hold an fd.
						try {
							connection.terminate();
						} catch {
							// Already closed.
						}
						return;
					}
					opened = true;
					env.clearTimeout(timers[0]!);
					writer = new SocketWriter(connection, onWriteFailure);
					writer.write(encodeFrame({ type: "hello", cnonce: cnonce.toString("hex") }));
				},
				data(connection, chunk) {
					if (settled) return;
					for (const event of buffer.push(chunk)) {
						if (event.kind === "invalid") {
							finish(textSent ? "unknown" : "refused");
							return;
						}
						if (!handleFrame(event.bytes)) return;
					}
				},
				drain() {
					writer?.drain();
				},
				close() {
					finish(textSent ? "unknown" : "refused");
				},
				error() {
					finish(opened ? (textSent ? "unknown" : "refused") : "peer_offline");
				},
				// SocketWriter arms this 1 s timeout; do not depend on Bun closing for us.
				timeout(connection) {
					try {
						connection.terminate();
					} catch {
						// Already closed.
					}
					finish(textSent ? "unknown" : "refused");
				},
			},
		}).catch(() => finish("peer_offline"));
	} catch {
		finish("peer_offline");
	}

	return promise;
}
