import { useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { X } from "lucide-react";
import type { ServerOperator } from "../../lib/servers";

/** Password sheet for the oldest server that rejected its session key; one server at a time. */
export function LoginPrompt(props: { servers: ServerOperator }): ReactNode {
	const { servers } = props;
	const { auth } = servers;
	useSyncExternalStore(auth.subscribe, auth.version);
	const serverList = useSyncExternalStore(servers.subscribe, servers.list);
	const base = auth.pending()[0];
	if (base === undefined) return null;
	const server = serverList.find(s => s.url === base);
	// A server removed from the list no longer needs a password.
	if (!server) {
		queueMicrotask(() => auth.dismiss(base));
		return null;
	}
	return <LoginSheet key={auth.keyFor(base)} servers={servers} base={base} name={server.name} />;
}

function LoginSheet(props: { servers: ServerOperator; base: string; name: string }): ReactNode {
	const { servers, base, name } = props;
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const origin = servers.auth.keyFor(base);
	const cancel = (): void => servers.auth.dismiss(base);

	async function submit(): Promise<void> {
		if (busy || !password) return;
		setBusy(true);
		setError(null);
		try {
			await servers.auth.login(base, password);
		} catch (err: unknown) {
			setError(err instanceof Error ? err.message : String(err));
			setBusy(false);
		}
	}

	return (
		<>
			<div className="plan-backdrop" onClick={cancel} />
			<div className="plan-review-sheet xdlg-sheet" role="dialog" aria-label={`Log in to ${name}`}>
				<div className="plan-review-header">
					<div className="plan-review-header-text">
						<h2 className="plan-review-title">Log in to {name}</h2>
						<span className="plan-review-path">{origin}</span>
					</div>
					<button type="button" className="plan-review-close" aria-label="Cancel" onClick={cancel}>
						<X size={18} />
					</button>
				</div>
				<form
					className="plan-review-body xdlg-body"
					onSubmit={e => {
						e.preventDefault();
						void submit();
					}}
				>
					{/* Hidden username lets password managers file the key per daemon. */}
					<input type="text" name="username" autoComplete="username" value={origin} readOnly hidden />
					<input
						className="ses-cwd-input"
						type="password"
						name="password"
						autoComplete="current-password"
						placeholder="Password"
						aria-label={`Password for ${name}`}
						value={password}
						onChange={e => setPassword(e.currentTarget.value)}
						autoFocus
					/>
					{error && <p className="ses-unreachable-reason">{error}</p>}
					<div className="plan-review-footer">
						<button type="submit" className="plan-btn plan-btn-primary" disabled={busy || !password}>
							{busy ? "Logging in..." : "Log in"}
						</button>
						<button type="button" className="plan-btn plan-btn-cancel" onClick={cancel}>
							Cancel
						</button>
					</div>
				</form>
			</div>
		</>
	);
}
