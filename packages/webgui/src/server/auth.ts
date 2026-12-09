import * as fs from "node:fs";
import * as path from "node:path";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";

export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Sliding refreshes are kept in memory and only written when this much time passed since the last write. */
const PERSIST_INTERVAL_MS = 60 * 60 * 1000;
/** Failures allowed per IP before delays start. */
const FREE_FAILURES = 3;
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 15 * 60 * 1000;
/** Bounds limiter memory when many addresses fail. */
const MAX_TRACKED_IPS = 10_000;

export const WS_PROTOCOL = "omp-webgui";
export const WS_AUTH_PREFIX = "omp-auth.";

interface StoredSession {
	expiresAt: number;
	/** When expiresAt was last written to disk. */
	persistedAt: number;
}

interface AuthData {
	passwordHash?: string;
	sessions: Record<string, StoredSession>;
}

interface FailureState {
	failures: number;
	blockedUntil: number;
}

export interface IssuedToken {
	token: string;
	expiresAt: number;
}

/** WEBGUI_AUTH_FILE overrides the location for both the daemon and the passwd script. */
export function defaultAuthFile(): string {
	return Bun.env.WEBGUI_AUTH_FILE || path.join(getBaseConfigRoot(), "webgui", "auth.json");
}

function hashToken(token: string): string {
	return new Bun.CryptoHasher("sha384").update(token).digest("hex");
}

function parseAuthData(raw: unknown): AuthData {
	const data: AuthData = { sessions: {} };
	if (!raw || typeof raw !== "object") return data;
	const obj = raw as Record<string, unknown>;
	if (typeof obj.passwordHash === "string" && obj.passwordHash) data.passwordHash = obj.passwordHash;
	if (obj.sessions && typeof obj.sessions === "object") {
		for (const [key, value] of Object.entries(obj.sessions as Record<string, unknown>)) {
			if (!value || typeof value !== "object") continue;
			const expiresAt = (value as Record<string, unknown>).expiresAt;
			if (typeof expiresAt !== "number") continue;
			data.sessions[key] = { expiresAt, persistedAt: Date.now() };
		}
	}
	return data;
}

/** Password hash and session keys for one daemon, backed by a 0600 JSON file. */
export class AuthStore {
	readonly file: string;
	#data: AuthData;
	#failures = new Map<string, FailureState>();
	#writeChain: Promise<void> = Promise.resolve();
	#now: () => number;
	/** mtime of the file as last read or written; a mismatch means `passwd` changed it. */
	#mtimeMs = -1;

	private constructor(file: string, now: () => number) {
		this.file = file;
		this.#data = { sessions: {} };
		this.#now = now;
	}

	static async load(file: string = defaultAuthFile(), now: () => number = Date.now): Promise<AuthStore> {
		const store = new AuthStore(file, now);
		store.#syncFromDisk();
		return store;
	}

	/**
	 * Re-reads the file when another process (the passwd script) changed it, so a new password or
	 * `--revoke-all` takes effect without restarting the daemon. One stat per check.
	 */
	#syncFromDisk(): void {
		let mtimeMs: number;
		try {
			mtimeMs = fs.statSync(this.file).mtimeMs;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			return;
		}
		if (mtimeMs === this.#mtimeMs) return;
		this.#data = parseAuthData(JSON.parse(fs.readFileSync(this.file, "utf8")));
		this.#mtimeMs = mtimeMs;
	}

	get hasPassword(): boolean {
		this.#syncFromDisk();
		return this.#data.passwordHash !== undefined;
	}

