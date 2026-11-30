/**
 * Queued socket writer for the host link (cheisms/hostlink/SPEC.md 5.3).
 *
 * Bun's `socket.write` is unbuffered: it can accept fewer bytes than given.
 * A `msg` frame is up to ~98 KiB, so dropping the return value loses a frame.
 * This keeps the remainder and flushes it from the socket `drain` handler.
 */

import { CLOSE_TIMEOUT_SECONDS } from "./seams";

export class SocketWriter {
	#queue: Buffer[] = [];
	#pending: Buffer | undefined;
	#ending = false;
	#ended = false;
	#failed = false;

	constructor(
		private readonly socket: Bun.Socket,
		private readonly onFailure: () => void,
	) {}

	write(line: string): void {
		if (this.#ending || this.#failed) return;
		this.#queue.push(Buffer.from(line, "utf8"));
		this.#flush();
	}

	drain(): void {
		this.#flush();
	}

	/** Flush what is queued, then send FIN; forces a close if the peer stalls. */
	end(): void {
		if (this.#ending) return;
		this.#ending = true;
		// Arm now: a peer that never drains must not hold the socket open.
		try {
			this.socket.timeout(CLOSE_TIMEOUT_SECONDS);
		} catch {
			// Older Bun builds may lack timeout; end() still sends FIN.
		}
		this.#flush();
	}

	#flush(): void {
		if (this.#failed) return;
		while (this.#pending !== undefined || this.#queue.length > 0) {
			if (this.#pending === undefined) this.#pending = this.#queue.shift()!;
			const written = this.socket.write(this.#pending);
			if (written < 0) {
				this.#fail();
				return;
			}
			if (written < this.#pending.length) {
				this.#pending = this.#pending.subarray(written);
				return;
			}
			this.#pending = undefined;
		}
		if (this.#ending && !this.#ended) this.#close();
	}

	#fail(): void {
		if (this.#failed) return;
		this.#failed = true;
		this.#queue = [];
		this.#pending = undefined;
		this.#close();
		this.onFailure();
	}

	#close(): void {
		this.#ended = true;
		try {
			this.socket.end();
		} catch {
			// The socket may already be gone; the caller still cleans its state.
		}
	}
}
