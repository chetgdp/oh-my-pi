/**
 * Call mode composer state: speech always writes into the composer box, at the caret
 * when the box is focused, else at the end. A live partial owns a range of the box
 * that later partials replace and the final settles. The box is the truth: user edits
 * shift or release that range. Once speech has paused for `CALL_GRACE_MS` after a
 * final, the whole box is sent. Pure: the caller owns the timers and feeds their events
 * back in.
 */
export const CALL_GRACE_MS = 1000;
/** A press released sooner than this is a tap: it toggles the latched hold. */
export const CALL_HOLD_TAP_MS = 300;
/** After an auto-send, speech within this window interrupts the agent's reply. */
export const CALL_REOPEN_MS = 5000;

export type CallHold = "off" | "momentary" | "latched";

/** Box range [start, end) holding the live partial. */
export interface CallLiveRange {
	start: number;
	end: number;
}

export interface CallDraft {
	/** Box text as of this controller's last look; a different box means the user edited it. */
	shown: string;
	/** Range of the in-progress partial, or null between segments. */
	live: CallLiveRange | null;
	/**
	 * Hold on the status pill: nothing auto-sends and the grace timer stays off.
	 * "momentary" while pressed; "latched" after a tap, until the next tap.
	 */
	hold: CallHold;
	/** Reopen window open: the next speech interrupts the turn the last auto-send started. */
	reopen: boolean;
	/**
	 * Queued messages the call's interrupt withdrew before the model saw them. Each is
	 * resent as its own message, in order, ahead of the next send.
	 */
	withdrawn: readonly string[];
}

export interface CallDraftStep {
	draft: CallDraft;
	/** New box value, or null to leave the box unchanged. */
	write: string | null;
	/** Caret position after `write`, for a focused box. */
	caret?: number;
	/** Messages to send through the composer's send path, each on its own, in order. */
	send: readonly string[];
	/** `send` holds only withdrawn messages: the box's images and pastes stay. */
	bare?: true;
	/** Grace timer action: (re)start it, cancel it, or leave it. */
	timer: "start" | "cancel" | null;
	/** Reopen window timer action; absent leaves it. */
	reopen?: "start" | "cancel";
	/** Interrupt the agent (Esc) before the next send, which then goes as a prompt. */
	interrupt?: true;
}

const NONE: readonly string[] = [];

const isSpace = (ch: string | undefined): boolean => ch === undefined || /\s/.test(ch);

/** Speech inside the reopen window: close it and request one interrupt. */
function reopened(draft: CallDraft, text: string): Pick<CallDraftStep, "reopen" | "interrupt"> {
	return draft.reopen && text.trim() ? { reopen: "cancel", interrupt: true } : {};
}

/** Adopts the box as the truth: the edited region shifts, keeps, or releases the live range. */
function reconcile(draft: CallDraft, boxText: string): CallDraft {
	const old = draft.shown;
	if (old === boxText) return draft;
	const live = draft.live;
	if (!live) return { ...draft, shown: boxText };
	const max = Math.min(old.length, boxText.length);
	let p = 0;
	while (p < max && old[p] === boxText[p]) p++;
	let s = 0;
	while (s < max - p && old[old.length - 1 - s] === boxText[boxText.length - 1 - s]) s++;
	const oldEnd = old.length - s;
	let next: CallLiveRange | null;
	if (oldEnd <= live.start) {
		const delta = boxText.length - old.length;
		next = { start: live.start + delta, end: live.end + delta };
	} else if (p >= live.end) next = live;
	else next = null;
	return { ...draft, shown: boxText, live: next };
}

/** Writes speech into the live range, or at the caret/end when none; spaces it from neighbors. */
function place(draft: CallDraft, text: string, boxText: string, cursor: number | null) {
	const d = reconcile(draft, boxText);
	let box = d.shown;
	let start: number;
	let end: number;
	if (d.live) {
		({ start, end } = d.live);
	} else {
		start = end = cursor === null ? box.length : Math.max(0, Math.min(cursor, box.length));
		const before = isSpace(box[start - 1]) ? "" : " ";
		const after = isSpace(box[start]) ? "" : " ";
		box = box.slice(0, start) + before + after + box.slice(start);
		start = end = start + before.length;
	}
	const write = box.slice(0, start) + text + box.slice(end);
	const caret = start + text.length;
	return { d, write, range: { start, end: caret } };
}

export function startCallDraft(boxText: string): CallDraft {
	return { shown: boxText, live: null, hold: "off", reopen: false, withdrawn: NONE };
}

/** Live partial: replaces the live range (or opens one); speech resumed, so the timer stops. */
export function callDraftPartial(
	draft: CallDraft,
	text: string,
	boxText: string,
	cursor: number | null,
): CallDraftStep {
	const { d, write, range } = place(draft, text, boxText, cursor);
	const re = reopened(d, text);
	return {
		draft: { ...d, shown: write, live: range, reopen: d.reopen && !re.interrupt },
		write,
		caret: range.end,
		send: NONE,
		timer: "cancel",
		...re,
	};
}

