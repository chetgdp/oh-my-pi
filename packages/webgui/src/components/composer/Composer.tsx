import { enterSubmits as enterSubmitsFn, historyNavDirection } from "./useComposerKeyboard";
import { ArrowUp, Lock, Mic, MicOff, Paperclip, Phone, PhoneOff, Square, Zap, List } from "lucide-react";
import { createPromptHistoryNavigator } from "../../lib/prompt-history";

/**
 * Pure decision: what send mode should the composer use?
 */
export function resolveSendMode(busy: boolean, busyMode: "steer" | "followUp"): "prompt" | "steer" | "followUp" {
	return busy ? busyMode : "prompt";
}

// iOS: a tap that moves focus off the textarea closes the keyboard, the layout shifts
// under the finger and the click is lost. Cancelling mousedown keeps focus in place.
function keepTextareaFocus(e: { preventDefault(): void }): void {
	e.preventDefault();
}

import { useState, useRef, useCallback, useEffect, useLayoutEffect, useSyncExternalStore, memo } from "react";
import type { CallSession } from "../../lib/call-session";
import { createPortal } from "react-dom";
import { CallWaveform } from "./CallWaveform";
import {
	CALL_GRACE_MS,
	CALL_HOLD_TAP_MS,
	CALL_REOPEN_MS,
	callDraftReopenClose,
	callDraftRestore,
	type CallHold,
	type CallDraft,
	type CallDraftStep,
	callDraftFinal,
	callDraftFlush,
	callDraftPress,
	callDraftManualSend,
	callDraftPartial,
	callDraftRelease,
	callDraftHangUp,
	callDraftUserEdit,
	startCallDraft,
} from "../../lib/call-draft";
import { escapeAction, isClearDraftKey } from "../../lib/focus-model";
import type { ReactNode } from "react";
import type { RpcAvailableSlashCommand } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { useComposerKeyboard } from "./useComposerKeyboard";
import { SlashAutocomplete, matchingCommands, slashKeyAction } from "./SlashAutocomplete";
import { FileAutocomplete, finePointer, useFileCompletion } from "./FileAutocomplete";
import type { CompleteFn } from "./FileAutocomplete";
import type { ComposerDraft } from "../../lib/session-actions";
import { onDraftsHydrated, readDraft, writeDraft } from "../../lib/drafts";
import { browserDocument, browserWindow } from "../../lib/dom";
import { getWrenState } from "../../lib/wren";
import { collapsesPaste } from "@oh-my-pi/pi-coding-agent/ui/composer/paste-limits";
import { composeMessage, composeRichText, pasteSummary } from "../../lib/paste-blocks";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import "./composer.css";

export interface ComposerProps {
	busy: boolean;
	/** Context compaction in progress: sends are forced to Queue and the mode chip is locked. */
	compacting?: boolean;
	commands: readonly RpcAvailableSlashCommand[];
	promptHistory?: readonly string[];
	/**
	 * Return false to keep the draft (a refused submit); anything else clears it.
	 * `richText` carries collapsed pastes as paste atoms; `text` is its plain projection.
	 */
	onSend(
		text: string,
		mode: "prompt" | "steer" | "followUp",
		images?: readonly string[],
		richText?: readonly RichTextPart[],
	): boolean | void;
	onAbort(): void;
	restoredDraft?: ComposerDraft | null;
	onDraftRestored?(): void;
	onDraftChange?(draft: ComposerDraft): void;
	/** Focused subagent id: the composer talks to that agent and Esc returns to Main. */
	focusedAgentId?: string;
	/** Composer text is kept per key, so leaving and returning restores it. */
	draftKey?: string;
	onExitFocus?(): void;
	/** File/path completion source (desktop only); omitted disables `@`/Tab completion. */
	complete?: CompleteFn;
	/** Call mode: live speech fills the box and finals send through `onSend`. */
	call?: ComposerCall;
}

export interface ComposerCall {
	/** Open call, or null when none. */
	session: CallSession | null;
	/** Starts a call when none is open, else hangs up. */
	onToggle(): void;
	/**
	 * Interrupts the agent like Esc and stops Wren; resolves once the abort is done with
	 * the texts of queued messages it withdrew (never delivered), for the call to resend.
	 */
	interrupt(): Promise<readonly string[]>;
}

/** Max textarea rows before scrolling */
const MAX_ROWS = 8;

