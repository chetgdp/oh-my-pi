import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";
import { useRef } from "react";
import { Ban, ChevronDown, ChevronLeft, ChevronUp } from "lucide-react";
import type { LiveLine } from "../../lib/live-line";
import { stopSpeaking, type WrenVoiceState } from "../../lib/wren";
import type { SheetDragHandlers } from "../../lib/use-sheet-drag";
import { useNow } from "../agent-hub/HubDetail";

const ELAPSED_TICK_MS = 1000;

export interface TopBarProps {
	title: string;
	/** Live status line (line 2). Null renders the title only (sessions list). */
	line: LiveLine | null;
	/** Back handler; omitted on the sessions list where there is nowhere to go back to. */
	onBack?: () => void;
	backLabel?: string;
	ccOpen: boolean;
	onToggleCc?: () => void;
	/** Pull-to-open handlers (ControlCenter `pullRef`); a downward drag on the bar opens the sheet. */
	pull?: RefObject<SheetDragHandlers | null>;
	/** Fixed clock for tests/static render; when omitted a 1s ticker drives elapsed text. */
	now?: number;
	/** Per-session voice state; the chip renders only alongside a live line. */
	voice?: WrenVoiceState;
	onToggleVoice?: () => void;
}

type VoiceChipState = "on" | "tap" | "off";

function voiceChip(v: WrenVoiceState): { state: VoiceChipState; text: string } {
	if (v.armed) return { state: "tap", text: "voice: tap" };
	if (v.enabled) return { state: "on", text: "voice on" };
	return { state: "off", text: "voice off" };
}

function VoiceChip({ voice, onToggle }: { voice: WrenVoiceState; onToggle: () => void }): ReactNode {
	// Agent-initiated speech has no owning speak button, so the chip is its only stop control.
	if (voice.speaking && voice.owner === null) {
		return (
			<button
				type="button"
				className="tb-voice"
				data-state="speaking"
				onPointerDown={e => e.stopPropagation()}
				onClick={e => {
					e.stopPropagation();
					void stopSpeaking();
				}}
				aria-label="Stop speaking"
				title="Stop speaking"
			>
				<Ban size={12} className="stop-icon" aria-hidden="true" /> stop
			</button>
		);
	}
	const { state, text } = voiceChip(voice);
	return (
		<button
			type="button"
			className="tb-voice"
			data-state={state}
			// Keeps the bar's pull-to-open drag and control-center toggle out of the tap.
			onPointerDown={e => e.stopPropagation()}
			onClick={e => {
				e.stopPropagation();
				onToggle();
			}}
			aria-label={state === "off" ? "Turn voice on for this session" : "Turn voice off for this session"}
			aria-pressed={state !== "off"}
		>
			{text}
		</button>
	);
}

