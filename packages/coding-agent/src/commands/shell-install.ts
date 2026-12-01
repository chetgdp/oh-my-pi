import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { shellInstallHelp as commandHelp } from "../cli/command-help";

const DEFAULT_REPO = path.join(os.homedir(), "TPP", "oh-my-pi");

/** Steps `omp shell-install` runs; exported for tests. */
export function planShellInstall(repo: string, aliases: string[], shells: string[], dryRun: boolean) {
	const shellDir = path.join(repo, "packages", "shell");
	const setupArgs = ["--setup"];
	for (const alias of aliases) setupArgs.push("--alias", alias);
	for (const shell of shells) setupArgs.push("--shell", shell);
	if (dryRun) setupArgs.push("--dry-run");
	return {
		shellDir,
		link: ["bun", "link"],
		setup: ["bun", path.join(shellDir, "src", "main.ts"), ...setupArgs],
	};
}

/** Reason the repo cannot host shell mode, or null when it can. */
export function shellRepoProblem(repo: string): string | null {
	const shellDir = path.join(repo, "packages", "shell");
	if (!fs.existsSync(path.join(shellDir, "package.json"))) {
		return `No shell package at ${shellDir}. Pass --repo <oh-my-pi checkout>.`;
	}
	if (!fs.existsSync(path.join(repo, "node_modules"))) {
		return `Dependencies are not installed in ${repo}. Run \`bun install\` there first.`;
	}
	return null;
}

export default class ShellInstall extends Command {
	static description = commandHelp.description;
	static flags = {
		repo: Flags.string({ description: `oh-my-pi checkout (default ${DEFAULT_REPO})` }),
		alias: Flags.string({ description: "Alias name for setup (repeatable)", multiple: true }),
		shell: Flags.string({ description: "Shell for setup: fish, bash, zsh (repeatable)", multiple: true }),
		"dry-run": Flags.boolean({ description: "Print the steps and the setup plan; change nothing" }),
	};

	async run(): Promise<void> {
		const { flags } = await this.parse(ShellInstall);
		const repo = path.resolve(flags.repo ?? DEFAULT_REPO);
		const dryRun = flags["dry-run"] === true;
		const problem = shellRepoProblem(repo);
		if (problem) {
			process.stderr.write(`${problem}\n`);
			process.exit(1);
		}
		const plan = planShellInstall(repo, flags.alias ?? [], flags.shell ?? [], dryRun);
		if (dryRun) {
			process.stdout.write(`would run in ${plan.shellDir}: ${plan.link.join(" ")}\n`);
		} else {
			const linked = Bun.spawnSync(plan.link, { cwd: plan.shellDir, stdio: ["inherit", "inherit", "inherit"] });
			if (linked.exitCode !== 0) {
				process.stderr.write(`bun link failed (exit ${linked.exitCode})\n`);
				process.exit(1);
			}
		}
		// Setup runs from the checkout so it works before omp-shell is on PATH.
		const setup = Bun.spawnSync(plan.setup, { stdio: ["inherit", "inherit", "inherit"] });
		if (setup.exitCode !== 0) process.exit(setup.exitCode ?? 1);
		if (!dryRun && Bun.which("omp-shell") === null) {
			process.stderr.write(
				`omp-shell is not on PATH. Add ${path.join(os.homedir(), ".bun", "bin")} to PATH.\n`,
			);
		}
	}
}
