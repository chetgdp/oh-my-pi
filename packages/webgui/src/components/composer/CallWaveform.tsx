import { useEffect, useRef } from "react";
import type { ReactNode } from "react";
import type { CallSession } from "../../lib/call-session";
import { browserWindow } from "../../lib/dom";

const BARS = 20;
/** Floor so silent bars stay visible as dots. */
const MIN_SCALE = 0.12;

/**
 * Scrolling input level meter. Levels arrive ~10 Hz; each one writes bar transforms directly
 * so the composer does not re-render per chunk.
 */
export function CallWaveform({ session, muted }: { session: CallSession; muted: boolean }): ReactNode {
	const rootRef = useRef<HTMLSpanElement>(null);

	useEffect(() => {
		const root = rootRef.current;
		if (!root || muted) return;
		if (browserWindow.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
		const bars = Array.from(root.children) as HTMLElement[];
		const levels = new Float32Array(BARS);
		let head = 0;
		const off = session.onLevel(level => {
			levels[head] = level;
			head = (head + 1) % BARS;
			// Oldest on the left, newest on the right.
			for (let i = 0; i < BARS; i++) {
				const v = levels[(head + i) % BARS];
				bars[i].style.transform = `scaleY(${MIN_SCALE + (1 - MIN_SCALE) * v})`;
			}
		});
		return () => {
			off();
			for (const bar of bars) bar.style.transform = "";
		};
	}, [session, muted]);

	return (
		<span ref={rootRef} className="cmp-callbar-wave" data-muted={muted ? "" : undefined} aria-hidden="true">
			{Array.from({ length: BARS }, (_, i) => (
				<span key={i} className="cmp-callbar-wave-bar" />
			))}
		</span>
	);
}
