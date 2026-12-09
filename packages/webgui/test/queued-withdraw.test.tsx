import { describe, expect, it } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TranscriptView } from "../src/components/transcript/Transcript";
import { restoreClearedMessagesToDraft } from "../src/lib/session-actions";
import {
	addPendingUser,
	emptyTranscriptState,
	removePendingUser,
	type TranscriptState,
} from "../src/lib/transcript-model";

function render(state: TranscriptState, steering: string[]): string {
	return renderToStaticMarkup(
		<TranscriptView
			state={state}
			historyLoaded
			connection="ready"
			streaming
			expandAll={false}
			queue={{ steering, followUp: [] }}
		/>,
	);
}

describe("withdrawing a queued steer", () => {
	it("does not leave the undelivered steer in the transcript as a sent message", () => {
		const queued = addPendingUser(emptyTranscriptState(), "change course");
		// Queued: the chip owns it, no sent-style bubble.
		expect(render(queued, ["change course"])).not.toContain("tr-row--pending");
		// Removed from the queue (✕): the host drops it from queue_update.
		expect(render(queued, [])).toContain("change course");
		const withdrawn = removePendingUser(queued, "change course");
		const html = render(withdrawn, []);
		expect(html).not.toContain("change course");
		expect(html).not.toContain("tr-row--pending");
	});

	it("keeps other pending echoes and returns the withdrawn text to the draft ahead of it", () => {
		let state = addPendingUser(emptyTranscriptState(), "keep");
		state = addPendingUser(state, "drop");
		expect(removePendingUser(state, "drop").pendingUser.map(p => p.text)).toEqual(["keep"]);
		expect(restoreClearedMessagesToDraft({ text: "draft" }, [{ text: "drop" }]).text).toBe("drop\n\ndraft");
	});
});
