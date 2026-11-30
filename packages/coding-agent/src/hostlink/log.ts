/**
 * Rate-limited refusal log for the host link (cheisms/hostlink/SPEC.md 6.4).
 *
 * A peer port that receives scans must not fill the log. The window is fixed
 * and starts at construction, so the first minute is bounded too.
 */

import type { Clock } from "./clock";

export class RefusalLog {
	#windowStart: number;
	#count = 0;

	constructor(
		private readonly clock: Clock,
		private readonly sink: (line: string) => void,
		private readonly limit = 10,
		private readonly windowMs = 60_000,
	) {
		this.#windowStart = clock.now();
	}

	record(reason: string, source: string): void {
		const now = this.clock.now();
		if (now - this.#windowStart >= this.windowMs) {
			this.#windowStart = now;
			this.#count = 0;
		}
		if (this.#count >= this.limit) return;
		this.#count++;
		this.sink(`hostlink refused ${reason} from ${source}`);
	}
}
