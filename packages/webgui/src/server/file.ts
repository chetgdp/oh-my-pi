import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { listLiveSessions } from "./live";
import type { DaemonOptions } from "./options";

const MAX_BYTES = 20 * 1024 * 1024;
const SNIFF_BYTES = 512;

const TYPES: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".svg": "image/svg+xml",
};

function startsWith(buf: Uint8Array, sig: number[], offset = 0): boolean {
	if (buf.length < offset + sig.length) return false;
	return sig.every((b, i) => buf[offset + i] === b);
}

function magicMatches(type: string, head: Uint8Array): boolean {
	switch (type) {
		case "image/png":
			return startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
		case "image/jpeg":
			return startsWith(head, [0xff, 0xd8, 0xff]);
		case "image/gif":
			return startsWith(head, [0x47, 0x49, 0x46, 0x38]);
		case "image/webp":
			return startsWith(head, [0x52, 0x49, 0x46, 0x46]) && startsWith(head, [0x57, 0x45, 0x42, 0x50], 8);
		case "image/svg+xml": {
			const text = new TextDecoder()
				.decode(head)
				.replace(/^\uFEFF/, "")
				.trimStart();
			return text.startsWith("<svg") || text.startsWith("<?xml");
		}
		default:
			return false;
	}
}

async function realpathOrNull(p: string): Promise<string | null> {
	try {
		return await fs.realpath(p);
	} catch {
		return null;
	}
}

async function allowedRoots(opts: DaemonOptions): Promise<string[]> {
	const sessions = await listLiveSessions(opts);
	const candidates = [os.tmpdir(), "/tmp", ...sessions.map(s => s.cwd).filter((c): c is string => !!c)];
	const roots = await Promise.all(candidates.map(realpathOrNull));
	return roots.filter((r): r is string => r !== null);
}

function isInside(file: string, root: string): boolean {
	const rel = path.relative(root, file);
	return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function forbidden(): Response {
	return Response.json({ error: "forbidden" }, { status: 403 });
}

/** Serves a local image to an authenticated client; confined to tmp dirs and live session cwds. */
export async function handleFileRequest(req: Request, url: URL, opts: DaemonOptions): Promise<Response | null> {
	if (req.method !== "GET" || url.pathname !== "/api/file") return null;
	const requested = url.searchParams.get("path");
	if (!requested || !path.isAbsolute(requested)) {
		return Response.json({ error: "absolute path required" }, { status: 400 });
	}
	// Resolve symlinks before the root check so a link inside tmp cannot reach outside it.
	let real: string;
	try {
		real = await fs.realpath(requested);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") {
			return Response.json({ error: "not found" }, { status: 404 });
		}
		return forbidden();
	}
	const roots = await allowedRoots(opts);
	if (!roots.some(root => isInside(real, root))) return forbidden();
	const type = TYPES[path.extname(real).toLowerCase()];
	if (!type) return forbidden();

	const file = Bun.file(real);
	let size: number;
	try {
		const stat = await file.stat();
		if (!stat.isFile()) return forbidden();
		size = stat.size;
	} catch {
		return Response.json({ error: "not found" }, { status: 404 });
	}
	if (size > MAX_BYTES) return Response.json({ error: "file too large" }, { status: 413 });
	const head = new Uint8Array(await file.slice(0, SNIFF_BYTES).arrayBuffer());
	if (!magicMatches(type, head)) return forbidden();

	const headers: Record<string, string> = {
		"Content-Type": type,
		"Cache-Control": "private, max-age=60",
		"X-Content-Type-Options": "nosniff",
	};
	// SVG can carry script; sandbox keeps it inert if opened directly.
	if (type === "image/svg+xml") headers["Content-Security-Policy"] = "sandbox";
	return new Response(file, { headers });
}
