/**
 * Host link configuration (cheisms/hostlink/SPEC.md 5.1).
 *
 * Read straight from the global `config.yml` file, never from the merged
 * `Settings`: project layers, `--config` overlays and runtime overrides must
 * not be able to point the link at another peer or turn it on.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { isTailnetIpv4 } from "./address";

export const HOSTLINK_DEFAULT_PORT = 47600;
const PEER_NAME_RE = /^[a-z0-9-]{1,32}$/;

export interface HostlinkConfig {
	/** Auto-start at session start; `/hostlink on` starts it regardless. */
	enabled: boolean;
	port: number;
	peer: { name: string; address: string };
}

export type ConfigResult =
	| { kind: "absent" }
	| { kind: "invalid"; reason: string; enabled: boolean }
	| { kind: "ok"; config: HostlinkConfig };

function invalid(reason: string, enabled: boolean): ConfigResult {
	return { kind: "invalid", reason, enabled };
}

/** Validates the raw `hostlink` value of the global file. */
export function parseHostlinkConfig(raw: unknown): ConfigResult {
	if (raw === undefined || raw === null) return { kind: "absent" };
	// A written `hostlink` value is intent to enable, so a broken one notices.
	if (!isRecord(raw)) return invalid("not_object", true);
	const enabled = raw.enabled ?? false;
	if (typeof enabled !== "boolean") return invalid("enabled", true);
	const port = raw.port ?? HOSTLINK_DEFAULT_PORT;
	if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535)
		return invalid("port", enabled);
	const peer = raw.peer;
	if (!isRecord(peer)) return invalid("peer", enabled);
	if (typeof peer.name !== "string" || !PEER_NAME_RE.test(peer.name)) return invalid("peer.name", enabled);
	if (typeof peer.address !== "string" || !isTailnetIpv4(peer.address))
		return invalid("peer.address", enabled);
	return { kind: "ok", config: { enabled, port, peer: { name: peer.name, address: peer.address } } };
}

export interface ConfigFileDeps {
	readFile?: (file: string) => string | undefined;
}

function readIfPresent(file: string): string | undefined {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Loads `hostlink` from `<agentDir>/config.yml` (or `config.yaml`), the same files the global layer uses. */
export function loadHostlinkConfig(agentDir: string, deps: ConfigFileDeps = {}): ConfigResult {
	const readFile = deps.readFile ?? readIfPresent;
	let content: string | undefined;
	try {
		content = readFile(path.join(agentDir, "config.yml")) ?? readFile(path.join(agentDir, "config.yaml"));
	} catch {
		return invalid("read", false);
	}
	if (content === undefined) return { kind: "absent" };
	let parsed: unknown;
	try {
		parsed = YAML.parse(content);
	} catch {
		// A file whose YAML does not parse but names hostlink is still intent to enable.
		return invalid("yaml", content.includes("hostlink"));
	}
	if (parsed === undefined || parsed === null) return { kind: "absent" };
	if (!isRecord(parsed)) return invalid("yaml", false);
	return parseHostlinkConfig(parsed.hostlink);
}
