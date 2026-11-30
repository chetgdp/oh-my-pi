/**
 * Host link listener (cheisms/hostlink/SPEC.md 3.1, 6.1-6.5).
 *
 * One connection per message. The address check runs before anything else,
 * then the mutual handshake, then the text reaches the injected admission
 * boundary. The listener owns the deadline, the refusal log, and the
 * programming-error assertions.
 *
 * `startListener` binds exactly once per call. There is no retry: `/hostlink
 * on` calls it again after a stop (SPEC 6.1, D3).
 */

import { type ClockTimer } from "./clock";
import { isTailnetIpv4 } from "./address";
import { assertLink, HostlinkAssertionError } from "./assert";
import { computeListenerMac, computeMsgMac, computeReceiptMac, macsEqual } from "./crypto";
import { RefusalLog } from "./log";
import {
	checkText,
	encodeFrame,
	hexToToken,
	LineBuffer,
	MAX_FRAME_BYTES,
	parseFrame,
	type ReceiptStatus,
} from "./protocol";
import {
	CLOSE_TIMEOUT_SECONDS,
	CONNECTION_DEADLINE_MS,
	LOG_LIMIT,
	LOG_WINDOW_MS,
	type HostlinkEnv,
	systemEnv,
} from "./seams";
import { LinkStateMachine } from "./state-machine";
import { SocketWriter } from "./writer";

/**
 * Resolves only after the session admitted the message; rejects when it
 * provably did not. The listener never reports `accepted` for a failed call.
 */
export type Deliver = (text: string) => Promise<void>;

export interface ListenerOptions {
	token: Buffer;
	peerAddress: string;
	port: number;
	/** Bind address from `tailscale ip -4`; the listener binds only this. */
	listenerAddress: string;
	deliver: Deliver;
	log?: (line: string) => void;
	notice?: (message: string) => void;
}

export interface HostlinkListener {
	readonly port: number;
	readonly address: string;
	isInOperation(): boolean;
	stop(): void;
}

export type StartResult =
	| { ok: true; listener: HostlinkListener }
	| { ok: false; reason: "assertion" | "bind" | "peer_address" };

interface Connection {
	socket: Bun.Socket;
	state: LinkStateMachine;
	writer: SocketWriter;
	buffer: LineBuffer;
	deadline: ClockTimer;
	source: string;
	cnonce?: Buffer;
	snonce?: Buffer;
	text?: string;
	ended: boolean;
	injecting: boolean;
}

type LineOutcome = "continue" | "inject";

export function startListener(options: ListenerOptions): StartResult {
	return startListenerWithEnv(systemEnv, options);
}

