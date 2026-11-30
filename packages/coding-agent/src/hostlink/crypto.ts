/**
 * Mutual handshake MACs for the host link (cheisms/hostlink/SPEC.md 6.3).
 *
 * The link token never crosses the wire. Each label is distinct so a MAC for
 * one step is not valid for another.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export const LABEL_LISTENER = "hostlink/v1/listener";
export const LABEL_MSG = "hostlink/v1/msg";
export const LABEL_RECEIPT = "hostlink/v1/receipt";

export function newNonce(): Buffer {
	return randomBytes(32);
}

/** `L` in 6.3: the four bytes of a validated dotted IPv4 address. */
export function ipv4Bytes(address: string): Buffer {
	const parts = address.split(".");
	const out = Buffer.allocUnsafe(4);
	for (let i = 0; i < 4; i++) out[i] = Number(parts[i]);
	return out;
}

function hmac(token: Buffer, label: string, ...parts: Uint8Array[]): Buffer {
	const hash = createHmac("sha256", token);
	hash.update(label, "utf8");
	for (const part of parts) hash.update(part);
	return hash.digest();
}

export function computeListenerMac(token: Buffer, listenerAddress: string, cnonce: Buffer, snonce: Buffer): Buffer {
	return hmac(token, LABEL_LISTENER, ipv4Bytes(listenerAddress), cnonce, snonce);
}

export function computeMsgMac(
	token: Buffer,
	listenerAddress: string,
	snonce: Buffer,
	cnonce: Buffer,
	text: string,
): Buffer {
	return hmac(token, LABEL_MSG, ipv4Bytes(listenerAddress), snonce, cnonce, Buffer.from(text, "utf8"));
}

export function computeReceiptMac(
	token: Buffer,
	listenerAddress: string,
	cnonce: Buffer,
	snonce: Buffer,
	status: string,
): Buffer {
	return hmac(token, LABEL_RECEIPT, ipv4Bytes(listenerAddress), cnonce, snonce, Buffer.from(status, "utf8"));
}

export function macsEqual(a: Buffer, b: Buffer): boolean {
	return a.length === b.length && timingSafeEqual(a, b);
}
