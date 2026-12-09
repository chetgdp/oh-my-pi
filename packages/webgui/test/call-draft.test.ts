import { describe, expect, test } from "bun:test";
import {
	type CallDraft,
	type CallDraftStep,
	callDraftFinal,
	callDraftFlush,
	callDraftPress,
	callDraftManualSend,
	callDraftPartial,
	callDraftRelease,
	callDraftReopenClose,
	callDraftRestore,
	callDraftUserEdit,
	startCallDraft,
} from "../src/lib/call-draft";

/** Drives the pure state like the composer: tracks the box, sends, and the timer. */
function harness(initialBox = "") {
	let draft: CallDraft = startCallDraft(initialBox);
	let box = initialBox;
	let timer = false;
	let reopen = false;
	let interrupts = 0;
	const sent: string[] = [];
	const apply = (s: CallDraftStep): void => {
		draft = s.draft;
		if (s.timer === "start") timer = true;
		else if (s.timer === "cancel") timer = false;
		if (s.reopen) reopen = s.reopen === "start";
		if (s.interrupt) interrupts++;
		sent.push(...s.send);
		if (s.write !== null) box = s.write;
	};
	return {
		partial: (t: string) => apply(callDraftPartial(draft, t, box)),
		final: (t: string) => apply(callDraftFinal(draft, t, box)),
		fire: () => {
			if (!timer) return;
			timer = false;
			apply(callDraftFlush(draft, box));
		},
		restore: (texts: string[]) => apply(callDraftRestore(draft, texts)),
		get paused() {
			return draft.paused;
		},
		closeReopen: () => {
			if (!reopen) return;
			reopen = false;
			apply(callDraftReopenClose(draft));
		},
		get interrupts() {
			return interrupts;
		},
		get reopen() {
			return reopen;
		},
		hangUp: () => apply(callDraftFlush(draft, box)),
		press: () => apply(callDraftPress(draft)),
		release: (tap = false) => apply(callDraftRelease(draft, box, tap)),
		tap: () => {
			apply(callDraftPress(draft));
			apply(callDraftRelease(draft, box, true));
		},
		get hold() {
			return draft.hold;
		},
		type: (t: string) => {
			box = t;
			draft = callDraftUserEdit(draft);
			timer = false;
		},
		manualSend: () => {
			const s = callDraftManualSend(draft);
			sent.push(...s.send, box);
			box = "";
			draft = s.draft;
		},
		get box() {
			return box;
		},
		get timer() {
			return timer;
		},
		sent,
	};
}

