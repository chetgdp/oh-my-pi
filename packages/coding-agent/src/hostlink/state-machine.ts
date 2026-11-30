/**
 * Listener connection states (cheisms/hostlink/SPEC.md 3.1).
 *
 * Every transition is checked here so a bug cannot skip a handshake step.
 */

import { HostlinkAssertionError } from "./assert";

export const LINK_STATES = [
	"ACCEPTED",
	"ADDR_OK",
	"HELLO_RECEIVED",
	"CHALLENGE_SENT",
	"MSG_RECEIVED",
	"RECEIPT_SENT",
	"CLOSED",
] as const;

export type LinkState = (typeof LINK_STATES)[number];

export const ALLOWED_TRANSITIONS: Readonly<Record<LinkState, readonly LinkState[]>> = {
	ACCEPTED: ["ADDR_OK", "CLOSED"],
	ADDR_OK: ["HELLO_RECEIVED", "CLOSED"],
	HELLO_RECEIVED: ["CHALLENGE_SENT", "CLOSED"],
	CHALLENGE_SENT: ["MSG_RECEIVED", "CLOSED"],
	MSG_RECEIVED: ["RECEIPT_SENT", "CLOSED"],
	RECEIPT_SENT: ["CLOSED"],
	CLOSED: [],
};

export class LinkStateMachine {
	#state: LinkState = "ACCEPTED";

	get state(): LinkState {
		return this.#state;
	}

	transition(next: LinkState): void {
		if (!ALLOWED_TRANSITIONS[this.#state].includes(next)) {
			throw new HostlinkAssertionError(`state:${this.#state}->${next}`);
		}
		this.#state = next;
	}

	close(): void {
		if (this.#state !== "CLOSED") this.transition("CLOSED");
	}
}