/** Whole-second elapsed: "12s", "2m14s", "14m", "1h05m". */
export function formatElapsed(ms: number): string {
	const total = Math.max(0, Math.floor(ms / 1000));
	if (total < 60) return `${total}s`;
	const min = Math.floor(total / 60);
	if (min < 10) return `${min}m${String(total % 60).padStart(2, "0")}s`;
	if (min < 60) return `${min}m`;
	return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}m`;
}

/** Seconds until the next reconnect attempt, never negative. */
function formatCountdown(ms: number): string {
	return `${Math.max(0, Math.ceil(ms / 1000))}s`;
}

/** Only this leaf re-renders on the 1s tick. */
function Ticking({ format }: { format: (now: number) => string }): ReactNode {
	const now = useNow(ELAPSED_TICK_MS);
	return format(now);
}

/** Static text when a fixed clock is given, else a 1s ticking leaf. */
function clockText(now: number | undefined, format: (now: number) => string): ReactNode {
	return now === undefined ? <Ticking format={format} /> : format(now);
}

function LiveText({ line, now }: { line: LiveLine; now?: number }): ReactNode {
	const { elapsedFrom, retryAt } = line;
	const elapsed = elapsedFrom === null ? null : clockText(now, t => formatElapsed(t - elapsedFrom));
	const retry = retryAt === null ? null : clockText(now, t => formatCountdown(retryAt - t));
	const running = line.elapsedFrom !== null && line.activity !== "idle" && line.retryAt === null;
	return (
		<span className="tb-live" data-tone={line.tone}>
			<span className="tb-live-dot" data-tone={line.tone} data-running={running ? "true" : undefined} />
			<span className="tb-live-act">
				{line.activity}
				{elapsed !== null && <> · {elapsed}</>}
				{retry !== null && <> in {retry}</>}
			</span>
			{line.ctxPercent !== null && (
				<>
					<span className="tb-live-sep">·</span>
					<span className="tb-live-ctx" data-level={line.ctxLevel}>
						{Math.round(line.ctxPercent)}%
					</span>
				</>
			)}
			{line.cost !== null && (
				<>
					<span className="tb-live-sep">·</span>
					<span>{line.cost}</span>
				</>
			)}
			{line.thinking !== null && (
				<>
					<span className="tb-live-sep">·</span>
					<span className="tb-live-thinking">{line.thinking}</span>
				</>
			)}
		</span>
	);
}

/** Document clicks within this many ms of a lip tap are the tap's own synthesized click. */
const LIP_CLICK_WINDOW_MS = 500;

type ClickTarget = Pick<HTMLElement, "addEventListener" | "removeEventListener">;

function swallowNextClick(doc: ClickTarget): void {
	const stop = (ev: unknown): void => {
		const e = ev as { stopPropagation(): void; preventDefault(): void };
		e.stopPropagation();
		e.preventDefault();
	};
	doc.addEventListener("click", stop, { capture: true, once: true });
	setTimeout(() => doc.removeEventListener("click", stop, { capture: true }), LIP_CLICK_WINDOW_MS);
}

export function TopBar({
	title,
	line,
	onBack,
	backLabel = "Back to sessions",
	ccOpen,
	onToggleCc,
	pull,
	now,
	voice,
	onToggleVoice,
}: TopBarProps): ReactNode {
	const lipPress = useRef(false);
	if (!onToggleCc) {
		if (!onBack) return <span className="tb-title">{title}</span>;
		return (
			<div className="tb-bar">
				<button type="button" className="tb-back" onClick={onBack} aria-label={backLabel}>
					<ChevronLeft size={22} />
				</button>
				<span className="tb-title">{title}</span>
			</div>
		);
	}
	const ccLabel = ccOpen ? "Close control center" : "Open control center";
	const toggle = (): void => {
		if (!pull?.current?.consumeDragClick()) onToggleCc();
	};
	return (
		<div
			className="tb-bar"
			data-open={ccOpen ? "true" : undefined}
			data-pull={pull ? "" : undefined}
			onPointerDown={
				pull &&
				((e: ReactPointerEvent<HTMLElement>) => {
					// The back button keeps plain tap semantics.
					const target = e.target as unknown as HTMLElement;
					if (target.closest(".tb-back")) return;
					pull.current?.onPointerDown(e);
					lipPress.current = target.closest(".tb-grabber") !== null;
					// The pill hangs below the bar and holds no button, so capture at once: a finger or mouse leaves
					// the small grab band before the drag registers, and the leave would cancel it.
					if (lipPress.current) e.currentTarget.setPointerCapture?.(e.pointerId);
				})
			}
			onPointerMove={pull && (e => pull.current?.onPointerMove(e))}
			onPointerUp={
				pull &&
				(e => {
					const kind = pull.current?.onPointerUp(e);
					if (!lipPress.current || kind !== "tap") return;
					lipPress.current = false;
					// Open here, not from the click: on touch the synthesized click is hit-tested after the sheet
					// mounts, so it lands on the scrim or a sheet control instead of the lip. Drop that click.
					// The element's own document, not the global: tests run the DOM in happy-dom. The DOM-less shim
					// types do not declare ownerDocument.
					const bar = e.currentTarget as unknown as { ownerDocument: ClickTarget };
					swallowNextClick(bar.ownerDocument);
					onToggleCc();
				})
			}
			onPointerCancel={pull && (() => pull.current?.onPointerCancel())}
			onLostPointerCapture={pull && (e => pull.current?.onLostPointerCapture(e))}
			onPointerLeave={pull && (e => pull.current?.onPointerLeave(e))}
		>
			{onBack && (
				<button type="button" className="tb-back" onClick={onBack} aria-label={backLabel}>
					<ChevronLeft size={22} />
				</button>
			)}
			<button type="button" className="tb-title-btn" onClick={toggle} aria-label={`${title}. ${ccLabel}`}>
				<span className="tb-title">{title}</span>
				{line && <LiveText line={line} now={now} />}
			</button>
			{line && voice && onToggleVoice && <VoiceChip voice={voice} onToggle={onToggleVoice} />}
			<button type="button" className="tb-pull" onClick={toggle} aria-label={ccLabel} aria-expanded={ccOpen}>
				{ccOpen ? <ChevronUp size={20} /> : <ChevronDown size={20} />}
			</button>
			{!ccOpen && (
				<span className="tb-grabber" aria-hidden="true">
					<i />
				</span>
			)}
		</div>
	);
}
