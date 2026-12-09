import "./dom-setup";
import { win } from "./dom-setup";
import { describe, expect, test } from "bun:test";
import { SessionsScreen } from "../src/components/sessions/SessionsScreen";
import type { PastSessionPage, SessionListApi } from "../src/lib/sessions-api";
import type { PastSessionSummary } from "../src/server/past";
import { localServers } from "./local-servers";
import { createServerOperator } from "../src/lib/servers";
import type { LiveSessionEntry } from "../src/server/live";

// Exception: react-dom/client must be imported after dom-setup initializes globalThis window and events
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");

function liveEntry(instanceId: string, sessionName: string): LiveSessionEntry {
	return {
		version: 1,
		instanceId,
		pid: 1,
		createdAt: 0,
		sessionId: `s-${instanceId}`,
		sessionName,
		cwd: "/tmp",
		model: null,
		startedAt: 0,
		origin: "host",
		recap: null,
		lastActivityAt: 0,
		assistantCount: 0,
	};
}

interface PastOpts {
	days?: number;
	before?: number;
	q?: string;
}

function pastEntry(id: string, name: string, cwd: string, modifiedAt: number): PastSessionSummary {
	return { id, path: `/s/${id}.jsonl`, cwd, name, createdAt: 0, modifiedAt, messageCount: 3, firstUserMessage: null };
}

/** Serves the first page from `pages[0]`, then each `before` page in order; `q` returns `search`. */
function fakeApi(
	live: LiveSessionEntry[],
	pages: PastSessionPage[] = [{ sessions: [pastEntry("old-1", "Old work", "/proj/old", 0)], next: null }],
	search: PastSessionPage = { sessions: [], next: null },
): SessionListApi & { pastCalls: PastOpts[] } {
	const pastCalls: PastOpts[] = [];
	return {
		pastCalls,
		listLive: async () => live,
		listPastPage: async opts => {
			pastCalls.push({ days: opts.days, before: opts.before, q: opts.q });
			if (opts.q) return search;
			const pageIndex = opts.before === undefined ? 0 : pastCalls.filter(c => c.before !== undefined).length;
			return pages[pageIndex] ?? { sessions: [], next: null };
		},
		launch: async () => ({ instanceId: "i", sessionId: "s", reused: false }),
		resume: async () => ({ instanceId: "i", sessionId: "s", reused: false }),
		shutdown: async () => {},
		deletePast: async () => {},
		listOverlays: async () => [],
		listDirs: async () => [],
		complete: async () => null,
	};
}

/** Stands in for the browser IntersectionObserver so tests can scroll the sentinel into view. */
const observers: Array<{ cb: (entries: Array<{ isIntersecting: boolean }>) => void; active: boolean }> = [];
(globalThis as Record<string, unknown>)["IntersectionObserver"] = class {
	#entry: { cb: (entries: Array<{ isIntersecting: boolean }>) => void; active: boolean };
	constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
		this.#entry = { cb, active: false };
		observers.push(this.#entry);
	}
	observe() {
		this.#entry.active = true;
	}
	unobserve() {}
	disconnect() {
		this.#entry.active = false;
	}
};
async function scrollToSentinel() {
	await act(async () => {
		for (const o of observers.filter(o => o.active)) o.cb([{ isIntersecting: true }]);
	});
}

