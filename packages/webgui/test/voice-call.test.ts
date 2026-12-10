import { describe, expect, test } from "bun:test";
import { type VoiceCall, voiceCallText } from "../src/components/transcript/tool-views/voice";

describe("voiceCallText", () => {
	const cases: [string, string, Record<string, unknown>, VoiceCall | null][] = [
		["wren tool say", "wren", { command: "say", text: "hello there" }, { command: "say", text: "hello there" }],
		["wren tool stop", "wren", { command: "stop" }, { command: "stop", text: null }],
		["bash escaped quotes", "bash", { command: 'wren say "a \\"b\\""' }, { command: "say", text: 'a "b"' }],
		["bash single quotes", "bash", { command: "wren say 'it is done'" }, { command: "say", text: "it is done" }],
		["bash env prefix", "bash", { command: "  FOO=1 BAR='x y' wren say \"hi\"" }, { command: "say", text: "hi" }],
		["bash home path", "bash", { command: '~/.local/bin/wren say "home"' }, { command: "say", text: "home" }],
		["bash absolute path", "bash", { command: "/opt/bin/wren pause" }, { command: "pause", text: null }],
		["bash streaming partial", "bash", { command: 'wren say "half wri' }, { command: "say", text: "half wri" }],
		[
			"bash yell",
			"bash",
			{ command: '~/.local/bin/wren yell "stop and hear this"' },
			{ command: "yell", text: "stop and hear this" },
		],
		[
			"bash say instruct value is not spoken",
			"bash",
			{ command: 'wren say --instruct "cheerful" --temp 0.7 "done"' },
			{ command: "say", text: "done" },
		],
		[
			"chained yell then say",
			"bash",
			{ command: 'wren yell "first"; wren say "second"' },
			{ command: "yell", text: "first second" },
		],
		[
			"bash say options before text",
			"bash",
			{ command: 'wren say --channel webgui-wp1n941y --raw "Now on the Air."' },
			{ command: "say", text: "Now on the Air." },
		],
		[
			"bash say unquoted words",
			"bash",
			{ command: "wren say all done here" },
			{ command: "say", text: "all done here" },
		],
		[
			"bash say redirects are not spoken",
			"bash",
			{ command: 'wren say "done" >/dev/null 2>&1' },
			{ command: "say", text: "done" },
		],
		[
			"bash say detached redirect target is not spoken",
			"bash",
			{ command: 'wren yell "done" > /dev/null' },
			{ command: "yell", text: "done" },
		],
		[
			"bash say quoted redirect is spoken",
			"bash",
			{ command: "wren say '>' now" },
			{ command: "say", text: "> now" },
		],
		["bash say flags only", "bash", { command: "wren say --channel webgui-x" }, { command: "say", text: null }],
		[
			"curl fallback",
			"bash",
			{ command: `curl -s -X POST localhost:8765/speak -d '{"text": "via curl", "append": true}'` },
			{ command: "say", text: "via curl" },
		],
		["curl unparseable", "bash", { command: 'curl -s localhost:8765/speak -d \'{"text": ' }, null],
		["non-voice bash", "bash", { command: 'echo wren say "x"' }, null],
		[
			"chained status then say",
			"bash",
			{ command: 'wren status; wren say "Hello. Voice; on."' },
			{ command: "say", text: "Hello. Voice; on." },
		],
		["chain with non-wren command", "bash", { command: 'cd /tmp && wren say "x"' }, null],
		["unknown wren subcommand", "bash", { command: "wren install" }, null],
		["other tool", "read", { command: 'wren say "x"' }, null],
	];
	for (const [label, tool, args, expected] of cases) {
		test(label, () => {
			expect(voiceCallText(tool, args)).toEqual(expected);
		});
	}
});
