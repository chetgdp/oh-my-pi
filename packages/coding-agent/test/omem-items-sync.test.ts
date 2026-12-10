import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Items } from "../src/omem/items";

let dir: string;
beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "omem-items-sync-"));
});
afterEach(() => {
	fs.rmSync(dir, { recursive: true, force: true });
});

test("an Items instance sees ops appended by another and takes the next free id", () => {
	const session = new Items(dir);
	const cli = new Items(dir);
	try {
		expect(session.change("add", { title: "session one" }, 3)).toBe(1);
		expect(cli.change("add", { title: "cli two" }, cli.lastAt())).toBe(2);
		expect(session.render()).toBe("<items>\n#1 (from message 3) session one\n#2 (from message 3) cli two\n</items>");
		expect(session.change("add", { title: "session three" }, 5)).toBe(3);
		expect(cli.change("close", { id: 3, text: "done" }, cli.lastAt())).toBe(3);
		expect(session.open().map(item => item.id)).toEqual([1, 2]);
		expect(session.list("closed")).toContain("#3 (from message 5, closed at 5) session three | why: done");
		const lines = fs
			.readdirSync(path.join(dir, "items"))
			.flatMap(name =>
				fs
					.readFileSync(path.join(dir, "items", name), "utf8")
					.trim()
					.split("\n"),
			)
			.map(line => JSON.parse(line).i);
		expect(lines).toEqual([0, 1, 2, 3]);
	} finally {
		session.close();
		cli.close();
	}
});
