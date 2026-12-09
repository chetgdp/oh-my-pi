import { describe, expect, it } from "bun:test";
import type { BindResult } from "@oh-my-pi/pi-coding-agent/hostlink/address";
import type { Clock } from "@oh-my-pi/pi-coding-agent/hostlink/clock";
import { BUILTIN_HOSTLINK_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/hostlink/command";
import type { ConfigResult } from "@oh-my-pi/pi-coding-agent/hostlink/config";
import { PEER_REPLY_TIMEOUT_MS } from "@oh-my-pi/pi-coding-agent/hostlink/constants";
import type { HostlinkInjectionSession } from "@oh-my-pi/pi-coding-agent/hostlink/injection";
import {
	type HostlinkLinkDeps,
	HostlinkLink,
	getHostlinkLink,
	registerHostlinkLink,
	unregisterHostlinkLink,
} from "@oh-my-pi/pi-coding-agent/hostlink/link";
import type { HostlinkListener, ListenerOptions, StartResult } from "@oh-my-pi/pi-coding-agent/hostlink/listener";
import type { SendOptions, SendStatus } from "@oh-my-pi/pi-coding-agent/hostlink/sender";
import { createPeerSendTool } from "@oh-my-pi/pi-coding-agent/hostlink/tool";
import type { TokenFileResult } from "@oh-my-pi/pi-coding-agent/hostlink/token";
import type { ParsedSlashCommand, SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { ManualClock } from "./hostlink-helpers";

const TAILNET = "100.92.152.101";
const PEER = "100.117.155.57";

const OK_CONFIG: ConfigResult = {
	kind: "ok",
	config: { enabled: true, port: 47600, peer: { name: "box", address: PEER } },
};
const DISABLED_CONFIG: ConfigResult = {
	kind: "ok",
	config: { enabled: false, port: 47600, peer: { name: "box", address: PEER } },
};

function fakeListener(port = 47600): HostlinkListener & { stopped: boolean } {
	const state = {
		port,
		address: TAILNET,
		stopped: false,
		isInOperation: () => !state.stopped,
		stop: () => {
			state.stopped = true;
		},
	};
	return state;
}

function fakeSession(overrides: Partial<HostlinkInjectionSession> = {}): HostlinkInjectionSession {
	return {
		isDisposed: false,
		isSessionTransitioning: false,
		getPlanModeState: () => undefined,
		sendCustomMessage: async () => true,
		...overrides,
	};
}

/** Fake session that counts open run holds and admits injected text. */
function holdingSession(holds: { count: number }): HostlinkInjectionSession {
	return fakeSession({
		holdExternalWake: () => {
			holds.count++;
			let released = false;
			return () => {
				if (released) return;
				released = true;
				holds.count--;
			};
		},
		sendCustomMessage: async (_message, options) => {
			options?.onAdmitted?.();
			return true;
		},
	});
}

interface Overrides {
	config?: ConfigResult;
	token?: TokenFileResult;
	session?: HostlinkInjectionSession;
	clock?: Clock;
	bind?: (clock: unknown) => Promise<BindResult>;
	listen?: (options: ListenerOptions) => StartResult;
	send?: (options: SendOptions) => Promise<SendStatus>;
}

function setup(overrides: Overrides = {}) {
	const session = overrides.session ?? fakeSession();
	const listens: ListenerOptions[] = [];
	const sendCalls: SendOptions[] = [];
	const notices: string[] = [];
	const logs: string[] = [];
	const listener = fakeListener();
	const deps: HostlinkLinkDeps = {
		agentDir: "/nonexistent-agent-dir",
		session,
		loadConfig: () => overrides.config ?? OK_CONFIG,
		readToken: () => overrides.token ?? { ok: true, token: Buffer.alloc(32) },
		bind: (overrides.bind as HostlinkLinkDeps["bind"]) ?? (async () => ({ ok: true, address: TAILNET })),
		listen: options => {
			listens.push(options);
			if (overrides.listen) return overrides.listen(options);
			return { ok: true, listener };
		},
		send:
			overrides.send ??
			(async options => {
				sendCalls.push(options);
				return "accepted";
			}),
		notice: message => notices.push(message),
		log: line => logs.push(line),
		clock: overrides.clock,
	};
	return { link: new HostlinkLink(deps), session, listens, sendCalls, notices, logs, listener };
}

describe("hostlink link start", () => {
	it("binds the tailnet address with the peer and the token", async () => {
		const { link, listens } = setup();
		expect(await link.start()).toEqual({ ok: true });
		expect(listens).toHaveLength(1);
		const options = listens[0]!;
		expect(options.listenerAddress).toBe(TAILNET);
		expect(options.peerAddress).toBe(PEER);
		expect(options.port).toBe(47600);
		expect(options.token).toHaveLength(32);
		expect(typeof options.deliver).toBe("function");
		expect(link.isInOperation).toBe(true);
		expect(link.describe()).toBe(`hostlink on: peer box ${PEER}:47600`);
	});

	it("starts only when the config enables it", async () => {
		const enabled = setup();
		await enabled.link.autoStart();
		expect(enabled.listens).toHaveLength(1);

		const disabled = setup({ config: DISABLED_CONFIG });
		await disabled.link.autoStart();
		expect(disabled.listens).toHaveLength(0);
		expect(disabled.notices).toEqual([]);

		const absent = setup({ config: { kind: "absent" } });
		await absent.link.autoStart();
		expect(absent.listens).toHaveLength(0);
		expect(absent.notices).toEqual([]);
	});

	it("notices an invalid config only when the user meant to enable it", async () => {
		const on = setup({ config: { kind: "invalid", reason: "port", enabled: true } });
		await on.link.autoStart();
		expect(on.notices).toEqual(["hostlink off: config port"]);
		expect(on.logs).toEqual(["start_failed config: port"]);
		expect(on.link.describe()).toBe("hostlink off: config port");

		const off = setup({ config: { kind: "invalid", reason: "port", enabled: false } });
		await off.link.autoStart();
		expect(off.notices).toEqual([]);
		expect(off.logs).toEqual([]);
	});

	it("refuses to start without a usable config or token and keeps the reason in status", async () => {
		const absent = setup({ config: { kind: "absent" } });
		expect(await absent.link.start()).toEqual({ ok: false, reason: "config" });
		expect(absent.notices).toEqual([]);
		expect(absent.logs).toEqual(["start_failed config"]);
		expect(absent.link.isInOperation).toBe(false);
		expect(absent.link.describe()).toBe("hostlink off: no hostlink config; set hostlink.enabled");

		const badToken = setup({ token: { ok: false, reason: "file_mode" } });
		expect(await badToken.link.start()).toEqual({ ok: false, reason: "token: file_mode" });
		expect(badToken.notices).toEqual(["hostlink off: token file_mode"]);
		expect(badToken.logs).toEqual(["start_failed token: file_mode"]);
		expect(badToken.link.lastError).toBe("token file_mode");
		expect(badToken.link.describe()).toBe("hostlink off: token file_mode");
		expect(badToken.listens).toHaveLength(0);
	});

	it("notices a missing tailnet address and a bind failure once", async () => {
		const noTailnet = setup({ bind: async () => ({ ok: false, reason: "timeout" }) });
		expect(await noTailnet.link.start()).toEqual({ ok: false, reason: "bind_address: timeout" });
		expect(noTailnet.notices).toEqual(["hostlink off: no tailnet address; start Tailscale and run /hostlink on"]);
		expect(noTailnet.logs).toEqual(["start_failed bind_address: timeout"]);
		expect(noTailnet.listens).toHaveLength(0);

		// The listener sends the bind notice; the link must not send a second one.
		const bindFailed = setup({
			listen: options => {
				options.notice?.("hostlink off: bind failed");
				return { ok: false, reason: "bind" };
			},
		});
		expect(await bindFailed.link.start()).toEqual({ ok: false, reason: "start: bind" });
		expect(bindFailed.notices).toEqual(["hostlink off: bind failed"]);
		expect(bindFailed.logs).toEqual(["start_failed start: bind"]);
		expect(bindFailed.link.describe()).toBe("hostlink off: bind failed");
	});

	it("fails /hostlink on with an invalid config, loudly only when enabled", async () => {
		const on = setup({ config: { kind: "invalid", reason: "port", enabled: true } });
		expect(await on.link.start()).toEqual({ ok: false, reason: "config: port" });
		expect(on.notices).toEqual(["hostlink off: config port"]);
		expect(on.logs).toEqual(["start_failed config: port"]);
		expect(on.listens).toHaveLength(0);

		const off = setup({ config: { kind: "invalid", reason: "port", enabled: false } });
		expect(await off.link.start()).toEqual({ ok: false, reason: "config: port" });
		expect(off.notices).toEqual([]);
		expect(off.logs).toEqual(["start_failed config: port"]);
	});

	it("does not bind after a stop during the tailscale wait", async () => {
		const pending = Promise.withResolvers<BindResult>();
		const { link, listens } = setup({ bind: () => pending.promise });
		const starting = link.start();
		link.stop();
		pending.resolve({ ok: true, address: TAILNET });
		expect(await starting).toEqual({ ok: false, reason: "stopped" });
		expect(listens).toHaveLength(0);
		expect(link.isInOperation).toBe(false);
	});

	it("never starts after dispose", async () => {
		const { link, listens } = setup();
		link.dispose();
		expect(await link.start()).toEqual({ ok: false, reason: "disposed" });
		await link.autoStart();
		expect(listens).toHaveLength(0);
	});
});

describe("hostlink link send", () => {
	it("returns not_configured while off", async () => {
		const { link, sendCalls } = setup();
		expect(await link.send("hi")).toBe("not_configured");
		expect(sendCalls).toHaveLength(0);
	});

	it("sends through the peer with the token after start", async () => {
		const { link, sendCalls } = setup();
		await link.start();
		const controller = new AbortController();
		expect(await link.send("hello", controller.signal)).toBe("accepted");
		expect(sendCalls).toHaveLength(1);
		expect(sendCalls[0]).toMatchObject({ peerAddress: PEER, port: 47600, text: "hello" });
		expect(sendCalls[0]!.token).toHaveLength(32);
		// The tool signal and the link signal are combined; either abort reaches the sender.
		expect(sendCalls[0]!.signal?.aborted).toBe(false);
		controller.abort();
		expect(sendCalls[0]!.signal?.aborted).toBe(true);
	});

	it("waits for an in-flight start", async () => {
		const pending = Promise.withResolvers<BindResult>();
		const { link, sendCalls } = setup({ bind: () => pending.promise });
		const starting = link.start();
		const sending = link.send("hi");
		pending.resolve({ ok: true, address: TAILNET });
		await starting;
		expect(await sending).toBe("accepted");
		expect(sendCalls).toHaveLength(1);
	});

	it("off aborts an in-flight send", async () => {
		const pending = Promise.withResolvers<SendStatus>();
		let sentSignal: AbortSignal | undefined;
		const { link } = setup({
			send: options => {
				sentSignal = options.signal;
				options.signal?.addEventListener("abort", () => pending.resolve("refused"), { once: true });
				return pending.promise;
			},
		});
		await link.start();
		const sending = link.send("hi");
		link.stop();
		expect(sentSignal?.aborted).toBe(true);
		expect(await sending).toBe("refused");
	});

	it("off closes the link for both sides and on opens it again", async () => {
		const { link, listens, listener } = setup();
		await link.start();
		link.stop();
		expect(listener.stopped).toBe(true);
		expect(link.isInOperation).toBe(false);
		expect(await link.send("hi")).toBe("not_configured");
		expect(await link.start()).toEqual({ ok: true });
		expect(listens).toHaveLength(2);
	});

	it("returns refused when the tool signal is already aborted", async () => {
		const { link, sendCalls } = setup();
		await link.start();
		const controller = new AbortController();
		controller.abort();
		expect(await link.send("hi", controller.signal)).toBe("refused");
		expect(sendCalls).toHaveLength(0);
	});

	it("holds the run for an accepted expect_reply question and releases it at the deadline", async () => {
		const clock = new ManualClock();
		const holds = { count: 0 };
		const { link } = setup({ clock, session: holdingSession(holds) });
		await link.start();
		expect(await link.send("status?", undefined, { expectReply: true })).toBe("accepted");
		expect(holds.count).toBe(1);
		clock.tick(PEER_REPLY_TIMEOUT_MS - 1);
		expect(holds.count).toBe(1);
		clock.tick(1);
		expect(holds.count).toBe(0);
	});

	it("does not hold the run when the peer did not take the message", async () => {
		const clock = new ManualClock();
		const holds = { count: 0 };
		const { link } = setup({ clock, session: holdingSession(holds), send: async () => "not_delivered" });
		await link.start();
		expect(await link.send("status?", undefined, { expectReply: true })).toBe("not_delivered");
		expect(holds.count).toBe(0);
	});

	it("releases the hold when the peer answers or the link closes", async () => {
		const clock = new ManualClock();
		const holds = { count: 0 };
		const { link, listens } = setup({ clock, session: holdingSession(holds) });
		await link.start();
		await link.send("first question", undefined, { expectReply: true });
		expect(holds.count).toBe(1);
		await listens[0]!.deliver("the answer");
		expect(holds.count).toBe(0);
		await link.send("second question", undefined, { expectReply: true });
		expect(holds.count).toBe(1);
		link.stop();
		expect(holds.count).toBe(0);
	});

	it("rebinds after the listener stopped itself and drops the token while off", async () => {
		const listeners: Array<HostlinkListener & { stopped: boolean }> = [];
		const listens: ListenerOptions[] = [];
		let alive = true;
		const link = new HostlinkLink({
			agentDir: "/nonexistent-agent-dir",
			session: fakeSession(),
			loadConfig: () => OK_CONFIG,
			readToken: () => ({ ok: true, token: Buffer.alloc(32, 1) }),
			bind: async () => ({ ok: true, address: TAILNET }),
			listen: options => {
				listens.push(options);
				const listener = fakeListener();
				listener.isInOperation = () => alive;
				listeners.push(listener);
				return { ok: true, listener };
			},
			send: async () => "accepted",
			notice: () => {},
			log: () => {},
		});
		expect(await link.start()).toEqual({ ok: true });
		expect(link.isInOperation).toBe(true);

		// An assertion stops the listener on its own; the link is not told.
		alive = false;
		expect(await link.send("hi")).toBe("not_configured");
		expect(listeners[0]!.stopped).toBe(true);
		expect(link.describe()).toBe("hostlink off: listener stopped; run /hostlink on");

		alive = true;
		expect(await link.start()).toEqual({ ok: true });
		expect(listens).toHaveLength(2);
		expect(link.describe()).toBe(`hostlink on: peer box ${PEER}:47600`);
	});
});

describe("/hostlink", () => {
	const spec = BUILTIN_HOSTLINK_SLASH_COMMANDS[0]!;

	function runtime(session: HostlinkInjectionSession, outputs: string[]): SlashCommandRuntime {
		return {
			session: session as unknown as SlashCommandRuntime["session"],
			output: text => {
				outputs.push(text);
			},
		} as SlashCommandRuntime;
	}

	function parsed(args: string): ParsedSlashCommand {
		return { name: "hostlink", args, text: `/hostlink ${args}`.trim() };
	}

	it("on, status, and off drive the session link", async () => {
		const { link, session } = setup();
		registerHostlinkLink(session, link);
		const outputs: string[] = [];
		const rt = runtime(session, outputs);

		expect(await spec.handle!(parsed("status"), rt)).toMatchObject({ consumed: true });
		expect(outputs.at(-1)).toBe("hostlink off");

		expect(await spec.handle!(parsed("on"), rt)).toMatchObject({ consumed: true });
		expect(outputs.at(-1)).toContain("hostlink on: peer box");

		expect(await spec.handle!(parsed("off"), rt)).toMatchObject({ consumed: true });
		expect(outputs.at(-1)).toContain("closed on both sides");
		expect(link.isInOperation).toBe(false);
	});

	it("reports a failed start, keeps the reason in status, and rejects unknown arguments", async () => {
		const { link, session } = setup({ bind: async () => ({ ok: false, reason: "spawn" }) });
		registerHostlinkLink(session, link);
		const outputs: string[] = [];
		const rt = runtime(session, outputs);

		expect(await spec.handle!(parsed("on"), rt)).toMatchObject({ consumed: true, failed: true });
		expect(outputs.at(-1)).toBe("hostlink off: no tailnet address; start Tailscale and run /hostlink on");

		expect(await spec.handle!(parsed("status"), rt)).toMatchObject({ consumed: true });
		expect(outputs.at(-1)).toBe("hostlink off: no tailnet address; start Tailscale and run /hostlink on");

		expect(await spec.handle!(parsed("sideways"), rt)).toMatchObject({ consumed: true, failed: true });
		expect(outputs.at(-1)).toContain("Usage: /hostlink on|off|status");
	});

	it("is unavailable outside the omem main session", async () => {
		const outputs: string[] = [];
		const session = fakeSession();
		const result = await spec.handle!(parsed("on"), runtime(session, outputs));
		expect(result).toMatchObject({ consumed: true, failed: true });
		expect(outputs.at(-1)).toContain("omem main session");
		expect(getHostlinkLink(session)).toBeUndefined();
	});
});

describe("hostlink link lifecycle logging", () => {
	it("stops a listener that finishes binding after stop", async () => {
		const session = fakeSession();
		const listener = fakeListener();
		const holder: { link?: HostlinkLink } = {};
		const deps = {
			agentDir: "/nonexistent-agent-dir",
			session,
			loadConfig: () => OK_CONFIG,
			readToken: () => ({ ok: true as const, token: Buffer.alloc(32) }),
			bind: async () => ({ ok: true as const, address: TAILNET }),
			listen: (): StartResult => {
				holder.link?.stop();
				return { ok: true, listener };
			},
		};
		const link = new HostlinkLink(deps);
		holder.link = link;
		expect(await link.start()).toEqual({ ok: false, reason: "stopped" });
		expect(listener.stopped).toBe(true);
	});

	it("logs a rejected injection through the provided sink and never the text (T11)", async () => {
		const { link, listens, session, logs } = setup();
		expect(await link.start()).toEqual({ ok: true });
		session.sendCustomMessage = async (_message, options) => {
			options?.onAdmitted?.();
			throw new Error("late failure");
		};
		await listens[0]!.deliver("secret peer text");
		expect(logs).toEqual(["injection_failed"]);
		for (const line of logs) expect(line).not.toContain("secret peer text");
	});

	it("falls back to the logger when no sink is configured", async () => {
		const session = fakeSession();
		const listens: ListenerOptions[] = [];
		const deps = {
			agentDir: "/nonexistent-agent-dir",
			session,
			loadConfig: () => OK_CONFIG,
			readToken: () => ({ ok: true as const, token: Buffer.alloc(32) }),
			bind: async () => ({ ok: true as const, address: TAILNET }),
			listen: (options: ListenerOptions): StartResult => {
				listens.push(options);
				return { ok: true, listener: fakeListener() };
			},
		};
		const link = new HostlinkLink(deps);
		expect(await link.start()).toEqual({ ok: true });
		session.sendCustomMessage = async (_message, options) => {
			options?.onAdmitted?.();
			throw new Error("late failure");
		};
		await listens[0]!.deliver("hello");
	});

	it("unregisters a session link", () => {
		const session = {};
		const link = {} as HostlinkLink;
		registerHostlinkLink(session, link);
		expect(getHostlinkLink(session)).toBe(link);
		unregisterHostlinkLink(session);
		expect(getHostlinkLink(session)).toBeUndefined();
	});
});

describe("peer_send tool", () => {
	it("returns not_configured without a link", async () => {
		const tool = createPeerSendTool(() => undefined);
		expect(tool.approval).toEqual({ tier: "exec", policy: "allow" });
		const result = await tool.execute("call", { text: "hi" }, undefined, undefined, undefined as never);
		expect(result.content).toEqual([{ type: "text", text: "not_configured" }]);
	});

	it("returns the sender status and forwards the abort signal and expect_reply", async () => {
		const seen: Array<{ signal: AbortSignal | undefined; expectReply: boolean | undefined }> = [];
		const tool = createPeerSendTool(() => ({
			send: async (_text, signal, options) => {
				seen.push({ signal, expectReply: options?.expectReply });
				return "not_delivered";
			},
		}));
		const controller = new AbortController();
		const result = await tool.execute("call", { text: "hi" }, controller.signal, undefined, undefined as never);
		expect(result.content).toEqual([{ type: "text", text: "not_delivered" }]);
		// T11: the result carries the status only, never a token, nonce, MAC, or peer text.
		expect(JSON.stringify(result)).toBe('{"content":[{"type":"text","text":"not_delivered"}]}');
		await tool.execute("call", { text: "status?", expect_reply: true }, undefined, undefined, undefined as never);
		expect(seen).toEqual([
			{ signal: controller.signal, expectReply: false },
			{ signal: undefined, expectReply: true },
		]);
	});
});
