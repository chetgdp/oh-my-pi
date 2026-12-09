import "./dom-setup";
import { win } from "./dom-setup";
import { afterEach, describe, expect, it, vi } from "bun:test";
import { createElement, type ReactElement } from "react";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { applyHistoryPage, emptyTranscriptState, type RowItem, userRewindTargets } from "../src/lib/transcript-model";
// Exception: react-dom/client and components must be imported after dom-setup initializes the browser globals.
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { TranscriptView } = await import("../src/components/transcript/Transcript");
const { UserRow, LONG_PRESS_MS } = await import("../src/components/transcript/rows/UserRow");

interface TestMount {
	container: HTMLElement;
	cleanup(): void;
}

function mount(ui: ReactElement): TestMount {
	const container = win.document.createElement("div");
	win.document.body.appendChild(container);
	const root = createRoot(container as unknown as HTMLElement);
	act(() => {
		root.render(ui);
	});
	return {
		container: container as unknown as HTMLElement,
		cleanup() {
			act(() => {
				root.unmount();
			});
			container.remove();
		},
	};
}

function user(id: string, entryId: string, content: string): RowItem {
	return { kind: "user", content, timestamp: "", id, entryId };
}

function assistant(id: string): RowItem {
	return { kind: "assistant-text", text: "reply", id };
}

/** happy-dom's Event classes and the DOM lib's dispatchEvent signature do not unify. */
function dispatch(target: Element, event: unknown): void {
	(target as unknown as { dispatchEvent(e: unknown): boolean }).dispatchEvent(event);
}

function touch(type: string, x: number, y: number): unknown {
	return new win.TouchEvent(type, {
		bubbles: true,
		touches: [{ identifier: 1, clientX: x, clientY: y }],
	} as never);
}

function userEntry(id: string, parentId: string | null, content: string): SessionEntry {
	return {
		id,
		parentId,
		timestamp: "2024-01-01T00:00:00Z",
		type: "message",
		message: { role: "user", content, timestamp: 1000 },
	};
}

function stackedState() {
	return applyHistoryPage(
		emptyTranscriptState(),
		{
			leafId: "entry-u2",
			entries: [userEntry("entry-u1", null, "first text"), userEntry("entry-u2", "entry-u1", "second text")],
			hasMore: false,
			live: [],
		},
		{ older: false },
	);
}

describe("userRewindTargets", () => {
	it("targets only the last bubble of an adjacent run, branching on the first entry", () => {
		const targets = userRewindTargets([user("u1", "entry-1", "one"), user("u2", "entry-2", "two"), user("u3", "entry-3", "three")]);
		expect([...targets.keys()]).toEqual(["u3"]);
		expect(targets.get("u3")).toEqual({ entryId: "entry-1", text: "one\ntwo\nthree" });
	});

	it("starts a new run after any visible row", () => {
		const targets = userRewindTargets([user("u1", "entry-1", "one"), assistant("a1"), user("u2", "entry-2", "two")]);
		expect([...targets.keys()]).toEqual(["u1", "u2"]);
		expect(targets.get("u1")).toEqual({ entryId: "entry-1", text: "one" });
		expect(targets.get("u2")).toEqual({ entryId: "entry-2", text: "two" });
	});

	it("ignores an empty assistant row, which renders nothing", () => {
		const targets = userRewindTargets([
			user("u1", "entry-1", "one"),
			{ kind: "assistant-text", text: "", id: "a1" },
			user("u2", "entry-2", "two"),
		]);
		expect([...targets.keys()]).toEqual(["u2"]);
		expect(targets.get("u2")).toEqual({ entryId: "entry-1", text: "one\ntwo" });
	});

	it("joins text blocks in order and skips an image-only message's empty text", () => {
		const targets = userRewindTargets([
			{ kind: "user", content: [{ type: "text", text: "alpha" }, { type: "text", text: "beta" }], timestamp: "", id: "u1", entryId: "entry-1" },
			{
				kind: "user",
				content: [{ type: "image", data: "AAAA", mimeType: "image/png" }],
				timestamp: "",
				id: "u2",
				entryId: "entry-2",
			},
		]);
		expect(targets.get("u2")).toEqual({ entryId: "entry-1", text: "alpha\nbeta" });
	});

	it("does not offer rewind for a pending bubble or a run ending in one", () => {
		const targets = userRewindTargets([
			user("u1", "entry-1", "one"),
			{ kind: "user", content: "pending", timestamp: "", id: "pending-0", pending: true },
		]);
		expect(targets.size).toBe(0);
	});
});