function mount(api: SessionListApi, variant: "page" | "sidebar") {
	const servers = localServers(api);
	const container = win.document.createElement("div");
	win.document.body.appendChild(container);
	const root = createRoot(container as unknown as HTMLElement);
	const render = (sessionName: string) =>
		root.render(
			<SessionsScreen
				servers={servers}
				variant={variant}
				currentInstanceId="a"
				currentSessionName={sessionName}
				onAttach={() => {}}
				collapseToggle={variant === "sidebar" ? <button type="button">collapse</button> : undefined}
			/>,
		);
	return {
		container,
		render,
		unmount() {
			act(() => root.unmount());
			container.remove();
		},
	};
}
describe("SessionsScreen Resume view", () => {
	test("mount, visibility and rename do not fetch past; Resume hides Live and requests days=7", async () => {
		const api = fakeApi([liveEntry("a", "che"), liveEntry("b", "other")]);
		const m = mount(api, "page");
		await act(async () => m.render("che"));
		await act(async () => {
			win.dispatchEvent(new win.Event("visibilitychange"));
		});
		await act(async () => m.render("Renamed"));
		expect(api.pastCalls).toHaveLength(0);
		expect(m.container.querySelector(".ses-live-grid")).not.toBeNull();

		const resumeBtn = m.container.querySelector(".ses-resume-btn") as HTMLButtonElement | null;
		await act(async () => resumeBtn?.click());
		expect(api.pastCalls).toEqual([{ days: 7, before: undefined, q: undefined }]);
		expect(m.container.textContent).toContain("Old work");
		expect(m.container.querySelector(".ses-live-grid")).toBeNull();
		expect(m.container.querySelector(".ses-past-search")?.getAttribute("placeholder")).toBe("Search past sessions");
		expect(m.container.textContent).toContain("No more sessions");

		// While open, a rename refreshes past titles.
		await act(async () => m.render("Renamed again"));
		expect(api.pastCalls).toHaveLength(2);

		await act(async () => resumeBtn?.click());
		expect(m.container.querySelector(".ses-live-grid")).not.toBeNull();
		expect(m.container.textContent).not.toContain("Old work");
		m.unmount();
	});

	test("sentinel loads the next page with before=next and stops when next is null", async () => {
		const day = 86_400_000;
		const api = fakeApi(
			[liveEntry("a", "che")],
			[
				{ sessions: [pastEntry("w1", "Week one", "/p/a", 10 * day)], next: 9 * day },
				{
					sessions: [pastEntry("w1", "Week one", "/p/a", 10 * day), pastEntry("w2", "Week two", "/p/b", 3 * day)],
					next: 2 * day,
				},
				{ sessions: [pastEntry("w3", "Week three", "/p/c", day)], next: null },
			],
		);
		const m = mount(api, "page");
		await act(async () => m.render("che"));
		await act(async () => (m.container.querySelector(".ses-resume-btn") as HTMLButtonElement | null)?.click());
		expect(m.container.textContent).not.toContain("No more sessions");

		await scrollToSentinel();
		expect(api.pastCalls[1]).toEqual({ days: 7, before: 9 * day, q: undefined });
		const text = m.container.textContent ?? "";
		expect(text).toContain("Week two");
		expect(text.split("Week one").length - 1).toBe(1);

		await scrollToSentinel();
		expect(api.pastCalls[2]).toEqual({ days: 7, before: 2 * day, q: undefined });
		expect(m.container.textContent).toContain("Week three");
		expect(m.container.textContent).toContain("No more sessions");

		await scrollToSentinel();
		expect(api.pastCalls).toHaveLength(3);
		m.unmount();
	});

	test("search sends q after the debounce and replaces results", async () => {
		const api = fakeApi([liveEntry("a", "che")], undefined, {
			sessions: [pastEntry("hit", "Found it", "/p/x", 5)],
			next: null,
		});
		const m = mount(api, "page");
		await act(async () => m.render("che"));
		await act(async () => (m.container.querySelector(".ses-resume-btn") as HTMLButtonElement | null)?.click());
		const input = m.container.querySelector(".ses-past-search");
		await act(async () => {
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, " found ");
			input?.dispatchEvent(new win.Event("input", { bubbles: true }));
		});
		expect(api.pastCalls).toHaveLength(1);
		await act(async () => {
			await Bun.sleep(300);
		});
		expect(api.pastCalls[1]).toEqual({ days: undefined, before: undefined, q: "found" });
		expect(m.container.textContent).toContain("Found it");
		expect(m.container.textContent).not.toContain("Old work");
		m.unmount();
	});

	test("opening New session derives recent cwds from the first weekly page", async () => {
		const api = fakeApi([liveEntry("a", "che")]);
		const m = mount(api, "page");
		await act(async () => m.render("che"));
		expect(api.pastCalls).toHaveLength(0);

		const newBtn = m.container.querySelector('[aria-label="New session"]') as HTMLButtonElement | null;
		await act(async () => newBtn?.click());
		expect(api.pastCalls).toEqual([{ days: 7, before: undefined, q: undefined }]);
		const options = Array.from(m.container.querySelectorAll(".ses-recent-cwd")).map(o => o.getAttribute("title"));
		expect(options).toEqual(["/tmp", "/proj/old"]);
		m.unmount();
	});

	test("header panels are exclusive: opening New closes Resume and opening Resume closes New", async () => {
		const api = fakeApi([liveEntry("a", "che")]);
		const m = mount(api, "page");
		await act(async () => m.render("che"));
		const resumeBtn = m.container.querySelector(".ses-resume-btn") as HTMLButtonElement | null;
		const newBtn = m.container.querySelector('[aria-label="New session"]') as HTMLButtonElement | null;

		await act(async () => resumeBtn?.click());
		expect(m.container.querySelector(".ses-past-view")).not.toBeNull();
		await act(async () => newBtn?.click());
		expect(m.container.querySelector(".ses-new-form")).not.toBeNull();
		expect(m.container.querySelector(".ses-past-view")).toBeNull();

		await act(async () => resumeBtn?.click());
		expect(m.container.querySelector(".ses-past-view")).not.toBeNull();
		expect(m.container.querySelector(".ses-new-form")).toBeNull();
		m.unmount();
	});

	test("sidebar header Resume opens the Resume view", async () => {
		const api = fakeApi([liveEntry("a", "che")]);
		const m = mount(api, "sidebar");
		await act(async () => m.render("che"));
		expect(api.pastCalls).toHaveLength(0);
		expect(m.container.querySelector(".ses-cwd-input")).toBeNull();

		const resumeBtn = m.container.querySelector(".ses-sidebar-head .ses-resume-btn") as HTMLButtonElement | null;
		await act(async () => resumeBtn?.click());
		expect(api.pastCalls).toHaveLength(1);
		expect(m.container.textContent).toContain("Old work");
		expect(m.container.querySelector(".ses-live-grid")).toBeNull();
		m.unmount();
	});

	test("attached session row shows the live title before the registry poll catches up", async () => {
		const api = fakeApi([liveEntry("a", "che"), liveEntry("b", "other")]);
		const m = mount(api, "sidebar");
		await act(async () => m.render("che"));
		await act(async () => m.render("Renamed"));
		const text = m.container.textContent ?? "";
		expect(text).toContain("Renamed");
		expect(text).not.toContain("che");
		expect(text).toContain("other");
		m.unmount();
	});
});