/** Test seam: production wiring cannot select another environment. */
export function startListenerWithEnv(env: HostlinkEnv, options: ListenerOptions): StartResult {
	const notice = options.notice ?? (() => {});
	const log = options.log ?? (() => {});

	try {
		assertLink(options.token.length === 32, "token_length");
		assertLink(isTailnetIpv4(options.listenerAddress), "bind_address");
	} catch (error) {
		notice(`hostlink off: assertion ${assertionCode(error)}`);
		return { ok: false, reason: "assertion" };
	}
	if (!isTailnetIpv4(options.peerAddress)) {
		notice("hostlink off: peer address is not a tailnet address");
		return { ok: false, reason: "peer_address" };
	}
	if (options.peerAddress === options.listenerAddress) {
		notice("hostlink off: peer address is the local address");
		return { ok: false, reason: "peer_address" };
	}

	const refusalLog = new RefusalLog(env, log, LOG_LIMIT, LOG_WINDOW_MS);
	const connections = new Map<Bun.Socket, Connection>();
	// Sockets past `end()` still need drain before their last frame is whole.
	interface ClosingSocket {
		writer: SocketWriter | undefined;
		grace: Timer;
	}
	const closing = new Map<Bun.Socket, ClosingSocket>();
	let active: Connection | null = null;
	let stopped = false;
	let server: Bun.TCPSocketListener<undefined>;

	function assertionCode(error: unknown): string {
		return error instanceof HostlinkAssertionError ? error.code : "internal";
	}

	function failAssertion(error: unknown): void {
		if (stopped) return;
		notice(`hostlink off: assertion ${assertionCode(error)}`);
		stop();
	}

	function finalize(connection: Connection): void {
		if (connection.ended) return;
		connection.ended = true;
		env.clearTimeout(connection.deadline);
		connection.state.close();
		connections.delete(connection.socket);
		if (active === connection) active = null;
	}

	/**
	 * No grace period: a refused socket must not hold an fd. The peer gets a
	 * reset instead of a FIN, which is fine for a connection with no reply.
	 */
	function terminateSocket(socket: Bun.Socket): void {
		try {
			socket.terminate();
		} catch {
			// Already closed.
		}
	}

	/**
	 * A peer-only reply (busy) needs the frame delivered; keep the closing
	 * sockets bounded. Bun's socket timeout does not fire after FIN, so the
	 * force-close uses a wall-clock timer (the 5 s deadline uses the env clock).
	 */
	const MAX_CLOSING_SOCKETS = 64;
	const CLOSE_GRACE_MS = CLOSE_TIMEOUT_SECONDS * 1000;
	function untrackClosing(socket: Bun.Socket): ClosingSocket | undefined {
		const tracked = closing.get(socket);
		if (tracked !== undefined) {
			clearTimeout(tracked.grace);
			closing.delete(socket);
		}
		return tracked;
	}

	function trackClosing(socket: Bun.Socket, writer: SocketWriter | undefined): void {
		if (closing.has(socket)) return;
		const grace = setTimeout(() => {
			closing.delete(socket);
			terminateSocket(socket);
		}, CLOSE_GRACE_MS);
		closing.set(socket, { writer, grace });
		while (closing.size > MAX_CLOSING_SOCKETS) {
			const oldest = closing.keys().next().value;
			if (oldest === undefined) break;
			untrackClosing(oldest);
			terminateSocket(oldest);
		}
	}

	function closeRawSocket(socket: Bun.Socket): void {
		try {
			socket.end();
			socket.timeout(CLOSE_TIMEOUT_SECONDS);
		} catch {
			terminateSocket(socket);
			return;
		}
		trackClosing(socket, undefined);
	}

	/** Flush queued frames, send FIN, and force the close if the peer stalls. */
	function closeConnection(connection: Connection): void {
		if (connection.ended) return;
		finalize(connection);
		trackClosing(connection.socket, connection.writer);
		connection.writer.end();
	}

	function abortConnection(connection: Connection): void {
		if (connection.ended) return;
		finalize(connection);
		terminateSocket(connection.socket);
	}

	function refuse(connection: Connection, reason: string): void {
		refusalLog.record(reason, connection.source);
		if (connection.ended) return;
		connection.writer.write(encodeFrame({ type: "error", code: "refused" }));
		closeConnection(connection);
	}

	function sendError(connection: Connection, code: "invalid_text"): void {
		refusalLog.record(code, connection.source);
		if (connection.ended) return;
		connection.writer.write(encodeFrame({ type: "error", code }));
		closeConnection(connection);
	}

	function handleLine(connection: Connection, bytes: Uint8Array): LineOutcome {
		if (connection.state.state === "ADDR_OK") {
			const parsed = parseFrame(bytes);
			if (!parsed.ok || parsed.frame.type !== "hello") {
				refuse(connection, "hello");
				return "continue";
			}
			connection.cnonce = hexToToken(parsed.frame.cnonce);
			assertLink(connection.cnonce.length === 32, "nonce_length");
			connection.state.transition("HELLO_RECEIVED");
			const snonce = env.nonce();
			assertLink(snonce.length === 32, "nonce_length");
			connection.snonce = snonce;
			const mac = computeListenerMac(options.token, options.listenerAddress, connection.cnonce, snonce);
			connection.state.transition("CHALLENGE_SENT");
			connection.writer.write(
				encodeFrame({ type: "challenge", snonce: snonce.toString("hex"), mac: mac.toString("hex") }),
			);
			return "continue";
		}

		assertLink(connection.state.state === "CHALLENGE_SENT", "state");
		const parsed = parseFrame(bytes);
		if (!parsed.ok || parsed.frame.type !== "msg") {
			refuse(connection, "msg");
			return "continue";
		}
		const mac = hexToToken(parsed.frame.mac);
		assertLink(mac.length === 32, "mac_length");
		const expected = computeMsgMac(
			options.token,
			options.listenerAddress,
			connection.snonce!,
			connection.cnonce!,
			parsed.frame.text,
		);
		if (!macsEqual(mac, expected)) {
			refuse(connection, "msg_mac");
			return "continue";
		}
		connection.state.transition("MSG_RECEIVED");
		const checked = checkText(parsed.frame.text);
		if (!checked.ok) {
			sendError(connection, "invalid_text");
			return "continue";
		}
		connection.text = checked.text;
		return "inject";
	}

	function startInjection(connection: Connection): void {
		connection.injecting = true;
		let settled = false;
		const complete = (status: ReceiptStatus): void => {
			if (settled) return;
			settled = true;
			if (connection.ended) return; // The deadline already answered `unknown`.
			try {
				assertLink(status === "accepted" || status === "not_delivered", "receipt_status");
				connection.state.transition("RECEIPT_SENT");
				const mac = computeReceiptMac(
					options.token,
					options.listenerAddress,
					connection.cnonce!,
					connection.snonce!,
					status,
				);
				connection.writer.write(encodeFrame({ type: "receipt", status, mac: mac.toString("hex") }));
				env.clearTimeout(connection.deadline);
				closeConnection(connection);
			} catch (error) {
				failAssertion(error);
			}
		};
		Promise.resolve()
			.then(() => options.deliver(connection.text!))
			.then(
				() => complete("accepted"),
				() => {
					log("hostlink delivery rejected");
					complete("not_delivered");
				},
			);
	}

	function onOpen(socket: Bun.Socket): void {
		try {
			if (stopped) {
				terminateSocket(socket);
				return;
			}
			// A reset socket can reach here with no address; that is an address refusal.
			let remote: unknown;
			try {
				remote = env.remoteAddress(socket);
			} catch {
				refusalLog.record("address", "unknown");
				terminateSocket(socket);
				return;
			}
			const source = typeof remote === "string" ? remote : "";
			if (source === "" || source !== options.peerAddress) {
				refusalLog.record("address", source === "" ? "unknown" : source);
				terminateSocket(socket);
				return;
			}
			if (active !== null) {
				refusalLog.record("busy", source);
				try {
					socket.write(encodeFrame({ type: "error", code: "busy" }));
				} catch {
					// The second connection closes below either way.
				}
				closeRawSocket(socket);
				return;
			}
			const connection = {
				socket,
				state: new LinkStateMachine(),
				buffer: new LineBuffer(),
				deadline: { id: undefined },
				source,
				ended: false,
				injecting: false,
			} as Connection;
			connection.writer = new SocketWriter(socket, () => abortConnection(connection));
			connection.state.transition("ADDR_OK");
			connection.deadline = env.setTimeout(() => {
				try {
					// Admission wait and handshake deadline are different events.
					refusalLog.record(connection.injecting ? "admission_deadline" : "deadline", source);
					closeConnection(connection);
				} catch (error) {
					failAssertion(error);
				}
			}, CONNECTION_DEADLINE_MS);
			active = connection;
			connections.set(socket, connection);
			assertLink(connections.size <= 1, "open_count");
		} catch (error) {
			failAssertion(error);
		}
	}

	function onData(socket: Bun.Socket, chunk: Uint8Array): void {
		const connection = connections.get(socket);
		if (!connection) {
			// Bytes arriving after we closed are not allowed to hold the socket.
			try {
				socket.terminate();
			} catch {
				// Already closed.
			}
			return;
		}
		if (connection.ended || connection.injecting) return;
		try {
			const events = connection.buffer.push(chunk);
			assertLink(connection.buffer.pendingBytes <= MAX_FRAME_BYTES, "buffer_bound");
			for (let i = 0; i < events.length; i++) {
				const event = events[i]!;
				if (event.kind === "invalid") {
					refuse(connection, "line_too_long");
					return;
				}
				const outcome = handleLine(connection, event.bytes);
				if (connection.ended) return;
				if (outcome === "inject") {
					if (i !== events.length - 1 || connection.buffer.pendingBytes > 0) {
						refuse(connection, "trailing");
						return;
					}
					startInjection(connection);
					return;
				}
			}
		} catch (error) {
			failAssertion(error);
		}
	}

	function onDrain(socket: Bun.Socket): void {
		// A receipt written just before close still needs its remainder flushed.
		const writer = connections.get(socket)?.writer ?? closing.get(socket)?.writer;
		try {
			writer?.drain();
		} catch (error) {
			failAssertion(error);
		}
	}

	function onClose(socket: Bun.Socket): void {
		untrackClosing(socket);
		const connection = connections.get(socket);
		if (connection) finalize(connection);
	}

	function onError(socket: Bun.Socket): void {
		untrackClosing(socket);
		const connection = connections.get(socket);
		if (connection) abortConnection(connection);
	}

	function onTimeout(socket: Bun.Socket): void {
		untrackClosing(socket);
		const connection = connections.get(socket);
		if (connection) abortConnection(connection);
		else terminateSocket(socket);
	}

	function stop(): void {
		if (stopped) return;
		stopped = true;
		for (const connection of connections.values()) closeConnection(connection);
		for (const socket of [...closing.keys()]) {
			untrackClosing(socket);
			terminateSocket(socket);
		}
		server.stop(true);
	}

	try {
		server = env.listen({
			hostname: options.listenerAddress,
			port: options.port,
			exclusive: true,
			socket: {
				open: onOpen,
				data: onData,
				drain: onDrain,
				close: onClose,
				error: onError,
				timeout: onTimeout,
			},
		});
	} catch {
		notice("hostlink off: bind failed");
		return { ok: false, reason: "bind" };
	}

	return {
		ok: true,
		listener: {
			port: server.port,
			address: options.listenerAddress,
			isInOperation: () => !stopped,
			stop,
		},
	};
}