	/** Sets the password and revokes every session key, since a password change usually means a leak. */
	async setPassword(password: string): Promise<void> {
		if (password.length === 0) {
			throw new Error("password must not be empty");
		}
		const hash = await Bun.password.hash(password, "argon2id");
		await this.#save(data => {
			data.passwordHash = hash;
			data.sessions = {};
		});
	}

	async verifyPassword(password: string): Promise<boolean> {
		this.#syncFromDisk();
		const hash = this.#data.passwordHash;
		if (!hash) return false;
		return Bun.password.verify(password, hash);
	}

	async issueToken(): Promise<IssuedToken> {
		const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
		const now = this.#now();
		const expiresAt = now + SESSION_TTL_MS;
		const key = hashToken(token);
		await this.#save(data => {
			data.sessions[key] = { expiresAt, persistedAt: now };
		});
		return { token, expiresAt };
	}

	/** Validates a token and slides its expiry; the disk write is deferred to at most once per hour. */
	verifyToken(token: string): boolean {
		if (!token) return false;
		this.#syncFromDisk();
		const key = hashToken(token);
		const session = this.#data.sessions[key];
		if (!session) return false;
		const now = this.#now();
		if (session.expiresAt <= now) {
			delete this.#data.sessions[key];
			void this.#save();
			return false;
		}
		session.expiresAt = now + SESSION_TTL_MS;
		if (now - session.persistedAt >= PERSIST_INTERVAL_MS) {
			session.persistedAt = now;
			void this.#save();
		}
		return true;
	}

	async revokeToken(token: string): Promise<void> {
		const key = hashToken(token);
		await this.#save(data => {
			delete data.sessions[key];
		});
	}

	async revokeAll(): Promise<void> {
		await this.#save(data => {
			data.sessions = {};
		});
	}

	/** Milliseconds until `ip` may try again; 0 when allowed. */
	retryAfterMs(ip: string): number {
		const state = this.#failures.get(ip);
		if (!state) return 0;
		return Math.max(0, state.blockedUntil - this.#now());
	}

	recordFailure(ip: string): void {
		let state = this.#failures.get(ip);
		if (!state) {
			if (this.#failures.size >= MAX_TRACKED_IPS) {
				const oldest = this.#failures.keys().next().value;
				if (oldest !== undefined) this.#failures.delete(oldest);
			}
			state = { failures: 0, blockedUntil: 0 };
			this.#failures.set(ip, state);
		}
		state.failures++;
		if (state.failures >= FREE_FAILURES) {
			const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (state.failures - FREE_FAILURES));
			state.blockedUntil = this.#now() + delay;
		}
	}

	recordSuccess(ip: string): void {
		this.#failures.delete(ip);
	}

	/** Serialized read-modify-write: picks up external edits first so a stale daemon never clobbers them. */
	#save(mutate?: (data: AuthData) => void): Promise<void> {
		const run = async (): Promise<void> => {
			this.#syncFromDisk();
			mutate?.(this.#data);
			const now = this.#now();
			const sessions: Record<string, { expiresAt: number }> = {};
			for (const [key, s] of Object.entries(this.#data.sessions)) {
				if (s.expiresAt > now) sessions[key] = { expiresAt: s.expiresAt };
				else delete this.#data.sessions[key];
			}
			const body = JSON.stringify({ passwordHash: this.#data.passwordHash, sessions }, null, 2);
			await fs.promises.mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
			const tmp = `${this.file}.${process.pid}.tmp`;
			await fs.promises.writeFile(tmp, body, { mode: 0o600 });
			await fs.promises.chmod(tmp, 0o600);
			await fs.promises.rename(tmp, this.file);
			this.#mtimeMs = (await fs.promises.stat(this.file)).mtimeMs;
		};
		this.#writeChain = this.#writeChain.then(run, run);
		return this.#writeChain;
	}
}

/** Extracts the bearer token from `Authorization`, or the `omp-auth.` subprotocol on a WebSocket upgrade. */
export function requestToken(req: Request, isWs: boolean): string | undefined {
	if (isWs) {
		const header = req.headers.get("sec-websocket-protocol");
		if (!header) return undefined;
		for (const part of header.split(",")) {
			const proto = part.trim();
			if (proto.startsWith(WS_AUTH_PREFIX)) return proto.slice(WS_AUTH_PREFIX.length);
		}
		return undefined;
	}
	const auth = req.headers.get("authorization");
	if (!auth) return undefined;
	const m = /^Bearer\s+(\S+)$/i.exec(auth);
	return m?.[1];
}