const MAC = /Mac|iPhone|iPad/.test(browserWindow.navigator?.userAgent ?? "");

export const Composer = memo(function Composer({
	busy,
	compacting = false,
	commands,
	promptHistory = [],
	onSend,
	onAbort,
	restoredDraft,
	onDraftRestored,
	onDraftChange,
	focusedAgentId,
	onExitFocus,
	draftKey,
	complete,
	call,
}: ComposerProps): ReactNode {
	const [text, setText] = useState(() => (draftKey ? readDraft(draftKey).text : ""));
	const [busyMode, setBusyMode] = useState<"steer" | "followUp">("steer");
	const [images, setImages] = useState<readonly string[]>(() => (draftKey ? readDraft(draftKey).images : []));
	const [pastes, setPastes] = useState<readonly string[]>(
		() => (draftKey ? readDraft(draftKey).pastes : undefined) ?? [],
	);
	const [slashDismissed, setSlashDismissed] = useState(false);
	const [slashIndex, setSlashIndex] = useState(0);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const fileRef = useRef<HTMLInputElement>(null);
	const { enterSubmits } = useComposerKeyboard();
	const historyRef = useRef<readonly string[]>(promptHistory);
	historyRef.current = promptHistory;
	const navRef = useRef(createPromptHistoryNavigator(() => historyRef.current));
	// Swap drafts during render, not in an effect: the save effect below would otherwise
	// run once with the old text under the new key.
	const [loadedKey, setLoadedKey] = useState(draftKey);
	if (loadedKey !== draftKey) {
		const next = draftKey ? readDraft(draftKey) : { text: "", images: [] };
		setLoadedKey(draftKey);
		setText(next.text);
		setImages(next.images);
		setPastes(next.pastes ?? []);
		navRef.current.reset();
	}
	const trimmed = text.trim();
	const canSend = trimmed.length > 0 || images.length > 0 || pastes.length > 0;
	const callSession = call?.session ?? null;
	const callState = useSyncExternalStore(
		useCallback((l: () => void) => callSession?.subscribe(l) ?? (() => {}), [callSession]),
		() => callSession?.state ?? null,
		() => callSession?.state ?? null,
	);
	const callActive = callState !== null;
	/** App's overlay under the session header; resolved after commit since it mounts alongside. */
	const [callSlot, setCallSlot] = useState<Element | null>(null);
	useLayoutEffect(() => {
		setCallSlot(callActive ? browserWindow.document.getElementById("call-bar-slot") : null);
	}, [callActive]);
	const callDraftRef = useRef<CallDraft>(startCallDraft(""));
	const applyCallRef = useRef<((step: CallDraftStep) => void) | null>(null);
	const [hold, setHold] = useState<CallHold>("off");
	/** Pointer-down time of the press on the pill; null when not pressed. */
	const pressAtRef = useRef<number | null>(null);
	const graceRef = useRef<Timer | undefined>(undefined);
	const reopenRef = useRef<Timer | undefined>(undefined);
	/** Abort requested by speech in the reopen window; the next send waits for it. */
	const interruptRef = useRef<{ done: Promise<readonly string[]>; restored: boolean } | null>(null);
	/** When the pending-send timer started (keys the drain animations); null when not running. */
	const [graceStartedAt, setGraceStartedAt] = useState<number | null>(null);
	const stopGrace = useCallback((): void => {
		clearTimeout(graceRef.current);
		setGraceStartedAt(null);
	}, []);
	const liveRef = useRef({
		text,
		images,
		pastes,
		busy,
		mode: compacting ? ("followUp" as const) : busyMode,
		onSend,
		interrupt: call?.interrupt,
	});
	liveRef.current = {
		text,
		images,
		pastes,
		busy,
		mode: compacting ? "followUp" : busyMode,
		onSend,
		interrupt: call?.interrupt,
	};
	useEffect(() => {
		if (!callSession) return;
		callDraftRef.current = startCallDraft(liveRef.current.text);
		setHold("off");
		// Sends each message on its own, in order. Right after an abort the agent is idle, so the
		// first goes as a prompt; the rest queue behind it. Refused messages return to the box.
		// With `attach`, the last message is the user's new speech and carries the box's images
		// and pastes; withdrawn texts ahead of it were sent bare the first time too.
		const deliver = (messages: readonly string[], afterAbort: boolean, attach: boolean): void => {
			const refused: string[] = [];
			const last = messages.length - 1;
			messages.forEach((words, i) => {
				const l = liveRef.current;
				const mode = afterAbort && i === 0 ? "prompt" : resolveSendMode(l.busy, l.mode);
				if (!attach || i < last) {
					if (l.onSend(words, mode) === false) refused.push(words);
					return;
				}
				const { images: imgs, pastes: ps } = l;
				const accepted = l.onSend(
					composeMessage(words, ps),
					mode,
					imgs.length > 0 ? imgs : undefined,
					composeRichText(words, ps),
				);
				if (accepted === false) {
					refused.push(words);
					return;
				}
				if (imgs.length === 0 && ps.length === 0) return;
				l.images = [];
				l.pastes = [];
				setImages([]);
				setPastes([]);
			});
			if (refused.length === 0) return;
			const next = [...refused, liveRef.current.text].filter(t => t.length > 0).join(" ");
			liveRef.current.text = next;
			setText(next);
			callDraftRef.current = callDraftUserEdit(callDraftRef.current, next).draft;
			stopGrace();
		};
		const apply = (step: CallDraftStep): void => {
			const live = liveRef.current;
			callDraftRef.current = step.draft;
			if (step.timer !== null) stopGrace();
			if (step.timer === "start") {
				setGraceStartedAt(Date.now());
				graceRef.current = setTimeout(
					() => apply(callDraftFlush(callDraftRef.current, liveRef.current.text)),
					CALL_GRACE_MS,
				);
			}
			if (step.reopen) clearTimeout(reopenRef.current);
			if (step.reopen === "start") {
				reopenRef.current = setTimeout(() => apply(callDraftReopenClose(callDraftRef.current)), CALL_REOPEN_MS);
			}
			if (step.interrupt && live.interrupt) {
				const entry = { done: live.interrupt(), restored: false };
				interruptRef.current = entry;
				void entry.done.then(texts => {
					// A send already took this interrupt; it sends the texts itself.
					if (interruptRef.current !== entry) return;
					entry.restored = true;
					apply(callDraftRestore(callDraftRef.current, texts));
				});
			}
			setHold(callDraftRef.current.hold);
			if (step.write !== null) {
				live.text = step.write;
				setText(step.write);
				const caret = step.caret;
				requestAnimationFrame(() => {
					const el = textareaRef.current;
					if (!el) return;
					if (caret !== undefined && el.ownerDocument?.activeElement === el) el.setSelectionRange(caret, caret);
					// Unfocused speech grows at the end; keep the newest words in view at max height.
					else el.scrollTop = el.scrollHeight;
				});
			}
			if (step.send.length === 0) return;
			const interrupting = interruptRef.current;
			const attach = !step.bare;
			if (!interrupting) {
				deliver(step.send, false, attach);
				return;
			}
			interruptRef.current = null;
			const messages = step.send;
			// Send once the abort has landed; withdrawn texts not yet restored go first.
			void interrupting.done.then(texts =>
				deliver(
					interrupting.restored ? messages : [...texts.map(t => t.trim()).filter(t => t.length > 0), ...messages],
					true,
					attach,
				),
			);
		};
		applyCallRef.current = apply;
		const unsub = callSession.onTranscript(ev => {
			const box = liveRef.current.text;
			const el = textareaRef.current;
			const cursor = el && el.ownerDocument?.activeElement === el ? el.selectionStart : null;
			apply(
				ev.kind === "partial"
					? callDraftPartial(callDraftRef.current, ev.text, box, cursor)
					: callDraftFinal(callDraftRef.current, ev.text, box, cursor),
			);
		});
		return () => {
			unsub();
			// Call over: the box stays for the user; only withdrawn messages go out.
			apply(callDraftHangUp(callDraftRef.current));
			clearTimeout(reopenRef.current);
			// Nothing pending carried them: withdrawn messages still go out once the abort lands.
			const orphan = interruptRef.current;
			interruptRef.current = null;
			if (orphan && !orphan.restored) {
				void orphan.done.then(texts =>
					deliver(
						texts.map(t => t.trim()).filter(t => t.length > 0),
						true,
						false,
					),
				);
			}
		};
	}, [callSession, stopGrace]);
	const releaseHold = useCallback((): void => {
		const at = pressAtRef.current;
		// pointerup is followed by lostpointercapture: release once.
		if (at === null) return;
		pressAtRef.current = null;
		const tap = Date.now() - at < CALL_HOLD_TAP_MS;
		applyCallRef.current?.(callDraftRelease(callDraftRef.current, liveRef.current.text, tap));
	}, []);

	const handleSend = useCallback(() => {
		if (!canSend) {
			// Empty submit while the focused agent streams interrupts its turn (TUI parity).
			if (focusedAgentId && busy) onAbort();
			return;
		}
		const mode = resolveSendMode(busy, compacting ? "followUp" : busyMode);
		// Messages a call interrupt withdrew go first, each on its own.
		const manual = callDraftManualSend(callDraftRef.current);
		callDraftRef.current = manual.draft;
		for (const words of manual.send) onSend(words, mode);
		const accepted = onSend(
			composeMessage(text, pastes),
			mode,
			images.length > 0 ? images : undefined,
			composeRichText(text, pastes),
		);
		if (accepted === false) return;
		setHold("off");
		stopGrace();
		setText("");
		setImages([]);
		setPastes([]);
		navRef.current.reset();
		// iOS has no API to stop dictation; dismissing the keyboard ends it so Wren playback is audible.
		// A plain blur is ignored while dictation is listening; a read-only field cannot hold the keyboard.
		const voice = getWrenState();
		const el = textareaRef.current;
		if (el && !finePointer() && (voice.enabled || voice.armed)) {
			el.setAttribute("readonly", "");
			el.blur();
			requestAnimationFrame(() => el.blur());
			setTimeout(() => el.removeAttribute("readonly"), 400);
		}
	}, [canSend, busy, busyMode, compacting, text, pastes, images, onSend, onAbort, focusedAgentId]);
	useEffect(() => {
		onDraftChange?.({ text: composeMessage(text, pastes), images });
	}, [text, pastes, images, onDraftChange]);
	useEffect(() => {
		if (draftKey) writeDraft(draftKey, { text, images, pastes });
	}, [draftKey, text, images, pastes]);
	const draftRef = useRef({ text, images, pastes });
	draftRef.current = { text, images, pastes };
	useEffect(() => {
		if (!draftKey) return;
		// Only fill an empty box: anything typed or attached before storage loaded wins.
		return onDraftsHydrated(() => {
			const current = draftRef.current;
			if (current.text !== "" || current.images.length > 0 || current.pastes.length > 0) return;
			const saved = readDraft(draftKey);
			setText(saved.text);
			setImages(saved.images);
			setPastes(saved.pastes ?? []);
		});
	}, [draftKey]);

	useEffect(() => {
		if (!restoredDraft) return;
		setText(restoredDraft.text);
		setImages(restoredDraft.images ? [...restoredDraft.images] : []);
		setPastes([]);
		navRef.current.onEdit(restoredDraft.text);
		onDraftRestored?.();
		if (finePointer()) refocusComposer();
	}, [restoredDraft, onDraftRestored]);

	function refocusComposer(): void {
		requestAnimationFrame(() => {
			const el = textareaRef.current;
			if (!el) return;
			el.focus();
			el.setSelectionRange(el.value.length, el.value.length);
		});
	}

	// "/" focuses the composer from anywhere outside a text field (desktop parity with chat apps).
	useEffect(() => {
		function onKey(ev: unknown): void {
			const e = ev as KeyboardEvent;
			if (e.key !== "/" || e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
			if ((e.target as { tagName?: string } | null)?.tagName !== "BODY") return;
			if (browserDocument.querySelector('[role="dialog"]') !== null) return;
			e.preventDefault();
			refocusComposer();
		}
		browserWindow.addEventListener("keydown", onKey);
		return () => browserWindow.removeEventListener("keydown", onKey);
	}, []);

	// No command list is offered while focused (only viewer-scoped commands run), so Esc must not be left waiting on it.
	const showSlash = !focusedAgentId && !slashDismissed && text.startsWith("/") && !text.includes(" ");
	const slashMatches = showSlash ? matchingCommands(text, commands) : [];
	const activeSlash = Math.min(slashIndex, Math.max(0, slashMatches.length - 1));

	const pendingCaretRef = useRef<number | null>(null);
	const applyFileCompletion = useCallback((nextText: string, caret: number) => {
		pendingCaretRef.current = caret;
		setText(nextText);
		navRef.current.onEdit(nextText);
	}, []);
	useLayoutEffect(() => {
		const caret = pendingCaretRef.current;
		const el = textareaRef.current;
		if (caret === null || !el) return;
		pendingCaretRef.current = null;
		el.focus();
		el.setSelectionRange(caret, caret);
	}, [text]);
	const files = useFileCompletion(complete, !focusedAgentId && !showSlash && finePointer(), applyFileCompletion);

	function applyHistoryText(nextText: string): void {
		setText(nextText);
		setSlashDismissed(false);
		const el = textareaRef.current;
		if (el) {
			el.value = nextText;
			autoGrow(el);
			el.setSelectionRange(0, 0);
		}
	}

	function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
		if (files.onKeyDown(e)) return;
		const el = e.currentTarget;
		const slash = slashKeyAction(
			{
				key: e.key,
				shiftKey: e.shiftKey,
				altKey: e.altKey,
				ctrlKey: e.ctrlKey,
				metaKey: e.metaKey,
				isComposing: e.nativeEvent.isComposing,
				caretAtEnd: el.selectionStart === el.selectionEnd && el.selectionEnd === el.value.length,
			},
			activeSlash,
			slashMatches.length,
		);
		if (slash) {
			e.preventDefault();
			if (slash.type === "move") setSlashIndex(slash.index);
			else if (slash.type === "accept") handleSlashSelect(slashMatches[activeSlash].name);
			else handleSlashDismiss();
			return;
		}
		if (busy && e.key === "Escape" && !showSlash && !e.nativeEvent.isComposing) {
			e.preventDefault();
			onAbort();
			if (finePointer()) refocusComposer();
			return;
		}
		if (focusedAgentId && e.key === "Escape" && !showSlash && !e.nativeEvent.isComposing) {
			e.preventDefault();
			if (escapeAction(text, images.length + pastes.length) === "clear") {
				setText("");
				setImages([]);
				setPastes([]);
				navRef.current.reset();
			} else {
				onExitFocus?.();
			}
			return;
		}
		if (
			isClearDraftKey(
				{
					code: e.code,
					ctrlKey: e.ctrlKey,
					altKey: e.altKey,
					metaKey: e.metaKey,
					shiftKey: e.shiftKey,
					isComposing: e.nativeEvent.isComposing,
				},
				MAC,
			)
		) {
			e.preventDefault();
			if (text.length > 0 || images.length > 0 || pastes.length > 0) {
				setText("");
				setImages([]);
				setPastes([]);
				navRef.current.reset();
			}
			return;
		}
		const navDir = historyNavDirection({
			key: e.key,
			altKey: e.altKey,
			ctrlKey: e.ctrlKey,
			metaKey: e.metaKey,
			shiftKey: e.shiftKey,
			isComposing: e.nativeEvent.isComposing,
			slashOpen: showSlash,
			text,
			selectionStart: e.currentTarget.selectionStart,
			selectionEnd: e.currentTarget.selectionEnd,
		});

		if (navDir === "up") {
			e.preventDefault();
			applyHistoryText(navRef.current.stepUp(text));
			return;
		}
		if (navDir === "down") {
			e.preventDefault();
			applyHistoryText(navRef.current.stepDown());
			return;
		}

		if (
			enterSubmitsFn(
				{
					key: e.key,
					shiftKey: e.shiftKey,
					isComposing: e.nativeEvent.isComposing,
				},
				enterSubmits,
			)
		) {
			e.preventDefault();
			handleSend();
		}
	}

	function autoGrow(el: HTMLTextAreaElement): void {
		el.style.height = "auto";
		const lineHeight = 22;
		const maxHeight = lineHeight * MAX_ROWS;
		el.style.height = Math.min(el.scrollHeight, maxHeight) + "px";
		el.style.overflowY = el.scrollHeight > maxHeight ? "auto" : "hidden";
	}

	useEffect(() => {
		if (textareaRef.current) autoGrow(textareaRef.current);
	}, [text]);

	function handleChange(e: React.ChangeEvent<HTMLTextAreaElement>): void {
		const val = e.target.value;
		setText(val);
		if (callSession) {
			callDraftRef.current = callDraftUserEdit(callDraftRef.current, val).draft;
			stopGrace();
		}
		navRef.current.onEdit(val);
		setSlashDismissed(false);
		setSlashIndex(0);
		files.onTextChange(val, e.target.selectionStart);
	}

	function handleSlashSelect(name: string): void {
		setText("/" + name + " ");
		setSlashDismissed(false);
		textareaRef.current?.focus();
	}

	function handleSlashDismiss(): void {
		setSlashDismissed(true);
		textareaRef.current?.focus();
	}

	// Image handling
	function readFiles(files: FileList | File[]): void {
		for (const file of files) {
			if (!file.type.startsWith("image/")) continue;
			const reader = new FileReader();
			reader.onload = () => {
				if (typeof reader.result === "string") {
					setImages(prev => [...prev, reader.result as string]);
				}
			};
			reader.readAsDataURL(file);
		}
	}

	function handleFileChange(e: React.ChangeEvent<HTMLInputElement>): void {
		if (e.target.files) readFiles(e.target.files);
		e.target.value = "";
	}

	function handlePaste(e: React.ClipboardEvent<HTMLTextAreaElement>): void {
		const items = e.clipboardData?.items;
		if (!items) return;
		const imageFiles: File[] = [];
		for (let i = 0; i < items.length; i++) {
			const item = items[i];
			if (item.type.startsWith("image/")) {
				const file = item.getAsFile();
				if (file) imageFiles.push(file);
			}
		}
		if (imageFiles.length > 0) {
			e.preventDefault();
			readFiles(imageFiles);
			return;
		}
		const body = e.clipboardData.getData("text/plain").replace(/\r\n?/g, "\n");
		if (!collapsesPaste(body)) return;
		e.preventDefault();
		setPastes(prev => [...prev, body]);
	}

	function removeImage(idx: number): void {
		setImages(prev => prev.filter((_, i) => i !== idx));
	}

	function removePaste(idx: number): void {
		setPastes(prev => prev.filter((_, i) => i !== idx));
	}

	const effectiveMode = compacting ? "followUp" : busyMode;
	const queueing = busy && effectiveMode === "followUp";

	return (
		<div className={"cmp-composer" + (focusedAgentId ? " cmp-composer--focused" : "")}>
			{callState &&
				callSession &&
				callSlot &&
				createPortal(
					<div className="cmp-callbar" data-phase={callState.phase} role="status">
						<span className="cmp-callbar-dot" data-speaking={callState.partial ? "" : undefined} />
						<button
							type="button"
							className={"cmp-callbar-hold" + (hold !== "off" ? " cmp-callbar-hold--on" : "")}
							aria-pressed={hold !== "off"}
							title="Hold to keep talking without sending; tap to lock"
							onPointerDown={e => {
								e.preventDefault();
								e.currentTarget.setPointerCapture(e.pointerId);
								pressAtRef.current = Date.now();
								applyCallRef.current?.(callDraftPress(callDraftRef.current));
							}}
							onPointerUp={releaseHold}
							onPointerCancel={releaseHold}
							onLostPointerCapture={releaseHold}
							onClick={e => e.preventDefault()}
							onContextMenu={e => e.preventDefault()}
						>
							{hold === "latched" && <Lock size={14} className="cmp-callbar-lock" />}
							{hold !== "off"
								? "holding"
								: callState.phase === "error"
									? callState.error
									: callState.phase === "connecting"
										? "connecting"
										: callState.phase === "listening"
											? graceStartedAt !== null
												? "sending…"
												: callState.partial
													? "speaking"
													: "listening"
											: "hanging up"}
						</button>
						<CallWaveform session={callSession} muted={callState.muted} />
						<button
							type="button"
							className={"cmp-callbar-mute" + (callState.muted ? " cmp-callbar-mute--on" : "")}
							aria-pressed={callState.muted}
							aria-label={callState.muted ? "Unmute" : "Mute"}
							title={callState.muted ? "Unmute" : "Mute"}
							onClick={() => callSession.setMuted(!callState.muted)}
						>
							{callState.muted ? <MicOff size={16} /> : <Mic size={16} />}
						</button>
						<button type="button" className="cmp-callbar-end" onClick={call?.onToggle} aria-label="Hang up">
							<PhoneOff size={16} />
						</button>
						{graceStartedAt !== null && (
							<span
								key={graceStartedAt}
								className="cmp-callbar-drain"
								style={{ animationDuration: `${CALL_GRACE_MS}ms` }}
							/>
						)}
					</div>,
					callSlot as never,
				)}
			{files.open && <FileAutocomplete items={files.items} index={files.index} onAccept={files.accept} />}
			{showSlash && <SlashAutocomplete matches={slashMatches} index={activeSlash} onSelect={handleSlashSelect} />}
			{(images.length > 0 || pastes.length > 0) && (
				<div className="cmp-images">
					{images.map((src, i) => (
						<div key={`i${i}`} className="cmp-image-chip">
							<img src={src} alt="" className="cmp-image-thumb" />
							<button
								type="button"
								className="cmp-image-remove"
								onMouseDown={keepTextareaFocus}
								onClick={() => removeImage(i)}
								aria-label="Remove image"
							>
								&times;
							</button>
						</div>
					))}
					{pastes.map((body, i) => {
						const { preview, size } = pasteSummary(body);
						return (
							<div key={`p${i}`} className="cmp-image-chip cmp-paste-chip" title={preview}>
								<span className="cmp-paste-preview">{preview}</span>
								<span className="cmp-paste-size">{size}</span>
								<button
									type="button"
									className="cmp-image-remove"
									onMouseDown={keepTextareaFocus}
									onClick={() => removePaste(i)}
									aria-label="Remove pasted text"
								>
									&times;
								</button>
							</div>
						);
					})}
				</div>
			)}
			<div className="cmp-input-row">
				{busy && (
					<button
						type="button"
						className="cmp-round cmp-stop"
						onMouseDown={keepTextareaFocus}
						onClick={onAbort}
						aria-label="Stop"
						title="Stop"
					>
						<Square size={14} />
					</button>
				)}
				<div className="cmp-field">
					{busy && (
						<button
							type="button"
							className={
								"cmp-mode " +
								(queueing ? "cmp-mode--queue" : "cmp-mode--steer") +
								(compacting ? " cmp-mode--lock" : "") +
								(text.length > 0 ? " cmp-mode--compact" : "")
							}
							onMouseDown={keepTextareaFocus}
							onClick={() => setBusyMode(m => (m === "steer" ? "followUp" : "steer"))}
							disabled={compacting}
							aria-label={`Send mode: ${queueing ? "Queue" : "Steer"}`}
							title={compacting ? "Compacting: messages queue" : "Toggle steer / queue"}
						>
							{queueing ? <List size={14} /> : <Zap size={14} />}
							{text.length === 0 && (queueing ? "Queue" : "Steer")}
						</button>
					)}
					<textarea
						ref={textareaRef}
						className="cmp-textarea"
						value={text}
						onChange={handleChange}
						onKeyDown={handleKeyDown}
						onPaste={handlePaste}
						onSelect={e => files.onCaretMove(e.currentTarget.value, e.currentTarget.selectionStart)}
						onBlur={files.close}
						placeholder={
							focusedAgentId
								? `Message ${focusedAgentId}... (Esc returns to Main)`
								: busy
									? queueing
										? "Queue a follow-up..."
										: "Steer the agent..."
									: "Message the agent..."
						}
						rows={1}
						enterKeyHint={enterSubmits ? "send" : "enter"}
					/>
					<button
						type="button"
						className="cmp-attach"
						onMouseDown={keepTextareaFocus}
						onClick={() => fileRef.current?.click()}
						disabled={focusedAgentId !== undefined}
						aria-label="Attach image"
					>
						<Paperclip size={18} />
					</button>
				</div>
				<input
					ref={fileRef}
					type="file"
					accept="image/*"
					multiple
					className="cmp-file-input"
					onChange={handleFileChange}
					tabIndex={-1}
				/>
				{call && (
					<button
						type="button"
						className={"cmp-round cmp-call" + (callSession ? " cmp-call--on" : "")}
						onMouseDown={keepTextareaFocus}
						onClick={call.onToggle}
						aria-pressed={callSession !== null}
						aria-label={callSession ? "Hang up call" : "Start call"}
						title={callSession ? "Hang up call" : "Start call"}
					>
						<Phone size={18} />
					</button>
				)}
				<button
					type="button"
					className={"cmp-round cmp-btn-primary" + (queueing ? " cmp-send--queue" : "")}
					onMouseDown={keepTextareaFocus}
					onClick={handleSend}
					disabled={!canSend}
					aria-label={busy ? (queueing ? "Queue" : "Steer") : "Send"}
					title={busy ? (queueing ? "Queue" : "Steer") : "Send"}
				>
					{graceStartedAt !== null && (
						<span
							key={graceStartedAt}
							className="cmp-send-drain"
							style={{ animationDuration: `${CALL_GRACE_MS}ms` }}
						/>
					)}
					<ArrowUp size={18} />
				</button>
			</div>
		</div>
	);
});