/**
 * Final: settles the live range and (re)starts the grace timer unless held. An empty
 * final means the server dropped the segment: its partial leaves the box, and the timer
 * restarts for whatever the box still holds.
 */
export function callDraftFinal(draft: CallDraft, text: string, boxText: string, cursor: number | null): CallDraftStep {
	if (!text.trim()) return dropSegment(reconcile(draft, boxText));
	const { d, write, range } = place(draft, text, boxText, cursor);
	const re = reopened(d, text);
	return {
		draft: { ...d, shown: write, live: null, reopen: d.reopen && !re.interrupt },
		write,
		caret: range.end,
		send: NONE,
		timer: d.hold === "off" ? "start" : "cancel",
		...re,
	};
}

function dropSegment(d: CallDraft): CallDraftStep {
	let next = d;
	let write: string | null = null;
	if (d.live) {
		const head = d.shown.slice(0, d.live.start);
		const tail = d.shown.slice(d.live.end);
		write = isSpace(head.at(-1)) && isSpace(tail[0]) ? head.trimEnd() + tail : head + tail;
		next = { ...d, shown: write, live: null };
	}
	const pending = next.shown.trim().length > 0 || next.withdrawn.length > 0;
	const timer = next.hold === "off" && pending ? "start" : "cancel";
	return { draft: next, write, send: NONE, timer };
}

/**
 * Grace timer fired: send withdrawn messages, then the whole box, and clear it; an
 * auto-send of the box opens the reopen window.
 */
export function callDraftFlush(draft: CallDraft, boxText: string): CallDraftStep {
	const words = boxText.trim();
	if (!words) {
		return { draft: { ...draft, withdrawn: NONE }, write: null, send: draft.withdrawn, bare: true, timer: "cancel" };
	}
	return {
		draft: { ...startCallDraft(""), hold: draft.hold, reopen: true },
		write: "",
		send: [...draft.withdrawn, words],
		timer: "cancel",
		reopen: "start",
	};
}

/**
 * Call ending: the box stays for the user to fix and send. Withdrawn messages were sent
 * once already, so they go out rather than being lost.
 */
export function callDraftHangUp(draft: CallDraft): CallDraftStep {
	return { draft: startCallDraft(draft.shown), write: null, send: draft.withdrawn, bare: true, timer: "cancel" };
}

/** Reopen window timer fired: later speech steers or prompts as usual. */
export function callDraftReopenClose(draft: CallDraft): CallDraftStep {
	return { draft: { ...draft, reopen: false }, write: null, send: NONE, timer: null };
}

/** The user edited the box: adopt it, and stop the timer so typing is not sent mid-word. */
export function callDraftUserEdit(draft: CallDraft, boxText: string): CallDraftStep {
	return { draft: reconcile(draft, boxText), write: null, send: NONE, timer: "cancel" };
}

/** The user sent the box manually. Withdrawn messages go first so the conversation keeps its order. */
export function callDraftManualSend(draft: CallDraft): CallDraftStep {
	return { draft: startCallDraft(""), write: null, send: draft.withdrawn, timer: "cancel" };
}

/** Pill pressed: a latched hold stays latched, otherwise hold while pressed. */
export function callDraftPress(draft: CallDraft): CallDraftStep {
	const hold = draft.hold === "latched" ? "latched" : "momentary";
	return { draft: { ...draft, hold }, write: null, send: NONE, timer: "cancel" };
}

/**
 * Pill released. A tap latches a momentary hold or unlatches a latched one; a long
 * press ends a momentary hold and leaves a latched one. Ending a hold with settled
 * text in the box gives it a fresh grace window.
 */
export function callDraftRelease(draft: CallDraft, boxText: string, tap: boolean): CallDraftStep {
	const hold: CallHold = draft.hold === "momentary" ? (tap ? "latched" : "off") : tap ? "off" : draft.hold;
	const next = { ...reconcile(draft, boxText), hold };
	const resume = hold === "off" && draft.hold !== "off" && next.live === null && boxText.trim().length > 0;
	return { draft: next, write: null, send: NONE, timer: resume ? "start" : null };
}

/**
 * The call's interrupt withdrew queued messages the model never saw: keep them, each
 * as its own message, to send ahead of the next flush. Unless speech is mid-segment or
 * held, a grace window starts so they go out even if no more speech follows.
 */
export function callDraftRestore(draft: CallDraft, texts: readonly string[]): CallDraftStep {
	const add = texts.map(t => t.trim()).filter(t => t.length > 0);
	if (add.length === 0) return { draft, write: null, send: NONE, timer: null };
	const settled = draft.hold === "off" && draft.live === null;
	return {
		draft: { ...draft, withdrawn: [...draft.withdrawn, ...add] },
		write: null,
		send: NONE,
		timer: settled ? "start" : null,
	};
}
