import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Server } from "bun";
import { createServer } from "../src/server/index";
import type { RelayData } from "../src/server/relay";
import { authFixture } from "./auth-fixture";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d]);

const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), "file-route-test-"));
const registryDir = path.join(tmpBase, "registry");
const distDir = path.join(tmpBase, "dist");
fs.mkdirSync(registryDir, { recursive: true });
fs.mkdirSync(distDir, { recursive: true });

// A directory outside every allowed root: under the package, not tmp, with no live sessions registered.
const outsideDir = fs.mkdtempSync(path.join(import.meta.dir, ".file-route-outside-"));

let server: Server<RelayData>;
let base: string;
let bearer: { authorization: string };

function get(p: string, headers: Record<string, string> = bearer): Promise<Response> {
	return fetch(`${base}/api/file?path=${encodeURIComponent(p)}`, { headers });
}

beforeAll(async () => {
	fs.writeFileSync(path.join(tmpBase, "ok.png"), PNG);
	fs.writeFileSync(path.join(tmpBase, "fake.png"), "just text, not an image");
	fs.writeFileSync(path.join(tmpBase, "pic.svg"), '\uFEFF  <svg xmlns="http://www.w3.org/2000/svg"></svg>');
	fs.writeFileSync(path.join(outsideDir, "out.png"), PNG);
	fs.symlinkSync(path.join(outsideDir, "out.png"), path.join(tmpBase, "link.png"));
	const fixture = await authFixture(tmpBase);
	bearer = fixture.bearer;
	server = createServer({ auth: fixture.auth, registryDir, host: "127.0.0.1", port: 0, distDir });
	base = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
	server?.stop(true);
	fs.rmSync(tmpBase, { recursive: true, force: true });
	fs.rmSync(outsideDir, { recursive: true, force: true });
});

describe("GET /api/file", () => {
	it("rejects requests without a session key", async () => {
		expect((await get(path.join(tmpBase, "ok.png"), {})).status).toBe(401);
	});

	it("rejects relative paths", async () => {
		expect((await get("ok.png")).status).toBe(400);
	});

	it("rejects files outside the allowed roots", async () => {
		expect((await get(path.join(outsideDir, "out.png"))).status).toBe(403);
	});

	it("rejects a symlink in tmp that points outside", async () => {
		expect((await get(path.join(tmpBase, "link.png"))).status).toBe(403);
	});

	it("rejects an image extension with non-image content", async () => {
		expect((await get(path.join(tmpBase, "fake.png"))).status).toBe(403);
	});

	it("returns 404 for a missing file", async () => {
		expect((await get(path.join(tmpBase, "missing.png"))).status).toBe(404);
	});

	it("serves a png with its content type", async () => {
		const res = await get(path.join(tmpBase, "ok.png"));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/png");
		expect(res.headers.get("x-content-type-options")).toBe("nosniff");
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(PNG);
	});

	it("serves svg under a sandbox CSP", async () => {
		const res = await get(path.join(tmpBase, "pic.svg"));
		expect(res.status).toBe(200);
		expect(res.headers.get("content-type")).toBe("image/svg+xml");
		expect(res.headers.get("content-security-policy")).toBe("sandbox");
	});
});
