import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { richTextToLlmText } from "@oh-my-pi/pi-coding-agent/atoms";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import type { RpcPromptResultFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { flattenRichText, type RichTextPart } from "@oh-my-pi/pi-wire";

const PASTE = Array.from({ length: 400 }, (_, i) => `pasted line ${i}`).join("\n");

function userMessages(messages: AgentMessage[]) {
	return messages.flatMap(message => {
		if (message.role !== "user") return [];
		const text =
			typeof message.content === "string"
				? message.content
				: message.content.map(part => (part.type === "text" ? part.text : "")).join("");
		const richText = "richText" in message ? message.richText : undefined;
		return [{ text, richText }];
	});
}

function pasteDocument(lead: string): RichTextPart[] {
	return [lead, "\n\n", { type: "paste", n: 1, content: PASTE, wrapped: true }];
}

function pasteContent(part: RichTextPart | undefined): readonly RichTextPart[] | undefined {
	return typeof part === "object" && part.type === "paste" ? flattenRichText(part.content) : undefined;
}

describe("RPC richText prompts", () => {
	let client: RpcClient;
	let directory: string;

	beforeEach(async () => {
		directory = await fs.mkdtemp(path.join(os.tmpdir(), "omp-rpc-rich-text-"));
		client = new RpcClient({
			command: [process.execPath, path.join(import.meta.dir, "fixtures", "input-hook-rpc-agent.ts")],
			cwd: directory,
			env: { PI_CODING_AGENT_DIR: directory, PI_NO_TITLE: "1" },
		});
		await client.start();
	});

	afterEach(async () => {
		await client?.stop();
		await removeWithRetries(directory);
	});

	async function promptSettled(send: () => Promise<unknown>, count: number): Promise<void> {
		const settled = Promise.withResolvers<void>();
		const seen = new Set<string | undefined>();
		const unsubscribe = client.onPromptResult((frame: RpcPromptResultFrame) => {
			seen.add(frame.id);
			if (seen.size === count) settled.resolve();
		});
		try {
			await send();
			await settled.promise;
		} finally {
			unsubscribe();
		}
	}

	test("a wrapped paste atom is stored as a chip while the model receives the full paste", async () => {
		await promptSettled(
			() => client.prompt(`Review:\n\n${PASTE}`, undefined, undefined, undefined, pasteDocument("Review:")),
			1,
		);
		const [user] = userMessages(await client.getMessages());
		expect(user?.richText?.[0]).toBe("Review:\n\n");
		expect(user?.richText?.[1]).toMatchObject({
			type: "paste",
			n: 1,
			wrapped: true,
		});
		expect(pasteContent(user?.richText?.[1])).toEqual([PASTE]);
		expect(user?.text).toContain(PASTE);
		// convertToLlm projects a richText user message through richTextToLlmText.
		const model = richTextToLlmText(user?.richText ?? []);
		expect(model).toStartWith("Review:\n\n");
		expect(model).toContain(PASTE);
		expect(model).toContain("ATT");
	}, 30_000);

	test("a follow_up keeps its paste atom the same way", async () => {
		await promptSettled(async () => {
			await client.prompt("first");
			await client.followUp(`More:\n\n${PASTE}`, undefined, pasteDocument("More:"));
		}, 1);
		await client.waitForIdle();
		const users = userMessages(await client.getMessages());
		const follow = users.find(user => user.richText?.[0] === "More:\n\n");
		expect(follow?.richText?.[1]).toMatchObject({
			type: "paste",
			wrapped: true,
		});
		expect(pasteContent(follow?.richText?.[1])).toEqual([PASTE]);
		expect(follow?.text).toContain(PASTE);
	}, 30_000);

	test("malformed richText is rejected with an error response", async () => {
		const bad = [{ type: "paste", n: 0, content: PASTE }] as unknown as RichTextPart[];
		await expect(client.prompt("x", undefined, undefined, undefined, bad)).rejects.toThrow(/richText/);
		await expect(client.steer("x", undefined, bad)).rejects.toThrow(/richText/);
		expect(userMessages(await client.getMessages())).toEqual([]);
	}, 30_000);
});
