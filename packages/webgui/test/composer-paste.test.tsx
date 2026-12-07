import "./dom-setup";
import { win } from "./dom-setup";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
// react-dom/client and the composer must load after dom-setup installs window/navigator.
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { Composer } = await import("../src/components/composer/Composer");

const g = globalThis as Record<string, unknown>;
let savedMatchMedia: unknown;
let cleanup: (() => void) | null = null;
beforeEach(() => {
	savedMatchMedia = g.matchMedia;
	g.matchMedia = (_query: string) => ({ matches: true });
});
afterEach(() => {
	cleanup?.();
	cleanup = null;
	g.matchMedia = savedMatchMedia;
});

type DomTextarea = InstanceType<typeof win.HTMLTextAreaElement>;
type DomElement = InstanceType<typeof win.HTMLElement>;

const BIG = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");

let lastRich: unknown;

async function mount(sent: string[]) {
	lastRich = undefined;
	const container = win.document.createElement("div");
	win.document.body.appendChild(container);
	const root = createRoot(container as unknown as HTMLElement);
	cleanup = () => {
		act(() => root.unmount());
		container.remove();
	};
	await act(async () => {
		root.render(
			<Composer
				busy={false}
				commands={[]}
				onSend={(text, _mode, _images, richText) => {
					sent.push(text);
					lastRich = richText;
				}}
				onAbort={() => {}}
			/>,
		);
	});
	const ta = container.querySelector(".cmp-textarea") as DomTextarea;
	const chips = (): string[] => [...container.querySelectorAll(".cmp-paste-size")].map(c => c.textContent ?? "");
	const remove = async (i: number) => {
		await act(async () => {
			(container.querySelectorAll(".cmp-paste-chip .cmp-image-remove")[i] as DomElement).click();
		});
	};
	return { ta, chips, remove };
}

async function type(ta: DomTextarea, value: string): Promise<void> {
	await act(async () => {
		// React tracks the value through the prototype setter; a plain assignment skips onChange.
		Object.getOwnPropertyDescriptor(win.HTMLTextAreaElement.prototype, "value")!.set!.call(ta, value);
		ta.setSelectionRange(value.length, value.length);
		ta.dispatchEvent(new win.Event("input", { bubbles: true }));
	});
}

/** Returns whether the browser would have inserted the text itself (event not cancelled). */
async function paste(ta: DomTextarea, text: string): Promise<boolean> {
	let notCancelled = true;
	await act(async () => {
		const event = new win.Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "clipboardData", { value: { items: [], getData: () => text } });
		notCancelled = ta.dispatchEvent(event);
		await Bun.sleep(10);
	});
	return notCancelled;
}

async function press(ta: DomTextarea, key: string): Promise<void> {
	await act(async () => {
		ta.dispatchEvent(new win.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
		await Bun.sleep(10);
	});
}

describe("Composer paste chips", () => {
	test("a large paste becomes a chip, not text, and sends after the typed text", async () => {
		const sent: string[] = [];
		const { ta, chips } = await mount(sent);
		await type(ta, "review this:");
		expect(await paste(ta, BIG)).toBe(false);
		expect(ta.value).toBe("review this:");
		expect(chips()).toEqual(["30 lines"]);
		await press(ta, "Enter");
		expect(sent).toEqual([`review this:\n\n${BIG}`]);
		expect(lastRich).toEqual(["review this:", "\n\n", { type: "paste", n: 1, content: BIG, wrapped: true }]);
		expect(chips()).toEqual([]);
	});

	test("a chip alone can be sent; CRLF bodies send with LF; long single lines collapse by length", async () => {
		const sent: string[] = [];
		const { ta, chips } = await mount(sent);
		await paste(ta, "x".repeat(1500));
		await paste(ta, BIG.replaceAll("\n", "\r\n"));
		expect(chips()).toEqual(["1500 chars", "30 lines"]);
		await press(ta, "Enter");
		expect(sent).toEqual([`${"x".repeat(1500)}\n\n${BIG}`]);
	});

	test("the × removes that paste from what is sent", async () => {
		const sent: string[] = [];
		const { ta, chips, remove } = await mount(sent);
		await paste(ta, "x".repeat(1500));
		await paste(ta, BIG);
		await remove(0);
		expect(chips()).toEqual(["30 lines"]);
		await type(ta, "hi");
		await press(ta, "Enter");
		expect(sent).toEqual([`hi\n\n${BIG}`]);
	});

	test("a small paste is left to the browser", async () => {
		const { ta, chips } = await mount([]);
		expect(await paste(ta, "two\nlines")).toBe(true);
		expect(chips()).toEqual([]);
	});
});
