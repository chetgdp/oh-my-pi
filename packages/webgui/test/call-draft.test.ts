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
	callDraftUserEdit,
	startCallDraft,
} from "../src/lib/call-draft";

/** Drives the pure state like the composer: tracks the box, sends, and the timer. */
function harness(initialBox = "") {
	let draft: CallDraft = startCallDraft(initialBox);
	let box = initialBox;
	let timer = false;
	const sent: string[] = [];
	const apply = (s: CallDraftStep): void => {
		draft = s.draft;
		if (s.timer === "start") timer = true;
		else if (s.timer === "cancel") timer = false;
		if (s.send !== null) sent.push(s.send);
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
			draft = callDraftUserEdit();
			timer = false;
		},
		manualSend: () => {
			sent.push(box);
			box = "";
			draft = callDraftManualSend();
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
});
