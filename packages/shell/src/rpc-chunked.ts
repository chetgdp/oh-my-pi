import type { Frame, HostSocket } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client-socket";
import { RpcFrameDecoder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-frame";

/** The reply to a protocol v2 request, or why none arrived. */
export type ChunkedReply =
	| { kind: "response"; response: Frame }
	| { kind: "closed" }
	| { kind: "refused"; message: string }
	| { kind: "error"; message: string };

/**
 * Negotiates protocol v2 and sends `frame`, reassembling the reply from `rpc_chunk`
 * lines. A `get_entries` slice over 1 MiB cannot fit one v1 line; v2 carries it in
 * chunks up to 64 MiB. Frames read before the reply are dropped and the connection
 * stays on v2, so only call this on a dedicated connection that ends afterwards:
 * on a connection a turn continues on, those drops lose live output and later
 * oversized event frames arrive as undecoded `rpc_chunk` lines.
 */
export async function requestChunked(socket: HostSocket, negotiateId: string, frame: Frame): Promise<ChunkedReply> {
	socket.send({ id: negotiateId, type: "negotiate_protocol", protocolVersion: 2 });
	const negotiated = await socket.response(negotiateId);
	if (negotiated === null) return { kind: "closed" };
	if (negotiated.success === false) {
		const message = typeof negotiated.error === "string" ? negotiated.error : "the host refused RPC protocol v2";
		return { kind: "refused", message };
	}
	if ((negotiated.data as { protocolVersion?: unknown } | undefined)?.protocolVersion !== 2) {
		return { kind: "refused", message: "the host did not accept RPC protocol v2" };
	}
	socket.send(frame);
	const decoder = new RpcFrameDecoder();
	try {
		for (;;) {
			const raw = await socket.next();
			if (raw === null) return { kind: "closed" };
			const decoded = decoder.push(raw);
			if (decoded === undefined) continue;
			const reply = decoded as Frame;
			if (reply.type === "response" && reply.id === frame.id) return { kind: "response", response: reply };
		}
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}
