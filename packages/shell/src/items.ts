/**
 * `? --items [op ...]`: the omem open-item list, edited from the shell with the ops of the
 * agent's `items` tool. Local only: no host, no model turn, no approval gate. A running
 * omem session replays the log before its next read or write, so it sees these ops.
 */
import { getOmemDir } from "@oh-my-pi/pi-coding-agent/omem/dir";
import { Items, type OmemItemOp } from "@oh-my-pi/pi-coding-agent/omem/items";
import type { ShellConfig } from "./config";

export const ITEMS_USAGE =
	"usage: ? --items [open|closed [id] [query] | add --title T [--text X] [--priority N] | edit <id> [--title T] [--text X] [--priority N] | close <id> --text WHY | reopen <id> | prioritize <id> <1|2|3> | delete <id>]";

export interface ItemsIo {
	out(text: string): void;
	err(text: string): void;
}

/** `omem.dir` from the global config, else the default store dir. */
export function itemsDir(config: ShellConfig | null): string {
	const dir = config?.omem?.dir;
	return typeof dir === "string" && dir ? dir : getOmemDir();
}

/** Change ops; true for those that take an item id first. */
const CHANGE_OPS: Record<string, boolean> = {
	add: false,
	edit: true,
	close: true,
	reopen: true,
	prioritize: true,
	delete: true,
};
const FLAGS: Record<string, true> = { "--title": true, "--text": true, "--priority": true };

interface ParsedArgs {
	positional: string[];
	title?: string;
	text?: string;
	priority?: string;
}

function parseFlags(words: readonly string[]): ParsedArgs | null {
	const parsed: ParsedArgs = { positional: [] };
	for (let k = 0; k < words.length; k++) {
		const word = words[k];
		if (!FLAGS[word]) {
			parsed.positional.push(word);
			continue;
		}
		const value = words[++k];
		if (value === undefined) return null;
		if (word === "--title") parsed.title = value;
		else if (word === "--text") parsed.text = value;
		else parsed.priority = value;
	}
	return parsed;
}

function parseInt10(word: string | undefined): number | undefined {
	return word !== undefined && /^\d+$/.test(word) ? Number(word) : undefined;
}

/** 0 ok, 1 when `change` rejects the op, 2 on a usage error. */
export function runItems(argv: readonly string[], dir: string, io: ItemsIo): number {
	const [op, ...rest] = argv;
	if (op !== undefined && op !== "open" && op !== "closed" && !(op in CHANGE_OPS)) {
		io.err(ITEMS_USAGE);
		return 2;
	}
	const items = new Items(dir);
	try {
		if (op === undefined) {
			io.out(`${items.render()}\n`);
			return 0;
		}
		if (op === "open" || op === "closed") {
			const id = parseInt10(rest[0]);
			const query = (id === undefined ? rest : rest.slice(1)).join(" ") || undefined;
			const text = items.list(op, id, query);
			if (text.startsWith("Error: ")) {
				io.err(text);
				return 1;
			}
			io.out(`${text}\n`);
			return 0;
		}
		const args = parseFlags(rest);
		if (!args) {
			io.err(ITEMS_USAGE);
			return 2;
		}
		const words = [...args.positional];
		let id: number | undefined;
		if (CHANGE_OPS[op]) {
			id = parseInt10(words.shift());
			if (id === undefined) {
				io.err(ITEMS_USAGE);
				return 2;
			}
		}
		let priorityWord = args.priority;
		if (op === "prioritize" && priorityWord === undefined) priorityWord = words.shift();
		if (words.length > 0) {
			io.err(ITEMS_USAGE);
			return 2;
		}
		const priority = priorityWord === undefined ? undefined : Number(priorityWord);
		const result = items.change(
			op as OmemItemOp,
			{ id, title: args.title, text: args.text, priority },
			items.lastAt(),
		);
		if (typeof result === "string") {
			io.err(`Error: ${result}`);
			return 1;
		}
		io.out(op === "delete" ? `Deleted #${result}\n` : `${items.list(op === "close" ? "closed" : "open", result)}\n`);
		return 0;
	} finally {
		items.close();
	}
}
