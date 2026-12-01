/**
 * Host link configuration (cheisms/hostlink/SPEC.md 5.1).
 *
 * Read from its own `<agentDir>/hostlink.yml`, never from the merged
 * `Settings`: project layers, `--config` overlays and runtime overrides must
 * not be able to point the link at another peer or turn it on. A separate file
 * keeps the per-host peer out of a `config.yml` that hosts sync through git.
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

export const HOSTLINK_CONFIG_FILE_NAME = "hostlink.yml";

/** Loads the link settings from `<agentDir>/hostlink.yml`, whose top level is the link object. */
export function loadHostlinkConfig(agentDir: string, deps: ConfigFileDeps = {}): ConfigResult {
	const readFile = deps.readFile ?? readIfPresent;
	let content: string | undefined;
	try {
		content = readFile(path.join(agentDir, HOSTLINK_CONFIG_FILE_NAME));
	} catch {
		return invalid("read", false);
	}
	if (content === undefined) return { kind: "absent" };
	let parsed: unknown;
	try {
		parsed = YAML.parse(content);
	} catch {
		// The file exists only to configure the link, so a broken one is intent to enable.
		return invalid("yaml", true);
	}
	return parseHostlinkConfig(parsed);
}