describe("SessionsScreen error and unreachable state", () => {
	test("renders unreachable state with Retry on fetch failure rather than empty lists", async () => {
		let callCount = 0;
		const failingApi: SessionListApi = {
			listLive: async () => {
				callCount++;
				if (callCount === 1) {
					throw new Error("Request timed out");
				}
				return [liveEntry("inst-1", "Recovered Session")];
			},
			listPastPage: async () => ({ sessions: [], next: null }),
			launch: async () => ({ instanceId: "i", sessionId: "s", reused: false }),
			resume: async () => ({ instanceId: "i", sessionId: "s", reused: false }),
			shutdown: async () => {},
			deletePast: async () => {},
			listOverlays: async () => [],
			listDirs: async () => [],
			complete: async () => null,
		};

		const container = win.document.createElement("div");
		win.document.body.appendChild(container);
		const root = createRoot(container as unknown as HTMLElement);

		await act(async () => {
			root.render(
				<SessionsScreen
					servers={localServers(failingApi)}
					variant="page"
					currentInstanceId={null}
					onAttach={() => {}}
				/>,
			);
		});

		const text = container.textContent ?? "";
		expect(text).toContain("Server unreachable");
		expect(text).toContain("Request timed out");
		expect(text).not.toContain("No live sessions");
		expect(text).not.toContain("No past sessions");

		const retryBtn = container.querySelector(".ses-retry-btn") as HTMLButtonElement | null;
		expect(retryBtn).not.toBeNull();

		// Clicking Retry triggers refetch and recovers
		await act(async () => {
			retryBtn?.click();
		});

		const textAfter = container.textContent ?? "";
		expect(textAfter).not.toContain("Server unreachable");
		expect(textAfter).toContain("Recovered Session");

		act(() => root.unmount());
		container.remove();
	});
});

