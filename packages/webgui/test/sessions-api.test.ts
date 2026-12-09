import { describe, expect, it } from "bun:test";
import { createSessionsApi, type FetchLike } from "../src/lib/sessions-api";

interface RecordedCall {
	url: string;
	method: string;
	body: string | null;
}

function fakeFetch(status: number, body: unknown): { fetch: FetchLike; calls: RecordedCall[] } {
	const calls: RecordedCall[] = [];
	const impl: FetchLike = async (input, init) => {
		const url = input;
		const method = init?.method ?? "GET";
		const reqBody = typeof init?.body === "string" ? init.body : null;
		calls.push({ url, method, body: reqBody });
		return new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		});
	};
	return { fetch: impl, calls };
}

describe("createSessionsApi", () => {
	it("listLive hits GET /api/live", async () => {
		const data = [
			{
				version: 1,
				instanceId: "a",
				pid: 1,
				cwd: "/x",
				sessionId: "s",
				sessionName: null,
				model: null,
				startedAt: 1,
				createdAt: 1,
				origin: "cli" as const,
				recap: null,
				lastActivityAt: 0,
				assistantCount: null,
			},
		];
		const { fetch: f, calls } = fakeFetch(200, data);
		const api = createSessionsApi("http://localhost:8081", f);
		const result = await api.listLive();
		expect(result).toEqual(data);
		expect(calls[0].url).toBe("http://localhost:8081/api/live");
		expect(calls[0].method).toBe("GET");
	});

	it("listPastPage sends the weekly window params", async () => {
		const page = { sessions: [], next: 123 };
		const { fetch: f, calls } = fakeFetch(200, page);
		const api = createSessionsApi("http://localhost:8081", f);
		expect(await api.listPastPage({ days: 7, before: 1000 })).toEqual(page);
		expect(calls[0].url).toBe("http://localhost:8081/api/past?all=true&days=7&before=1000");
		expect(calls[0].method).toBe("GET");
	});

	it("listPastPage sends q and omits absent params", async () => {
		const { fetch: f, calls } = fakeFetch(200, { sessions: [], next: null });
		const api = createSessionsApi("http://localhost:8081", f);
		await api.listPastPage({ q: "foo bar" });
		expect(calls[0].url).toBe("http://localhost:8081/api/past?all=true&q=foo+bar");
	});

	it("launch hits POST /api/launch with JSON body", async () => {
		const { fetch: f, calls } = fakeFetch(200, { instanceId: "i1", sessionId: "s1", reused: false });
		const api = createSessionsApi("http://localhost:8081", f);
		const result = await api.launch("/home/user/project");
		expect(result).toEqual({ instanceId: "i1", sessionId: "s1", reused: false });
		expect(calls[0].url).toBe("http://localhost:8081/api/launch");
		expect(calls[0].method).toBe("POST");
		expect(JSON.parse(calls[0].body!)).toEqual({ cwd: "/home/user/project" });
	});

	it("launch sends omem: true only when requested", async () => {
		const { fetch: f, calls } = fakeFetch(200, { instanceId: "i1", sessionId: "s1", reused: false });
		const api = createSessionsApi("http://localhost:8081", f);
		await api.launch("/p", { omem: true });
		expect(JSON.parse(calls[0].body!)).toEqual({ cwd: "/p", omem: true });
	});

	it("resume hits POST /api/past/:id/resume", async () => {
		const { fetch: f, calls } = fakeFetch(200, { instanceId: "i2", sessionId: "s2", reused: true });
		const api = createSessionsApi("http://localhost:8081", f);
		const result = await api.resume("sess-42");
		expect(result).toEqual({ instanceId: "i2", sessionId: "s2", reused: true });
		expect(calls[0].url).toBe("http://localhost:8081/api/past/sess-42/resume");
		expect(calls[0].method).toBe("POST");
	});

	it("sends config in launch and resume bodies only when set", async () => {
		const { fetch: f, calls } = fakeFetch(200, { instanceId: "i1", sessionId: "s1", reused: false });
		const api = createSessionsApi("http://localhost:8081", f);
		await api.launch("/p", { config: "work" });
		await api.launch("/p", { omem: true });
		await api.resume("sess-1", { config: "work" });
		await api.resume("sess-1");
		expect(JSON.parse(calls[0].body!)).toEqual({ cwd: "/p", config: "work" });
		expect(JSON.parse(calls[1].body!)).toEqual({ cwd: "/p", omem: true });
		expect(JSON.parse(calls[2].body!)).toEqual({ config: "work" });
		expect(calls[3].body).toBeNull();
	});

	it("listOverlays unwraps GET /api/overlays", async () => {
		const { fetch: f, calls } = fakeFetch(200, { overlays: ["a", "b"] });
		const api = createSessionsApi("http://localhost:8081", f);
		expect(await api.listOverlays()).toEqual(["a", "b"]);
		expect(calls[0].url).toBe("http://localhost:8081/api/overlays");
	});

	it("shutdown hits POST /api/live/:instanceId/shutdown", async () => {
		const { fetch: f, calls } = fakeFetch(204, "");
		const api = createSessionsApi("http://localhost:8081", f);
		await api.shutdown("inst-1");
		expect(calls[0].url).toBe("http://localhost:8081/api/live/inst-1/shutdown");
		expect(calls[0].method).toBe("POST");
	});

	it("throws on non-2xx response", async () => {
		const impl = async (): Promise<Response> => {
			return new Response("not found", { status: 404 });
		};
		const api = createSessionsApi("http://localhost:8081", impl);
		await expect(api.listLive()).rejects.toThrow("404: not found");
	});

	it("shutdown throws on non-2xx", async () => {
		const impl = async (): Promise<Response> => {
			return new Response("gone", { status: 410 });
		};
		const api = createSessionsApi("http://localhost:8081", impl);
		await expect(api.shutdown("x")).rejects.toThrow("410: gone");
	});

	it("request that exceeds timeout rejects with timeout error", async () => {
		const origFetch = globalThis.fetch;
		try {
			globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
				return new Promise<Response>((_, reject) => {
					if (init?.signal) {
						init.signal.addEventListener("abort", () => {
							const err = new Error("The operation timed out.");
							err.name = "TimeoutError";
							reject(err);
						});
					}
				});
			}) as typeof fetch;

			const api = createSessionsApi("http://localhost:8081");
			const fastSignal = AbortSignal.timeout(10);
			await expect(api.listLive(fastSignal)).rejects.toThrow("Request timed out");
		} finally {
			globalThis.fetch = origFetch;
		}
	});
});
