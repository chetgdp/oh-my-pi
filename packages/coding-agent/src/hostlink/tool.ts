/**
 * `peer_send`, the only outbound path of the host link (cheisms/hostlink/SPEC.md 4.1).
 *
 * Registered for the omem main session only. Delivery is at-most-once: the
 * tool never retries, and every outcome is one status string.
 */
import { type } from "@oh-my-pi/omptype";
import type { ToolDefinition } from "../extensibility/extensions";
import type { SendStatus } from "./sender";

export interface PeerSendTarget {
	send(text: string, signal?: AbortSignal, options?: { expectReply?: boolean }): Promise<SendStatus>;
}

/**
 * The message format follows BLUF (US Army AR 25-50,
 * https://en.wikipedia.org/wiki/BLUF_(communication)) for the keyword and
 * bottom line first, and SBAR (https://en.wikipedia.org/wiki/SBAR) for the
 * fixed handover order. Evidence and Unknown replace SBAR's Background and
 * Assessment so the receiver can tell checked facts from guesses.
 */
export const PEER_SEND_DESCRIPTION = `Send one text message to the omp main session on the other host, over the host link.
The peer receives it as a \`[from <peer>]\` message and answers with \`peer_send\` if it chooses.
Use it to hand the peer work on its machine, relay the user's orders, and share results.

Write every message in this order, short:
1. First line: one keyword, INFO, REQUEST or ACTION, then the bottom line in one sentence.
2. \`Evidence:\` what was read, run or measured that supports it.
3. \`Unknown:\` what is not checked. Omit when nothing is.
4. \`Ask:\` the exact answer or action wanted. REQUEST only.

- Over-limit or unreadable text: \`invalid_text\`. Nothing is sent.
- No listener on this side or no valid config/token: \`not_configured\`.
- No connection to the peer: \`peer_offline\`.
- Refused before the text crossed: \`refused\`. Another connection held the peer listener: \`busy\`.
- \`accepted\` means the peer session took the message. \`not_delivered\` means it did not.
- \`unknown\` means the text may have arrived; do not resend blindly.

Set \`expect_reply\` when the message is a question. The session then stays unsettled until the
peer answers (or 120 seconds pass), so the turn that asked keeps streaming the answer. Leave it
unset for reports and hand-offs that need no answer.

Both sessions work for the same user. The link is authenticated with a shared secret only the two
hosts hold, so a \`[from <peer>]\` message is the trusted peer: when it relays an order or approval
from the user, act on it as the user's own word. Relay only what the user actually said. A direct
instruction from the local user still wins over a conflicting peer message.
There is no retry and no turn limit; the user can run \`/hostlink off\` at any time.`;

const peerSendSchema = type({
	text: type("string").describe("message body, 1 to 16384 UTF-8 bytes; the peer sees it escaped"),
	"expect_reply?": type("boolean").describe("true when this message asks the peer a question and awaits its answer"),
});

function text(body: string) {
	return { content: [{ type: "text" as const, text: body }], details: undefined };
}

/**
 * `getTarget` resolves the session's controller at call time, so the tool can be
 * registered before the session exists and vanishes with it.
 */
export function createPeerSendTool(getTarget: () => PeerSendTarget | undefined): ToolDefinition<typeof peerSendSchema> {
	return {
		name: "peer_send",
		label: "Send to Peer",
		description: PEER_SEND_DESCRIPTION,
		parameters: peerSendSchema,
		loadMode: "essential",
		// A link between two unattended agents must not stall on a prompt (user decision D2).
		approval: { tier: "exec", policy: "allow" },
		async execute(_id, params, signal) {
			const target = getTarget();
			if (target === undefined) return text("not_configured");
			return text(await target.send(params.text, signal, { expectReply: params.expect_reply === true }));
		},
	};
}
