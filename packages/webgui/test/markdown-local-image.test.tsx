import "./dom-setup";
import { win } from "./dom-setup";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createAuthStore } from "../src/lib/auth";
import { LocalFileContext, localFileFetcher } from "../src/lib/local-file";
// Exception: react-dom/client and components must be imported after dom-setup initializes globalThis window and events
const { createRoot } = await import("react-dom/client");
const { act } = await import("react");
const { Markdown, renderMarkdown } = await import("../src/components/transcript/Markdown");

function parse(html: string) {
	const div = win.document.createElement("div");
	div.innerHTML = html;
	return div;
}

describe("Markdown images", () => {
	it("renders a lone local img line as a placeholder with escaped alt", () => {
		const div = parse(renderMarkdown('<img src="/tmp/a b.png" alt="x &quot;&lt;y&gt;">'));
		const img = div.querySelector("img");
		expect(img?.getAttribute("data-local-src")).toBe("/tmp/a b.png");
		expect(img?.getAttribute("alt")).toBe('x "<y>');
		expect(img?.hasAttribute("src")).toBe(false);
		expect(div.querySelectorAll("img").length).toBe(1);
	});

	it("renders https and markdown image syntax with a real src", () => {
		const div = parse(renderMarkdown('<img src="https://e.com/a.png" alt="a">\n\n![b](/var/x.png)'));
		const imgs = div.querySelectorAll("img");
		expect(imgs[0].getAttribute("src")).toBe("https://e.com/a.png");
		expect(imgs[1].getAttribute("data-local-src")).toBe("/var/x.png");
		expect(imgs[1].getAttribute("alt")).toBe("b");
	});

	it("drops unsafe schemes and extra attributes", () => {
		for (const src of [
			'<img src="javascript:alert(1)">',
			'<img src="file:///etc/passwd">',
			'<img src="rel.png">',
			"![x](javascript:alert(1))",
		]) {
			expect(parse(renderMarkdown(src)).querySelector("img")).toBeNull();
		}
		const div = parse(renderMarkdown('<img src="/tmp/a.png" onerror="alert(1)" alt="a">'));
		const img = div.querySelector("img");
		expect(img?.getAttribute("onerror")).toBeNull();
		expect(parse(renderMarkdown('<img onerror="alert(1)" src=x>')).querySelector("[onerror]")).toBeNull();
	});

	it("keeps other HTML escaped", () => {
		const div = parse(renderMarkdown('<iframe src="/tmp/a.html"></iframe>\n\n<div><img src="/tmp/a.png"></div>'));
		expect(div.querySelector("iframe")).toBeNull();
		expect(div.querySelector("img")).toBeNull();
		expect(div.textContent).toContain("<iframe");
	});
});

describe("local image hydration", () => {
	let restore: (() => void)[] = [];
	afterEach(() => {
		for (const r of restore) r();
		restore = [];
	});

	it("fetches with the bearer once and sets a blob src", async () => {
		const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(
			(async () => new Response(new Blob([new Uint8Array([1])], { type: "image/png" }))) as unknown as typeof fetch,
		);
		const urlSpy = spyOn(URL, "createObjectURL").mockReturnValue("blob:fake");
		const revokeSpy = spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
		restore.push(
			() => fetchSpy.mockRestore(),
			() => urlSpy.mockRestore(),
			() => revokeSpy.mockRestore(),
		);
		const storage = new Map<string, string>();
		storage.set("webgui.auth", JSON.stringify({ "https://h": { token: "tok", expiresAt: Date.now() + 1e6 } }));
		const auth = createAuthStore({
			storage: {
				getItem: k => storage.get(k) ?? null,
				setItem: (k, v) => void storage.set(k, v),
			},
			origin: "https://page",
		});
		const fetchFile = localFileFetcher("https://h", auth.fetcherFor("https://h"));
		const container = win.document.createElement("div");
		win.document.body.appendChild(container);
		const root = createRoot(container as unknown as HTMLElement);
		const view = (text: string) => (
			<LocalFileContext.Provider value={fetchFile}>
				<Markdown text={text} />
			</LocalFileContext.Provider>
		);
		const text = 'intro\n\n<img src="/tmp/p.png" alt="p">\n\ntail';
		try {
			await act(async () => root.render(view(text)));
			await act(async () => root.render(view(`${text} more`)));
			const img = container.querySelector("img.tr-md-img");
			expect(img?.getAttribute("src")).toBe("blob:fake");
			expect(fetchSpy).toHaveBeenCalledTimes(1);
			const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
			expect(url).toBe(`https://h/api/file?path=${encodeURIComponent("/tmp/p.png")}`);
			expect(new Headers(init.headers).get("Authorization")).toBe("Bearer tok");
		} finally {
			await act(async () => root.unmount());
			container.remove();
		}
		expect(revokeSpy).toHaveBeenCalledWith("blob:fake");
	});
});