describe("stacked rewind through the transcript", () => {
	it("shows one rewind for the stack and passes the first entry id plus joined text", async () => {
		const calls: Array<[string, string]> = [];
		const { container, cleanup } = mount(
			createElement(TranscriptView, {
				state: stackedState(),
				streaming: false,
				expandAll: false,
				onRewind: (entryId: string, text: string) => calls.push([entryId, text]),
			}),
		);
		const buttons = container.querySelectorAll(".tr-rewind-btn");
		expect(buttons).toHaveLength(1);
		await act(async () => (buttons[0] as HTMLButtonElement).click());
		await act(async () => (buttons[0] as HTMLButtonElement).click());
		expect(calls).toEqual([["entry-u1", "first text\nsecond text"]]);
		cleanup();
	});

	it("hides rewind while the agent is working", () => {
		const { container, cleanup } = mount(
			createElement(TranscriptView, { state: stackedState(), streaming: true, expandAll: false, onRewind: () => {} }),
		);
		expect(container.querySelectorAll(".tr-rewind-btn")).toHaveLength(0);
		cleanup();
	});
});

describe("long press menu", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
		win.document.body.innerHTML = "";
	});

	it("opens on a hold, offers Copy, and rewinds after the two-tap confirm", async () => {
		vi.useFakeTimers();
		const calls: Array<[string, string]> = [];
		const { container, cleanup } = mount(
			createElement(UserRow, {
				content: "hold me",
				timestamp: "",
				rewind: { entryId: "entry-1", text: "one\ntwo" },
				onRewind: (entryId: string, text: string) => calls.push([entryId, text]),
			}),
		);
		const body = container.querySelector(".tr-body") as HTMLElement;
		await act(async () => {
			dispatch(body, touch("touchstart", 10, 10));
		});
		await act(async () => {
			vi.advanceTimersByTime(LONG_PRESS_MS);
		});
		const menu = win.document.body.querySelector(".tr-user-menu");
		expect(menu).not.toBeNull();
		expect(menu?.querySelectorAll(".tr-user-menu-item")).toHaveLength(2);
		const rewindItem = menu?.querySelector(".tr-user-menu-item") as unknown as HTMLButtonElement;
		await act(async () => rewindItem.click());
		expect(calls).toHaveLength(0);
		expect(rewindItem.textContent).toContain("Confirm rewind?");
		await act(async () => rewindItem.click());
		expect(calls).toEqual([["entry-1", "one\ntwo"]]);
		expect(win.document.body.querySelector(".tr-user-menu")).toBeNull();
		cleanup();
	});

	it("copies the bubble's own text from the menu", async () => {
		vi.useFakeTimers();
		const copied = { text: null as string | null };
		const nav = win.navigator as { clipboard?: { writeText(text: string): Promise<void> } };
		const originalClipboard = nav.clipboard;
		Object.defineProperty(win.navigator, "clipboard", {
			value: {
				writeText: async (text: string) => {
					copied.text = text;
				},
			},
			configurable: true,
			writable: true,
		});
		const { container, cleanup } = mount(createElement(UserRow, { content: "bubble words", timestamp: "" }));
		const body = container.querySelector(".tr-body") as HTMLElement;
		await act(async () => {
			dispatch(body, touch("touchstart", 10, 10));
		});
		await act(async () => {
			vi.advanceTimersByTime(LONG_PRESS_MS);
		});
		const items = win.document.body.querySelectorAll(".tr-user-menu-item");
		expect(items).toHaveLength(1);
		await act(async () => (items[0] as unknown as HTMLButtonElement).click());
		expect(copied.text).toBe("bubble words");
		expect(win.document.body.querySelector(".tr-user-menu")).toBeNull();
		cleanup();
		Object.defineProperty(win.navigator, "clipboard", {
			value: originalClipboard,
			configurable: true,
			writable: true,
		});
	});

	it("cancels the hold once the finger moves more than 10px", async () => {
		vi.useFakeTimers();
		const { container, cleanup } = mount(createElement(UserRow, { content: "hold me", timestamp: "" }));
		const body = container.querySelector(".tr-body") as HTMLElement;
		await act(async () => {
			dispatch(body, touch("touchstart", 10, 10));
		});
		await act(async () => {
			dispatch(body, touch("touchmove", 30, 10));
		});
		await act(async () => {
			vi.advanceTimersByTime(LONG_PRESS_MS);
		});
		expect(win.document.body.querySelector(".tr-user-menu")).toBeNull();
		cleanup();
	});
});
