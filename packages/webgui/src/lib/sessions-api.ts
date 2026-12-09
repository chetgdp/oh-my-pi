import type { LiveSessionEntry } from "../server/live";
import type { LaunchResult } from "../server/launch";
import type { PastSessionSummary } from "../server/past";
import type { DirCompletion } from "../server/dirs";
import type { CompletionResult } from "../server/complete";

export type LaunchedSession = LaunchResult;

export interface PastSessionPage {
	sessions: PastSessionSummary[];
	/** Pass as the next `before`; null when nothing older exists. */
	next: number | null;
}

export interface SessionListApi {
	listLive(signal?: AbortSignal): Promise<LiveSessionEntry[]>;
	/** One page of past sessions: a `days` window ending at `before`, or every match for `q`. */
	listPastPage(opts: { days?: number; before?: number; q?: string; signal?: AbortSignal }): Promise<PastSessionPage>;
	/** Config overlay names on the server; pass one as `config` to launch or resume. */
	listOverlays(signal?: AbortSignal): Promise<string[]>;
	launch(cwd: string, opts?: { omem?: boolean; config?: string; signal?: AbortSignal }): Promise<LaunchedSession>;
	resume(id: string, opts?: { config?: string; signal?: AbortSignal }): Promise<LaunchedSession>;
	shutdown(instanceId: string, signal?: AbortSignal): Promise<void>;
	deletePast(id: string, signal?: AbortSignal): Promise<void>;
	listDirs(prefix: string, signal?: AbortSignal): Promise<DirCompletion[]>;
	/** File/path completions for the composer text at `cursor` (UTF-16 offset). */
	complete(
		instanceId: string,
		text: string,
		cursor: number,
		force: boolean,
		signal?: AbortSignal,
	): Promise<CompletionResult | null>;
}

async function checkedJson<T>(res: Response): Promise<T> {
	if (!res.ok) {
		const body = await res.text();
		throw new Error(`${res.status}: ${body}`);
	}
	return res.json() as Promise<T>;
}

async function checkedVoid(res: Response): Promise<void> {
	if (!res.ok) {
		const body = await res.text();
		throw new Error(`${res.status}: ${body}`);
	}
}

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

const REQUEST_TIMEOUT_MS = 10_000;
/** The daemon waits up to 25 s for `omp host start`; the browser must outlast it. */
const LAUNCH_TIMEOUT_MS = 30_000;

function combineSignal(signal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
	const timeoutSignal = AbortSignal.timeout(timeoutMs);
	if (!signal) return timeoutSignal;
	return AbortSignal.any ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal;
}

export function createSessionsApi(baseUrl: string, fetchImpl: FetchLike = fetch): SessionListApi {
	const request = async (url: string, init?: RequestInit, timeoutMs = REQUEST_TIMEOUT_MS): Promise<Response> => {
		const signal = combineSignal(init?.signal ?? undefined, timeoutMs);
		try {
			return await fetchImpl(url, { ...init, signal });
		} catch (err: unknown) {
			if (err instanceof Error) {
				// Caller intentional abort stays an abort, not "unreachable"
				if (init?.signal?.aborted && (err.name === "AbortError" || init.signal.reason?.name === "AbortError")) {
					throw err;
				}
				if (err.name === "TimeoutError" || signal.reason?.name === "TimeoutError") {
					throw new Error("Request timed out", { cause: err });
				}
				if (signal.aborted) {
					throw err;
				}
				throw new Error(`Network error: ${err.message}`, { cause: err });
			}
			throw new Error(`Network error: ${String(err)}`);
		}
	};

	return {
		async listLive(signal) {
			const res = await request(`${baseUrl}/api/live`, { signal });
			return checkedJson<LiveSessionEntry[]>(res);
		},
		async listPastPage(opts) {
			const params = new URLSearchParams({ all: "true" });
			if (opts.days != null) params.set("days", String(opts.days));
			if (opts.before != null) params.set("before", String(opts.before));
			if (opts.q != null) params.set("q", opts.q);
			const res = await request(`${baseUrl}/api/past?${params}`, { signal: opts.signal });
			return checkedJson<PastSessionPage>(res);
		},

		async listOverlays(signal) {
			const res = await request(`${baseUrl}/api/overlays`, { signal });
			return (await checkedJson<{ overlays: string[] }>(res)).overlays;
		},

		async launch(cwd, opts) {
			const res = await request(
				`${baseUrl}/api/launch`,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						cwd,
						...(opts?.omem ? { omem: true } : {}),
						...(opts?.config ? { config: opts.config } : {}),
					}),
					signal: opts?.signal,
				},
				LAUNCH_TIMEOUT_MS,
			);
			return checkedJson(res);
		},

		async resume(id, opts) {
			const init: RequestInit = opts?.config
				? {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ config: opts.config }),
						signal: opts.signal,
					}
				: { method: "POST", signal: opts?.signal };
			const res = await request(`${baseUrl}/api/past/${encodeURIComponent(id)}/resume`, init, LAUNCH_TIMEOUT_MS);
			return checkedJson(res);
		},

		async shutdown(instanceId, signal) {
			const res = await request(`${baseUrl}/api/live/${encodeURIComponent(instanceId)}/shutdown`, {
				method: "POST",
				signal,
			});
			return checkedVoid(res);
		},

		async deletePast(id, signal) {
			const res = await request(`${baseUrl}/api/past/${encodeURIComponent(id)}`, {
				method: "DELETE",
				signal,
			});
			return checkedVoid(res);
		},

		async listDirs(prefix, signal) {
			const res = await request(`${baseUrl}/api/dirs?prefix=${encodeURIComponent(prefix)}`, { signal });
			return checkedJson<DirCompletion[]>(res);
		},

		async complete(instanceId, text, cursor, force, signal) {
			const params = new URLSearchParams({ text, cursor: String(cursor), force: force ? "1" : "0" });
			const res = await request(`${baseUrl}/api/live/${encodeURIComponent(instanceId)}/complete?${params}`, {
				signal,
			});
			return checkedJson<CompletionResult | null>(res);
		},
	};
}