describe("call draft grace window", () => {
	test("final, new partial within grace, final, timer → one joined send", () => {
		const h = harness();
		h.partial("hello");
		h.final("hello there");
		expect(h.box).toBe("hello there");
		expect(h.timer).toBe(true);
		h.partial("how");
		expect(h.timer).toBe(false);
		expect(h.box).toBe("hello there how");
		h.final("how are you");
		expect(h.timer).toBe(true);
		expect(h.sent).toEqual([]);
		h.fire();
		expect(h.sent).toEqual(["hello there how are you"]);
		expect(h.box).toBe("");
	});

	test("final then timer with no speech → one send", () => {
		const h = harness();
		h.final("done");
		h.fire();
		h.fire();
		expect(h.sent).toEqual(["done"]);
	});

	test("hang-up with pending text sends it once", () => {
		const h = harness();
		h.final("last words");
		h.hangUp();
		h.fire();
		h.hangUp();
		expect(h.sent).toEqual(["last words"]);
	});

	test("user edit during grace → no send, text stays", () => {
		const h = harness();
		h.final("draft me");
		h.type("draft me, edited");
		h.fire();
		h.hangUp();
		h.partial("more speech");
		h.final("more speech");
		expect(h.sent).toEqual([]);
		expect(h.box).toBe("draft me, edited");
	});

	test("an existing draft at call start is never overwritten or sent", () => {
		const h = harness("my notes");
		h.partial("spoken");
		h.final("spoken");
		h.fire();
		expect(h.box).toBe("my notes");
		expect(h.sent).toEqual([]);
	});

	test("manual send resumes auto-send", () => {
		const h = harness();
		h.type("typed");
		h.final("ignored");
		h.manualSend();
		h.final("next");
		h.fire();
		expect(h.sent).toEqual(["typed", "next"]);
	});

	test("held: finals join without starting the timer; release starts it", () => {
		const h = harness();
		h.press();
		h.final("one");
		h.partial("two");
		h.final("two");
		expect(h.timer).toBe(false);
		expect(h.box).toBe("one two");
		h.fire();
		expect(h.sent).toEqual([]);
		h.release();
		expect(h.timer).toBe(true);
		h.fire();
		expect(h.sent).toEqual(["one two"]);
	});

	test("hold cancels a running grace timer", () => {
		const h = harness();
		h.final("wait");
		h.press();
		expect(h.timer).toBe(false);
		h.release();
		expect(h.timer).toBe(true);
	});

	test("release with nothing pending starts no timer", () => {
		const h = harness();
		h.press();
		h.release();
		expect(h.timer).toBe(false);
		h.final("after");
		expect(h.timer).toBe(true);
	});

	test("tap while speaking latches: finals accumulate with no timer", () => {
		const h = harness();
		h.partial("so");
		h.tap();
		expect(h.hold).toBe("latched");
		h.final("so first");
		h.partial("then");
		h.final("then second");
		expect(h.timer).toBe(false);
		expect(h.box).toBe("so first then second");
		h.tap();
		expect(h.hold).toBe("off");
		expect(h.timer).toBe(true);
		h.fire();
		expect(h.sent).toEqual(["so first then second"]);
	});

	test("unlatching with nothing pending starts no timer", () => {
		const h = harness();
		h.tap();
		h.tap();
		expect(h.hold).toBe("off");
		expect(h.timer).toBe(false);
	});

	test("long press while latched stays latched after release", () => {
		const h = harness();
		h.tap();
		h.final("words");
		h.press();
		h.release(false);
		expect(h.hold).toBe("latched");
		expect(h.timer).toBe(false);
	});

	test("speech inside the reopen window interrupts once, then sends as usual", () => {
		const h = harness();
		h.final("first");
		h.fire();
		expect(h.sent).toEqual(["first"]);
		expect(h.reopen).toBe(true);
		h.partial("wait");
		expect(h.interrupts).toBe(1);
		expect(h.reopen).toBe(false);
		h.partial("wait actually");
		h.final("wait actually no");
		expect(h.interrupts).toBe(1);
		h.fire();
		expect(h.sent).toEqual(["first", "wait actually no"]);
		expect(h.interrupts).toBe(1);
	});

	test("speech after the reopen window closes does not interrupt", () => {
		const h = harness();
		h.final("first");
		h.fire();
		h.closeReopen();
		h.partial("more");
		h.final("more");
		h.fire();
		expect(h.interrupts).toBe(0);
		expect(h.sent).toEqual(["first", "more"]);
	});

	test("withdrawn messages resend separately, in order, ahead of the new speech", () => {
		const h = harness();
		h.final("first message");
		h.fire();
		h.partial("sec");
		expect(h.interrupts).toBe(1);
		h.restore(["first message"]);
		expect(h.box).toBe("sec");
		expect(h.paused).toBe(false);
		h.final("second");
		h.fire();
		h.fire();
		expect(h.sent).toEqual(["first message", "first message", "second"]);
		expect(h.paused).toBe(false);
	});

	test("hang-up sends held withdrawn messages once", () => {
		const h = harness();
		h.final("one");
		h.fire();
		h.partial("two");
		h.restore(["one"]);
		h.final("two");
		h.hangUp();
		h.hangUp();
		expect(h.sent).toEqual(["one", "one", "two"]);
	});
});
