import index from "../../index.html";
import type { Server } from "bun";
import { daemonWebSocketHandler, type SocketData, upgradeCall } from "./call";
import type { DaemonOptions } from "./options";
import { handleLiveRequest, invalidateLiveSessions, resolveLiveEndpoint } from "./live";
import { handlePastRequest, invalidatePastSessions } from "./past";
import { handleLaunchRequest } from "./launch";
import { handleShutdownRequest } from "./shutdown";
import { handleExportRequest } from "./export";
import { handleDirsRequest } from "./dirs";
import { handleCompleteRequest } from "./complete";
import { handleShaderDumpRequest } from "./shader-dump";
import { handleFileRequest } from "./file";
import { upgradeRelay } from "./relay";
import { serveStatic } from "./static";
import { handleAppRequest, loadMountedApps } from "./apps";
import { corsHeaders, preflightResponse, validateHostAndOrigin } from "./security";
import { AuthStore, defaultAuthFile, requestToken } from "./auth";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";
import * as path from "node:path";

export async function handleRequest(
	req: Request,
	opts: DaemonOptions,
	server?: Server<SocketData>,
	distDir?: string,
): Promise<Response | undefined> {
	const sec = validateHostAndOrigin(req, { allowedHosts: opts.allowedHosts });
	if (!sec.valid) {
		return new Response(sec.reason ?? "forbidden", { status: sec.status ?? 403 });
	}
	const { pathname } = new URL(req.url);
	const isApi = pathname.startsWith("/api/");
	const isWs = pathname.startsWith("/ws/");
	if (!isApi && !isWs) {
		return routeRequest(req, opts, server, distDir);
	}
	if (isApi && req.method === "OPTIONS") {
		return preflightResponse(req);
	}
	let res: Response | undefined;
	if (opts.noAuth) {
		res = await routeRequest(req, opts, server, distDir);
	} else if (pathname === "/api/login") {
		res = await handleLogin(req, opts.auth, server);
	} else {
		const token = requestToken(req, isWs);
		if (!opts.auth || !token || !opts.auth.verifyToken(token)) {
			res = Response.json({ error: "unauthorized" }, { status: 401 });
		} else if (pathname === "/api/logout" && req.method === "POST") {
			await opts.auth.revokeToken(token);
			res = new Response(null, { status: 204 });
		} else {
			res = await routeRequest(req, opts, server, distDir);
		}
	}
	if (res && isApi) {
		for (const [name, value] of Object.entries(corsHeaders(req))) res.headers.set(name, value);
	}
	return res;
}

async function handleLogin(
	req: Request,
	auth: AuthStore | undefined,
	server: Server<SocketData> | undefined,
): Promise<Response> {
	if (req.method !== "POST") return new Response("method not allowed", { status: 405 });
	if (!auth) return Response.json({ error: "invalid password" }, { status: 401 });
	const ip = server?.requestIP(req)?.address ?? "unknown";
	const wait = auth.retryAfterMs(ip);
	if (wait > 0) {
		return Response.json(
			{ error: "rate limited" },
			{
				status: 429,
				headers: { "Retry-After": String(Math.ceil(wait / 1000)), "Access-Control-Expose-Headers": "Retry-After" },
			},
		);
	}
	let password: unknown;
	try {
		password = ((await req.json()) as { password?: unknown } | null)?.password;
	} catch {
		return Response.json({ error: "invalid body" }, { status: 400 });
	}
	if (typeof password !== "string" || !(await auth.verifyPassword(password))) {
		auth.recordFailure(ip);
		return Response.json({ error: "invalid password" }, { status: 401 });
	}
	auth.recordSuccess(ip);
	return Response.json(await auth.issueToken());
}

