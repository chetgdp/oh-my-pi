import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { planShellInstall, shellRepoProblem } from "../src/commands/shell-install";

const dirs: string[] = [];
function tempRepo(withShell: boolean, withModules: boolean): string {
	const repo = fs.mkdtempSync(path.join(os.tmpdir(), "shell-install-"));
	dirs.push(repo);
	if (withShell) {
		fs.mkdirSync(path.join(repo, "packages", "shell"), { recursive: true });
		fs.writeFileSync(path.join(repo, "packages", "shell", "package.json"), "{}");
	}
	if (withModules) fs.mkdirSync(path.join(repo, "node_modules"));
	return repo;
}

afterEach(() => {
	for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe("shell-install", () => {
	it("rejects a checkout without the shell package", () => {
		expect(shellRepoProblem(tempRepo(false, true))).toContain("No shell package");
	});

	it("rejects a checkout whose dependencies are not installed", () => {
		expect(shellRepoProblem(tempRepo(true, false))).toContain("bun install");
	});

	it("accepts a checkout with the shell package and dependencies", () => {
		expect(shellRepoProblem(tempRepo(true, true))).toBeNull();
	});

	it("forwards each alias and shell to setup and keeps dry-run last", () => {
		const plan = planShellInstall("/r", ["?", "@"], ["fish"], true);
		expect(plan.shellDir).toBe("/r/packages/shell");
		expect(plan.setup).toEqual([
			"bun",
			"/r/packages/shell/src/main.ts",
			"--setup",
			"--alias",
			"?",
			"--alias",
			"@",
			"--shell",
			"fish",
			"--dry-run",
		]);
	});
});
