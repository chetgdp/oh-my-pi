import type { ReactNode } from "react";
import { memo } from "react";
import { Markdown } from "../Markdown";

export const PeerRow = memo(function PeerRow({
	label,
	content,
	timestamp,
	outgoing = false,
	status,
	failed = false,
}: {
	label: string;
	content: string;
	timestamp?: string;
	outgoing?: boolean;
	status?: string | null;
	failed?: boolean;
}): ReactNode {
	const rowClass = outgoing ? "tr-row tr-row--peer tr-row--peer-out" : "tr-row tr-row--peer";
	return (
		<div className={rowClass} title={timestamp}>
			<div className="tr-peer-wrapper">
				<span className="tr-peer-name">{label}</span>
				<div className="tr-body">
					<Markdown text={content || "…"} />
				</div>
				{status && <span className={failed ? "tr-peer-status tv-err-text" : "tr-peer-status"}>{status}</span>}
			</div>
		</div>
	);
});

interface PeerSendResult {
	content: Array<{ type: string; text?: string }>;
	isError?: boolean;
}

/** `peer_send` tool calls render as outgoing peer messages, not tool cards. */
export function PeerSendRow({
	args,
	result,
	running,
}: {
	args: unknown;
	result?: PeerSendResult | null;
	running?: boolean;
}): ReactNode {
	const text = args && typeof args === "object" && "text" in args && typeof args.text === "string" ? args.text : "";
	const resultText = result?.content
		.map(block => (typeof block.text === "string" ? block.text : ""))
		.join("")
		.trim();
	const status = running ? "sending…" : resultText || null;
	return <PeerRow label="to peer" content={text} outgoing status={status} failed={result?.isError === true} />;
}
