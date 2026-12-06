/**
 * omem mode adapter: binds the core store (`../omem`) to an AgentSession.
 *
 * Request layout per user message (cheisms/omem.md "Context layout"):
 *   [view blocks + per-turn state][current user message][this turn's tool loop]
 * Earlier turns never ride along; they return only as view lines.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type AssistantMessage,
	type ImageContent,
	type Message,
	type Model,
	retryTransientCompletion,
	streamSimple,
	type TextContent,
	type UserMessage,
} from "@oh-my-pi/pi-ai";
import type { ToolDefinition } from "../extensibility/extensions";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { AUTO_THINKING, shouldDisableReasoning, toReasoningEffort } from "../thinking/levels";
import type { ConfiguredThinkingLevel } from "../utils/render-utils";
import { getModelMatchPreferences, resolveModelRoleValue } from "../config/model-resolver";
import { formatModelRoleAlias } from "../config/model-roles";
import type { Settings } from "../config/settings";
import { Omem, type OmemCompleteFn, type OmemImage, OmemLockedError, type OmemRef, OmemRefusalError } from "../omem";
import { byteLength, TEXT_CHARS, WHOLE_BYTES } from "../omem/sizes";
import { HOSTLINK_INCOMING_CUSTOM_TYPE } from "../hostlink/constants";
import { OMEM_SESSION_NOTICE_TYPE } from "../omem/session-tools";
import { resolveToCwd, splitPathAndSelPreferringLiteralSync } from "../tools/path-utils";
import type { AgentSessionEvent } from "./agent-session-events";
import { BLOB_HASH_RE, BlobStore } from "./blob-store";
import type { CustomMessage } from "./messages";

const HOLDER_FILE = "holder.json";
const COMPACTION_MAX_TOKENS = 8192;
/** Per zoom call; Anthropic rejects requests with more than 20 images. */
const ZOOM_IMAGES = 20;

/** Who holds the store lock; read by a second `--omem` process to name the holder. */
export interface OmemHolder {
	pid: number;
	sessionId?: string;
	mode?: string;
	startedAt: string;
}

function readHolder(dir: string): OmemHolder | undefined {
	try {
		return JSON.parse(fs.readFileSync(path.join(dir, HOLDER_FILE), "utf8")) as OmemHolder;
	} catch {
		return undefined;
	}
}

/**
 * Opens the global chat as its single writer. omp clients cannot attach a TUI
 * or print run to another process's live session, so a held lock is fatal here.
 */
export async function openOmemStore(options: {
	dir: string;
	complete: OmemCompleteFn;
	holder: Omit<OmemHolder, "pid" | "startedAt">;
	onError?: (err: unknown, node: { l: number; i: number }) => void;
}): Promise<Omem> {
	let omem: Omem;
	try {
		omem = await Omem.open({
			dir: options.dir,
			complete: options.complete,
			onError: options.onError,
		});
	} catch (error) {
		if (!(error instanceof OmemLockedError)) throw error;
		const holder = readHolder(options.dir);
		const who = holder
			? `pid ${holder.pid}${holder.mode ? ` (${holder.mode})` : ""}${holder.sessionId ? `, session ${holder.sessionId}` : ""}`
			: "another omp process";
		throw new Error(
			`omem chat at ${options.dir} is already open by ${who}. One writer only: use that process, or reach an \`omp host\` holder through omp-shell or the web GUI.`,
		);
	}
	const holder: OmemHolder = {
		...options.holder,
		pid: process.pid,
		startedAt: new Date().toISOString(),
	};
	try {
		fs.writeFileSync(path.join(options.dir, HOLDER_FILE), `${JSON.stringify(holder)}\n`);
	} catch {
		// Holder info only improves the lock error message.
	}
	return omem;
}

function isOmemImage(value: unknown): value is OmemImage {
	return (
		isRecord(value) &&
		typeof value.hash === "string" &&
		BLOB_HASH_RE.test(value.hash) &&
		typeof value.mimeType === "string"
	);
}

/** Files hashed for change checks only up to this size. */
const REF_FILE_BYTES = 16 * 1024 * 1024;

