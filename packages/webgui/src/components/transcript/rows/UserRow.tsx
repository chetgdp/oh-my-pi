import type { ImageContent, TextContent } from "@oh-my-pi/pi-wire";
import type { ReactNode } from "react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Copy, RotateCcw } from "lucide-react";
import { browserWindow } from "../../../lib/dom";
import { type UserRewindTarget, userContentText } from "../../../lib/transcript-model";
import { Markdown } from "../Markdown";

/** Hold this long on a bubble (touch only) to open its actions menu. */
export const LONG_PRESS_MS = 450;
/** A finger that travels farther than this before LONG_PRESS_MS is scrolling, not pressing. */
const LONG_PRESS_MOVE_PX = 10;
const MENU_GAP_PX = 6;
/** Estimated footprint used to flip the menu above a bubble near the viewport bottom. */
const MENU_HEIGHT_PX = 88;
const MENU_MIN_WIDTH_PX = 132;
const MENU_EDGE_PX = 8;

function MsgContent({ content }: { content: string | readonly (TextContent | ImageContent)[] }): ReactNode {
	if (typeof content === "string") return <Markdown text={content} magicWords />;
	const parts: ReactNode[] = [];
	for (let i = 0; i < content.length; i++) {
		const block = content[i];
		if (block.type === "text") {
			parts.push(<Markdown key={i} text={block.text} magicWords />);
		} else if (block.type === "image") {
			const src =
				"data" in block && typeof block.data === "string"
					? `data:${(block as { mimeType?: string }).mimeType ?? "image/png"};base64,${block.data}`
					: undefined;
			if (src) parts.push(<img key={i} className="tr-msg-img" src={src} alt="" />);
		}
	}
	return <>{parts}</>;
}

interface UserMenuAnchor {
	top: number;
	/** Offset from the viewport's right edge; the menu hangs off the bubble's tail. */
	right: number;
}

