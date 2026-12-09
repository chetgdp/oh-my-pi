/**
 * Call-mode interrupt guard. An abort drops user input the host has not yet recorded
 * or queued: a prompt still in the input gate is cancelled, and an idle prompt still
 * in turn setup bails before its user message is written (it then reports
 * `prompt_result` with `agentInvoked: false`). Queued steers/follow-ups survive: the
 * abort hands them back. So the call waits until every pending echo is either
 * recorded (the echo is gone) or visible in the host's queue before it aborts.
 */
import type { PendingUserMessage } from "./transcript-model";

/** Upper bound on the wait: an echo that never settles must not block the interrupt forever. */
export const CALL_INTERRUPT_WAIT_MS = 10_000;

export interface InputQueue {
	readonly steering: readonly string[];
	readonly followUp: readonly string[];
}

export interface InputFlightSource {
	getSnapshot(): { transcript: { pendingUser: readonly PendingUserMessage[] }; queue: InputQueue };
	subscribe(listener: () => void): () => void;
}

/** True while some sent message is neither recorded in the transcript nor queued on the host. */
export function inputInFlight(pendingUser: readonly PendingUserMessage[], queue: InputQueue): boolean {
	return pendingUser.some(p => {
		const text = p.text.trim();
		return !queue.steering.some(q => q.trim() === text) && !queue.followUp.some(q => q.trim() === text);
	});
}

/** Resolves once no sent message is in flight, or after `timeoutMs`. */
export function waitForInputSettled(source: InputFlightSource, timeoutMs: number): Promise<void> {
	const settled = (): boolean => {
		const snap = source.getSnapshot();
		return !inputInFlight(snap.transcript.pendingUser, snap.queue);
	};
	if (settled()) return Promise.resolve();
	const { promise, resolve } = Promise.withResolvers<void>();
	const timer = setTimeout(finish, timeoutMs);
	const unsubscribe = source.subscribe(() => {
		if (settled()) finish();
	});
	function finish(): void {
		clearTimeout(timer);
		unsubscribe();
		resolve();
	}
	return promise;
}