/** sha256 of the file at `target`; null when missing, undefined when unreadable or too large. */
function hashFile(target: string): string | null | undefined {
	try {
		const stat = fs.statSync(target, { throwIfNoEntry: false });
		if (!stat) return null;
		if (!stat.isFile() || stat.size > REF_FILE_BYTES) return undefined;
		return new Bun.SHA256().update(fs.readFileSync(target)).digest("hex");
	} catch {
		return undefined;
	}
}

/** Source of a `read` call's `path` argument; files resolve against `cwd`. */
function readRef(readPath: string, cwd: string, hash: string): OmemRef {
	const at = new Date().toISOString();
	if (/^https?:\/\//i.test(readPath)) return { source: "url", target: readPath, hash, at };
	if (/^[a-z][a-z0-9+.-]*:\/\//i.test(readPath)) return { source: "internal", target: readPath, hash, at };
	const split = splitPathAndSelPreferringLiteralSync(readPath, cwd);
	const ref: OmemRef = {
		source: "file",
		target: resolveToCwd(split.path, cwd),
		hash,
		at,
	};
	if (split.sel) ref.range = split.sel;
	const file = hashFile(ref.target);
	if (file) ref.file = file;
	return ref;
}

/** One phrase on whether a file ref's target still matches what was read. */
function fileState(ref: OmemRef): string {
	const now = hashFile(ref.target);
	if (now === null) return `missing now (read at ${ref.at})`;
	if (now === undefined || typeof ref.file !== "string") return `as read at ${ref.at}; not checked for changes`;
	return now === ref.file ? `unchanged since ${ref.at}` : `changed since ${ref.at}`;
}

export interface OmemModeDeps {
	/** Volatile per-turn facts (date, cwd, repo context, model) kept out of the system prompt. */
	renderState(): Promise<string> | string;
	/**
	 * File recording which user messages of the latest turn are already in the log,
	 * so a resumed session that continues the same turn after a restart does not log them again.
	 */
	ledgerFile?: string;
	/** Called once when a turn has waited `slowSettleMs` for compaction, so a long stall is visible. */
	onSlowSettle?(pendingNodes: number): void;
	slowSettleMs?: number;
	/** Working directory that relative `read` paths resolve against; default `process.cwd()`. */
	cwd?(): string;
}

/** `notice` source of omem compactor warnings; print mode writes these to stderr. */
export const OMEM_NOTICE_SOURCE = "omem";
const SLOW_SETTLE_MS = 15_000;

/** Stable across processes: persisted messages keep their timestamp and text. */
function turnKey(message: UserMessage | CustomMessage): string {
	const text =
		typeof message.content === "string"
			? message.content
			: message.content.map(part => (part.type === "text" ? part.text : "[image]")).join("\n");
	return `${message.timestamp}:${Bun.hash(text).toString(36)}`;
}

/** Messages from outside this chat that start or join a turn: session notices and host link peer messages. */
function isSessionNotice(message: AgentMessage): message is CustomMessage {
	if (message.role !== "custom") return false;
	const type = (message as CustomMessage).customType;
	return type === OMEM_SESSION_NOTICE_TYPE || type === HOSTLINK_INCOMING_CUSTOM_TYPE;
}

/**
 * A notice heads a turn when it follows a finished turn (an assistant message without tool calls);
 * between tool calls it belongs to the running turn.
 */
function startsTurn(messages: AgentMessage[], index: number): boolean {
	for (let before = index - 1; before >= 0; before--) {
		const message = messages[before];
		if (isSessionNotice(message)) continue;
		return (
			message.role === "assistant" && !(message as AssistantMessage).content.some(part => part.type === "toolCall")
		);
	}
	return true;
}

/** A turn's head, as a compaction's is "Compaction:": one system prompt serves both. */
const TURN_HEAD = "Turn: the user's new message:\n\n";

/**
 * The request copy of a turn's message, never logged. `tail`: the pieces of an over-bound message that
 * go whole; its images still ride along.
 */
function withTurnHead(message: UserMessage, tail: string | undefined): UserMessage {
	if (typeof message.content === "string") {
		return { ...message, content: TURN_HEAD + (tail ?? message.content) };
	}
	if (tail !== undefined) {
		const images = message.content.filter(part => part.type !== "text");
		return {
			...message,
			content: [{ type: "text", text: TURN_HEAD + tail }, ...images],
		};
	}
	const [first, ...rest] = message.content;
	return first?.type === "text"
		? {
				...message,
				content: [{ ...first, text: TURN_HEAD + first.text }, ...rest],
			}
		: {
				...message,
				content: [{ type: "text", text: TURN_HEAD }, ...message.content],
			};
}

/** Turn-level adapter; one instance per main session. */
export class OmemMode {
	readonly omem: Omem;
	readonly #deps: OmemModeDeps;
	readonly #logged = new WeakSet<AgentMessage>();
	/** Keys of the latest turn's logged user messages; mirrors `ledgerFile`. */
	#turnKeys: Set<string>;
	#anchor: AgentMessage | undefined;
	#viewMessage: UserMessage | undefined;
	/** Index of the last whole 4-line view block inside the view message (-1: none). */
	#markIndex = -1;
	/** The turn's head as sent: a user message headed and cut to its whole pieces when over the bound, or a notice. */
	#turnMessage: AgentMessage | undefined;

	constructor(omem: Omem, deps: OmemModeDeps) {
		this.omem = omem;
		this.#deps = deps;
		this.#turnKeys = new Set(this.#readLedger());
	}

	#imageStore: BlobStore | undefined;
	get #images(): BlobStore {
		this.#imageStore ??= new BlobStore(path.join(this.omem.dir, "images"));
		return this.#imageStore;
	}

	/** Log text with each image as `[image <hash12>]`; the bytes go to the omem image store. */
	#logParts(
		content: string | (TextContent | ImageContent)[],
		separator: string,
	): {
		text: string;
		images: OmemImage[];
	} {
		if (typeof content === "string") return { text: content, images: [] };
		const images: OmemImage[] = [];
		const text = content
			.map(part => {
				if (part.type === "text") return part.text;
				const { hash } = this.#images.putSync(Buffer.from(part.data, "base64"));
				images.push({ hash, mimeType: part.mimeType });
				return `[image ${hash.slice(0, 12)}]`;
			})
			.join(separator);
		return { text, images };
	}

	/** Text of message `id` plus its images, for `zoom(id, 1)`. */
	#zoomImages(id: number): { notes: string[]; images: ImageContent[] } {
		const stored = this.omem.message(id)?.images;
		const notes: string[] = [];
		const images: ImageContent[] = [];
		if (!Array.isArray(stored)) return { notes, images };
		for (const image of stored) {
			if (!isOmemImage(image)) continue;
			if (images.length === ZOOM_IMAGES) {
				notes.push(`[image ${image.hash.slice(0, 12)} not shown: ${ZOOM_IMAGES} images per zoom]`);
				continue;
			}
			const data = this.#images.getSync(image.hash);
			if (data)
				images.push({
					type: "image",
					data: data.toString("base64"),
					mimeType: image.mimeType,
				});
			else notes.push(`[image ${image.hash.slice(0, 12)} missing from the image store]`);
		}
		return { notes, images };
	}

	#readLedger(): string[] {
		if (!this.#deps.ledgerFile) return [];
		try {
			const keys: unknown = JSON.parse(fs.readFileSync(this.#deps.ledgerFile, "utf8"));
			return Array.isArray(keys) ? keys.filter(key => typeof key === "string") : [];
		} catch {
			return [];
		}
	}

	#writeLedger(): void {
		if (!this.#deps.ledgerFile) return;
		try {
			fs.writeFileSync(this.#deps.ledgerFile, JSON.stringify([...this.#turnKeys]));
		} catch {
			// Losing the ledger only risks a duplicate log line after a restart.
		}
	}

	/** The context transform: replaces history with [view+state][this turn]. */
	async transform(messages: AgentMessage[], signal?: AbortSignal): Promise<AgentMessage[]> {
		let promptIndex = -1;
		for (let index = messages.length - 1; index >= 0; index--) {
			const message = messages[index];
			if (
				(message.role === "user" && (message as UserMessage).steering !== true) ||
				(isSessionNotice(message) && startsTurn(messages, index))
			) {
				promptIndex = index;
				break;
			}
		}
		if (promptIndex === -1) return messages;

		const prompt = messages[promptIndex] as UserMessage | CustomMessage;
		let anchorIndex = this.#anchor ? messages.indexOf(this.#anchor) : -1;
		if (!this.#logged.has(prompt) || anchorIndex === -1 || !this.#viewMessage || !this.#turnMessage) {
			// Notices queued without a turn (plan mode, after an interrupt) sit before this head; log them
			// now so the view carries them, or the model never sees them.
			for (let index = anchorIndex + 1; anchorIndex !== -1 && index < promptIndex; index++) {
				this.#logNotice(messages[index]);
			}
			const key = turnKey(prompt);
			// A prompt the ledger knows is the same turn continuing after a restart, not a new message.
			const continuing = this.#turnKeys.has(key);
			if (!continuing) this.#turnKeys = new Set();
			// Summaries of every earlier message come first; the view is rendered before this message is
			// logged, unless it is over the whole bound: then it is logged first, its early pieces become
			// view lines, and only its pieces from `end` on go whole.
			let end: number | undefined;
			let tail: string | undefined;
			const logged = continuing || prompt.role !== "user" ? undefined : this.#logParts(prompt.content, "\n");
			if (logged && byteLength(logged.text) > WHOLE_BYTES) {
				const pieces = this.omem.append("user", logged.text, logged.images);
				this.#logged.add(prompt);
				this.#turnKeys.add(key);
				this.#writeLedger();
				const from = this.omem.wholeFrom(pieces[0].i);
				end = from;
				tail = pieces
					.filter(piece => piece.i >= from)
					.map(piece => piece.text)
					.join("");
			}
			const onSlow = this.#deps.onSlowSettle;
			const slow = onSlow
				? setTimeout(() => onSlow(this.omem.pendingNodes()), this.#deps.slowSettleMs ?? SLOW_SETTLE_MS)
				: undefined;
			let settled: boolean;
			try {
				settled = await this.omem.settle(signal, end);
			} finally {
				clearTimeout(slow);
			}
			// An aborted settle ends the turn before the message is logged or sent.
			if (!settled) throw signal?.reason ?? new Error("omem is closed");
			const blocks = this.omem.viewBlocks(end);
			const state = await this.#deps.renderState();
			const content: UserMessage["content"] = blocks.map(text => ({
				type: "text" as const,
				text,
			}));
			// After the view, before per-turn state: an item edit rewrites the cache only from here on.
			content.push({ type: "text", text: this.omem.items.render() });
			if (state) content.push({ type: "text", text: state });
			this.#viewMessage = { role: "user", content, timestamp: Date.now() };
			this.#markIndex = this.omem.viewWholeBlocks(end) - 1;
			// A notice heads its turn as sent: it is no user message, so it gets no user turn head.
			this.#turnMessage = prompt.role === "user" ? withTurnHead(prompt, tail) : prompt;
			this.#anchor = prompt;
			anchorIndex = promptIndex;
		}

		for (let index = anchorIndex; index < messages.length; index++) {
			const message = messages[index];
			const notice = isSessionNotice(message);
			if ((message.role !== "user" && !notice) || this.#logged.has(message)) continue;
			this.#logged.add(message);
			const key = turnKey(message as UserMessage | CustomMessage);
			if (this.#turnKeys.has(key)) continue;
			const logged = this.#logParts((message as UserMessage | CustomMessage).content, "\n");
			if (logged.text) this.omem.append(notice ? "work" : "user", logged.text, logged.images);
			this.#turnKeys.add(key);
			this.#writeLedger();
		}
		return [this.#viewMessage as AgentMessage, this.#turnMessage, ...messages.slice(anchorIndex + 1)];
	}

	#logNotice(message: AgentMessage): void {
		if (!isSessionNotice(message) || this.#logged.has(message)) return;
		this.#logged.add(message);
		const key = turnKey(message);
		if (this.#turnKeys.has(key)) return;
		const logged = this.#logParts(message.content, "\n");
		if (logged.text) this.omem.append("work", logged.text, logged.images);
		this.#turnKeys.add(key);
		this.#writeLedger();
	}

	/** Tool calls awaiting results, by call id; each is logged with its result, or at turn stop. */
	readonly #calls = new Map<string, string>();
	/** `path` argument of pending `read` calls, by call id, for the result's source ref. */
	readonly #readPaths = new Map<string, string>();
	/** Why the latest model call failed, while no later reply succeeded. */
	#failure: string | undefined;

	/** Logs replies, tool calls, tool results and turn failures; thinking never enters the store. */
	observe(event: AgentSessionEvent): void {
		// The turn stops at the run's end, or at a pause where the model yielded; an unyielded
		// pause means the agent continues on its own (retry, continuation).
		if (event.type === "agent_end" || (event.type === "agent_pause" && event.yielded)) {
			for (const call of this.#calls.values()) this.omem.append("tool", call);
			this.#calls.clear();
			this.#readPaths.clear();
			if (this.#failure !== undefined) {
				this.omem.append("note", `No reply: ${this.#failure.replace(/\.$/, "")}. Send a message to try again.`);
				this.#failure = undefined;
			}
			return;
		}
		if (event.type !== "message_end") return;
		const message = event.message;
		if (message.role === "assistant") {
			const { stopReason, errorMessage } = message as AssistantMessage;
			const cut = stopReason === "aborted" || stopReason === "error";
			const mark = cut
				? `\n[cut off: ${(errorMessage || (stopReason === "aborted" ? "stopped" : "error")).slice(0, 300)}]`
				: "";
			this.#failure = stopReason === "error" ? errorMessage || "the model call failed" : undefined;
			let text = "";
			for (const part of (message as AssistantMessage).content) {
				if (part.type === "text") {
					text += part.text;
				} else if (part.type === "toolCall") {
					const call = `${part.name} ${JSON.stringify(part.arguments)}`;
					// A cut message's arguments may be partial: log them marked now, never as a complete call.
					if (cut) this.omem.append("tool", call + mark);
					else {
						this.#calls.set(part.id, call);
						const args = part.arguments as Record<string, unknown> | undefined;
						if (part.name === "read" && typeof args?.path === "string") this.#readPaths.set(part.id, args.path);
					}
				}
			}
			if (text.trim()) this.omem.append("agent", text.trim() + mark);
		} else if (message.role === "toolResult") {
			const call = this.#calls.get(message.toolCallId);
			if (call !== undefined) {
				this.#calls.delete(message.toolCallId);
				this.omem.append("tool", call);
			}
			const readPath = this.#readPaths.get(message.toolCallId);
			this.#readPaths.delete(message.toolCallId);
			const logged = this.#logParts(message.content, "");
			const text = `${message.isError ? "error: " : ""}${logged.text || "(no output)"}`;
			this.omem.append("echo", text, logged.images, this.#keepFull(text, readPath));
		}
	}

	#blobStore: BlobStore | undefined;
	get #blobs(): BlobStore {
		this.#blobStore ??= new BlobStore(path.join(this.omem.dir, "blobs"));
		return this.#blobStore;
	}

	/**
	 * Stores an echo's full text in `blobs/`: every `read` result (with its source), and any other
	 * echo over TEXT_CHARS. A failed write logs only the clipped text.
	 */
	#keepFull(text: string, readPath: string | undefined): { blob?: string; ref?: OmemRef; mark: string } | undefined {
		if (readPath === undefined && text.length <= TEXT_CHARS) return undefined;
		let hash: string;
		try {
			hash = this.#blobs.putSync(Buffer.from(text, "utf8")).hash;
		} catch (error) {
			logger.warn("omem: tool output blob write failed", {
				error: String(error),
			});
			return undefined;
		}
		const short = hash.slice(0, 12);
		if (readPath === undefined) return { blob: hash, mark: `[full output: blob ${short}]` };
		const ref = readRef(readPath, this.#deps.cwd?.() ?? process.cwd(), hash);
		return {
			ref,
			mark: `[read ${ref.source} ${ref.target}${ref.range ? `:${ref.range}` : ""}: blob ${short}]`,
		};
	}

	/** Exact stored text of message `id` for `zoom(id, 1)`, with the source's state; undefined when it has none. */
	#zoomFull(id: number): string | undefined {
		const msg = this.omem.message(id);
		const ref = msg?.ref;
		const hash = ref?.hash ?? msg?.blob;
		if (!msg || typeof hash !== "string" || !BLOB_HASH_RE.test(hash)) return undefined;
		const data = this.#blobs.getSync(hash);
		const head = `${id}+1 ${msg.kind}:\n`;
		if (!data) return `${head}${msg.text}\n[blob ${hash.slice(0, 12)} missing from the blob store]`;
		const body = head + data.toString("utf8");
		if (!ref) return body;
		if (ref.source !== "file") {
			return `${body}\n[${ref.target} as fetched at ${ref.at}; use read to fetch the current version]`;
		}
		return `${body}\n[${ref.target} ${fileState(ref)}]`;
	}

	/**
	 * Anthropic cache marks: the provider already marks tools, system and the
	 * request tail; message-interior marks move to the last whole view block so
	 * the next message's request reuses the view prefix. 5-minute entries only.
	 */
	markPayload(payload: unknown): unknown {
		if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
		const first: unknown = payload.messages[0];
		if (!isRecord(first) || first.role !== "user" || !Array.isArray(first.content)) return payload;
		const head: unknown = first.content[0];
		if (!isRecord(head) || typeof head.text !== "string" || !head.text.startsWith("<chat>\n")) return payload;

		for (const group of [payload.system, payload.tools]) {
			if (!Array.isArray(group)) continue;
			for (const block of group) {
				if (isRecord(block) && block.cache_control != null) block.cache_control = { type: "ephemeral" };
			}
		}
		// Keep only the newest message mark (the request end); older ones would exceed the 4-mark budget.
		let keptTail = false;
		for (let index = payload.messages.length - 1; index >= 0; index--) {
			const message: unknown = payload.messages[index];
			if (!isRecord(message) || !Array.isArray(message.content)) continue;
			for (let blockIndex = message.content.length - 1; blockIndex >= 0; blockIndex--) {
				const block: unknown = message.content[blockIndex];
				if (!isRecord(block) || block.cache_control == null) continue;
				if (keptTail) delete block.cache_control;
				else block.cache_control = { type: "ephemeral" };
				keptTail = true;
			}
		}
		const target: unknown = this.#markIndex >= 0 ? first.content[this.#markIndex] : undefined;
		if (isRecord(target) && target.type === "text") target.cache_control = { type: "ephemeral" };
		return payload;
	}

	/** `zoom` and `date` tools (gist §6), and `items`, the open-item list. */
	tools(): ToolDefinition[] {
		const omem = this.omem;
		const mode = this;
		const zoomSchema = type({
			id: type("number").describe("message id from a view line `id+n|...`"),
			n: type("number").describe("message count from the same line"),
		});
		const dateSchema = type({ id: type("number").describe("message id") });
		const searchSchema = type({
			query: type("string").describe("case-insensitive regex (Rust syntax), e.g. \\bvolt|\\bjoule"),
			"max_hits?": type("number").describe(
				"hits to list; default 512, 0 = all; over the limit the total count comes first",
			),
			"order?": type('"oldest" | "newest"').describe("which end of the chat to list from; default oldest"),
		});
		const itemsSchema = type({
			op: type('"add" | "edit" | "close" | "reopen" | "prioritize" | "delete" | "open" | "closed"').describe(
				"what to do; open and closed read the full items and change nothing",
			),
			"id?": type("number").describe("item number, `#id` in <items>; not for add; open/closed: only this item"),
			"title?": type("string").describe("add/edit: the line shown in <items>, at most 96 bytes"),
			"text?": type("string").describe(
				"add/edit: the description, at most 4096 bytes; close: why it is done, with the evidence (message id, check result); open/closed: optional search words",
			),
			"priority?": type("1 | 2 | 3").describe(
				"add/edit/prioritize: 1 highest, 2 default, 3 lowest; set or change it only on the user's word",
			),
		});
		const zoom: ToolDefinition<typeof zoomSchema> = {
			name: "zoom",
			label: "Zoom",
			description:
				"Expand the chat range `id+n` one level deeper: its two halves, or the raw message once n is 1. Use before acting on a summary line.",
			parameters: zoomSchema,
			approval: "read",
			loadMode: "essential",
			async execute(_id, params) {
				const text = omem.zoom(params.id, params.n);
				if (params.n !== 1 || text.startsWith("Error:"))
					return { content: [{ type: "text", text }], details: undefined };
				const { notes, images } = mode.#zoomImages(params.id);
				const full = mode.#zoomFull(params.id) ?? text;
				const body = notes.length ? `${full}\n${notes.join("\n")}` : full;
				return {
					content: [{ type: "text", text: body }, ...images],
					details: undefined,
				};
			},
		};
		const date: ToolDefinition<typeof dateSchema> = {
			name: "date",
			label: "Date",
			description: "When chat message `id` was written.",
			parameters: dateSchema,
			approval: "read",
			loadMode: "essential",
			async execute(_id, params) {
				return {
					content: [{ type: "text", text: omem.date(params.id) }],
					details: undefined,
				};
			},
		};
		const search: ToolDefinition<typeof searchSchema> = {
			name: "search",
			label: "Search",
			description:
				"Grep raw chat messages with a case-insensitive regex (Rust regex syntax: no lookaround or backreferences), across every session of this chat, not only the summaries. Hits as `id kind: snippet`, oldest first by default (order newest lists the latest first). Lists up to max_hits (default 512, 0 = all); over that, the total count heads the list, so a count needs no full listing. Use word-start patterns to catch variants without noise (for volts: `\\bvolt|\\bjoule`, which matches volts and voltage but not revolt). Then zoom(id, 1) and nearby ids to read the turns around a hit.",
			parameters: searchSchema,
			approval: "read",
			loadMode: "essential",
			async execute(_id, params) {
				return {
					content: [
						{
							type: "text",
							text: omem.search(params.query, {
								maxHits: params.max_hits,
								order: params.order,
							}),
						},
					],
					details: undefined,
				};
			},
		};
		const items: ToolDefinition<typeof itemsSchema> = {
			name: "items",
			label: "Items",
			description:
				"Read and edit the open-item list. <items> after the view shows titles only, highest priority first: `open` gives the full description of every open item, or of item `id`; `closed` does the same for closed items, newest first, with why they closed. Add an item when work is left open; close it only with evidence that it is done or the user's word. An edit replaces the title, the text, or both; send the whole new text. `prioritize` sets the priority of item `id` and nothing else. `delete` removes item `id`, open or closed, for an item added by mistake; only on the user's approval.",
			parameters: itemsSchema,
			approval: "read",
			loadMode: "essential",
			async execute(_id, params) {
				if (params.op === "open" || params.op === "closed") {
					const text = omem.items.list(params.op, params.id, params.text);
					return { content: [{ type: "text", text }], details: undefined };
				}
				const result = omem.items.change(params.op, params, omem.count);
				const list = omem.items.render();
				const text =
					typeof result === "string"
						? `Error: ${result}\n${list}`
						: params.op === "delete"
							? `Deleted #${result}\n${list}`
							: `${list}\n${omem.items.list(params.op === "close" ? "closed" : "open", result)}`;
				return { content: [{ type: "text", text }], details: undefined };
			},
		};
		return [
			zoom as unknown as ToolDefinition,
			search as unknown as ToolDefinition,
			date as unknown as ToolDefinition,
			items as unknown as ToolDefinition,
		];
	}
}

/** Settings-free view of the omem role resolution so tests can drive it. */
export function resolveOmemRoleModel(
	settings: Settings,
	available: Model[],
): { model: Model; thinkingLevel?: ConfiguredThinkingLevel } | undefined {
	// `@omem` expands a configured `modelRoles.omem`, else falls through to the smol role/priority chain.
	const resolved = resolveModelRoleValue(formatModelRoleAlias("omem"), available, {
		settings,
		matchPreferences: getModelMatchPreferences(settings),
	});
	return resolved.model ? { model: resolved.model, thinkingLevel: resolved.thinkingLevel } : undefined;
}

export interface OmemCompleteDeps {
	/** Resolves the compactor model and its key per call so role changes apply. */
	resolveModel(): Promise<
		| {
				model: Model;
				apiKey: string | undefined;
				role: string;
				thinkingLevel?: ConfiguredThinkingLevel;
		  }
		| undefined
	>;
	sessionId(): string;
	recordUsage(message: AssistantMessage, role: string): void;
}

const REFUSAL_STOPS = new Set(["refusal", "sensitive", "content_filter", "content_filtered", "safety"]);

function isRefusal(message: AssistantMessage): boolean {
	const type = message.stopDetails?.type;
	if (type && REFUSAL_STOPS.has(type)) return true;
	const text = message.errorMessage ?? "";
	return text.startsWith("Refusal") || text === "Content flagged by safety filters";
}

/**
 * Anthropic payload hook: one cache mark on the last whole view block, none on the task or note,
 * so every step over the same view prefix reads one cache entry.
 */
export function markCompactionPayload(payload: unknown, markIndex: number): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.messages)) return payload;
	for (const message of payload.messages) {
		if (!isRecord(message) || !Array.isArray(message.content)) continue;
		for (const block of message.content) if (isRecord(block)) delete block.cache_control;
	}
	const first: unknown = payload.messages[0];
	if (markIndex < 0 || !isRecord(first) || !Array.isArray(first.content)) return payload;
	const target: unknown = first.content[markIndex];
	if (isRecord(target) && target.type === "text") target.cache_control = { type: "ephemeral" };
	return payload;
}

/** Compactor model call (gist §4): constant omem system prompt, no tools, view blocks then the task. */
export function createOmemCompleteFn(deps: OmemCompleteDeps): OmemCompleteFn {
	// Prefix key -> resolves once the call writing that cache prefix starts streaming.
	const writing = new Map<string, Promise<void>>();
	return async ({ viewBlocks, wholeBlocks, task, note, signal }) => {
		const resolved = await deps.resolveModel();
		if (!resolved) throw new Error("omem compaction: no model for the omem role");
		const { model, apiKey, role, thinkingLevel } = resolved;
		const content: TextContent[] = viewBlocks.map(text => ({
			type: "text",
			text,
		}));
		content.push({ type: "text", text: task });
		if (note) content.push({ type: "text", text: note });
		const messages: Message[] = [{ role: "user", content, timestamp: Date.now() }];
		const markIndex = wholeBlocks - 1;
		const key =
			markIndex >= 0
				? `${model.provider}/${model.id}:${Bun.hash(viewBlocks.slice(0, wholeBlocks).join("")).toString(36)}`
				: undefined;
		let started: PromiseWithResolvers<void> | undefined;
		if (key) {
			// A parallel call would miss the cache the in-flight one is still writing.
			for (let pending = writing.get(key); pending; pending = writing.get(key)) await pending;
			signal.throwIfAborted();
			started = Promise.withResolvers<void>();
			writing.set(key, started.promise);
		}
		const release = (): void => {
			if (!started) return;
			if (key && writing.get(key) === started.promise) writing.delete(key);
			started.resolve();
		};
		const level = thinkingLevel === AUTO_THINKING ? undefined : thinkingLevel;
		const sessionId = deps.sessionId();
		let response: AssistantMessage;
		try {
			response = await retryTransientCompletion(
				async () => {
					const stream = streamSimple(
						model,
						{ systemPrompt: [Omem.systemPrompt], messages },
						{
							apiKey,
							sessionId,
							maxTokens: COMPACTION_MAX_TOKENS,
							signal,
							reasoning: toReasoningEffort(level),
							disableReasoning: shouldDisableReasoning(level) || undefined,
							onPayload: payload => markCompactionPayload(payload, markIndex),
						},
					);
					for await (const _event of stream) release();
					return stream.result();
				},
				{ signal, provider: model.provider },
			);
		} finally {
			release();
		}
		deps.recordUsage(response, role);
		if (response.stopReason === "error") {
			if (isRefusal(response)) throw new OmemRefusalError(response.errorMessage);
			throw new Error(response.errorMessage ?? "omem compaction failed");
		}
		if (response.stopReason === "aborted") throw new Error("omem compaction aborted");
		return response.content.map(part => (part.type === "text" ? part.text : "")).join("");
	};
}
