import "./dom-setup";
import { win } from "./dom-setup";
import { afterEach, describe, expect, test } from "bun:test";
import { LoginPrompt } from "../src/components/auth/LoginPrompt";
import { createServerOperator } from "../src/lib/servers";
import type { StorageLike } from "../src/lib/servers";
import type { FetchLike } from "../src/lib/sessions-api";

// Exception: react-dom/client must be imported after dom-setup initializes globalThis window and events
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

const ORIGIN = "https://here.t.ts.net";
const REMOTE = "https://there.t.ts.net";

function memStorage(): StorageLike {
	const data = new Map<string, string>();
	return { getItem: k => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

let cleanup: (() => void) | null = null;
afterEach(() => {
	cleanup?.();
	cleanup = null;
});

describe("LoginPrompt", () => {
	test("a 401 prompts for that server; login stores the key and the retry is authed", async () => {
		const calls: Array<{ url: string; auth: string | null; body?: string }> = [];
		let loggedIn = false;
		const fetchImpl: FetchLike = async (url, init) => {
			const auth = new Headers(init?.headers).get("Authorization");
			calls.push({ url, auth, body: typeof init?.body === "string" ? init.body : undefined });
			if (url.endsWith("/api/login")) {
				loggedIn = true;
				return Response.json({ token: "fresh", expiresAt: Date.now() + 86_400_000 });
			}
			if (auth !== "Bearer fresh") return Response.json({ error: "unauthorized" }, { status: 401 });
			return Response.json([]);
		};
		const servers = createServerOperator({ storage: memStorage(), origin: ORIGIN, fetchImpl });
		const remote = servers.add(REMOTE, "there");

		const container = win.document.createElement("div");
		win.document.body.appendChild(container);
		const root = createRoot(container as unknown as HTMLElement);
		cleanup = () => {
			act(() => root.unmount());
			container.remove();
		};
		await act(async () => root.render(<LoginPrompt servers={servers} />));
		expect(container.querySelector('[role="dialog"]')).toBeNull();

		await act(async () => {
			await expect(servers.apiFor(remote.id).listLive()).rejects.toThrow("401");
		});
		const dialog = container.querySelector('[role="dialog"]');
		expect(dialog?.getAttribute("aria-label")).toBe("Log in to there");
		const input = container.querySelector('input[type="password"]')!;
		expect(input.getAttribute("autocomplete")).toBe("current-password");

		await act(async () => {
			const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")!.set!;
			setter.call(input, "hunter2");
			input.dispatchEvent(new win.Event("input", { bubbles: true }));
		});
		await act(async () => {
			const form = container.querySelector("form")!;
			form.dispatchEvent(new win.Event("submit", { bubbles: true, cancelable: true }));
		});

		expect(loggedIn).toBe(true);
		expect(calls.find(c => c.url === `${REMOTE}/api/login`)?.body).toBe(JSON.stringify({ password: "hunter2" }));
		expect(container.querySelector('[role="dialog"]')).toBeNull();
		expect(servers.auth.token(REMOTE)).toBe("fresh");
		expect(await servers.apiFor(remote.id).listLive()).toEqual([]);
		expect(calls.at(-1)).toEqual({ url: `${REMOTE}/api/live`, auth: "Bearer fresh", body: undefined });
	});
});
