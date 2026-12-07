import type { RichTextPart } from "@oh-my-pi/pi-wire";

/** Paste chip caption: the first non-blank line and the size. */
export function pasteSummary(body: string): { preview: string; size: string } {
	const lines = body.split("\n");
	const preview = lines.find(line => line.trim() !== "")?.trim() ?? "";
	return { preview, size: lines.length > 1 ? `${lines.length} lines` : `${body.length} chars` };
}

/** The message a send delivers: typed text first, then each collapsed paste in paste order. */
export function composeMessage(text: string, pastes: readonly string[]): string {
	const typed = text.trim();
	if (pastes.length === 0) return typed;
	return typed === "" ? pastes.join("\n\n") : `${typed}\n\n${pastes.join("\n\n")}`;
}

/** Wrapped paste atoms, as the TUI's "attach as a wrapped block": the host keeps a chip and gives the model the content. */
export function composeRichText(text: string, pastes: readonly string[]): RichTextPart[] | undefined {
	if (pastes.length === 0) return undefined;
	const typed = text.trim();
	const parts: RichTextPart[] = typed === "" ? [] : [typed];
	pastes.forEach((content, i) => {
		if (parts.length > 0) parts.push("\n\n");
		parts.push({ type: "paste", n: i + 1, content, wrapped: true });
	});
	return parts;
}
