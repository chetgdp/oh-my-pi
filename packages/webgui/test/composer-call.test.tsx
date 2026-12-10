import "./dom-setup";
import { win } from "./dom-setup";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import type { CallSession, CallTranscriptEvent } from "../src/lib/call-session";
// react-dom/client and the composer must load after dom-setup installs window/navigator.
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { Composer } = await import("../src/components/composer/Composer");
const { CALL_GRACE_MS } = await import("../src/lib/call-draft");

const g = globalThis as Record<string, unknown>;
const hadRaf = "requestAnimationFrame" in g;
let savedMatchMedia: unknown;
let cleanup: (() => void) | null = null;
beforeEach(() => {
	savedMatchMedia = g.matchMedia;
	g.matchMedia = (_query: string) => ({ matches: true });
	if (!hadRaf) g.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0);
});
afterEach(() => {
	cleanup?.();
	cleanup = null;
	g.matchMedia = savedMatchMedia;
	if (!hadRaf) delete g.requestAnimationFrame;
});

type DomTextarea = InstanceType<typeof win.HTMLTextAreaElement>;

interface Sent {
	text: string;
	images: readonly string[] | undefined;
	richText: readonly RichTextPart[] | undefined;
}

function fakeCall(): { session: CallSession; say(text: string): void; muted: boolean[] } {
	let listener: ((ev: CallTranscriptEvent) => void) | null = null;
	const muted: boolean[] = [];
	const session = {
		state: { phase: "listening", error: null, partial: "", lastFinal: "", muted: false },
		subscribe: () => () => {},
		onTranscript(l: (ev: CallTranscriptEvent) => void) {
			listener = l;
			return () => {
				listener = null;
			};
		},
		onLevel: () => () => {},
		setMuted(m: boolean) {
			muted.push(m);
		},
	} as unknown as CallSession;
	return {
		session,
		muted,
		say(text) {
			listener?.({ kind: "partial", text });
			listener?.({ kind: "final", text });
		},
	};
}

const IMAGE = "data:image/png;base64,iVBORw0KGgo=";
const BIG = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n");

async function mount(images: readonly string[]) {
	const sent: Sent[] = [];
	// One object for every render: a new one would restore the draft again on each rerender.
	const restored = images.length > 0 ? { text: "", images } : null;
	const slot = win.document.createElement("div");
	slot.id = "call-bar-slot";
	win.document.body.appendChild(slot);
	const container = win.document.createElement("div");
	win.document.body.appendChild(container);
	const root = createRoot(container as unknown as HTMLElement);
	cleanup = () => {
		act(() => root.unmount());
		container.remove();
		slot.remove();
	};
	const call = fakeCall();
	const render = async (session: CallSession | null) => {
		await act(async () => {
			root.render(
				<Composer
					busy={false}
					commands={[]}
					onSend={(text, _mode, imgs, richText) => {
						sent.push({ text, images: imgs, richText });
					}}
					onAbort={() => {}}
					restoredDraft={restored}
					call={{ session, onToggle: () => {}, interrupt: async () => [] }}
				/>,
			);
		});
	};
	await render(null);
	const ta = container.querySelector(".cmp-textarea") as DomTextarea;
	const chips = () => container.querySelectorAll(".cmp-images > *").length;
	return {
		sent,
		ta,
		chips,
		container,
		slot,
		call,
		startCall: () => render(call.session),
		say: (text: string) => act(async () => call.say(text)),
		// The grace timer sends the box once speech has paused.
		waitGrace: () => act(async () => void (await Bun.sleep(CALL_GRACE_MS + 100))),
		hangUp: () => render(null),
	};
}

async function paste(ta: DomTextarea, text: string): Promise<void> {
	await act(async () => {
		const event = new win.Event("paste", { bubbles: true, cancelable: true });
		Object.defineProperty(event, "clipboardData", { value: { items: [], getData: () => text } });
		ta.dispatchEvent(event);
		await Bun.sleep(10);
	});
}

describe("Composer call mode attachments", () => {
	test("a spoken message carries the image waiting in the box, and the box empties", async () => {
		const c = await mount([IMAGE]);
		await c.startCall();
		await c.say("what is in this picture");
		await c.waitGrace();
		await c.hangUp();
		expect(c.sent).toEqual([{ text: "what is in this picture", images: [IMAGE], richText: undefined }]);
		expect(c.chips()).toBe(0);
	});

	test("a spoken message carries a collapsed paste as text and as a paste atom", async () => {
		const c = await mount([]);
		await paste(c.ta, BIG);
		await c.startCall();
		await c.say("review this log");
		await c.waitGrace();
		await c.hangUp();
		expect(c.sent).toHaveLength(1);
		expect(c.sent[0]!.text).toBe(`review this log\n\n${BIG}`);
		expect(c.sent[0]!.richText).toEqual([
			"review this log",
			"\n\n",
			{ type: "paste", n: 1, content: BIG, wrapped: true },
		]);
		expect(c.chips()).toBe(0);
	});

	test("hang-up leaves unsent speech in the box with its image", async () => {
		const c = await mount([IMAGE]);
		await c.startCall();
		await c.say("not yet");
		await c.hangUp();
		expect(c.sent).toEqual([]);
		expect(c.ta.value).toBe("not yet");
		expect(c.chips()).toBe(1);
	});

	test("the call bar floats in the header slot, not the composer, and mute reaches the session", async () => {
		const c = await mount([]);
		await c.startCall();
		expect(c.container.querySelector(".cmp-callbar")).toBeNull();
		const mute = c.slot.querySelector(".cmp-callbar-mute") as unknown as { click(): void } | null;
		expect(mute).not.toBeNull();
		await act(async () => mute!.click());
		expect(c.call.muted).toEqual([true]);
		await c.hangUp();
		expect(c.slot.querySelector(".cmp-callbar")).toBeNull();
	});
});
