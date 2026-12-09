import { describe, expect, test } from "bun:test";
import { AUTH_STORAGE_KEY, createAuthStore } from "../src/lib/auth";
import type { StorageLike } from "../src/lib/servers";
import { createServerOperator } from "../src/lib/servers";
import type { FetchLike } from "../src/lib/sessions-api";
import { RpcWebClient } from "../src/lib/rpc-client";
import type { RpcSocketLike } from "../src/lib/rpc-client";

const ORIGIN = "https://here.t.ts.net";
const REMOTE = "https://there.t.ts.net";
const FAR = Date.now() + 86_400_000;

function memStorage(): StorageLike & { data: Map<string, string> } {
	const data = new Map<string, string>();
	return { data, getItem: k => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

interface Call {
	url: string;
	auth: string | null;
}

/** Routes by URL prefix; records each call's Authorization header. */
function routedFetch(handler: (url: string) => Response): { fetch: FetchLike; calls: Call[] } {
	const calls: Call[] = [];
	const impl: FetchLike = async (url, init) => {
		calls.push({ url, auth: new Headers(init?.headers).get("Authorization") });
		return handler(url);
	};
	return { fetch: impl, calls };
}

function json(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

describe("auth store", () => {
	test("attaches each server's own bearer, local keyed by page origin", async () => {
		const storage = memStorage();
		storage.setItem(
			AUTH_STORAGE_KEY,
			JSON.stringify({
				[ORIGIN]: { token: "local-key", expiresAt: FAR },
				[REMOTE]: { token: "remote-key", expiresAt: FAR },
			}),
		);
		const f = routedFetch(() => json(200, []));
		const op = createServerOperator({ storage, origin: ORIGIN, fetchImpl: f.fetch });
		const remote = op.add(REMOTE);

		await op.apiFor("local").listLive();
		await op.apiFor(remote.id).listLive();

		expect(f.calls).toEqual([
			{ url: "/api/live", auth: "Bearer local-key" },
			{ url: `${REMOTE}/api/live`, auth: "Bearer remote-key" },
		]);
	});

	test("expired key is not sent", async () => {
		const storage = memStorage();
		storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ [REMOTE]: { token: "old", expiresAt: 1 } }));
		const f = routedFetch(() => json(200, []));
		const auth = createAuthStore({ storage, origin: ORIGIN, fetchImpl: f.fetch });
		await auth.fetcherFor(REMOTE)(`${REMOTE}/api/live`);
		expect(f.calls[0]!.auth).toBeNull();
	});

	test("401 clears only that server's key and requests login for it", async () => {
		const storage = memStorage();
		storage.setItem(
			AUTH_STORAGE_KEY,
			JSON.stringify({
				[ORIGIN]: { token: "local-key", expiresAt: FAR },
				[REMOTE]: { token: "stale", expiresAt: FAR },
			}),
		);
		const f = routedFetch(url => (url.startsWith(REMOTE) ? json(401, { error: "unauthorized" }) : json(200, [])));
		const op = createServerOperator({ storage, origin: ORIGIN, fetchImpl: f.fetch });
		const remote = op.add(REMOTE);
		let notified = 0;
		op.auth.subscribe(() => notified++);

		const states = await op.poll();

		expect(states.map(s => s.status)).toEqual(["up", "down"]);
		expect(op.auth.token(REMOTE)).toBeNull();
		expect(op.auth.token("")).toBe("local-key");
		expect(op.auth.pending()).toEqual([remote.url]);
		expect(notified).toBeGreaterThan(0);
		expect(JSON.parse(storage.getItem(AUTH_STORAGE_KEY)!)).toEqual({
			[ORIGIN]: { token: "local-key", expiresAt: FAR },
		});
	});

	test("login stores the key, clears the prompt, and the retried call carries it", async () => {
		const storage = memStorage();
		const f = routedFetch(url => {
			if (url.endsWith("/api/login")) return json(200, { token: "fresh", expiresAt: FAR });
			return json(200, []);
		});
		const auth = createAuthStore({ storage, origin: ORIGIN, fetchImpl: f.fetch });
		auth.requireAuth(REMOTE);

		await auth.login(REMOTE, "hunter2");
		await auth.fetcherFor(REMOTE)(`${REMOTE}/api/live`);

		expect(auth.pending()).toEqual([]);
		expect(auth.token(REMOTE)).toBe("fresh");
		expect(f.calls.at(-1)).toEqual({ url: `${REMOTE}/api/live`, auth: "Bearer fresh" });
		expect(createAuthStore({ storage, origin: ORIGIN }).token(REMOTE)).toBe("fresh");
	});

	test("wrong password and rate limit surface as errors without storing", async () => {
		const rateLimited = new Response(JSON.stringify({ error: "rate limited" }), {
			status: 429,
			headers: { "Retry-After": "8" },
		});
		const responses = [json(401, { error: "invalid password" }), rateLimited];
		const auth = createAuthStore({
			storage: memStorage(),
			origin: ORIGIN,
			fetchImpl: async () => responses.shift()!,
		});
		await expect(auth.login(REMOTE, "x")).rejects.toThrow("Wrong password");
		await expect(auth.login(REMOTE, "x")).rejects.toThrow("retry in 8s");
		expect(auth.token(REMOTE)).toBeNull();
	});

	test("logout revokes on the server with the key and forgets it", async () => {
		const storage = memStorage();
		storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ [REMOTE]: { token: "k", expiresAt: FAR } }));
		const f = routedFetch(() => new Response(null, { status: 204 }));
		const auth = createAuthStore({ storage, origin: ORIGIN, fetchImpl: f.fetch });
		await auth.logout(REMOTE);
		expect(f.calls).toEqual([{ url: `${REMOTE}/api/logout`, auth: "Bearer k" }]);
		expect(auth.token(REMOTE)).toBeNull();
	});
});

