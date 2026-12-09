/**
 * Session glue for the host link (cheisms/hostlink/SPEC.md 6.1).
 *
 * One controller per omem session: it loads the global config and the token,
 * resolves the tailnet address, owns the listener, and sends through it.
 * `/hostlink off` stops the listener and drops the token, so the peer's link
 * is dead for both sides until `/hostlink on` runs again.
 */
import * as logger from "@oh-my-pi/pi-utils/logger";
import { type BindResult, resolveBindAddress } from "./address";
import { type Clock, type ClockTimer, systemClock } from "./clock";
import { HOSTLINK_DEFAULT_PORT, type ConfigResult, loadHostlinkConfig } from "./config";
import { PEER_REPLY_TIMEOUT_MS } from "./constants";
import { createInjectionDeliver, type HostlinkInjectionSession } from "./injection";
import { type HostlinkListener, type ListenerOptions, type StartResult, startListener } from "./listener";
import { type SendStatus, sendMessage } from "./sender";
import { type TokenFileResult, readTokenFile } from "./token";

export type StartOutcome = { ok: true } | { ok: false; reason: string };

export interface HostlinkLinkDeps {
	agentDir: string;
	session: HostlinkInjectionSession;
	/** Refusal and start-failure log sink; receives a fixed reason code and source only. */
	log?: (line: string) => void;
	notice?: (message: string) => void;
	loadConfig?: (agentDir: string) => ConfigResult;
	readToken?: (agentDir: string) => TokenFileResult;
	bind?: () => Promise<BindResult>;
	listen?: (options: ListenerOptions) => StartResult;
	send?: typeof sendMessage;
	/** Deadline seam for the awaited peer reply; tests advance it instead of sleeping. */
	clock?: Clock;
}

// Decision D3: no bind retry, so the user starts tailscale and runs the command.
const NO_TAILNET_ERROR = "no tailnet address; start Tailscale and run /hostlink on";
const CONFIG_ABSENT_ERROR = "no hostlink config; set hostlink.enabled";
const STOPPED_LISTENER_ERROR = "listener stopped; run /hostlink on";

// The listener sends its own notice for these; the link only records the state.
const START_ERRORS: Record<"assertion" | "bind" | "peer_address", string> = {
	assertion: "listener assertion; the session continues",
	bind: "bind failed",
	peer_address: "peer address is not usable; check hostlink.peer.address",
};

export class HostlinkLink {
	readonly #deps: HostlinkLinkDeps;
	#listener: HostlinkListener | undefined;
	#token: Buffer | undefined;
	#peerName: string | undefined;
	#peerAddress: string | undefined;
	#port = HOSTLINK_DEFAULT_PORT;
	#starting: Promise<StartOutcome> | undefined;
	#epoch = 0;
	#disposed = false;
	/** Last start failure, kept so `/hostlink status` reports why the link is off. */
	#lastError: string | undefined;
	/** Aborted by stop: an in-flight send maps it to `refused` or `unknown`. */
	#abort = new AbortController();
	/** Accepted `expect_reply` send still awaiting its answer, with the run hold it took. */
	#replyWait: { timer: ClockTimer; release: () => void } | undefined;

	constructor(deps: HostlinkLinkDeps) {
		this.#deps = deps;
	}

	get isInOperation(): boolean {
		this.#reconcile();
		return this.#listener !== undefined;
	}

	/** Last start failure text, for `/hostlink status`; cleared by a successful start or off. */
	get lastError(): string | undefined {
		this.#reconcile();
		return this.#lastError;
	}

	/** Status line for `/hostlink status` and for the operator after on/off. */
	describe(): string {
		this.#reconcile();
		if (this.#listener !== undefined) {
			return `hostlink on: peer ${this.#peerName} ${this.#peerAddress}:${this.#port}`;
		}
		return this.#lastError === undefined ? "hostlink off" : `hostlink off: ${this.#lastError}`;
	}

