/**
 * Call mode composer state: live speech writes into the composer box only while the
 * box holds nothing the user typed. Finals collect as pending text and send together
 * once speech has paused for `CALL_GRACE_MS`. Any user text pauses auto-send until the
 * user sends manually. Pure: the caller owns the timer and feeds its events back in.
 */
export const CALL_GRACE_MS = 1000;
/** A press released sooner than this is a tap: it toggles the latched hold. */
export const CALL_HOLD_TAP_MS = 300;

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
}

export interface CallDraftStep {
	draft: CallDraft;
	/** New box value, or null to leave the box unchanged. */
	write: string | null;
	/** Text to send through the composer's send path, or null. */
	send: string | null;
	/** Grace timer action: (re)start it, cancel it, or leave it. */
	timer: "start" | "cancel" | null;
}

const PAUSED: CallDraft = { paused: true, shown: "", pending: "", hold: "off" };
const IDLE: CallDraft = { paused: false, shown: "", pending: "", hold: "off" };

function join(a: string, b: string): string {
	return a && b ? `${a} ${b}` : a || b;
}

function owned(draft: CallDraft, boxText: string): boolean {
	return !draft.paused && boxText === draft.shown;
}

/** The box text belongs to the user: pause, keep it, stop the timer. */
const YIELD: CallDraftStep = { draft: PAUSED, write: null, send: null, timer: "cancel" };

export function startCallDraft(boxText: string): CallDraft {
	return boxText.trim().length > 0 ? PAUSED : IDLE;
}

/** Live partial: shown after any pending finals; speech resumed, so the timer stops. */
export function callDraftPartial(draft: CallDraft, text: string, boxText: string): CallDraftStep {
	if (!owned(draft, boxText)) return YIELD;
	const shown = join(draft.pending, text);
	return { draft: { ...draft, shown }, write: shown, send: null, timer: "cancel" };
}

/** Final: joins the pending text and (re)starts the grace timer unless held. */
export function callDraftFinal(draft: CallDraft, text: string, boxText: string): CallDraftStep {
	if (!owned(draft, boxText)) return YIELD;
	const pending = join(draft.pending, text);
	return {
		draft: { ...draft, shown: pending, pending },
		write: pending,
		send: null,
		timer: draft.hold === "off" ? "start" : "cancel",
	};
}

/** Grace timer fired, or the call is hanging up: send pending text once. */
export function callDraftFlush(draft: CallDraft, boxText: string): CallDraftStep {
	if (!owned(draft, boxText) || !draft.pending) return { draft, write: null, send: null, timer: "cancel" };
	return { draft: IDLE, write: "", send: draft.pending, timer: "cancel" };
}

/** The user typed or edited the box; pending text stays there as their draft. */
export function callDraftUserEdit(): CallDraft {
	return PAUSED;
}

/** The user sent the box manually: auto-send resumes on an empty box. */
export function callDraftManualSend(): CallDraft {
	return IDLE;
}

/** Pill pressed: a latched hold stays latched, otherwise hold while pressed. */
export function callDraftPress(draft: CallDraft): CallDraftStep {
	const hold = draft.hold === "latched" ? "latched" : "momentary";
	return { draft: { ...draft, hold }, write: null, send: null, timer: "cancel" };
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
	return { draft: next, write: null, send: null, timer: resume ? "start" : null };
}
