/**
 * `omp host start`: launch (or reuse) a headless session host and print its
 * registry identity as one JSON line. `omp host list`: live sessions (hosts and
 * TUIs serving RPC). `omp host stop [id]`: abort and shut down one live session,
 * picked on a terminal when no id is given. `omp host run` is the internal child.
 */
import * as path from "node:path";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { type Args as ParsedArgs, parseArgs, reportCliUsageError } from "../cli/args";
import { hostHelp as commandHelp } from "../cli/command-help";
import { runHostList, runHostStop } from "../cli/host-cli";
import { setRpcHostRun, startRpcHost } from "../modes/rpc/rpc-host-launch";

export default class Host extends Command {
	static description = commandHelp.description;

	static args = {
		action: Args.string({ description: "start | list | stop", required: true }),
		id: Args.string({ description: "session id or unique prefix for stop (from `omp host list`)" }),
	};

	static flags = {
		cwd: Flags.string({ description: "Absolute working directory for the session (default: current directory)" }),
		resume: Flags.string({ description: "Session file path or session id to resume" }),
		prompt: Flags.string({ description: "First user prompt to send once the host is ready" }),
		"registry-dir": Flags.string({ description: "Override the RPC host registry directory" }),
		"append-system-prompt": Flags.string({
			description: "Append text or file contents to this host session's system prompt (not inherited by subagents)",
		}),
		omem: Flags.boolean({ description: "Run the host session in omem memory mode" }),
		config: Flags.string({
			description: "Config overlay file layered over the global config, as `omp --config` (repeatable)",
			multiple: true,
		}),
		json: Flags.boolean({ description: "list: print one JSON line per session" }),
	};

	static examples = [
		"omp host start",
		"omp host start --cwd /path/to/project --resume <session-id>",
		"omp host list",
		"omp host list --json",
		"omp host stop",
		"omp host stop 01a1d0dd",
	];

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Host);
		const cwd = flags.cwd ?? process.cwd();
		if (!path.isAbsolute(cwd)) {
			process.stderr.write(`--cwd must be an absolute path: ${cwd}\n`);
			process.exitCode = 2;
			return;
		}
		const registryDir = flags["registry-dir"];

		if (args.action === "list") {
			await runHostList(registryDir, flags.json === true);
			return;
		}
		if (args.action === "stop") {
			process.exitCode = await runHostStop(registryDir, args.id);
			return;
		}
		if (args.action === "run") {
			await runHostChild(
				cwd,
				flags.resume,
				flags.prompt,
				flags["append-system-prompt"],
				registryDir,
				flags.omem,
				flags.config,
			);
			return;
		}
		if (args.action !== "start") {
			process.stderr.write(`Unknown host action: ${args.action}\n`);
			process.exitCode = 2;
			return;
		}

		try {
			const result = await startRpcHost({
				cwd,
				resume: flags.resume,
				prompt: flags.prompt,
				appendSystemPrompt: flags["append-system-prompt"],
				omem: flags.omem,
				config: flags.config,
				registryDir,
			});
			process.stdout.write(`${JSON.stringify(result)}\n`);
		} catch (error) {
			process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
		}
	}
}

async function runHostChild(
	cwd: string,
	resume: string | undefined,
	prompt: string | undefined,
	appendSystemPrompt: string | undefined,
	registryDir: string | undefined,
	omem: boolean | undefined,
	config: string[] | undefined,
): Promise<void> {
	const argv = ["--mode", "rpc", "--cwd", cwd];
	if (resume) argv.push("--resume", resume);
	// Routed through the root CLI flag so resolution matches `omp --append-system-prompt`.
	if (appendSystemPrompt !== undefined) argv.push("--append-system-prompt", appendSystemPrompt);
	if (omem) argv.push("--omem");
	for (const file of config ?? []) argv.push("--config", file);
	let parsed: ParsedArgs;
	try {
		parsed = parseArgs(argv);
	} catch (error) {
		if (reportCliUsageError(error)) {
			process.exitCode = 2;
			return;
		}
		throw error;
	}
	setRpcHostRun({ registryDir, prompt });
	// Startup boundary, as in the launch command: the session graph loads only for the child.
	const { runRootCommand } = await import("../main");
	await runRootCommand(parsed, argv);
}
