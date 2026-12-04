import { PanelLeft, PanelRight } from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";
import { browserWindow } from "../../lib/dom";
import { BP_LG } from "../../lib/layout";

interface AppShellProps {
	/** Omitted on the sessions list: its own header carries the buttons. */
	topbar?: ReactNode;
	/** A function receives the collapse toggle to place in its own header, saving a row. */
	sidebar?: ReactNode | ((collapseToggle: ReactNode) => ReactNode);
	/** A function receives the collapse toggle to place in its own header, saving a row. */
	inspector?: ReactNode | ((collapseToggle: ReactNode) => ReactNode);
	/** One-line notice under the top bar (AlertStrip). */
	alert?: ReactNode;
	/** Strip between the transcript and the composer (NowStrip). */
	now?: ReactNode;
	composer: ReactNode;
	children: ReactNode;
}

const SIDEBAR_KEY = "webgui.sidebarCollapsed";
const INSPECTOR_KEY = "webgui.inspectorCollapsed";
/** Separate key so a narrow desktop window keeps its own choice without changing the wide layout's. */
const INSPECTOR_NARROW_KEY = "webgui.inspectorCollapsedNarrow";
const NARROW_QUERY = `(max-width: ${BP_LG - 1}px)`;

function readCollapsed(key: string, fallback: boolean): boolean {
	try {
		const value = browserWindow.localStorage.getItem(key);
		return value === null ? fallback : value === "1";
	} catch {
		return fallback;
	}
}

function useCollapsed(key: string, fallback = false): [boolean, () => void] {
	const [collapsed, setCollapsed] = useState(() => readCollapsed(key, fallback));
	useEffect(() => setCollapsed(readCollapsed(key, fallback)), [key, fallback]);
	const toggle = useCallback(() => {
		setCollapsed(prev => {
			const next = !prev;
			try {
				browserWindow.localStorage.setItem(key, next ? "1" : "0");
			} catch {
				// Storage unavailable: the choice lasts until reload.
			}
			return next;
		});
	}, [key]);
	return [collapsed, toggle];
}

function readNarrow(): boolean {
	return typeof browserWindow.matchMedia === "function" && browserWindow.matchMedia(NARROW_QUERY).matches;
}

function useNarrow(): boolean {
	const [narrow, setNarrow] = useState(readNarrow);
	useEffect(() => {
		const update = () => setNarrow(readNarrow());
		browserWindow.addEventListener("resize", update);
		return () => browserWindow.removeEventListener("resize", update);
	}, []);
	return narrow;
}

export function AppShell({ topbar, sidebar, inspector, alert, now, composer, children }: AppShellProps): ReactNode {
	const [sidebarCollapsed, toggleSidebar] = useCollapsed(SIDEBAR_KEY);
	const narrow = useNarrow();
	const [inspectorCollapsed, toggleInspector] = useCollapsed(narrow ? INSPECTOR_NARROW_KEY : INSPECTOR_KEY, narrow);
	const classes = ["sh-app"];
	if (!sidebar && !inspector) classes.push("sh-app--solo");
	else if (!inspector) classes.push("sh-app--no-inspector");
	if (sidebar && sidebarCollapsed) classes.push("sh-app--sidebar-collapsed");
	if (inspector && inspectorCollapsed) classes.push("sh-app--inspector-collapsed");
	const sidebarToggle = (
		<button
			type="button"
			className="sh-col-toggle"
			onClick={toggleSidebar}
			aria-label={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
			aria-expanded={!sidebarCollapsed}
			title={sidebarCollapsed ? "Expand sidebar" : "Collapse sidebar"}
		>
			<PanelLeft size={18} />
		</button>
	);
	const inspectorToggle = (
		<button
			type="button"
			className="sh-col-toggle"
			onClick={toggleInspector}
			aria-label={inspectorCollapsed ? "Expand panel" : "Collapse panel"}
			aria-expanded={!inspectorCollapsed}
			title={inspectorCollapsed ? "Expand panel" : "Collapse panel"}
		>
			<PanelRight size={18} />
		</button>
	);

	return (
		<div className={classes.join(" ")}>
			{topbar && <div className="sh-topbar">{topbar}</div>}
			{sidebar && (
				<div className="sh-sidebar">
					{(sidebarCollapsed || typeof sidebar !== "function") && (
						<div className="sh-col-head sh-col-head--left">
							<span className="sh-col-title">ompgui</span>
							{sidebarToggle}
						</div>
					)}
					<div className="sh-col-body">{typeof sidebar === "function" ? sidebar(sidebarToggle) : sidebar}</div>
				</div>
			)}
			<div className="sh-main">
				{alert}
				<div className="sh-transcript">{children}</div>
				{now}
			</div>
			<div className="sh-composer">{composer}</div>
			{inspector && (
				<div className="sh-inspector">
					{(inspectorCollapsed || typeof inspector !== "function") && (
						<div className="sh-col-head sh-col-head--right">{inspectorToggle}</div>
					)}
					<div className="sh-col-body">
						{typeof inspector === "function" ? inspector(inspectorToggle) : inspector}
					</div>
				</div>
			)}
		</div>
	);
}
