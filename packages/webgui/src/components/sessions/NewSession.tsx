import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import type { SessionListApi } from "../../lib/sessions-api";
import type { DirCompletion } from "../../server/dirs";
import { notify } from "../../lib/notify";
import { shortCwd } from "../../lib/session-groups";
import { Check } from "lucide-react";

/** Overlay names on the server behind `api`; empty while loading, on error, or when `api` is null. */
export function useOverlays(api: SessionListApi | null): readonly string[] {
	const [overlays, setOverlays] = useState<readonly string[]>([]);
	useEffect(() => {
		setOverlays([]);
		if (!api) return;
		const ac = new AbortController();
		api.listOverlays(ac.signal).then(
			list => {
				if (!ac.signal.aborted) setOverlays(list);
			},
			() => {},
		);
		return () => ac.abort();
	}, [api]);
	return overlays;
}

/** `null` is the default config. Renders nothing when the server has no overlays. */
export function ConfigChooser(props: {
	overlays: readonly string[];
	value: string | null;
	onChange(value: string | null): void;
	disabled?: boolean;
	label?: string;
}): ReactNode {
	const { overlays, value, onChange, disabled } = props;
	if (overlays.length === 0) return null;
	const options: (string | null)[] = [null, ...overlays];
	return (
		<>
			<div className="cc-lbl">{props.label ?? "Config"}</div>
			<div className="cc-seg ses-mode-seg ses-config-seg" role="group" aria-label="Config overlay">
				{options.map(o => (
					<button
						key={o ?? ""}
						type="button"
						className={o === value ? "cc-on" : ""}
						aria-pressed={o === value}
						onClick={() => onChange(o)}
						disabled={disabled}
					>
						{o ?? "default"}
					</button>
				))}
			</div>
		</>
	);
}