async function routeRequest(
	req: Request,
	opts: DaemonOptions,
	server: Server<SocketData> | undefined,
	distDir: string | undefined,
): Promise<Response | undefined> {
	const url = new URL(req.url);
	const { pathname } = url;
	if (req.method === "GET" && pathname === "/healthz") {
		return new Response("ok");
	}

	// API routes -- order matters: more specific patterns first.
	if (pathname === "/api/live") {
		return (await handleLiveRequest(req, url, opts)) ?? new Response("not found", { status: 404 });
	}

	if (pathname === "/api/dirs") {
		return (await handleDirsRequest(req, url)) ?? new Response("not found", { status: 404 });
	}

	if (pathname === "/api/file") {
		return (await handleFileRequest(req, url, opts)) ?? new Response("not found", { status: 404 });
	}

	if (pathname === "/api/shader-dump") {
		return (await handleShaderDumpRequest(req, url)) ?? new Response("not found", { status: 404 });
	}

	if (
		pathname === "/api/launch" ||
		pathname === "/api/overlays" ||
		(pathname.startsWith("/api/past/") && pathname.endsWith("/resume"))
	) {
		return (await handleLaunchRequest(req, url, opts)) ?? new Response("not found", { status: 404 });
	}

	if (pathname.startsWith("/api/past")) {
		return (await handlePastRequest(req, url, opts)) ?? new Response("not found", { status: 404 });
	}

	if (pathname.startsWith("/api/live/") && pathname.endsWith("/complete")) {
		return (await handleCompleteRequest(req, url, opts)) ?? new Response("not found", { status: 404 });
	}

	if (pathname.startsWith("/api/live/") && pathname.endsWith("/shutdown")) {
		const res = await handleShutdownRequest(req, url, opts);
		invalidateLiveSessions();
		invalidatePastSessions();
		return res ?? new Response("not found", { status: 404 });
	}

	if (pathname.startsWith("/api/live/") && pathname.endsWith("/export")) {
		return (await handleExportRequest(req, url, opts)) ?? new Response("not found", { status: 404 });
	}

	// App-mounted routes (/api/<name>/* and /<name>/*)
	if (opts.mounts && opts.mounts.size > 0) {
		const appRes = await handleAppRequest(req, url, opts.mounts);
		if (appRes !== null) {
			return appRes;
		}
	}
	// Call mode (before the relay, whose /ws/:instanceId pattern would match "call").
	if (server) {
		const callRes = upgradeCall(req, url, server);
		if (callRes !== null) return callRes;
	}

	// WebSocket relay
	if (pathname.startsWith("/ws/") && server) {
		const resolve = (id: string) => resolveLiveEndpoint(id, opts);
		const result = await upgradeRelay(req, url, server, resolve);
		if (result === null) {
			// Path didn't match; fall through to static.
		} else {
			return result;
		}
	}

	// Static files / SPA fallback
	if (distDir && (req.method === "GET" || req.method === "HEAD")) {
		return serveStatic(req, distDir);
	}

	return new Response("not found", { status: 404 });
}

export function createServer(
	opts: DaemonOptions & {
		host: string;
		port: number;
		distDir: string;
	},
): Server<SocketData> {
	const isDev = process.env.WEBGUI_DEV === "1";

	if (isDev) {
		return Bun.serve({
			hostname: opts.host,
			port: opts.port,
			development: true,
			idleTimeout: 30,
			routes: {
				"/api/*": async (req, server) => {
					return (await handleRequest(req, opts, server)) ?? new Response("not found", { status: 404 });
				},
				"/ws/*": (req, server) => {
					return handleRequest(req, opts, server);
				},
				"/healthz": async (req, server) => {
					return (await handleRequest(req, opts, server)) ?? new Response("not found", { status: 404 });
				},
				"/*": index,
			},
			websocket: daemonWebSocketHandler,
		});
	}

	return Bun.serve({
		hostname: opts.host,
		port: opts.port,
		idleTimeout: 30,
		fetch(req, server) {
			return handleRequest(req, opts, server, opts.distDir);
		},
		websocket: daemonWebSocketHandler,
	});
}

export function defaultAppsConfigFile(): string {
	return path.join(getBaseConfigRoot(), "webgui", "apps.json");
}

export async function initServerOptions(
	opts: DaemonOptions & { host: string; port: number; distDir: string },
): Promise<DaemonOptions & { host: string; port: number; distDir: string }> {
	if (!opts.mounts) {
		const configFile = opts.appsConfigFile ?? defaultAppsConfigFile();
		opts.mounts = await loadMountedApps(configFile, opts);
	}
	return opts;
}

if (import.meta.main) {
	const host = process.env.HOST ?? "127.0.0.1";
	const port = Number(process.env.PORT ?? 42049);
	const distDir = new URL("../../dist", import.meta.url).pathname;
	const noAuth = process.env.WEBGUI_NO_AUTH === "1";
	let auth: AuthStore | undefined;
	if (noAuth) {
		console.warn(
			"WARNING: WEBGUI_NO_AUTH=1, login is DISABLED. Anyone who can reach this server can run commands as you.",
		);
	} else {
		auth = await AuthStore.load(defaultAuthFile());
		if (!auth.hasPassword) {
			console.error(
				`webgui: no password set (${auth.file}).\nSet one with: bun --cwd=packages/webgui run passwd\nOr start with WEBGUI_NO_AUTH=1 to run without login (not recommended).`,
			);
			process.exit(1);
		}
	}
	const resolvedOpts = await initServerOptions({ host, port, distDir, auth, noAuth });
	const server = createServer(resolvedOpts);
	console.log(`webgui server listening on http://${server.hostname}:${server.port}`);
}