	/**
	 * Start only when the global config asks for it. An invalid file notices
	 * only when the user meant to enable it; `enabled: false` stays silent.
	 * The config is loaded once and handed to the start attempt.
	 */
	async autoStart(): Promise<void> {
		if (this.#disposed) return;
		const configResult = (this.#deps.loadConfig ?? loadHostlinkConfig)(this.#deps.agentDir);
		if (configResult.kind === "invalid") {
			if (configResult.enabled) this.#fail(`config: ${configResult.reason}`, `config ${configResult.reason}`);
			return;
		}
		if (configResult.kind === "absent" || !configResult.config.enabled) return;
		await this.start(configResult);
	}

	/** `/hostlink on`: read config, token, and the tailnet address, then bind. */
	async start(configResult?: ConfigResult): Promise<StartOutcome> {
		if (this.#disposed) return { ok: false, reason: "disposed" };
		if (this.#starting) return this.#starting;
		const starting = this.#beginStart(configResult);
		this.#starting = starting;
		try {
			return await starting;
		} finally {
			if (this.#starting === starting) this.#starting = undefined;
		}
	}

	async #beginStart(configResult?: ConfigResult): Promise<StartOutcome> {
		this.#reconcile();
		if (this.#listener !== undefined) return { ok: true };
		const loaded = configResult ?? (this.#deps.loadConfig ?? loadHostlinkConfig)(this.#deps.agentDir);
		if (loaded.kind !== "ok") {
			if (loaded.kind === "absent") return this.#fail("config", CONFIG_ABSENT_ERROR, false);
			return this.#fail(`config: ${loaded.reason}`, `config ${loaded.reason}`, loaded.enabled);
		}
		const config = loaded.config;
		const tokenResult = (this.#deps.readToken ?? (agentDir => readTokenFile(agentDir)))(this.#deps.agentDir);
		if (!tokenResult.ok) return this.#fail(`token: ${tokenResult.reason}`, `token ${tokenResult.reason}`);
		// A stop during the tailscale wait must not leave a bound listener behind.
		const epoch = ++this.#epoch;
		const bind = await (this.#deps.bind ?? (() => resolveBindAddress()))();
		if (this.#stale(epoch)) return { ok: false, reason: "stopped" };
		if (!bind.ok) return this.#fail(`bind_address: ${bind.reason}`, NO_TAILNET_ERROR);
		const deliver = this.#deliverPeerText(
			createInjectionDeliver({
				session: this.#deps.session,
				peerName: config.peer.name,
				log: this.#log,
			}),
		);
		const started = (this.#deps.listen ?? startListener)({
			token: tokenResult.token,
			peerAddress: config.peer.address,
			port: config.port,
			listenerAddress: bind.address,
			deliver,
			log: this.#log,
			notice: this.#notice,
		});
		if (this.#stale(epoch)) {
			if (started.ok) started.listener.stop();
			return { ok: false, reason: "stopped" };
		}
		if (!started.ok) return this.#fail(`start: ${started.reason}`, START_ERRORS[started.reason], false);
		this.#listener = started.listener;
		this.#token = tokenResult.token;
		this.#peerName = config.peer.name;
		this.#peerAddress = config.peer.address;
		this.#port = config.port;
		this.#lastError = undefined;
		return { ok: true };
	}

	/** `/hostlink off`: the session keeps running, the link and its token go. */
	stop(): void {
		this.#epoch++;
		this.#starting = undefined;
		// The peer can no longer answer, so the run must not wait out the deadline.
		this.#endReplyWait();
		const listener = this.#listener;
		this.#listener = undefined;
		this.#token = undefined;
		this.#peerName = undefined;
		this.#peerAddress = undefined;
		this.#lastError = undefined;
		this.#abort.abort();
		// A later `/hostlink on` sends under a fresh signal.
		this.#abort = new AbortController();
		listener?.stop();
	}

	/** Session disposal: same as stop, and no later start may bind. */
	dispose(): void {
		this.#disposed = true;
		this.stop();
	}

	async send(text: string, signal?: AbortSignal, options?: { expectReply?: boolean }): Promise<SendStatus> {
		if (this.#disposed) return "not_configured";
		// SPEC 7: an aborted tool call is a refused send, never a missing configuration.
		if (signal?.aborted) return "refused";
		const starting = this.#starting;
		if (starting !== undefined) await starting;
		this.#reconcile();
		const listener = this.#listener;
		const token = this.#token;
		const peerAddress = this.#peerAddress;
		if (listener === undefined || !listener.isInOperation() || token === undefined || peerAddress === undefined) {
			return "not_configured";
		}
		const send = this.#deps.send ?? sendMessage;
		// The sender maps the abort itself: `refused` before the text, `unknown` after it.
		// `/hostlink off` aborts here too, so a send cannot outlive the link.
		const linkSignal = this.#abort.signal;
		const combined = signal === undefined ? linkSignal : AbortSignal.any([signal, linkSignal]);
		const status = await send({ token, peerAddress, port: this.#port, text, signal: combined });
		// Only a message the peer session took can draw an answer, and only while
		// the listener that would receive it is still up.
		if (status === "accepted" && options?.expectReply === true && this.#listener === listener) this.#awaitReply();
		return status;
	}

	/**
	 * Keep the run unsettled until the peer answers. One deadline covers every
	 * question asked before it fires: one answer releases the wait.
	 */
	#awaitReply(): void {
		if (this.#replyWait !== undefined) return;
		const release = this.#deps.session.holdExternalWake?.() ?? (() => {});
		const timer = (this.#deps.clock ?? systemClock).setTimeout(() => this.#endReplyWait(), PEER_REPLY_TIMEOUT_MS);
		this.#replyWait = { timer, release };
	}

	/** Drop the wait and let the run end; the timeout sends no text into the session. */
	#endReplyWait(): void {
		const wait = this.#replyWait;
		if (wait === undefined) return;
		this.#replyWait = undefined;
		(this.#deps.clock ?? systemClock).clearTimeout(wait.timer);
		wait.release();
	}

	/**
	 * A peer message answers the awaited question. Release the hold only after the
	 * followUp is admitted: released earlier, the run could settle before the peer
	 * turn it starts is admitted.
	 */
	#deliverPeerText(base: (text: string) => Promise<void>): (text: string) => Promise<void> {
		return async text => {
			try {
				await base(text);
			} finally {
				this.#endReplyWait();
			}
		};
	}

	#stale(epoch: number): boolean {
		return this.#disposed || epoch !== this.#epoch;
	}

	/**
	 * A listener can stop itself (assertion failure). Drop its state on the
	 * next observation, so `/hostlink on` binds again and no token lingers
	 * while the link is off (SPEC 0).
	 */
	#reconcile(): void {
		const listener = this.#listener;
		if (listener === undefined || listener.isInOperation()) return;
		this.#listener = undefined;
		this.#token = undefined;
		this.#peerName = undefined;
		this.#peerAddress = undefined;
		this.#lastError = STOPPED_LISTENER_ERROR;
		// The peer cannot reach a stopped listener, so no answer is still coming.
		this.#endReplyWait();
		listener.stop();
	}

	/**
	 * One start failure: a durable last error for `/hostlink status`, one log
	 * line with the reason code, and the notice when `notice` is not false.
	 */
	#fail(reason: string, error: string, notice = true): StartOutcome {
		this.#lastError = error;
		this.#log(`start_failed ${reason}`);
		if (notice) this.#notice(`hostlink off: ${error}`);
		return { ok: false, reason };
	}

	#log = (line: string): void => {
		if (this.#deps.log !== undefined) {
			this.#deps.log(line);
			return;
		}
		logger.warn("hostlink", { detail: line });
	};

	#notice = (message: string): void => {
		this.#deps.notice?.(message);
	};
}

// The slash command and the tool both address the controller through the session.
const links = new WeakMap<object, HostlinkLink>();

export function registerHostlinkLink(session: object, link: HostlinkLink): void {
	links.set(session, link);
}

export function getHostlinkLink(session: object): HostlinkLink | undefined {
	return links.get(session);
}

export function unregisterHostlinkLink(session: object): void {
	links.delete(session);
}
