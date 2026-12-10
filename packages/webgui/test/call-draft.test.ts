import { describe, expect, test } from "bun:test";
import {
	type CallDraft,
	type CallDraftStep,
	callDraftFinal,
	callDraftFlush,
	callDraftHangUp,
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
	/** Caret when the box is focused; null appends at the end. */
	let cursor: number | null = null;
	const apply = (s: CallDraftStep): void => {
		draft = s.draft;
		if (s.timer === "start") timer = true;
		else if (s.timer === "cancel") timer = false;
		if (s.reopen) reopen = s.reopen === "start";
		if (s.interrupt) interrupts++;
		sent.push(...s.send);
		if (s.write !== null) box = s.write;
		if (cursor !== null && s.caret !== undefined) cursor = s.caret;
	};
	return {
		partial: (t: string) => apply(callDraftPartial(draft, t, box, cursor)),
		final: (t: string) => apply(callDraftFinal(draft, t, box, cursor)),
		focus: (at: number | null) => {
			cursor = at;
		},
		get cursor() {
			return cursor;
		},
		fire: () => {
			if (!timer) return;
			timer = false;
			apply(callDraftFlush(draft, box));
		},
		restore: (texts: string[]) => apply(callDraftRestore(draft, texts)),
		get live() {
			return draft.live;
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
		hangUp: () => apply(callDraftHangUp(draft)),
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
			apply(callDraftUserEdit(draft, t));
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

	test("hang-up leaves the box and sends nothing", () => {
		const h = harness();
		h.final("last words");
		h.hangUp();
		h.fire();
		expect(h.sent).toEqual([]);
		expect(h.box).toBe("last words");
	});

	test("call started with pasted text: speech appends and the whole box auto-sends", () => {
		const h = harness("see this:");
		h.partial("what");
		expect(h.box).toBe("see this: what");
		h.final("what is it");
		expect(h.box).toBe("see this: what is it");
		h.fire();
		expect(h.sent).toEqual(["see this: what is it"]);
		expect(h.box).toBe("");
	});

	test("focused box: a partial goes in at the caret and the final replaces it in place", () => {
		const h = harness("alpha omega");
		h.focus(6);
		h.partial("beta");
		expect(h.box).toBe("alpha beta omega");
		expect(h.live).toEqual({ start: 6, end: 10 });
		expect(h.cursor).toBe(10);
		h.final("beta gamma");
		expect(h.box).toBe("alpha beta gamma omega");
		expect(h.live).toBeNull();
		expect(h.cursor).toBe(16);
		h.partial("delta");
		expect(h.box).toBe("alpha beta gamma delta omega");
	});

	test("caret inside a word gets separating spaces on both sides", () => {
		const h = harness("abcd");
		h.focus(2);
		h.final("x");
		expect(h.box).toBe("ab x cd");
	});

	test("user edit before the live partial shifts its range", () => {
		const h = harness("tail");
		h.partial("one");
		expect(h.box).toBe("tail one");
		h.type("my tail one");
		h.partial("one two");
		expect(h.box).toBe("my tail one two");
	});

	test("user edit after the live partial keeps its range", () => {
		const h = harness("end");
		h.focus(0);
		h.partial("one");
		expect(h.box).toBe("one end");
		h.type("one end!");
		h.final("one two");
		expect(h.box).toBe("one two end!");
	});

	test("user edit overlapping the live partial makes it theirs; the next speech starts fresh", () => {
		const h = harness();
		h.partial("helo");
		h.type("hello");
		expect(h.live).toBeNull();
		h.final("world");
		expect(h.box).toBe("hello world");
		h.fire();
		expect(h.sent).toEqual(["hello world"]);
	});

	test("user edit cancels the grace timer; the next final restarts it", () => {
		const h = harness();
		h.final("draft me");
		h.type("draft me, edited");
		expect(h.timer).toBe(false);
		h.fire();
		expect(h.sent).toEqual([]);
		h.final("more");
		expect(h.timer).toBe(true);
		h.fire();
		expect(h.sent).toEqual(["draft me, edited more"]);
	});

	test("manual send resets; later speech auto-sends", () => {
		const h = harness();
		h.type("typed");
		h.final("spoken");
		h.manualSend();
		h.final("next");
		h.fire();
		expect(h.sent).toEqual(["typed spoken", "next"]);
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
		h.final("second");
		h.fire();
		h.fire();
		expect(h.sent).toEqual(["first message", "first message", "second"]);
	});

	test("hang-up sends held withdrawn messages once, never the box", () => {
		const h = harness();
		h.final("one");
		h.fire();
		h.partial("two");
		h.restore(["one"]);
		h.final("two");
		h.hangUp();
		h.hangUp();
		expect(h.sent).toEqual(["one", "one"]);
		expect(h.box).toBe("two");
	});

	test("typing while held neither sends nor drops speech", () => {
		const h = harness();
		h.tap();
		h.final("spoken");
		h.type("spoken typed");
		h.final("more");
		h.fire();
		expect(h.sent).toEqual([]);
		expect(h.box).toBe("spoken typed more");
		h.tap();
		expect(h.timer).toBe(true);
	});

	test("a dropped segment after an auto-send leaves no stuck text and the next speech sends", () => {
		const h = harness();
		h.final("one");
		h.fire();
		h.partial("noise");
		h.final("");
		expect(h.box).toBe("");
		h.partial("two");
		h.final("two");
		h.fire();
		expect(h.sent).toEqual(["one", "two"]);
		expect(h.box).toBe("");
	});

	test("a dropped segment mid-box keeps the settled words and restarts the timer", () => {
		const h = harness();
		h.final("keep this");
		h.partial("noise");
		expect(h.timer).toBe(false);
		h.final("");
		expect(h.box).toBe("keep this");
		expect(h.timer).toBe(true);
		h.fire();
		expect(h.sent).toEqual(["keep this"]);
	});
});
