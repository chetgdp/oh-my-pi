import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import type { ReactNode, Ref } from "react";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core/thinking";
import type {
	RpcBrowserModel,
	RpcModelBrowserResult,
	RpcModelPerf,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { RotateCw, Lock, Check } from "lucide-react";
import { browserDocument } from "../../lib/dom";
import type { ModelPickerProps, PickerSelection, RoleStorage } from "./contract";
import type { ConfiguredThinkingLevel } from "../../lib/session-actions";
import "./picker.css";
import { finePointer } from "../composer/FileAutocomplete";

const LEVELS: readonly ConfiguredThinkingLevel[] = [
	"auto",
	ThinkingLevel.Off,
	ThinkingLevel.Minimal,
	ThinkingLevel.Low,
	ThinkingLevel.Medium,
	ThinkingLevel.High,
	ThinkingLevel.XHigh,
	ThinkingLevel.Max,
];

export interface FilterOptions {
	kind?: string;
	eligible?: string[];
	query?: string;
}

/**
 * Filter browser models according to kind tab, eligible list, and search query.
 */
export function filterBrowserModels(browser: RpcModelBrowserResult | null, options: FilterOptions): RpcBrowserModel[] {
	if (!browser?.models) return [];

	let list = browser.models;

	// Eligible filter applies before search
	if (options.eligible && options.eligible.length > 0) {
		const eligibleSet = new Set(options.eligible);
		list = list.filter(m => eligibleSet.has(m.selector) || eligibleSet.has(`${m.provider}/${m.id}`));
	}

	// Kind tab filter
	if (options.kind && options.kind !== "all") {
		list = list.filter(m => m.kind === options.kind);
	}

	// Query search filter
	const q = options.query?.trim().toLowerCase();
	if (q) {
		list = list.filter(
			m =>
				m.name.toLowerCase().includes(q) ||
				m.id.toLowerCase().includes(q) ||
				m.provider.toLowerCase().includes(q) ||
				(m.tag && m.tag.toLowerCase().includes(q)),
		);
	}

	return list;
}

export interface GroupedModels {
	recent: RpcBrowserModel[];
	groups: Array<{
		provider: string;
		models: RpcBrowserModel[];
	}>;
}

/**
 * Group filtered models: "Recent" group first (mruOrder order), then provider groups
 * in the order providers appear in browser.providers.
 */
export function groupPickerModels(models: RpcBrowserModel[], browser: RpcModelBrowserResult | null): GroupedModels {
	if (!browser) {
		return { recent: [], groups: [] };
	}

	const modelBySelector = new Map<string, RpcBrowserModel>();
	const modelByAltKey = new Map<string, RpcBrowserModel>();
	for (const m of models) {
		modelBySelector.set(m.selector, m);
		modelByAltKey.set(`${m.provider}/${m.id}`, m);
	}

	// 1. Recent group: models in mruOrder that passed filters
	const recent: RpcBrowserModel[] = [];
	const recentKeys = new Set<string>();
	if (browser.mruOrder) {
		for (const sel of browser.mruOrder) {
			const m = modelBySelector.get(sel) ?? modelByAltKey.get(sel);
			if (m && !recentKeys.has(m.selector)) {
				recent.push(m);
				recentKeys.add(m.selector);
			}
		}
	}

	// 2. Provider groups in order of browser.providers
	const remainingModelsByProvider = new Map<string, RpcBrowserModel[]>();
	for (const m of models) {
		let list = remainingModelsByProvider.get(m.provider);
		if (!list) {
			list = [];
			remainingModelsByProvider.set(m.provider, list);
		}
		list.push(m);
	}

	const groups: Array<{ provider: string; models: RpcBrowserModel[] }> = [];
	const seenProviders = new Set<string>();

	if (browser.providers) {
		for (const p of browser.providers) {
			const providerModels = remainingModelsByProvider.get(p.id);
			if (providerModels && providerModels.length > 0) {
				groups.push({ provider: p.id, models: providerModels });
				seenProviders.add(p.id);
			}
		}
	}

	// Any providers with models not explicitly listed in browser.providers
	for (const [providerId, providerModels] of remainingModelsByProvider.entries()) {
		if (!seenProviders.has(providerId) && providerModels.length > 0) {
			groups.push({ provider: providerId, models: providerModels });
		}
	}

	return { recent, groups };
}

/**
 * Move highlight index delta with wrapping at both ends.
 */
export function moveHighlight(index: number, delta: number, count: number): number {
	if (count <= 0) return -1;
	if (index < 0) {
		return delta >= 0 ? 0 : count - 1;
	}
	return (index + delta + count) % count;
}

/**
 * Format performance metrics: TPS to 0 decimals, TTFT as ms or s.
 */
export function formatPerf(perf?: RpcModelPerf): { tps: string; ttft: string } | null {
	if (!perf) return null;

	const tps = `${Math.round(perf.tps)} tps`;
	let ttft = "";
	if (perf.ttftMs !== null && perf.ttftMs !== undefined) {
		if (perf.ttftMs >= 1000) {
			const s = (perf.ttftMs / 1000).toFixed(1).replace(/\.0$/, "");
			ttft = `${s}s`;
		} else {
			ttft = `${Math.round(perf.ttftMs)}ms`;
		}
	}

	return { tps, ttft };
}

/** Picker body rendered inside the control center; each push mounts it fresh, so state starts from props. */
export function ModelPicker({
	browser,
	eligible,
	current,
	mode,
	refreshing,
	onPick,
	onClear,
	onRefresh,
	onClose,
	onLogin,
}: ModelPickerProps): ReactNode {
	const [selectedKind, setSelectedKind] = useState("all");
	const [search, setSearch] = useState("");
	// No local selection: tapping a row applies immediately, so the check mark tracks the current model.
	const [highlightedIndex, setHighlightedIndex] = useState<number>(-1);
	const [thinkingLevel, setThinkingLevel] = useState<ConfiguredThinkingLevel>(current?.thinkingLevel ?? "auto");
	const [persist, setPersist] = useState(false);
	const [storage, setStorage] = useState<RoleStorage>(mode.kind === "role" ? mode.storage : "project");

	const searchInputRef = useRef<HTMLInputElement>(null);
	const highlightedRowRef = useRef<HTMLButtonElement>(null);

	// Filtered models
	const filteredModels = useMemo(
		() => filterBrowserModels(browser, { kind: selectedKind, eligible, query: search }),
		[browser, selectedKind, eligible, search],
	);

	// Grouped models
	const { recent, groups } = useMemo(() => groupPickerModels(filteredModels, browser), [filteredModels, browser]);

	// Flat list of selectable models for keyboard navigation and selection
	// Notice: recent models are visually grouped first, followed by provider groups.
	// We build a flat array that maps 1:1 to rendered rows.
	interface RenderedRow {
		key: string;
		model: RpcBrowserModel;
		isRecent: boolean;
	}

	const renderedRows: RenderedRow[] = useMemo(() => {
		const list: RenderedRow[] = [];
		for (const m of recent) {
			list.push({ key: `recent-${m.selector}`, model: m, isRecent: true });
		}
		for (const g of groups) {
			for (const m of g.models) {
				list.push({ key: `${g.provider}-${m.selector}`, model: m, isRecent: false });
			}
		}
		return list;
	}, [recent, groups]);

	const chosen = useMemo(() => {
		if (!current || !browser?.models) return null;
		return browser.models.find(m => m.provider === current.provider && m.id === current.id) ?? null;
	}, [current, browser?.models]);

	// Keep highlighted row scrolled into view
	useEffect(() => {
		if (highlightedRowRef.current) {
			highlightedRowRef.current.scrollIntoView({ block: "nearest" });
		}
	}, [highlightedIndex]);

	// Provider lookup map for discoverable flag
	const providerMap = useMemo(() => {
		const map = new Map<string, { discoverable: boolean }>();
		if (browser?.providers) {
			for (const p of browser.providers) {
				map.set(p.id, p);
			}
		}
		return map;
	}, [browser?.providers]);

	const handleConfirm = useCallback(
		(modelToPick: RpcBrowserModel | null) => {
			const target = modelToPick ?? chosen;
			if (!target || target.locked) return;

			const selection: PickerSelection = {
				provider: target.provider,
				id: target.id,
				thinkingLevel,
				persist: mode.kind === "agent" ? true : persist,
				storage: mode.kind === "role" && mode.storage === "project" && persist ? storage : undefined,
			};

			onPick(selection);
			onClose();
		},
		[chosen, thinkingLevel, mode, persist, storage, onPick, onClose],
	);

	// Arrow keys, Enter and type-to-search. Esc belongs to the control center, which pops its view stack.
	useEffect(() => {
		function handleKeyDown(e: KeyboardEvent): void {
			if (e.key === "ArrowDown") {
				e.preventDefault();
				setHighlightedIndex(idx => moveHighlight(idx, 1, renderedRows.length));
				return;
			}
			if (e.key === "ArrowUp") {
				e.preventDefault();
				setHighlightedIndex(idx => moveHighlight(idx, -1, renderedRows.length));
				return;
			}

			// Enter confirms highlighted or chosen row
			if (e.key === "Enter") {
				e.preventDefault();
				if (highlightedIndex >= 0 && highlightedIndex < renderedRows.length) {
					const target = renderedRows[highlightedIndex].model;
					if (!target.locked) {
						handleConfirm(target);
					} else if (onLogin) {
						onLogin(target.provider);
					}
				} else if (chosen && !chosen.locked) {
					handleConfirm(chosen);
				}
				return;
			}

			// Type-to-search: printable character when focus is not in search input
			if (
				e.key.length === 1 &&
				!e.ctrlKey &&
				!e.metaKey &&
				!e.altKey &&
				browserDocument.activeElement !== searchInputRef.current
			) {
				if (searchInputRef.current) {
					searchInputRef.current.focus();
					setSearch(prev => prev + e.key);
					e.preventDefault();
				}
			}
		}

		const win = globalThis as unknown as {
			addEventListener(t: string, fn: (e: KeyboardEvent) => void): void;
			removeEventListener(t: string, fn: (e: KeyboardEvent) => void): void;
		};
		win.addEventListener("keydown", handleKeyDown);
		return () => win.removeEventListener("keydown", handleKeyDown);
	}, [renderedRows, highlightedIndex, chosen, handleConfirm]);

	const isGlobalRefreshing = refreshing !== null;
	const kinds = browser?.kinds ?? [];
	const showKindTabs = kinds.length > 1;

	let clearLabel: string | null = null;
	if (mode.kind === "role") {
		clearLabel = "Reset to auto";
	} else if (mode.kind === "agent" && mode.agent.override) {
		clearLabel = "Clear override";
	}

	const activateRow = (m: RpcBrowserModel): void => {
		if (m.locked) onLogin?.(m.provider);
		else handleConfirm(m);
	};

	const renderRow = (row: RenderedRow, index: number): ReactNode => {
		const isHighlighted = index === highlightedIndex;
		const isSelected = chosen !== null && chosen.provider === row.model.provider && chosen.id === row.model.id;
		return (
			<PickerRow
				key={row.key}
				model={row.model}
				selected={isSelected}
				highlighted={isHighlighted}
				disabled={!onLogin && row.model.locked}
				rowRef={isHighlighted ? highlightedRowRef : undefined}
				onActivate={activateRow}
			/>
		);
	};

	const recentRows = renderedRows.filter(r => r.isRecent);
	let rowIndex = recentRows.length;
	const showStorage = mode.kind === "role" && mode.storage === "project" && persist;

	return (
		<div className="mps-view">
			<div className="mps-settings">
				<div className="cc-lbl">Thinking</div>
				<div className="cc-seg mps-seg mps-seg--grid" role="group" aria-label="Thinking level">
					{LEVELS.map(level => (
						<button
							key={level}
							type="button"
							className={thinkingLevel === level ? "cc-on" : undefined}
							aria-pressed={thinkingLevel === level}
							onClick={() => setThinkingLevel(level)}
						>
							{level}
						</button>
					))}
				</div>

				{(mode.kind === "active" || mode.kind === "role") && (
					<div className="mps-scope-container">
						<div className="cc-lbl">Scope</div>
						<div className="cc-seg mps-seg" role="group" aria-label="Scope">
							<button
								type="button"
								className={!persist ? "cc-on" : undefined}
								aria-pressed={!persist}
								onClick={() => setPersist(false)}
							>
								This session
							</button>
							<button
								type="button"
								className={persist ? "cc-on" : undefined}
								aria-pressed={persist}
								onClick={() => setPersist(true)}
							>
								Persist
							</button>
						</div>
						{showStorage && (
							<div className="cc-seg mps-seg mps-storage-segmented" role="group" aria-label="Storage">
								<button
									type="button"
									className={storage === "project" ? "cc-on" : undefined}
									aria-pressed={storage === "project"}
									onClick={() => setStorage("project")}
								>
									Project
								</button>
								<button
									type="button"
									className={storage === "global" ? "cc-on" : undefined}
									aria-pressed={storage === "global"}
									onClick={() => setStorage("global")}
								>
									Global
								</button>
							</div>
						)}
					</div>
				)}

				<div className="mps-header">
					{/* 16px font prevents iOS auto-zoom */}
					<input
						ref={searchInputRef}
						type="text"
						className="mps-search"
						placeholder="Search models..."
						value={search}
						onChange={e => setSearch((e.target as HTMLInputElement).value)}
						// On touch the keyboard would cover the model list; search stays one tap away.
						autoFocus={finePointer()}
					/>
					<button
						type="button"
						className="mps-icon-btn"
						aria-label="Refresh models"
						disabled={isGlobalRefreshing}
						onClick={() => onRefresh()}
					>
						<RotateCw size={16} className={isGlobalRefreshing ? "mps-icon-spin" : undefined} />
					</button>
				</div>

				{showKindTabs && (
					<div className="mps-kinds">
						{["all", ...kinds].map(k => (
							<button
								key={k}
								type="button"
								className={"mps-kind-tab" + (selectedKind === k ? " mps-kind-tab--active" : "")}
								onClick={() => setSelectedKind(k)}
							>
								{k}
							</button>
						))}
					</div>
				)}
			</div>

			<div className="mps-list">
				{renderedRows.length === 0 && <div className="mps-empty">No models found</div>}

				{recentRows.length > 0 && (
					<div className="mps-group" data-group="recent">
						<div className="mps-group-header">
							<span className="cc-lbl">Recent</span>
						</div>
						{recentRows.map((row, i) => renderRow(row, i))}
					</div>
				)}

				{groups.map(g => {
					const isDiscoverable = providerMap.get(g.provider)?.discoverable === true;
					const isProvRefreshing = refreshing === g.provider || refreshing === "all";
					const groupRows = renderedRows.slice(rowIndex, rowIndex + g.models.length);
					const start = rowIndex;
					rowIndex += g.models.length;
					return (
						<div key={g.provider} className="mps-group" data-provider={g.provider}>
							<div className="mps-group-header">
								<span className="cc-lbl">{g.provider}</span>
								{isDiscoverable && (
									<button
										type="button"
										className="mps-provider-refresh-btn"
										aria-label={`Refresh ${g.provider}`}
										disabled={isProvRefreshing}
										onClick={() => onRefresh(g.provider)}
									>
										<RotateCw size={14} className={isProvRefreshing ? "mps-icon-spin" : undefined} />
									</button>
								)}
							</div>
							{groupRows.map((row, i) => renderRow(row, start + i))}
						</div>
					);
				})}

				{clearLabel && onClear && (
					<button
						type="button"
						className="mps-clear"
						onClick={() => {
							onClear();
							onClose();
						}}
					>
						{clearLabel}
					</button>
				)}
			</div>
		</div>
	);
}

interface PickerRowProps {
	model: RpcBrowserModel;
	selected: boolean;
	highlighted: boolean;
	disabled: boolean;
	rowRef?: Ref<HTMLButtonElement>;
	onActivate: (model: RpcBrowserModel) => void;
}

function PickerRow({ model, selected, highlighted, disabled, rowRef, onActivate }: PickerRowProps): ReactNode {
	const perf = formatPerf(model.perf);
	return (
		<button
			ref={rowRef}
			type="button"
			disabled={disabled}
			aria-current={selected ? "true" : undefined}
			className={
				"mps-row" +
				(selected ? " mps-row--selected" : "") +
				(highlighted ? " mps-row--highlighted" : "") +
				(model.locked ? " mps-row--dimmed" : "")
			}
			onClick={() => onActivate(model)}
		>
			<span className="mps-row-main">
				<span className="mps-row-name">{model.name}</span>
				{model.tag && <span className="mps-tag">{model.tag}</span>}
				{model.locked && (
					<span className="mps-lock-icon" aria-label="locked">
						<Lock size={12} />
					</span>
				)}
			</span>
			{perf && (
				<span className="mps-perf">
					{perf.tps}
					{perf.ttft && ` · ${perf.ttft}`}
				</span>
			)}
			{selected && (
				<span className="mps-check" aria-label="selected">
					<Check size={16} />
				</span>
			)}
		</button>
	);
}
