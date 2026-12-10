import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Items } from "@oh-my-pi/pi-coding-agent/omem/items";
import { itemsDir, runItems } from "../src/items";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "shell-items-"));
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

function items(...argv: string[]): { code: number; out: string; err: string } {
	let out = "";
	let err = "";
	const code = runItems(argv, dir, { out: t => (out += t), err: t => (err += t) });
	return { code, out, err };
}

describe("? --items", () => {
	test("ops mirror the items tool", () => {
		expect(items("add", "--title", "fix login", "--text", "token expires", "--priority", "1")).toEqual({
			code: 0,
			out: "<open>\nP1 #1 (from message 0) fix login | token expires\n</open>\n",
			err: "",
		});
		expect(items("add", "--title", "second").out).toContain("#2 (from message 0) second");
		expect(items("edit", "2", "--text", "more detail").out).toContain("#2 (from message 0) second | more detail");
		expect(items("prioritize", "2", "3").out).toContain("P3 #2");
		expect(items().out).toBe("<items>\nP1 #1 (from message 0) fix login\nP3 #2 (from message 0) second\n</items>\n");
		expect(items("close", "1", "--text", "fixed in abc").out).toContain("| why: fixed in abc");
		expect(items("open").out).toBe("<open>\nP3 #2 (from message 0) second | more detail\n</open>\n");
		expect(items("closed", "login").out).toContain("#1 ");
		expect(items("open", "2").out).toContain("#2 ");
		expect(items("reopen", "1").out).toContain("P1 #1");
		expect(items("delete", "2")).toEqual({ code: 0, out: "Deleted #2\n", err: "" });
		expect(items("open").out).toBe("<open>\nP1 #1 (from message 0) fix login | token expires\n</open>\n");
	});

	test("rejected ops exit 1 with the tool's error; malformed ones exit 2", () => {
		expect(items("add", "--text", "no title")).toEqual({ code: 1, out: "", err: "Error: add needs a title" });
		expect(items("close", "7", "--text", "x")).toEqual({ code: 1, out: "", err: "Error: no item #7" });
		items("add", "--title", "a");
		expect(items("close", "1").code).toBe(1);
		expect(items("prioritize", "1", "9").err).toBe("Error: priority is 9; it is 1 (highest), 2 or 3");
		expect(items("open", "5").code).toBe(1);
		expect(items("bogus").code).toBe(2);
		expect(items("edit", "x", "--title", "t").code).toBe(2);
		expect(items("add", "--title").code).toBe(2);
		expect(items("add", "--title", "t", "stray").code).toBe(2);
	});

	test("writes reuse the latest message count of the log", () => {
		const session = new Items(dir);
		session.change("add", { title: "from chat" }, 42);
		session.close();
		expect(items("add", "--title", "from shell").out).toContain("#2 (from message 42) from shell");
	});

	test("omem.dir from the global config overrides the default dir", () => {
		expect(itemsDir({ omem: { dir: "/tmp/x" } })).toBe("/tmp/x");
		expect(itemsDir(null)).not.toBe("");
	});
});
