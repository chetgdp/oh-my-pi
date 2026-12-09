/**
 * Per-daemon session keys. Each webgui daemon has its own password and issues
 * bearer tokens; cookies are unusable because remote daemons are cross-site
 * (Safari blocks third-party cookies). Keys live in localStorage under
 * `webgui.auth`, keyed by server origin (the page origin for `local`).
 */

import type { StorageLike } from "./servers";
import type { FetchLike } from "./sessions-api";

export const AUTH_STORAGE_KEY = "webgui.auth";
export const WS_PROTOCOL = "omp-webgui";
export const WS_AUTH_PROTOCOL_PREFIX = "omp-auth.";

export interface SessionKey {
	token: string;
	/** ms epoch */
	expiresAt: number;
}

export interface AuthStore {
	/** Storage key for a server base URL; `""` maps to the page origin. */
	keyFor(baseUrl: string): string;
	token(baseUrl: string): string | null;
	set(baseUrl: string, key: SessionKey): void;
	clear(baseUrl: string): void;
	/** Mark a server as needing a password; the login prompt shows it. */
	requireAuth(baseUrl: string): void;
	/** Drop a pending prompt without logging in. */
	dismiss(baseUrl: string): void;
	/** Base URLs awaiting login, oldest first. */
	pending(): readonly string[];
	/** Bumps on every key or pending change; a reload key for pollers. */
	version(): number;
	subscribe(listener: () => void): () => void;
	/** fetch that adds the server's bearer; a 401 clears the key and requests login. Takes full URLs. */
	fetcherFor(baseUrl: string): FetchLike;
	/** WebSocket subprotocols carrying the server's key. */
	wsProtocols(baseUrl: string): string[];
	login(baseUrl: string, password: string): Promise<void>;
	logout(baseUrl: string): Promise<void>;
	/**
	 * A socket failed before opening; browsers hide the HTTP status, so ask an
	 * authed endpoint whether the key is the reason.
	 */
	checkAfterSocketFailure(baseUrl: string): void;
}

export interface AuthStoreOptions {
	storage: StorageLike | null;
	origin: string;
	fetchImpl?: FetchLike;
	now?: () => number;
}

function isSessionKey(v: unknown): v is SessionKey {
	if (!v || typeof v !== "object") return false;
	const o = v as Record<string, unknown>;
	return typeof o.token === "string" && o.token.length > 0 && typeof o.expiresAt === "number";
}

function loadKeys(storage: StorageLike | null): Map<string, SessionKey> {
	const out = new Map<string, SessionKey>();
	if (!storage) return out;
	try {
		const raw = storage.getItem(AUTH_STORAGE_KEY);
		if (!raw) return out;
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object") return out;
		for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
			if (isSessionKey(v)) out.set(k, { token: v.token, expiresAt: v.expiresAt });
		}
	} catch {
		// Corrupt or unavailable storage: start logged out.
	}
	return out;
}

async function errorText(res: Response): Promise<string> {
	try {
		const body = (await res.json()) as { error?: unknown };
		if (typeof body.error === "string") return body.error;
	} catch {
		// Non-JSON error body.
	}
	return `HTTP ${res.status}`;
}

export function createAuthStore(opts: AuthStoreOptions): AuthStore {
	const { storage, origin } = opts;
	const fetchImpl: FetchLike = opts.fetchImpl ?? ((input, init) => fetch(input, init));
	const now = opts.now ?? Date.now;
	const keys = loadKeys(storage);
	let pendingList: string[] = [];
	let ver = 0;
	const listeners = new Set<() => void>();
	const probing = new Set<string>();

	function changed(): void {
		ver++;
		for (const l of listeners) l();
	}

	function persist(): void {
		if (!storage) return;
		try {
			storage.setItem(AUTH_STORAGE_KEY, JSON.stringify(Object.fromEntries(keys)));
		} catch {
			// Quota or private mode: keys stay in memory for this page.
		}
	}

	const keyFor = (baseUrl: string): string => baseUrl || origin;

	const store: AuthStore = {
		keyFor,
		token(baseUrl) {
			const k = keys.get(keyFor(baseUrl));
			if (!k) return null;
			if (k.expiresAt <= now()) {
				keys.delete(keyFor(baseUrl));
				persist();
				return null;
			}
			return k.token;
		},
		set(baseUrl, key) {
			keys.set(keyFor(baseUrl), { token: key.token, expiresAt: key.expiresAt });
			persist();
			pendingList = pendingList.filter(b => keyFor(b) !== keyFor(baseUrl));
			changed();
		},
		clear(baseUrl) {
			if (!keys.delete(keyFor(baseUrl))) return;
			persist();
			changed();
		},
		requireAuth(baseUrl) {
			if (pendingList.some(b => keyFor(b) === keyFor(baseUrl))) return;
			pendingList = [...pendingList, baseUrl];
			changed();
		},
		dismiss(baseUrl) {
			const next = pendingList.filter(b => keyFor(b) !== keyFor(baseUrl));
			if (next.length === pendingList.length) return;
			pendingList = next;
			changed();
		},
		pending: () => pendingList,
		version: () => ver,
		subscribe(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		fetcherFor: baseUrl => async (input, init) => {
			const token = store.token(baseUrl);
			let reqInit = init;
			if (token) {
				const headers = new Headers(init?.headers);
				headers.set("Authorization", `Bearer ${token}`);
				reqInit = { ...init, headers };
			}
			const res = await fetchImpl(input, reqInit);
			if (res.status === 401) {
				// Only drop the key that was actually rejected; a concurrent login may have replaced it.
				if (token && store.token(baseUrl) === token) store.clear(baseUrl);
				store.requireAuth(baseUrl);
			}
			return res;
		},
		wsProtocols(baseUrl) {
			const token = store.token(baseUrl);
			return token ? [WS_PROTOCOL, `${WS_AUTH_PROTOCOL_PREFIX}${token}`] : [WS_PROTOCOL];
		},
		async login(baseUrl, password) {
			const res = await fetchImpl(`${baseUrl}/api/login`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ password }),
			});
			if (res.status === 429) {
				const retry = res.headers.get("Retry-After");
				throw new Error(retry ? `Too many attempts; retry in ${retry}s` : "Too many attempts");
			}
			if (!res.ok) throw new Error(res.status === 401 ? "Wrong password" : await errorText(res));
			const body: unknown = await res.json();
			if (!isSessionKey(body)) throw new Error("Malformed login response");
			store.set(baseUrl, body);
		},
		async logout(baseUrl) {
			const token = store.token(baseUrl);
			store.clear(baseUrl);
			if (!token) return;
			// Revocation is best effort; the local key is already gone.
			await fetchImpl(`${baseUrl}/api/logout`, {
				method: "POST",
				headers: { Authorization: `Bearer ${token}` },
			}).catch(() => {});
		},
		checkAfterSocketFailure(baseUrl) {
			if (!store.token(baseUrl)) {
				store.requireAuth(baseUrl);
				return;
			}
			const k = keyFor(baseUrl);
			if (probing.has(k)) return;
			probing.add(k);
			store
				.fetcherFor(baseUrl)(`${baseUrl}/api/live`, { signal: AbortSignal.timeout(10_000) })
				.catch(() => {})
				.finally(() => probing.delete(k));
		},
	};
	return store;
}
