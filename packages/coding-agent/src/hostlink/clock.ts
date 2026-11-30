/**
 * Timer and wall-clock seam for the host link (cheisms/hostlink/SPEC.md 8).
 *
 * Deadlines and the refusal log window are injected so the tests can advance
 * time without sleeping.
 */

export interface ClockTimer {
	readonly id: unknown;
}

export interface Clock {
	now(): number;
	setTimeout(callback: () => void, ms: number): ClockTimer;
	clearTimeout(timer: ClockTimer): void;
}

export const systemClock: Clock = {
	now: () => Date.now(),
	setTimeout: (callback, ms) => ({ id: setTimeout(callback, ms) }),
	clearTimeout: timer => clearTimeout(timer.id as Timer),
};
