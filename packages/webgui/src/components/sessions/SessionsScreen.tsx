import { ChevronRight, History, Server, Settings, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import type { PastSessionSummary } from "../../server/past";
import { groupPast, recentCwds } from "../../lib/session-groups";
import { notify } from "../../lib/notify";
import { signalAppReady } from "../../lib/splash-signal";
import { browserWindow } from "../../lib/dom";
import { computeUnread, markSeen } from "../../lib/unread";
import { LOCAL_SERVER_ID, mergeLive, sessionKey } from "../../lib/servers";
import type { KeyedLiveEntry, ServerLiveState, ServerOperator, ServerStatus } from "../../lib/servers";
import { LiveSessionRow, liveSessionName, PastSessionRow } from "./SessionRow";
import { ConfigChooser, NewSession, useOverlays } from "./NewSession";
import { ServerPicker, ServersManager } from "./ServersManager";
import { RailTile } from "../rail/RailTile";
import "./sessions.css";

const PAST_PAGE_DAYS = 7;
const SEARCH_DEBOUNCE_MS = 250;

interface PastView {
	serverId: string;
	/** Trimmed query the sessions were fetched for; empty means weekly paging. */
	q: string;
	sessions: PastSessionSummary[];
	next: number | null;
	loading: boolean;
	error: string | null;
}

function pageVisible(): boolean {
	const doc = (globalThis as Record<string, unknown>)["document"] as { visibilityState?: string } | undefined;
	return !doc || doc.visibilityState === "visible";
}

export function SessionsScreen(props: {
	servers: ServerOperator;
	variant: "page" | "sidebar";
	/** Session key (`sessionKey`) of the attached session. */
	currentInstanceId: string | null;
	/** Live title of the attached session; the registry poll lags a rename. */
	currentSessionName?: string | null;
	/** Receives a session key. */
	onAttach(key: string): void;
	/** Runs after a stop succeeds, before the list reloads; receives a session key. */
	onShutdown?(key: string): void;
	/** Sidebar only: the shell's collapse button, placed in this header to save a row. */
	collapseToggle?: ReactNode;
	/** Settings button in the page header's button group (the sessions list has no top bar). */
	onSettings?: () => void;
}): ReactNode {
	const { servers, variant, currentInstanceId, currentSessionName, onAttach, onShutdown, collapseToggle } = props;
	const serverList = useSyncExternalStore(servers.subscribe, servers.list);
	// Login or logout changes what each server answers; reload rather than wait for the next poll.
	const authVersion = useSyncExternalStore(servers.auth.subscribe, servers.auth.version);
	const multi = serverList.length > 1;
	const [states, setStates] = useState<ServerLiveState[]>([]);
	const live = useMemo(() => {
		const merged = mergeLive(states).sort((a, b) => b.lastActivityAt - a.lastActivityAt);
		if (!currentSessionName) return merged;
		return merged.map(s =>
			s.key === currentInstanceId && s.sessionName !== currentSessionName
				? { ...s, sessionName: currentSessionName }
				: s,
		);
	}, [states, currentInstanceId, currentSessionName]);
	const statusById = useMemo(() => new Map<string, ServerStatus>(states.map(s => [s.server.id, s.status])), [states]);
	const [seenVersion, setSeenVersion] = useState(0);
	// seenVersion forces recompute after an explicit open changes stored counts.
	// biome-ignore lint/correctness/useExhaustiveDependencies: seenVersion is an intentional invalidation key
	const unread = useMemo(
		() =>
			computeUnread(
				live.map(e => ({ ...e, instanceId: e.key })),
				currentInstanceId,
			),
		[live, currentInstanceId, seenVersion],
	);
	const handleAttachLive = useCallback(
		(key: string) => {
			const opened = live.find(s => s.key === key);
			if (opened) markSeen(opened.sessionId, opened.assistantCount);
			setSeenVersion(v => v + 1);
			onAttach(key);
		},
		[live, onAttach],
	);
	const [pastServerId, setPastServerId] = useState(LOCAL_SERVER_ID);
	const [launchServerId, setLaunchServerId] = useState(LOCAL_SERVER_ID);
	const [pastView, setPastView] = useState<PastView | null>(null);
	const pastOpen = pastView !== null;
	const [query, setQuery] = useState("");
	const pastAbortRef = useRef<AbortController | null>(null);
	const pastViewRef = useRef(pastView);
	pastViewRef.current = pastView;
	const [sentinel, setSentinel] = useState<HTMLElement | null>(null);
	const [recentPast, setRecentPast] = useState<{ serverId: string; list: PastSessionSummary[] } | null>(null);
	const [loading, setLoading] = useState(true);
	const [showNew, setShowNew] = useState(false);
	const [showServers, setShowServers] = useState(false);
	const [resumingId, setResumingId] = useState<string | null>(null);
	const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(new Set());
	const abortRef = useRef<AbortController | null>(null);

	// A removed server falls back to `local` for launch and resume.
	const effectivePastId = serverList.some(s => s.id === pastServerId) ? pastServerId : LOCAL_SERVER_ID;
	const effectiveLaunchId = serverList.some(s => s.id === launchServerId) ? launchServerId : LOCAL_SERVER_ID;
	const pastOverlays = useOverlays(pastOpen ? servers.apiFor(effectivePastId) : null);
	const [resumeConfig, setResumeConfig] = useState<string | null>(null);
	// A choice the selected server lacks falls back to default.
	const effectiveResumeConfig = resumeConfig !== null && pastOverlays.includes(resumeConfig) ? resumeConfig : null;

	// Without `before` this replaces the view with a fresh first page; with it, appends the next page.
	const loadPastPage = useCallback(
		(serverId: string, q: string, before?: number) => {
			pastAbortRef.current?.abort();
			const ac = new AbortController();
			pastAbortRef.current = ac;
			const append = before !== undefined;
			setPastView(prev =>
				append && prev
					? { ...prev, loading: true, error: null }
					: { serverId, q, sessions: [], next: null, loading: true, error: null },
			);
			const opts = q ? { q, signal: ac.signal } : { days: PAST_PAGE_DAYS, before, signal: ac.signal };
			servers
				.apiFor(serverId)
				.listPastPage(opts)
				.then(
					page => {
						if (ac.signal.aborted) return;
						setPastView(prev => {
							const base = append && prev ? prev.sessions : [];
							const seen = new Set(base.map(p => p.id));
							const sessions = [...base, ...page.sessions.filter(p => !seen.has(p.id))];
							return { serverId, q, sessions, next: page.next, loading: false, error: null };
						});
					},
					(err: unknown) => {
						if (ac.signal.aborted) return;
						const error = err instanceof Error ? err.message : String(err);
						setPastView(prev => (prev ? { ...prev, loading: false, error } : prev));
					},
				);
		},
		[servers],
	);

	const closePast = useCallback(() => {
		pastAbortRef.current?.abort();
		pastAbortRef.current = null;
		setPastView(null);
		setQuery("");
	}, []);

	useEffect(() => () => pastAbortRef.current?.abort(), []);

	const refreshPastIfLoaded = useCallback(() => {
		const view = pastViewRef.current;
		if (view) loadPastPage(view.serverId, view.q);
	}, [loadPastPage]);

	// New session suggestions only need recent folders, so the first weekly page is enough.
	const ensureRecent = useCallback(
		(serverId: string) => {
			const ac = abortRef.current;
			if (recentPast?.serverId === serverId || !ac || ac.signal.aborted) return;
			servers
				.apiFor(serverId)
				.listPastPage({ days: PAST_PAGE_DAYS, signal: ac.signal })
				.then(
					page => {
						if (!ac.signal.aborted) setRecentPast({ serverId, list: page.sessions });
					},
					() => {},
				);
		},
		[recentPast, servers],
	);

	// Debounced search; an unchanged query (including the open itself) does not refetch.
	useEffect(() => {
		if (!pastOpen) return;
		const timer = setTimeout(() => {
			const view = pastViewRef.current;
			const q = query.trim();
			if (view && view.q !== q) loadPastPage(view.serverId, q);
		}, SEARCH_DEBOUNCE_MS);
		return () => clearTimeout(timer);
	}, [query, pastOpen, loadPastPage]);

	const canLoadMore = pastView !== null && !pastView.loading && !pastView.error && pastView.next !== null;
	useEffect(() => {
		const Observer = browserWindow.IntersectionObserver;
		if (!sentinel || !canLoadMore || !Observer) return;
		const observer = new Observer(entries => {
			const view = pastViewRef.current;
			if (!entries.some(e => e.isIntersecting) || !view || view.loading || view.next === null) return;
			loadPastPage(view.serverId, view.q, view.next);
		});
		observer.observe(sentinel);
		return () => observer.disconnect();
	}, [sentinel, canLoadMore, loadPastPage]);

	const loadLive = useCallback(
		async (signal: AbortSignal) => {
			const next = await servers.poll(signal);
			if (signal.aborted) return;
			setStates(next);
			setLoading(false);
			// The session list is the cold-start content; the sidebar copy waits on its session instead.
			if (variant === "page") signalAppReady();
		},
		[servers, variant],
	);

	// Initial load, reload on server list or auth change and visibility, poll every 10s while visible.
	// biome-ignore lint/correctness/useExhaustiveDependencies: serverList and authVersion are intentional reload keys
	useEffect(() => {
		const ac = new AbortController();
		abortRef.current = ac;
		void loadLive(ac.signal);

		const onVisChange = () => {
			if (pageVisible()) void loadLive(ac.signal);
		};
		browserWindow.addEventListener("visibilitychange", onVisChange);
		const poll = setInterval(() => {
			if (pageVisible()) void loadLive(ac.signal);
		}, 10_000);

		return () => {
			ac.abort();
			clearInterval(poll);
			browserWindow.removeEventListener("visibilitychange", onVisChange);
		};
	}, [loadLive, serverList, authVersion]);

	// Past titles come from session files, which change on rename too.
	const seenNameRef = useRef(currentSessionName);
	useEffect(() => {
		if (seenNameRef.current === currentSessionName) return;
		seenNameRef.current = currentSessionName;
		if (currentSessionName) refreshPastIfLoaded();
	}, [currentSessionName, refreshPastIfLoaded]);

	const handleShutdown = useCallback(
		async (serverId: string, instanceId: string) => {
			try {
				await servers.apiFor(serverId).shutdown(instanceId);
				onShutdown?.(sessionKey({ serverId, instanceId }));
				const ac = abortRef.current;
				if (ac && !ac.signal.aborted) {
					await loadLive(ac.signal);
					refreshPastIfLoaded();
				}
			} catch (err: unknown) {
				notify("error", err instanceof Error ? err.message : String(err));
			}
		},
		[servers, loadLive, refreshPastIfLoaded, onShutdown],
	);

	const handleResume = useCallback(
		async (serverId: string, id: string) => {
			setResumingId(id);
			try {
				const result = await servers
					.apiFor(serverId)
					.resume(id, effectiveResumeConfig ? { config: effectiveResumeConfig } : undefined);
				setResumingId(null);
				onAttach(sessionKey({ serverId, instanceId: result.instanceId }));
			} catch (err: unknown) {
				setResumingId(null);
				notify("error", err instanceof Error ? err.message : String(err));
			}
		},
		[servers, onAttach, effectiveResumeConfig],
	);
	const handleDeletePast = useCallback(
		async (serverId: string, id: string) => {
			try {
				await servers.apiFor(serverId).deletePast(id);
				setPastView(prev =>
					prev?.serverId === serverId ? { ...prev, sessions: prev.sessions.filter(p => p.id !== id) } : prev,
				);
				setRecentPast(prev =>
					prev?.serverId === serverId ? { serverId, list: prev.list.filter(p => p.id !== id) } : prev,
				);
				notify("info", "Session deleted");
			} catch (err: unknown) {
				notify("error", err instanceof Error ? err.message : String(err));
			}
		},
		[servers],
	);

	const dayGroups = useMemo(() => groupPast(pastView?.sessions ?? []), [pastView]);

	const recent = useMemo(
		() =>
			recentCwds(
				live.filter(e => e.serverId === effectiveLaunchId),
				recentPast?.serverId === effectiveLaunchId ? recentPast.list : [],
				10,
			),
		[live, recentPast, effectiveLaunchId],
	);

	const toggleProject = useCallback((key: string) => {
		setCollapsedProjects(prev => {
			const next = new Set(prev);
			if (next.has(key)) next.delete(key);
			else next.add(key);
			return next;
		});
	}, []);

	const retry = useCallback(() => {
		setLoading(true);
		abortRef.current?.abort();
		const ac = new AbortController();
		abortRef.current = ac;
		void loadLive(ac.signal);
	}, [loadLive]);

	const containerClass = variant === "page" ? "ses-page" : "ses-sidebar";
	const singleDown = !multi && states[0]?.status === "down" ? states[0] : null;

	const resumeToggle = (
		<button
			type="button"
			className={`ses-new-btn ses-resume-btn${pastOpen ? " ses-new-btn--active" : ""}`}
			onClick={() => {
				if (pastOpen) {
					closePast();
					return;
				}
				setShowNew(false);
				setShowServers(false);
				loadPastPage(effectivePastId, "");
			}}
			aria-label={pastOpen ? "Close past sessions" : "Resume session"}
			title={pastOpen ? "Close past sessions" : "Resume session"}
		>
			{pastOpen ? (
				<X size={20} strokeWidth={2.5} aria-hidden="true" />
			) : (
				<History size={20} strokeWidth={2.5} aria-hidden="true" />
			)}
		</button>
	);

	const serversToggle = (
		<button
			type="button"
			className={`ses-new-btn${showServers ? " ses-new-btn--active" : ""}`}
			onClick={() => {
				if (!showServers) {
					setShowNew(false);
					if (pastOpen) closePast();
				}
				setShowServers(!showServers);
			}}
			aria-label={showServers ? "Close servers" : "Manage servers"}
			title={showServers ? "Close servers" : "Manage servers"}
		>
			<Server size={20} strokeWidth={2.5} aria-hidden="true" />
		</button>
	);

	const renderLiveRows = (entries: readonly KeyedLiveEntry[]) => (
		<div className="ses-live-grid">
			{entries.map(entry => (
				<LiveSessionRow
					key={entry.key}
					entry={entry}
					current={entry.key === currentInstanceId}
					unread={(entry.sessionId && unread.get(entry.sessionId)) || 0}
					onAttach={() => handleAttachLive(entry.key)}
					onShutdown={() => handleShutdown(entry.serverId, entry.instanceId)}
				/>
			))}
		</div>
	);

	return (
		<div className={containerClass}>
			{variant === "sidebar" && (
				<nav className="ses-rail rail" aria-label="Live sessions">
					{live.map(entry => {
						const name = liveSessionName(entry);
						const current = entry.key === currentInstanceId;
						const unreadCount = (entry.sessionId && unread.get(entry.sessionId)) || 0;
						return (
							<RailTile
								key={entry.key}
								name={name}
								current={current}
								dot={current ? "on" : "off"}
								badge={unreadCount > 0}
								onClick={() => handleAttachLive(entry.key)}
							/>
						);
					})}
				</nav>
			)}
			{(variant === "page" || collapseToggle) && (
				<div className={variant === "page" ? "ses-page-header" : "ses-page-header ses-sidebar-head"}>
					<div className="ses-header-actions">
						{props.onSettings && (
							<button
								type="button"
								className="ses-new-btn ses-settings-btn"
								onClick={props.onSettings}
								aria-label="Settings"
								title="Settings"
							>
								<Settings size={20} strokeWidth={2.5} aria-hidden="true" />
							</button>
						)}
						{serversToggle}
						{resumeToggle}
						<button
							type="button"
							className={`ses-new-btn${showNew ? " ses-new-btn--active" : ""}`}
							onClick={() => {
								if (!showNew) {
									ensureRecent(effectiveLaunchId);
									setShowServers(false);
									if (pastOpen) closePast();
								}
								setShowNew(!showNew);
							}}
							aria-label={showNew ? "Close new session" : "New session"}
						>
							<svg
								width="20"
								height="20"
								viewBox="0 0 24 24"
								fill="none"
								stroke="currentColor"
								strokeWidth="2.5"
								strokeLinecap="round"
								strokeLinejoin="round"
								aria-hidden="true"
							>
								{showNew ? (
									<>
										<line x1="18" y1="6" x2="6" y2="18" />
										<line x1="6" y1="6" x2="18" y2="18" />
									</>
								) : (
									<>
										<line x1="12" y1="5" x2="12" y2="19" />
										<line x1="5" y1="12" x2="19" y2="12" />
									</>
								)}
							</svg>
						</button>
						{collapseToggle}
					</div>
				</div>
			)}

			{showServers && <ServersManager servers={servers} list={serverList} status={statusById} />}

			{showNew && (
				<>
					{multi && (
						<ServerPicker
							label="Launch on"
							list={serverList}
							value={effectiveLaunchId}
							onChange={id => {
								setLaunchServerId(id);
								ensureRecent(id);
							}}
						/>
					)}
					<NewSession
						key={effectiveLaunchId}
						api={servers.apiFor(effectiveLaunchId)}
						recentCwds={recent}
						onAttach={instanceId => onAttach(sessionKey({ serverId: effectiveLaunchId, instanceId }))}
					/>
				</>
			)}

			{!pastOpen && loading && (
				<p className="ses-loading">
					<span className="ses-spin" aria-hidden="true" />
					Loading sessions…
				</p>
			)}

			{!pastOpen && !loading && singleDown && (
				<div className="ses-unreachable">
					<p className="ses-unreachable-title">Server unreachable</p>
					<p className="ses-unreachable-reason">{singleDown.error}</p>
					<button type="button" className="ses-retry-btn" onClick={retry}>
						Retry
					</button>
				</div>
			)}

			{!pastOpen &&
				!loading &&
				!singleDown &&
				(multi ? (
					<div className="ses-server-columns">
						{states.map(st => {
							const entries = live.filter(e => e.serverId === st.server.id);
							return (
								<section key={st.server.id} className="ses-server-section" aria-label={st.server.name}>
									<div className="ses-section-label ses-section-label--live ses-server-head">
										<span className={`ses-server-dot ses-server-dot--${st.status}`} aria-hidden="true" />
										{st.server.name}
										{st.status === "down" ? " · down" : entries.length > 0 ? ` · ${entries.length}` : ""}
									</div>
									{st.status === "down" ? (
										<div className="ses-unreachable">
											<p className="ses-unreachable-reason">{st.error}</p>
											<button type="button" className="ses-retry-btn" onClick={retry}>
												Retry
											</button>
										</div>
									) : (
										<>
											{entries.length === 0 && <p className="ses-empty">No live sessions</p>}
											{renderLiveRows(entries)}
										</>
									)}
								</section>
							);
						})}
					</div>
				) : (
					<>
						<div className="ses-section-label ses-section-label--live">
							<span className="ses-busy-dot" />
							Live{live.length > 0 ? ` · ${live.length}` : ""}
						</div>
						{live.length === 0 && <p className="ses-empty">No live sessions</p>}
						{renderLiveRows(live)}
					</>
				))}

			{pastView && (
				<div className="ses-past-view">
					{multi && (
						<ServerPicker
							label="Resume from"
							list={serverList}
							value={effectivePastId}
							onChange={id => {
								setPastServerId(id);
								loadPastPage(id, query.trim());
							}}
						/>
					)}
					<ConfigChooser
						label="Resume with config"
						overlays={pastOverlays}
						value={effectiveResumeConfig}
						onChange={setResumeConfig}
						disabled={resumingId !== null}
					/>
					<div className="ses-past-searchbar">
						<input
							type="search"
							className="ses-cwd-input ses-past-search"
							placeholder="Search past sessions"
							aria-label="Search past sessions"
							value={query}
							onChange={e => setQuery(e.currentTarget.value)}
						/>
					</div>
					{pastView.error && (
						<div className="ses-unreachable">
							<p className="ses-unreachable-reason">{pastView.error}</p>
							<button
								type="button"
								className="ses-retry-btn"
								onClick={() =>
									pastView.sessions.length > 0 && pastView.next !== null
										? loadPastPage(pastView.serverId, pastView.q, pastView.next)
										: loadPastPage(pastView.serverId, pastView.q)
								}
							>
								Retry
							</button>
						</div>
					)}
					{!pastView.loading && !pastView.error && dayGroups.length === 0 && (
						<p className="ses-empty">{pastView.q ? "No matching sessions" : "No past sessions"}</p>
					)}
					{dayGroups.map(dg => (
						<div key={dg.dayLabel} className="ses-day">
							<div className="cc-lbl ses-day-label">{dg.dayLabel}</div>
							<div className="ses-day-cards">
								{dg.projects.map(pg => {
									const projectKey = `${dg.dayLabel}:${pg.cwd ?? ""}`;
									const collapsed = collapsedProjects.has(projectKey);
									return (
										<div key={projectKey} className="cc-tile ses-project-group">
											<button
												type="button"
												className="cc-h ses-project-toggle"
												onClick={() => toggleProject(projectKey)}
												aria-expanded={!collapsed}
											>
												<span className="ses-project-name">{pg.label}</span>
												<span className="ses-project-count">{pg.sessions.length}</span>
												<ChevronRight
													size={15}
													className={`cc-go ses-project-chevron${collapsed ? "" : " ses-project-chevron--open"}`}
												/>
											</button>
											{!collapsed &&
												pg.sessions.map(entry => (
													<PastSessionRow
														key={entry.id}
														entry={entry}
														pending={resumingId === entry.id}
														onResume={id => handleResume(effectivePastId, id)}
														onDelete={id => handleDeletePast(effectivePastId, id)}
													/>
												))}
										</div>
									);
								})}
							</div>
						</div>
					))}
					{pastView.loading && dayGroups.length === 0 && (
						<p className="ses-loading">
							<span className="ses-spin" aria-hidden="true" />
							Loading past sessions…
						</p>
					)}
					{!pastView.loading && !pastView.error && pastView.next === null && dayGroups.length > 0 && (
						<p className="ses-empty ses-past-end">No more sessions</p>
					)}
					{/* The spinner doubles as the sentinel: it stays while older weeks exist, so a fast fetch never flashes blank. */}
					{!pastView.error && pastView.next !== null && dayGroups.length > 0 && (
						<div ref={setSentinel} className="ses-past-more" role="status" aria-label="Loading more sessions">
							<span className="ses-spin ses-spin--lg" aria-hidden="true" />
						</div>
					)}
				</div>
			)}
		</div>
	);
}