class ClosingSocket implements RpcSocketLike {
	#listeners = new Map<string, Array<(event: { data?: unknown }) => void>>();
	send(): void {}
	close(): void {
		for (const fn of this.#listeners.get("close") ?? []) fn({});
	}
	addEventListener(type: string, listener: (event: { data?: unknown }) => void): void {
		this.#listeners.set(type, [...(this.#listeners.get(type) ?? []), listener]);
	}
}

describe("websocket auth", () => {
	test("subprotocols carry the server's key; a close before open requests login", async () => {
		const storage = memStorage();
		storage.setItem(AUTH_STORAGE_KEY, JSON.stringify({ [REMOTE]: { token: "ws-key", expiresAt: FAR } }));
		const f = routedFetch(() => json(401, { error: "unauthorized" }));
		const auth = createAuthStore({ storage, origin: ORIGIN, fetchImpl: f.fetch });
		const seen: Array<string[] | undefined> = [];
		let socket!: ClosingSocket;
		const client = new RpcWebClient({
			url: "wss://there.t.ts.net/ws/abc",
			protocols: () => auth.wsProtocols(REMOTE),
			onConnectFailure: () => auth.checkAfterSocketFailure(REMOTE),
			createSocket(_url, protocols) {
				seen.push(protocols);
				socket = new ClosingSocket();
				return socket;
			},
		});
		const { promise: prompted, resolve } = Promise.withResolvers<void>();
		auth.subscribe(() => {
			if (auth.pending().length > 0) resolve();
		});
		const connected = client.connect();
		socket.close();
		await expect(connected).rejects.toThrow("closed before ready");

		expect(seen).toEqual([["omp-webgui", "omp-auth.ws-key"]]);
		// The probe hits an authed endpoint; its 401 clears the key and prompts.
		await prompted;
		expect(f.calls).toEqual([{ url: `${REMOTE}/api/live`, auth: "Bearer ws-key" }]);
		expect(auth.token(REMOTE)).toBeNull();
		expect(auth.pending()).toEqual([REMOTE]);
		expect(auth.wsProtocols(REMOTE)).toEqual(["omp-webgui"]);
	});
});