export const UserRow = memo(function UserRow({
	content,
	timestamp,
	pending,
	reaction,
	rewind,
	onRewind,
	canRewind = true,
}: {
	content: string | readonly (TextContent | ImageContent)[];
	timestamp: string;
	pending?: boolean;
	reaction?: string;
	/** Present only on the last bubble of a run of adjacent user messages. */
	rewind?: UserRewindTarget;
	onRewind?: (entryId: string, text: string) => void;
	canRewind?: boolean;
}): ReactNode {
	const [armed, setArmed] = useState(false);
	const [menu, setMenu] = useState<UserMenuAnchor | null>(null);
	const timerRef = useRef<Timer | number | null>(null);
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const pressRef = useRef<{
		timer: Timer | number;
		x: number;
		y: number;
		body: HTMLDivElement;
		onScroll: () => void;
	} | null>(null);
	const copyText = useMemo(() => userContentText(content), [content]);

	useEffect(() => {
		if (armed) {
			timerRef.current = setTimeout(() => setArmed(false), 4000);
		}
		return () => {
			clearTimeout(timerRef.current ?? undefined);
		};
	}, [armed]);

	const endPress = useCallback(() => {
		const press = pressRef.current;
		if (!press) return;
		pressRef.current = null;
		clearTimeout(press.timer);
		press.body.classList.remove("tr-body--pressing");
		browserWindow.removeEventListener("scroll", press.onScroll, true);
	}, []);

	useEffect(() => endPress, [endPress]);

	useEffect(() => {
		if (!menu) return;
		const onKey = (e: unknown) => {
			if (e !== null && typeof e === "object" && "key" in e && e.key === "Escape") setMenu(null);
		};
		browserWindow.addEventListener("keydown", onKey);
		return () => browserWindow.removeEventListener("keydown", onKey);
	}, [menu]);

	const openMenu = useCallback((body: HTMLDivElement) => {
		const rect = body.getBoundingClientRect();
		const viewportWidth = browserWindow.innerWidth;
		const viewportHeight = browserWindow.innerHeight;
		// Anchor the tail to the bubble and pull it in from either viewport edge.
		const right = Math.min(
			Math.max(MENU_EDGE_PX, viewportWidth - rect.right),
			Math.max(MENU_EDGE_PX, viewportWidth - MENU_MIN_WIDTH_PX - MENU_EDGE_PX),
		);
		const below = viewportHeight - rect.bottom >= MENU_HEIGHT_PX + MENU_GAP_PX;
		const top = below ? rect.bottom + MENU_GAP_PX : Math.max(MENU_EDGE_PX, rect.top - MENU_HEIGHT_PX - MENU_GAP_PX);
		setMenu({ top, right });
	}, []);

	const startPress = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			if (menu || e.touches.length === 0) return;
			const body = bodyRef.current;
			if (!body) return;
			endPress();
			const touch = e.touches[0];
			// Suppress iOS selection/callout while the hold is still undecided.
			body.classList.add("tr-body--pressing");
			const onScroll = () => endPress();
			const press = {
				timer: setTimeout(() => {
					endPress();
					browserWindow.getSelection?.()?.removeAllRanges();
					openMenu(body);
				}, LONG_PRESS_MS),
				x: touch.clientX,
				y: touch.clientY,
				body,
				onScroll,
			};
			pressRef.current = press;
			browserWindow.addEventListener("scroll", onScroll, true);
		},
		[endPress, menu, openMenu],
	);

	const movePress = useCallback(
		(e: React.TouchEvent<HTMLDivElement>) => {
			const press = pressRef.current;
			const touch = e.touches[0];
			if (!press || !touch) return;
			if (
				Math.abs(touch.clientX - press.x) > LONG_PRESS_MOVE_PX ||
				Math.abs(touch.clientY - press.y) > LONG_PRESS_MOVE_PX
			) {
				endPress();
			}
		},
		[endPress],
	);

	const handleRewind = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			if (!canRewind || !rewind || !onRewind) return;
			if (!armed) {
				setArmed(true);
				return;
			}
			clearTimeout(timerRef.current ?? undefined);
			timerRef.current = null;
			setArmed(false);
			onRewind(rewind.entryId, rewind.text);
		},
		[armed, canRewind, onRewind, rewind],
	);

	const handleMenuRewind = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			if (!canRewind || !rewind || !onRewind) return;
			if (!armed) {
				setArmed(true);
				return;
			}
			clearTimeout(timerRef.current ?? undefined);
			timerRef.current = null;
			setArmed(false);
			setMenu(null);
			onRewind(rewind.entryId, rewind.text);
		},
		[armed, canRewind, onRewind, rewind],
	);

	const handleMenuCopy = useCallback(
		(e: React.MouseEvent) => {
			e.stopPropagation();
			setMenu(null);
			const clipboard = browserWindow.navigator?.clipboard;
			if (clipboard?.writeText) clipboard.writeText(copyText).catch(() => {});
		},
		[copyText],
	);

	const showRewind = !pending && rewind !== undefined && onRewind !== undefined && canRewind;

	return (
		<div className={pending ? "tr-row tr-row--user tr-row--pending" : "tr-row tr-row--user"} title={timestamp}>
			<div className="tr-user-wrapper">
				<div
					className="tr-body"
					ref={bodyRef}
					onContextMenu={e => e.preventDefault()}
					onTouchStart={startPress}
					onTouchMove={movePress}
					onTouchEnd={endPress}
					onTouchCancel={endPress}
				>
					<MsgContent content={content} />
					{!pending && reaction && (
						<span className="tr-reaction" role="img" aria-label={`Agent reacted ${reaction}`}>
							{reaction}
						</span>
					)}
					{showRewind && (
						<button
							type="button"
							className={`tr-rewind-btn${armed ? " tr-rewind-btn--armed" : ""}`}
							onClick={handleRewind}
							aria-label={armed ? "Confirm rewind to this message" : "Rewind to this message"}
							title={armed ? "Tap again to confirm rewind" : "Rewind to this message"}
						>
							<RotateCcw size={14} />
							{armed && <span>Confirm rewind?</span>}
						</button>
					)}
				</div>
			</div>
			{menu &&
				createPortal(
					<>
						{/* Pointer-down, not click: the synthesized click after the opening hold's
						    touchend would otherwise hit this fresh backdrop and close the menu. */}
						<div className="tr-menu-backdrop" onPointerDown={() => setMenu(null)} />
						<div className="tr-user-menu" role="menu" style={{ top: `${menu.top}px`, right: `${menu.right}px` }}>
							{showRewind && (
								<button type="button" role="menuitem" className="tr-user-menu-item" onClick={handleMenuRewind}>
									<RotateCcw size={15} aria-hidden="true" />
									{armed ? "Confirm rewind?" : "Rewind"}
								</button>
							)}
							<button type="button" role="menuitem" className="tr-user-menu-item" onClick={handleMenuCopy}>
								<Copy size={15} aria-hidden="true" />
								Copy
							</button>
						</div>
					</>,
					browserWindow.document.body,
				)}
		</div>
	);
});
