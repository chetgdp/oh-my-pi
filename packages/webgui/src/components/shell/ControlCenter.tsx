import type { ReactNode, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import {
	Bot,
	ChevronRight,
	Cpu,
	DollarSign,
	Eye,
	Gauge,
	Hand,
	Info,
	ListChecks,
	ListTodo,
	Pencil,
	Phone,
	RotateCcw,
	Shrink,
	Trash2,
	Volume2,
	Settings,
	WrapText,
} from "lucide-react";
import type { SessionCommandSink, ThinkingLevel } from "../../lib/session-actions";
import { clearContext, compact, handoff, newSession } from "../../lib/session-actions";
import { notify } from "../../lib/notify";
import { browserWindow } from "../../lib/dom";
import { prefersReducedMotion, SHEET_COMMIT_MS, type SheetDragHandlers, useSheetDrag } from "../../lib/use-sheet-drag";
import { CONTEXT_CRIT_PERCENT, type ContextUsageLevel } from "../../lib/context-usage";
import { replaceWithCanonicalHash, type Route } from "../../lib/route";
import { readUiSetting, subscribeUiSetting } from "../../lib/ui-setting";

export type ControlCenterPanel = "todos" | "hub" | "subagents" | "usage" | "info";

/** Views the sheet itself navigates; deeper model views come from `ControlCenterModels.view`. */
export type ControlCenterView = "home" | "models";

/** The models hub's pieces; the hub owns their state, the sheet only stacks them. */
export interface ControlCenterModels {
	screen: ReactNode;
	/** Picker or login stacked above the models view, or null. */
	view: { title: string; content: ReactNode } | null;
	back(): void;
	reset(): void;
}

/** A legacy `#/s/<id>/models` link opens the sheet at its Models view, then the hash drops the suffix. */
export function useLegacyControlCenterLink(route: Route, show: (view: ControlCenterView) => void): void {
	const legacy = route.kind === "session" && route.controlCenter === "models";
	const showRef = useRef(show);
	showRef.current = show;
	useEffect(() => {
		if (!legacy) return;
		showRef.current("models");
		replaceWithCanonicalHash();
	}, [legacy]);
}

export interface ControlCenterTodos {
	done: number;
	total: number;
	current: string | null;
}

export interface ControlCenterAgents {
	running: number;
	names: string[];
}

export interface ControlCenterCtx {
	percent: number | null;
	level: ContextUsageLevel;
	cost: string | null;
	window: string | null;
}

export interface ThinkingOption {
	level: ThinkingLevel;
	label: string;
}

export interface ControlCenterProps {
	open: boolean;
	onClose: () => void;
	/** The top bar rendered in its open state; sits at the top of the sheet. */
	header: ReactNode;
	title: string;
	todos: ControlCenterTodos | null;
	agents: ControlCenterAgents;
	ctx: ControlCenterCtx;
	model: string | null;
	thinking: ThinkingLevel | null;
	thinkingOptions: readonly ThinkingOption[];
	onSetThinking: (level: ThinkingLevel) => void;
	planMode: boolean;
	onTogglePlan: () => void;
	voice: boolean;
	onToggleVoice: () => void;
	/** Opens call mode; omitted when the session has no reachable server. */
	onStartCall?: () => void;
	expandAll: boolean;
	onToggleExpandAll: () => void;
	/** Soft-wrap code fences, tool output and diffs (global, persisted). */
	codeWrap: boolean;
	onToggleCodeWrap: () => void;
	/** Streaming or compacting: context-resetting actions wait for idle. */
	busy: boolean;
	sink: SessionCommandSink | null;
	onRename?: (newName: string) => Promise<boolean | void>;
	onOpenPanel: (panel: ControlCenterPanel) => void;
	/** Opens the Settings screen. */
	onOpenSettings: () => void;
	/** Agents tile target: "hub" when the inspector column is visible, else "subagents". */
	agentsPanel: "hub" | "subagents";
	/** Opens the sheet; called when a top-bar pull (see `pullRef`) commits. */
	onOpen?: () => void;
	/** Filled with the pull-to-open handlers; the closed TopBar forwards its pointer events here. */
	pullRef?: RefObject<SheetDragHandlers | null>;
	/** Gesture clock for the drag-to-dismiss handle; defaults to performance.now. Test seam. */
	now?: () => number;
	/** App owns the view so an old `#/s/<id>/models` link can open the sheet at Models. */
	view: ControlCenterView;
	onViewChange: (view: ControlCenterView) => void;
	models: ControlCenterModels;
}

type ContextActionKind = "compact" | "handoff" | "clear" | "new_session";

interface ConfirmSpec {
	title: string;
	description: string;
	confirmLabel: string;
	destructive: boolean;
}

const CONFIRM: Record<ContextActionKind, ConfirmSpec> = {
	compact: {
		title: "Compact context",
		description: "Summarize and compact current conversation history? This effect is shared with the TUI.",
		confirmLabel: "Compact",
		destructive: false,
	},
	handoff: {
		title: "Handoff session",
		description: "Produce a handoff summary for this session? This effect is shared with the TUI.",
		confirmLabel: "Handoff",
		destructive: false,
	},
	clear: {
		title: "Clear context",
		description: "Reset session context and drop all conversation history? This effect is shared with the TUI.",
		confirmLabel: "Clear context",
		destructive: true,
	},
	new_session: {
		title: "New session",
		description: "Start a new session? This effect is shared with the TUI.",
		confirmLabel: "New session",
		destructive: false,
	},
};

async function runAction(sink: SessionCommandSink, action: ContextActionKind): Promise<void> {
	switch (action) {
		case "compact":
			await compact(sink);
			notify("info", "Compaction started");
			return;
		case "handoff":
			await handoff(sink);
			notify("info", "Handoff completed");
			return;
		case "clear":
			await clearContext(sink);
			notify("info", "Context cleared");
			return;
		case "new_session":
			await newSession(sink);
			notify("info", "New session started");
			return;
	}
}

/** Same duration as a swipe dismiss so both closes look alike. */
const SHEET_EXIT_MS = SHEET_COMMIT_MS;
/**
 * Viewport y of the top bar's bottom edge (where the grabber sits): the closed sheet's bottom
 * line. Falls back to the sheet's own header height when the shell bar is absent.
 */
/**
 * Reveals an inline prompt inside the sheet body. Focus skips the browser's own scroll, which would
 * also scroll the overflow-hidden sheet and slide its header off the top bar.
 */
function revealInline(el: HTMLElement | null): void {
	if (!el) return;
	// The repo's DOM typings omit FocusOptions.
	const input = el.querySelector("input") as unknown as { focus(o: { preventScroll: boolean }): void } | null;
	input?.focus({ preventScroll: true });
	const body = el.closest(".cc-body");
	if (!body) return;
	const over = el.getBoundingClientRect().bottom - body.getBoundingClientRect().bottom;
	if (over > 0) body.scrollTop += over;
}

function measureAnchor(sheet: HTMLElement | null): number {
	// Resolved per call: the module may load before a document exists.
	const bar = browserWindow.document?.querySelector(".sh-topbar");
	if (bar) return bar.getBoundingClientRect().bottom;
	const header = sheet?.firstElementChild as unknown as HTMLElement | null | undefined;
	return header?.offsetHeight ?? 0;
}

/** Extra px below the sheet where a drag still grabs the handle: one touch target. */
const HANDLE_HIT_BAND = 44;

/** .cc-close (9px) plus the sheet's 1px bottom border, as .tb-grabber in shell.css: the strip left below the bar when closed. */
const SHEET_LIP = 10;

export function ControlCenter(props: ControlCenterProps): ReactNode {
	const { open, onClose, onOpen, busy, sink, onOpenPanel, view, onViewChange, models } = props;
	const sub = view === "models" ? models.view : null;
	const nested = view !== "home";
	const [confirm, setConfirm] = useState<ContextActionKind | null>(null);
	const [pending, setPending] = useState(false);
	const pendingRef = useRef(pending);
	pendingRef.current = pending;
	const [renaming, setRenaming] = useState(false);
	const [editName, setEditName] = useState(props.title);
	// Kept mounted after `open` drops so the sheet can slide up; a drag dismiss already animated.
	const [closing, setClosing] = useState(false);
	// Mounted off-screen while the top bar is being pulled down; `pulled` skips the entrance animation.
	const [pulling, setPulling] = useState(false);
	const [pulled, setPulled] = useState(false);
	const wasOpen = useRef(open);
	const dragDismissed = useRef(false);
	const sheetRef = useRef<HTMLDivElement>(null);
	const scrimRef = useRef<HTMLDivElement>(null);
	const clearInline = (): void => {
		for (const el of [sheetRef.current, scrimRef.current]) {
			if (!el) continue;
			el.style.transition = "";
			el.style.transform = "";
			el.style.opacity = "";
			el.style.clipPath = "";
		}
	};
	/** Back one level: picker/login to models, models to home; only home closes the sheet. */
	const pop = (): void => {
		if (sub) models.back();
		else if (nested) onViewChange("home");
		else onClose();
	};
	const popRef = useRef(pop);
	popRef.current = pop;
	const drag = useSheetDrag({
		mode: "dismiss",
		sheetRef,
		scrimRef,
		anchor: () => measureAnchor(sheetRef.current),
		lip: SHEET_LIP,
		onCommit: () => {
			dragDismissed.current = true;
			onClose();
		},
		now: props.now,
	});
	const pull = useSheetDrag({
		mode: "open",
		sheetRef,
		scrimRef,
		anchor: () => measureAnchor(sheetRef.current),
		lip: SHEET_LIP,
		onStart: () => setPulling(true),
		onCommit: () => {
			setPulled(true);
			setPulling(false);
			onOpen?.();
		},
		onRevert: () => setPulling(false),
		now: props.now,
	});
	const mounted = open || closing || pulling;
	// Clear surfaces are glass, so the sheet pushes the content column down instead of covering it,
	// and its confirm/rename prompts render inline in the sheet rather than over the transcript.
	const clear = useSyncExternalStore(subscribeUiSetting, readUiSetting) === "clear";
	useLayoutEffect(() => {
		const sheet = sheetRef.current;
		const root = browserWindow.document?.documentElement;
		// Held through the close animation so the transcript returns only once the sheet is gone.
		if (!clear || !mounted || pulling || !sheet || !root) return;
		const update = (): void => {
			const push = Math.max(0, sheet.offsetHeight - measureAnchor(sheet));
			root.style.setProperty("--cc-push", `${Math.round(push)}px`);
		};
		update();
		browserWindow.addEventListener("resize", update);
		const Observer = browserWindow.ResizeObserver;
		const ro = Observer ? new Observer(update) : null;
		ro?.observe(sheet);
		return () => {
			browserWindow.removeEventListener("resize", update);
			ro?.disconnect();
			root.style.removeProperty("--cc-push");
		};
	}, [clear, mounted, pulling]);
	// Keyframe open/close (tap, button, Esc) retracts to the same anchor line as the gestures.
	// The sheet hangs from the top bar, so it takes the bar's horizontal extent (sidebar and inspector stay clear).
	useLayoutEffect(() => {
		if (!mounted) return;
		const update = (): void => {
			const px = `${measureAnchor(sheetRef.current)}px`;
			sheetRef.current?.style.setProperty("--cc-anchor", px);
			scrimRef.current?.style.setProperty("--cc-anchor", px);
			const bar = browserWindow.document?.querySelector(".sh-topbar");
			if (!bar) return;
			const r = bar.getBoundingClientRect();
			sheetRef.current?.style.setProperty("--cc-left", `${Math.round(r.left)}px`);
			sheetRef.current?.style.setProperty("--cc-width", `${Math.round(r.width)}px`);
		};
		update();
		browserWindow.addEventListener("resize", update);
		return () => browserWindow.removeEventListener("resize", update);
	}, [mounted]);
	// A pull-open leaves its final inline position on the sheet; drop it in the same commit that
	// switches to the open state, so no frame shows the closed CSS.
	useLayoutEffect(() => {
		if (open) clearInline();
	}, [open]);
	useLayoutEffect(() => {
		if (open && !pulled) pull.play();
	}, [open]);
	// Mounted at pointer down: sit at the retracted spot (tab where the bar's tab was) before the first frame.
	useLayoutEffect(() => {
		if (pulling) pull.rest();
	}, [pulling]);
	useLayoutEffect(() => {
		if (closing) drag.play();
	}, [closing]);
	// Closing the sheet returns it to home; the hub drops its picker/login with it.
	const resetRef = useRef({ onViewChange, models });
	resetRef.current = { onViewChange, models };
	const wasMounted = useRef(mounted);
	useEffect(() => {
		const was = wasMounted.current;
		wasMounted.current = mounted;
		if (!was || mounted) return;
		resetRef.current.onViewChange("home");
		resetRef.current.models.reset();
	}, [mounted]);
	// Nested views reach down to the composer's top edge, covering exactly the transcript area.
	useLayoutEffect(() => {
		const sheet = sheetRef.current;
		if (!mounted || !nested || !sheet) return;
		const doc = browserWindow.document;
		const composer = doc?.querySelector(".sh-composer") ?? null;
		const update = (): void => {
			const bottom = composer ? composer.getBoundingClientRect().top : browserWindow.innerHeight;
			sheet.style.setProperty("--cc-nested-h", `${Math.round(bottom)}px`);
		};
		update();
		browserWindow.addEventListener("resize", update);
		const Observer = browserWindow.ResizeObserver;
		const ro = Observer ? new Observer(update) : null;
		const transcript = doc?.querySelector(".sh-transcript");
		if (ro && composer) ro.observe(composer);
		if (ro && transcript) ro.observe(transcript);
		return () => {
			browserWindow.removeEventListener("resize", update);
			ro?.disconnect();
		};
	}, [mounted, nested]);
	const { pullRef } = props;
	useEffect(() => {
		if (!pullRef) return;
		pullRef.current = pull;
		return () => {
			pullRef.current = null;
		};
	});

	// Layout effect: a passive effect lets the browser paint one frame with the sheet unmounted before the exit animation mounts it again.
	useLayoutEffect(() => {
		const was = wasOpen.current;
		wasOpen.current = open;
		// A pull ends once the sheet opens or closes. If a pull's pointerup or revert never reached the hook, a
		// stale `pulling` would keep the closed sheet mounted at the lip, inert (pulling ignores pointers) and
		// covering the bar's lip (hidden while a sheet is mounted), so the lip could not be pressed again.
		setPulling(false);
		if (open) {
			dragDismissed.current = false;
			setClosing(false);
			return;
		}
		setPulled(false);
		// Inline prompts live in the sheet, so they go with it.
		if (clear) {
			setRenaming(false);
			setConfirm(c => (pendingRef.current ? c : null));
		}
		if (!was || dragDismissed.current || prefersReducedMotion()) {
			dragDismissed.current = false;
			return;
		}
		setClosing(true);
		const timer = setTimeout(() => setClosing(false), SHEET_EXIT_MS);
		return () => clearTimeout(timer);
	}, [open]);

	useEffect(() => {
		if (!open && confirm === null && !renaming) return;
		const onKey = (e: unknown): void => {
			if (e === null || typeof e !== "object" || !("key" in e) || e.key !== "Escape") return;
			if (confirm !== null) {
				if (!pending) setConfirm(null);
			} else if (renaming) {
				setRenaming(false);
			} else {
				popRef.current();
			}
		};
		browserWindow.addEventListener("keydown", onKey);
		return () => browserWindow.removeEventListener("keydown", onKey);
	}, [open, confirm, renaming, pending]);

	const execute = useCallback(async () => {
		if (confirm === null || !sink) {
			setConfirm(null);
			return;
		}
		setPending(true);
		try {
			await runAction(sink, confirm);
		} catch (err: unknown) {
			notify("error", err instanceof Error ? err.message : String(err));
		} finally {
			setPending(false);
			setConfirm(null);
		}
	}, [confirm, sink]);

	const ask = (action: ContextActionKind): void => {
		if (busy || !sink) return;
		if (!clear) onClose();
		setConfirm(action);
	};
	const go = (panel: ControlCenterPanel): void => {
		onClose();
		onOpenPanel(panel);
	};

	const sheetState = open ? "open" : pulling ? "pulling" : "closing";
	const confirmSpec = confirm === null ? null : CONFIRM[confirm];
	const lock = busy || !sink;
	const { todos, agents, ctx } = props;
	const crit = ctx.percent !== null && ctx.percent >= CONTEXT_CRIT_PERCENT;
	const ctxMeta = [ctx.cost, ctx.window && `${ctx.window} window`].filter(Boolean).join(" · ");

	const confirmDialog = confirmSpec && (
		<div
			className={clear ? "tb-confirm-dialog tb-dialog--inline" : "tb-confirm-dialog"}
			ref={clear ? revealInline : undefined}
			role="dialog"
			aria-modal={!clear}
			aria-label={confirmSpec.title}
		>
			<div className="tb-confirm-title">{confirmSpec.title}</div>
			<div className="tb-confirm-desc">{confirmSpec.description}</div>
			<div className="tb-confirm-actions">
				<button
					type="button"
					className="tb-confirm-btn tb-confirm-btn--cancel"
					disabled={pending}
					onClick={() => setConfirm(null)}
				>
					Cancel
				</button>
				<button
					type="button"
					className={`tb-confirm-btn ${confirmSpec.destructive ? "tb-confirm-btn--destructive" : "tb-confirm-btn--primary"}`}
					disabled={pending}
					onClick={execute}
				>
					{pending ? "Processing..." : confirmSpec.confirmLabel}
				</button>
			</div>
		</div>
	);
	const renameDialog = renaming && (
		<div
			className={clear ? "tb-rename-dialog tb-dialog--inline" : "tb-rename-dialog"}
			ref={clear ? revealInline : undefined}
			role="dialog"
			aria-label="Rename session"
		>
			<form
				onSubmit={async e => {
					e.preventDefault();
					const trimmed = editName.trim();
					if (trimmed && trimmed !== props.title) await props.onRename?.(trimmed);
					setRenaming(false);
				}}
			>
				<div className="tb-rename-title">Rename Session</div>
				<input
					type="text"
					className="tb-rename-input"
					value={editName}
					autoFocus={!clear}
					onChange={e => setEditName(e.target.value)}
					placeholder="Session name"
				/>
				<div className="tb-rename-actions">
					<button type="button" className="tb-rename-btn tb-rename-btn--cancel" onClick={() => setRenaming(false)}>
						Cancel
					</button>
					<button type="submit" className="tb-rename-btn tb-rename-btn--save" disabled={!editName.trim()}>
						Save
					</button>
				</div>
			</form>
		</div>
	);

	return (
		<>
			{mounted && (
				<>
					<div
						ref={scrimRef}
						className="cc-scrim"
						data-state={sheetState}
						onPointerDown={e => {
							// Hit band: a drag starting just below the sheet grabs the handle.
							const bottom = sheetRef.current?.getBoundingClientRect().bottom;
							if (bottom !== undefined && e.clientY <= bottom + HANDLE_HIT_BAND) drag.onPointerDown(e);
						}}
						onPointerMove={drag.onPointerMove}
						onPointerUp={drag.onPointerUp}
						onPointerCancel={drag.onPointerCancel}
						onLostPointerCapture={drag.onLostPointerCapture}
						onPointerLeave={drag.onPointerLeave}
						onClick={() => {
							if (!drag.consumeDragClick()) onClose();
						}}
					/>
					<div
						ref={sheetRef}
						className="cc"
						data-state={sheetState}
						data-nested={nested ? "" : undefined}
						role="dialog"
						aria-modal="true"
						aria-label="Control center"
					>
						{props.header}
						{nested && (
							<div className="cc-nav">
								<button type="button" className="tb-back" onClick={pop} aria-label="Back">
									&#x2190;
								</button>
								<span className="cc-nav-title">{sub ? sub.title : "Models"}</span>
							</div>
						)}
						{nested ? (
							<div className="cc-body cc-body--nested">{sub ? sub.content : models.screen}</div>
						) : (
							<div className="cc-body">
								<div className="cc-lbl">This session</div>
								<div className="cc-grid">
									<button type="button" className="cc-tile" onClick={() => go("todos")}>
										<span className="cc-h">
											<ListTodo size={15} />
											Todos
											<ChevronRight size={15} className="cc-go" />
										</span>
										<span className="cc-big">
											{todos ? todos.done : 0}
											<small> of {todos ? todos.total : 0}</small>
										</span>
										<span className="cc-sub">
											{todos?.current ? `Now: ${todos.current}` : "No active todo"}
										</span>
									</button>
									<button type="button" className="cc-tile" onClick={() => go(props.agentsPanel)}>
										<span className="cc-h">
											<Bot size={15} />
											Agents
											<ChevronRight size={15} className="cc-go" />
										</span>
										<span className="cc-big">
											{agents.running}
											<small> running</small>
										</span>
										<span className="cc-sub">
											{agents.names.length === 0
												? "None"
												: agents.names.length === 1
													? agents.names[0]
													: `${agents.names[0]}, ${agents.names.length - 1} more`}
										</span>
									</button>
									<div className="cc-tile cc-tile--wide" data-level={ctx.level}>
										<span className="cc-h">
											<Gauge size={15} />
											Context
											{ctxMeta && <span className="cc-go cc-meta">{ctxMeta}</span>}
										</span>
										<div className="cc-ctx">
											<span className="cc-big">
												{ctx.percent === null ? "–" : `${Math.round(ctx.percent)}%`}
											</span>
											<div className="cc-meter" data-level={ctx.level}>
												<i style={{ width: `${Math.min(100, Math.max(0, ctx.percent ?? 0))}%` }} />
											</div>
											<div className="cc-tbtns">
												<button
													type="button"
													className={crit ? "cc-solid" : undefined}
													disabled={lock}
													onClick={() => ask("compact")}
												>
													<Shrink size={14} />
													Compact
												</button>
												<button type="button" disabled={lock} onClick={() => ask("handoff")}>
													<Hand size={14} />
													Handoff
												</button>
											</div>
										</div>
										{busy && <span className="cc-sub">Available when this turn ends.</span>}
									</div>
									<div className="cc-tile cc-tile--wide">
										<button type="button" className="cc-h cc-h-btn" onClick={() => onViewChange("models")}>
											<Cpu size={15} />
											Model
											<b className="cc-model">{props.model ?? "—"}</b>
											<ChevronRight size={15} className="cc-go" />
										</button>
										<div className="cc-seg" role="group" aria-label="Thinking level">
											{props.thinkingOptions.map(opt => (
												<button
													key={opt.level}
													type="button"
													className={props.thinking === opt.level ? "cc-on" : undefined}
													aria-pressed={props.thinking === opt.level}
													onClick={() => props.onSetThinking(opt.level)}
												>
													{opt.label}
												</button>
											))}
										</div>
									</div>
								</div>
								<div className="cc-toggles">
									<button
										type="button"
										className={`cc-tile cc-tgl${props.planMode ? " cc-on" : ""}`}
										aria-label="Plan mode"
										aria-pressed={props.planMode}
										onClick={props.onTogglePlan}
									>
										<span className="cc-h">
											<ListChecks size={15} />
										</span>
										<span className="cc-nm">Plan</span>
										<span className="cc-sub">{props.planMode ? "On" : "Off"}</span>
									</button>
									<button
										type="button"
										className={`cc-tile cc-tgl${props.voice ? " cc-on" : ""}`}
										aria-pressed={props.voice}
										onClick={props.onToggleVoice}
									>
										<span className="cc-h">
											<Volume2 size={15} />
										</span>
										<span className="cc-nm">Voice</span>
										<span className="cc-sub">{props.voice ? "On" : "Off"}</span>
									</button>
									<button
										type="button"
										className={`cc-tile cc-tgl${props.expandAll ? " cc-on" : ""}`}
										aria-pressed={props.expandAll}
										onClick={props.onToggleExpandAll}
									>
										<span className="cc-h">
											<Eye size={15} />
										</span>
										<span className="cc-nm">Tools</span>
										<span className="cc-sub">{props.expandAll ? "Expanded" : "Collapsed"}</span>
									</button>
									<button
										type="button"
										className={`cc-tile cc-tgl${props.codeWrap ? " cc-on" : ""}`}
										aria-label="Wrap code"
										aria-pressed={props.codeWrap}
										onClick={props.onToggleCodeWrap}
									>
										<span className="cc-h">
											<WrapText size={15} />
										</span>
										<span className="cc-nm">Wrap</span>
										<span className="cc-sub">{props.codeWrap ? "On" : "Off"}</span>
									</button>
								</div>
								<div className="cc-rnd">
									{props.onStartCall && (
										<button
											type="button"
											onClick={() => {
												onClose();
												props.onStartCall?.();
											}}
										>
											<span className="cc-c">
												<Phone size={18} />
											</span>
											Call
										</button>
									)}
									{props.onRename && (
										<button
											type="button"
											onClick={() => {
												if (!clear) onClose();
												setEditName(props.title);
												setRenaming(true);
											}}
										>
											<span className="cc-c">
												<Pencil size={18} />
											</span>
											Rename
										</button>
									)}
									<button type="button" onClick={() => go("usage")}>
										<span className="cc-c">
											<DollarSign size={18} />
										</span>
										Usage
									</button>
									<button type="button" onClick={() => go("info")}>
										<span className="cc-c">
											<Info size={18} />
										</span>
										Details
									</button>
									<button type="button" className="cc-red" disabled={lock} onClick={() => ask("clear")}>
										<span className="cc-c">
											<Trash2 size={18} />
										</span>
										Clear
									</button>
									<button type="button" className="cc-red" disabled={lock} onClick={() => ask("new_session")}>
										<span className="cc-c">
											<RotateCcw size={18} />
										</span>
										New session
									</button>
									<button
										type="button"
										onClick={() => {
											onClose();
											props.onOpenSettings();
										}}
									>
										<span className="cc-c">
											<Settings size={18} />
										</span>
										Settings
									</button>
								</div>
								{clear && confirmDialog}
								{clear && renameDialog}
								{busy && (
									<div className="cc-foot">
										Compact, Handoff, Clear and New session wait for the turn to end.
									</div>
								)}
							</div>
						)}
						<button
							type="button"
							className="cc-close"
							onPointerDown={drag.onPointerDown}
							onPointerMove={drag.onPointerMove}
							onPointerUp={drag.onPointerUp}
							onPointerCancel={drag.onPointerCancel}
							onLostPointerCapture={drag.onLostPointerCapture}
							onPointerLeave={drag.onPointerLeave}
							onClick={() => {
								if (!drag.consumeDragClick()) onClose();
							}}
							aria-label="Close control center"
						>
							<i />
						</button>
					</div>
				</>
			)}

			{!clear && confirmDialog && (
				<>
					<div className="tb-popover-backdrop" onClick={() => !pending && setConfirm(null)} />
					{confirmDialog}
				</>
			)}

			{!clear && renameDialog && (
				<>
					<div className="tb-popover-backdrop" onClick={() => setRenaming(false)} />
					{renameDialog}
				</>
			)}
		</>
	);
}
