/**
 * `/hostlink on|off|status` (user decision D1).
 *
 * Off stops this session's listener and drops the token, so the peer cannot
 * reach it and the call is over on both sides. On binds again, which is also
 * how the user recovers after starting tailscale late (decision D3).
 */
import { commandConsumed, usage } from "../slash-commands/helpers/parse";
import type { SlashCommandSpec } from "../slash-commands/types";
import { getHostlinkLink } from "./link";

export const BUILTIN_HOSTLINK_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "hostlink",
		description: "Start, stop, or inspect the Tailscale link to the peer omp session",
		allowArgs: true,
		inlineHint: "on|off|status",
		subcommands: [
			{ name: "on", description: "Bind the listener and open the link" },
			{ name: "off", description: "Close the link for both sides" },
			{ name: "status", description: "Show the current peer and state" },
		],
		handle: async (command, runtime) => {
			const link = getHostlinkLink(runtime.session);
			if (link === undefined) return usage("hostlink is available only in the omem main session", runtime);
			const verb = command.args.trim().toLowerCase();
			if (verb === "off") {
				link.stop();
				await runtime.output("hostlink off: the peer link is closed on both sides; run /hostlink on to reopen");
				return commandConsumed();
			}
			if (verb === "on") {
				const result = await link.start();
				// The status line carries the last start failure, so the user sees why it is off
				// even when the startup notice had no consumer (M2).
				await runtime.output(link.describe());
				return commandConsumed({ failed: !result.ok });
			}
			if (verb === "status" || verb === "") {
				await runtime.output(link.describe());
				return commandConsumed();
			}
			return usage("Usage: /hostlink on|off|status", runtime);
		},
	},
];
