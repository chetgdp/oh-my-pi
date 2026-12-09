/**
 * Call mode composer state: live speech writes into the composer box only while the
 * box holds nothing the user typed. Finals collect as pending text and send together
 * once speech has paused for `CALL_GRACE_MS`. Any user text pauses auto-send until the
 * user sends manually. Pure: the caller owns the timer and feeds its events back in.
 */
export const CALL_GRACE_MS = 1000;
/** A press released sooner than this is a tap: it toggles the latched hold. */
export const CALL_HOLD_TAP_MS = 300;
/** After an auto-send, speech within this window interrupts the agent's reply. */
export const CALL_REOPEN_MS = 5000;

export type CallHold = "off" | "momentary" | "latched";

export interface CallDraft {
	/** Auto-send paused: speech leaves the box alone and nothing is sent. */
	paused: boolean;
	/** Text this controller last wrote into the box; anything else there is the user's. */
	shown: string;
	/** Finals waiting for the grace timer, space-joined. */
	pending: string;
	/**
	 * Hold on the status pill: finals accumulate but the grace timer stays off.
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
	/** Messages to send through the composer's send path, each on its own, in order. */
	send: readonly string[];
	/** Grace timer action: (re)start it, cancel it, or leave it. */
	timer: "start" | "cancel" | null;
	/** Reopen window timer action; absent leaves it. */
	reopen?: "start" | "cancel";
	/** Interrupt the agent (Esc) before the next send, which then goes as a prompt. */
	interrupt?: true;
}

const PAUSED: CallDraft = { paused: true, shown: "", pending: "", hold: "off", reopen: false, withdrawn: [] };
const IDLE: CallDraft = { paused: false, shown: "", pending: "", hold: "off", reopen: false, withdrawn: [] };
const NONE: readonly string[] = [];

function join(a: string, b: string): string {
	return a && b ? `${a} ${b}` : a || b;
}

function owned(draft: CallDraft, boxText: string): boolean {
	return !draft.paused && boxText === draft.shown;
}

/** The box text belongs to the user: pause, keep it, stop the timer. Withdrawn messages stay. */
function yieldTo(draft: CallDraft): CallDraftStep {
	return { draft: callDraftUserEdit(draft), write: null, send: NONE, timer: "cancel", reopen: "cancel" };
}

/** Speech inside the reopen window: close it and request one interrupt. */
function reopened(draft: CallDraft, text: string): Pick<CallDraftStep, "reopen" | "interrupt"> {
	return draft.reopen && text.trim() ? { reopen: "cancel", interrupt: true } : {};
}

export function startCallDraft(boxText: string): CallDraft {
	return boxText.trim().length > 0 ? PAUSED : IDLE;
}

/** Live partial: shown after any pending finals; speech resumed, so the timer stops. */
export function callDraftPartial(draft: CallDraft, text: string, boxText: string): CallDraftStep {
	if (!owned(draft, boxText)) return yieldTo(draft);
	const shown = join(draft.pending, text);
	const re = reopened(draft, text);
	return {
		draft: { ...draft, shown, reopen: draft.reopen && !re.interrupt },
		write: shown,
		send: NONE,
		timer: "cancel",
		...re,
	};
}

/** Final: joins the pending text and (re)starts the grace timer unless held. */
export function callDraftFinal(draft: CallDraft, text: string, boxText: string): CallDraftStep {
	if (!owned(draft, boxText)) return yieldTo(draft);
	const pending = join(draft.pending, text);
	const re = reopened(draft, text);
	return {
		draft: { ...draft, shown: pending, pending, reopen: draft.reopen && !re.interrupt },
		write: pending,
		send: NONE,
		timer: draft.hold === "off" ? "start" : "cancel",
		...re,
	};
}

/**
 * Grace timer fired, or the call is hanging up: send withdrawn messages, then pending
 * text, once; an auto-send of speech opens the reopen window.
 */
export function callDraftFlush(draft: CallDraft, boxText: string): CallDraftStep {
	if (!owned(draft, boxText) || !draft.pending) {
		return { draft: { ...draft, withdrawn: NONE }, write: null, send: draft.withdrawn, timer: "cancel" };
	}
	return {
		draft: { ...IDLE, reopen: true },
		write: "",
		send: [...draft.withdrawn, draft.pending],
		timer: "cancel",
		reopen: "start",
	};
}

/** Reopen window timer fired: later speech steers or prompts as usual. */
export function callDraftReopenClose(draft: CallDraft): CallDraftStep {
	return { draft: { ...draft, reopen: false }, write: null, send: NONE, timer: null };
}

/** The user typed or edited the box; pending text stays there as their draft. */
export function callDraftUserEdit(draft: CallDraft): CallDraft {
	return { ...PAUSED, withdrawn: draft.withdrawn };
}

/**
 * The user sent the box manually: auto-send resumes on an empty box. Withdrawn
 * messages go first so the conversation keeps its order.
 */
export function callDraftManualSend(draft: CallDraft): CallDraftStep {
	return { draft: IDLE, write: null, send: draft.withdrawn, timer: "cancel" };
}

/** Pill pressed: a latched hold stays latched, otherwise hold while pressed. */
export function callDraftPress(draft: CallDraft): CallDraftStep {
	const hold = draft.hold === "latched" ? "latched" : "momentary";
	return { draft: { ...draft, hold }, write: null, send: NONE, timer: "cancel" };
}

/**
 * Pill released. A tap latches a momentary hold or unlatches a latched one; a long
 * press ends a momentary hold and leaves a latched one. Ending a hold gives pending
 * text a fresh grace window.
 */
export function callDraftRelease(draft: CallDraft, boxText: string, tap: boolean): CallDraftStep {
	const hold: CallHold = draft.hold === "momentary" ? (tap ? "latched" : "off") : tap ? "off" : draft.hold;
	const next = { ...draft, hold };
	const resume = hold === "off" && draft.hold !== "off" && owned(next, boxText) && next.pending.length > 0;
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
	const settled = draft.hold === "off" && (draft.paused || draft.shown === draft.pending);
	return {
		draft: { ...draft, withdrawn: [...draft.withdrawn, ...add] },
		write: null,
		send: NONE,
		timer: settled ? "start" : null,
	};
}
