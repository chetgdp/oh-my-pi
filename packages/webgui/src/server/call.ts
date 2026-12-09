import type { Server, ServerWebSocket, WebSocketHandler } from "bun";
import { WS_PROTOCOL } from "./auth";
import { type RelayData, relayWebSocketHandler } from "./relay";

// ---------------------------------------------------------------------------
// Call mode: transparent pipe between the browser and a local speech-to-text
// server (`tstt serve`). No transcription logic lives here.
// ---------------------------------------------------------------------------

export const CALL_PATH = "/ws/call";
export const DEFAULT_STT_URL = "ws://127.0.0.1:8766/ws";

export interface CallData {
	kind: "call";
	upstream?: WebSocket;
	/** Browser frames received before the upstream socket opened. */
	queued?: (string | Uint8Array)[];
	socket?: CallSocket;
}

/** Per-socket data for every WebSocket the daemon accepts, dispatched by `kind`. */
export type SocketData = RelayData | CallData;

type CallSocket = ServerWebSocket<CallData>;

// A phone that drops off (app swiped away, network change) can leave its socket open for
// minutes, and tstt serves one session, so the newest call replaces the old one.
let activeCall: CallData | null = null;
/** Resolves once the replaced call's tstt session has closed; tstt refuses a second session. */
let released: Promise<void> = Promise.resolve();

/**
 * Upgrade `GET /ws/call`. Returns `null` when the path does not match, a `Response`
 * on refusal, and `undefined` once upgraded.
 */
export function upgradeCall(req: Request, url: URL, server: Server<SocketData>): Response | null | undefined {
	if (url.pathname !== CALL_PATH) return null;
	if (activeCall) {
		const old = activeCall;
		activeCall = null;
		const upstream = old.upstream;
		if (upstream && upstream.readyState !== WebSocket.CLOSED) {
			const { promise, resolve } = Promise.withResolvers<void>();
			upstream.addEventListener("close", () => resolve());
			released = promise;
			upstream.close(1000, "replaced");
		}
		if (old.socket) closeBrowser(old.socket, 4000, "replaced by a newer call");
	}
	const data: CallData = { kind: "call", queued: [] };
	// Same subprotocol rule as the relay: select only the fixed protocol, never echo the key.
	const offered = req.headers.get("sec-websocket-protocol");
	const ok = offered?.split(",").some(p => p.trim() === WS_PROTOCOL)
		? server.upgrade(req, { data, headers: { "Sec-WebSocket-Protocol": WS_PROTOCOL } })
		: server.upgrade(req, { data });
	if (!ok) return new Response("upgrade failed", { status: 500 });
	activeCall = data;
	return undefined;
}

function closeBrowser(ws: CallSocket, code: number, reason: string): void {
	if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close(code, reason);
}

/** Close codes a server may not send itself (1005/1006/1015) map to a plain close. */
function sendableCode(code: number): number {
	return code === 1000 ||
		(code >= 1001 && code <= 1014 && code !== 1005 && code !== 1006) ||
		(code >= 3000 && code <= 4999)
		? code
		: 1000;
}

export const callWebSocketHandler: WebSocketHandler<CallData> = {
	open(ws) {
		ws.data.socket = ws;
		void released.then(() => {
			if (activeCall !== ws.data) return;
			connectUpstream(ws);
		});
	},

	message(ws, message) {
		const frame = typeof message === "string" ? message : new Uint8Array(message);
		const upstream = ws.data.upstream;
		if (upstream?.readyState === WebSocket.OPEN) upstream.send(frame);
		else ws.data.queued?.push(frame);
	},

	close(ws, code, reason) {
		if (activeCall === ws.data) activeCall = null;
		ws.data.socket = undefined;
		ws.data.queued = undefined;
		const upstream = ws.data.upstream;
		ws.data.upstream = undefined;
		if (upstream && upstream.readyState !== WebSocket.CLOSED && upstream.readyState !== WebSocket.CLOSING) {
			upstream.close(sendableCode(code), reason);
		}
	},
};

function connectUpstream(ws: CallSocket): void {
	// Origin-less client: tstt accepts loopback clients without an Origin header.
	const upstream = new WebSocket(process.env.WEBGUI_STT_URL || DEFAULT_STT_URL);
	upstream.binaryType = "arraybuffer";
	ws.data.upstream = upstream;
	let opened = false;
	upstream.addEventListener("open", () => {
		opened = true;
		const queued = ws.data.queued;
		ws.data.queued = undefined;
		if (queued) for (const frame of queued) upstream.send(frame);
	});
	upstream.addEventListener("message", ev => {
		const payload = ev.data;
		if (typeof payload === "string") ws.send(payload);
		else ws.send(new Uint8Array(payload as ArrayBuffer));
	});
	upstream.addEventListener("error", () => {
		if (!opened) closeBrowser(ws, 1011, "stt unavailable");
	});
	upstream.addEventListener("close", ev => {
		ws.data.upstream = undefined;
		if (!opened) closeBrowser(ws, 1011, "stt unavailable");
		else closeBrowser(ws, sendableCode(ev.code), ev.reason);
	});
}

type AnySocket = ServerWebSocket<SocketData>;

function isCall(ws: AnySocket): ws is ServerWebSocket<CallData> {
	return ws.data.kind === "call";
}

/** The daemon's single Bun.serve websocket handler: routes call sockets and relay sockets. */
export const daemonWebSocketHandler: WebSocketHandler<SocketData> = {
	perMessageDeflate: relayWebSocketHandler.perMessageDeflate,
	open(ws) {
		if (isCall(ws)) callWebSocketHandler.open!(ws);
		else relayWebSocketHandler.open!(ws as ServerWebSocket<RelayData>);
	},
	message(ws, message) {
		if (isCall(ws)) return callWebSocketHandler.message!(ws, message);
		return relayWebSocketHandler.message!(ws as ServerWebSocket<RelayData>, message);
	},
	drain(ws) {
		if (!isCall(ws)) relayWebSocketHandler.drain!(ws as ServerWebSocket<RelayData>);
	},
	close(ws, code, reason) {
		if (isCall(ws)) callWebSocketHandler.close!(ws, code, reason);
		else relayWebSocketHandler.close!(ws as ServerWebSocket<RelayData>, code, reason);
	},
};
