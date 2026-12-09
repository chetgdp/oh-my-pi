import { describe, expect, it } from "bun:test";
import {
	type CallDraft,
	type CallDraftStep,
	callDraftFinal,
	callDraftFlush,
	callDraftPartial,
	callDraftRestore,
	startCallDraft,
} from "../src/lib/call-draft";
import { inputInFlight, waitForInputSettled } from "../src/lib/call-interrupt";
import { addPendingUser, applyV3Event, emptyTranscriptState, removePendingUser } from "../src/lib/transcript-model";

type EntryEvent = Parameters<typeof applyV3Event>[1];

async function flush(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

/** Host + store stand-in: records user messages only when told, like a prompt still in setup. */
class FakeHost {
	transcript = emptyTranscriptState();
	queue = { steering: [] as string[], followUp: [] as string[] };
	log: string[] = [];
	#listeners = new Set<() => void>();
	#ids = 0;

	getSnapshot() {
		return { transcript: this.transcript, queue: this.queue };
	}
	subscribe(listener: () => void): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	#emit(): void {
		for (const l of this.#listeners) l();
	}
	/** Composer send: echo now, host records later. */
	send(text: string, mode: string): void {
		this.log.push(`${mode} ${text}`);
		this.transcript = addPendingUser(this.transcript, text);
		this.#emit();
	}
	record(text: string): void {
		const entry = {
			id: `u${++this.#ids}`,
			parentId: null,
			type: "message",
			timestamp: "t",
			message: { role: "user", content: text },
		};
		this.transcript = applyV3Event(this.transcript, { type: "entry", entry } as unknown as EntryEvent);
		this.#emit();
	}
	queueSteer(text: string): void {
		this.queue = { ...this.queue, steering: [...this.queue.steering, text] };
		this.#emit();
	}
	/** abort_and_restore_queue: hands queued messages back; the call drops only their echoes. */
	abort(): string[] {
		this.log.push("abort");
		const restored = [...this.queue.steering, ...this.queue.followUp];
		this.queue = { steering: [], followUp: [] };
		for (const t of restored) this.transcript = removePendingUser(this.transcript, t);
		this.#emit();
		return restored;
	}
	recordedUserTexts(): string[] {
		return this.transcript.entries.flatMap(e =>
			e.type === "message" && e.message.role === "user" ? [String(e.message.content)] : [],
		);
	}
}

/** Mirrors the composer's call wiring: interrupt waits for in-flight input, sends wait for the interrupt. */
function callWiring(host: FakeHost) {
	let draft: CallDraft = startCallDraft("");
	let box = "";
	let interrupt: { done: Promise<readonly string[]>; restored: boolean } | null = null;
	const deliver = (messages: readonly string[], afterAbort: boolean): void => {
		messages.forEach((m, i) => host.send(m, afterAbort && i === 0 ? "prompt" : "steer"));
	};
	const apply = (step: CallDraftStep): void => {
		draft = step.draft;
		if (step.write !== null) box = step.write;
		if (step.interrupt) {
			const entry = {
				done: waitForInputSettled(host, 10_000).then(() => host.abort()),
				restored: false,
			};
			interrupt = entry;
			void entry.done.then(texts => {
				if (interrupt !== entry) return;
				entry.restored = true;
				apply(callDraftRestore(draft, texts));
			});
		}
		if (step.send.length === 0) return;
		const pending = interrupt;
		if (!pending) return deliver(step.send, false);
		interrupt = null;
		const messages = step.send;
		void pending.done.then(texts => deliver(pending.restored ? messages : [...texts, ...messages], true));
	};
	return {
		partial: (t: string) => apply(callDraftPartial(draft, t, box, null)),
		final: (t: string) => apply(callDraftFinal(draft, t, box, null)),
		graceFires: () => apply(callDraftFlush(draft, box)),
	};
}

describe("call interrupt never loses a sent message", () => {
	it("waits for an unrecorded prompt to be recorded before aborting", async () => {
		const host = new FakeHost();
		const call = callWiring(host);
		call.final("first");
		call.graceFires();
		expect(host.log).toEqual(["steer first"]);
		// Speech in the reopen window before the host recorded "first".
		call.partial("sec");
		call.final("second");
		call.graceFires();
		await flush();
		expect(host.log).toEqual(["steer first"]);
		host.record("first");
		await flush();
		expect(host.log).toEqual(["steer first", "abort", "prompt second"]);
		expect(host.recordedUserTexts()).toEqual(["first"]);
		expect(host.transcript.pendingUser.map(p => p.text)).toEqual(["second"]);
	});

	it("aborts at once when the sent message is already queued and resends it first", async () => {
		const host = new FakeHost();
		const call = callWiring(host);
		call.final("first");
		call.graceFires();
		host.queueSteer("first");
		call.partial("sec");
		await flush();
		expect(host.log).toEqual(["steer first", "abort"]);
		call.final("second");
		call.graceFires();
		await flush();
		expect(host.log).toEqual(["steer first", "abort", "prompt first", "steer second"]);
	});

	it("treats queued echoes as settled and unrecorded ones as in flight", () => {
		const pending = [{ text: "a" }, { text: "b" }];
		expect(inputInFlight(pending, { steering: ["a"], followUp: [] })).toBe(true);
		expect(inputInFlight(pending, { steering: ["a"], followUp: ["b"] })).toBe(false);
		expect(inputInFlight([], { steering: [], followUp: [] })).toBe(false);
	});
});