export function NewSession(props: {
	api: SessionListApi;
	recentCwds: readonly string[];
	onAttach(instanceId: string): void;
}): ReactNode {
	const { api, recentCwds, onAttach } = props;
	const [cwd, setCwd] = useState("");
	const [pending, setPending] = useState(false);
	const [omem, setOmem] = useState(false);
	const overlays = useOverlays(api);
	const [config, setConfig] = useState<string | null>(null);
	// A choice the current server lacks falls back to default.
	const effectiveConfig = config !== null && overlays.includes(config) ? config : null;
	const [error, setError] = useState<string | null>(null);
	const abortRef = useRef<AbortController | null>(null);
	// null = list closed. Typing opens it, because phone keyboards have no Tab.
	const [dirs, setDirs] = useState<DirCompletion[] | null>(null);
	const [dirIndex, setDirIndex] = useState(0);
	const dirAbortRef = useRef<AbortController | null>(null);
	const dirTimerRef = useRef<Timer | number | undefined>(undefined);
	const dirListRef = useRef<HTMLUListElement>(null);

	useEffect(() => {
		(dirListRef.current?.children[dirIndex] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
	}, [dirIndex, dirs]);

	useEffect(() => {
		if (cwd === "" && recentCwds.length > 0) {
			setCwd(recentCwds[0]);
		}
	}, [recentCwds]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		return () => {
			abortRef.current?.abort();
			dirAbortRef.current?.abort();
			clearTimeout(dirTimerRef.current);
		};
	}, []);

	const closeDirs = useCallback(() => {
		dirAbortRef.current?.abort();
		clearTimeout(dirTimerRef.current);
		setDirs(null);
	}, []);

	const completeDirs = useCallback(
		async (prefix: string) => {
			dirAbortRef.current?.abort();
			const ac = new AbortController();
			dirAbortRef.current = ac;
			try {
				const found = await api.listDirs(prefix, ac.signal);
				if (ac.signal.aborted) return;
				setDirs(found.length > 0 ? found : null);
				setDirIndex(0);
			} catch {
				if (!ac.signal.aborted) setDirs(null);
			}
		},
		[api],
	);

	// Accepting a directory reopens the list inside it, so Tab walks down the tree.
	const acceptDir = useCallback(
		(dir: DirCompletion) => {
			setCwd(dir.path);
			void completeDirs(dir.path);
		},
		[completeDirs],
	);

	const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>): void => {
		if (e.key === "Tab" && !e.shiftKey) {
			e.preventDefault();
			if (dirs) acceptDir(dirs[dirIndex]!);
			else void completeDirs(cwd);
			return;
		}
		if (!dirs) return;
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const step = e.key === "ArrowDown" ? 1 : -1;
			setDirIndex(i => (i + step + dirs.length) % dirs.length);
		} else if (e.key === "Enter") {
			e.preventDefault();
			acceptDir(dirs[dirIndex]!);
		} else if (e.key === "Escape") {
			e.preventDefault();
			e.stopPropagation();
			closeDirs();
		}
	};

	const handleStart = useCallback(async () => {
		const trimmed = cwd.trim();
		if (!trimmed || pending) return;
		const ac = new AbortController();
		abortRef.current?.abort();
		abortRef.current = ac;
		setPending(true);
		setError(null);

		try {
			const result = await api.launch(trimmed, {
				omem,
				...(effectiveConfig ? { config: effectiveConfig } : {}),
				signal: ac.signal,
			});
			if (ac.signal.aborted) return;

			setPending(false);
			onAttach(result.instanceId);
		} catch (err: unknown) {
			if (ac.signal.aborted) return;
			setPending(false);
			const message = err instanceof Error ? err.message : String(err);
			setError(message);
			notify("error", message);
		}
	}, [api, cwd, omem, effectiveConfig, pending, onAttach]);

	const current = cwd.trim();
	const needleLength = cwd.length - cwd.lastIndexOf("/") - 1;

	return (
		<div className="ses-new-form">
			<div>
				<input
					type="text"
					className="ses-cwd-input"
					value={cwd}
					placeholder="Working directory"
					autoCapitalize="off"
					autoCorrect="off"
					spellCheck={false}
					role="combobox"
					aria-expanded={dirs !== null}
					aria-controls="ses-dir-popup"
					onKeyDown={handleKeyDown}
					onBlur={closeDirs}
					onChange={e => {
						const target = e.target;
						if (target && typeof target === "object" && "value" in target) {
							const value = target.value as string;
							setCwd(value);
							clearTimeout(dirTimerRef.current);
							dirTimerRef.current = setTimeout(() => void completeDirs(value), 100);
						}
					}}
					disabled={pending}
				/>
				{dirs !== null && (
					<ul
						ref={dirListRef}
						id="ses-dir-popup"
						className="ses-recent-cwds ses-dir-popup"
						role="listbox"
						aria-label="Folders"
					>
						{dirs.map((d, i) => (
							<li
								key={d.path}
								role="option"
								aria-selected={i === dirIndex}
								className={`ses-recent-cwd ses-dir-option${i === dirIndex ? " ses-recent-cwd--selected" : ""}`}
								// mousedown, not click: click fires after the input's blur closes the list.
								onMouseDown={e => {
									e.preventDefault();
									acceptDir(d);
								}}
							>
								<strong>{d.name.slice(0, needleLength)}</strong>
								{d.name.slice(needleLength)}/
							</li>
						))}
					</ul>
				)}
			</div>
			{dirs === null && recentCwds.length > 0 && (
				<>
					<div className="cc-lbl">Recent</div>
					<div className="ses-recent-cwds" role="listbox" aria-label="Recent folders">
						{recentCwds.map(c => (
							<button
								key={c}
								type="button"
								role="option"
								aria-selected={c === current}
								className={`ses-recent-cwd${c === current ? " ses-recent-cwd--selected" : ""}`}
								onClick={() => setCwd(c)}
								disabled={pending}
								title={c}
							>
								<span className="ses-recent-cwd-name">{shortCwd(c)}</span>
								{c === current && <Check size={16} className="ses-recent-cwd-check" aria-hidden="true" />}
							</button>
						))}
					</div>
				</>
			)}
			<div className="cc-lbl">Mode</div>
			<div
				className="cc-seg ses-mode-seg"
				role="group"
				aria-label="Session mode"
				title="omem: one global chat; each message is a fresh request built from a summary view"
			>
				<button
					type="button"
					className={omem ? "" : "cc-on"}
					aria-pressed={!omem}
					onClick={() => setOmem(false)}
					disabled={pending}
				>
					Normal
				</button>
				<button
					type="button"
					className={omem ? "cc-on" : ""}
					aria-pressed={omem}
					onClick={() => setOmem(true)}
					disabled={pending}
				>
					omem
				</button>
			</div>
			<ConfigChooser overlays={overlays} value={effectiveConfig} onChange={setConfig} disabled={pending} />
			<button type="button" className="ses-start-btn" onClick={handleStart} disabled={pending || !cwd.trim()}>
				{pending ? "Starting..." : "Start"}
			</button>
			{error != null && <p className="ses-new-error">{error}</p>}
			{pending && <p className="ses-new-pending">Waiting for session to appear...</p>}
		</div>
	);
}