describe("SessionsScreen multi-server", () => {
	test("groups per server, shows a down server, launches on the picked server", async () => {
		const launches: string[] = [];
		const attached: string[] = [];
		const localApi = fakeApi([liveEntry("same", "local-one")]);
		const macApi: SessionListApi = {
			...fakeApi([liveEntry("same", "mac-one")]),
			launch: async cwd => {
				launches.push(`mac:${cwd}`);
				return { instanceId: "fresh", sessionId: "s", reused: false };
			},
		};
		const downApi: SessionListApi = {
			...fakeApi([]),
			listLive: async () => {
				throw new Error("Network error: refused");
			},
		};
		const byUrl: Record<string, SessionListApi> = {
			"": localApi,
			"https://mac.t.ts.net": macApi,
			"https://down.t.ts.net": downApi,
		};
		const servers = createServerOperator({
			storage: null,
			origin: "http://localhost:3000",
			createApi: u => byUrl[u]!,
		});
		const mac = servers.add("https://mac.t.ts.net", "Mac");
		servers.add("https://down.t.ts.net", "Down box");

		const container = win.document.createElement("div");
		win.document.body.appendChild(container);
		const root = createRoot(container as unknown as HTMLElement);
		await act(async () => {
			root.render(
				<SessionsScreen
					servers={servers}
					variant="page"
					currentInstanceId={null}
					onAttach={k => attached.push(k)}
				/>,
			);
		});
		const sections = Array.from(container.querySelectorAll(".ses-server-section")).map(s => s.textContent ?? "");
		expect(sections).toHaveLength(3);
		expect(sections[0]).toContain("localhost");
		expect(sections[0]).toContain("local-one");
		expect(sections[1]).toContain("Mac");
		expect(sections[1]).toContain("mac-one");
		expect(sections[2]).toContain("down");
		expect(sections[2]).toContain("Network error: refused");

		const newBtn = container.querySelector('[aria-label="New session"]') as HTMLButtonElement | null;
		await act(async () => newBtn?.click());
		const select = container.querySelector('select[aria-label="Launch on"]');
		expect(select).not.toBeNull();
		await act(async () => {
			Object.getOwnPropertyDescriptor(win.HTMLSelectElement.prototype, "value")!.set!.call(select, mac.id);
			select?.dispatchEvent(new win.Event("change", { bubbles: true }));
		});
		const input = container.querySelector(".ses-cwd-input");
		await act(async () => {
			Object.getOwnPropertyDescriptor(win.HTMLInputElement.prototype, "value")!.set!.call(input, "/w/p");
			input?.dispatchEvent(new win.Event("input", { bubbles: true }));
		});
		const start = container.querySelector(".ses-start-btn") as HTMLButtonElement | null;
		await act(async () => start?.click());
		expect(launches).toEqual(["mac:/w/p"]);
		expect(attached).toEqual([`${mac.id}~fresh`]);

		act(() => root.unmount());
		container.remove();
	});
});
