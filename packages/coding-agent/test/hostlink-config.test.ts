import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadHostlinkConfig, parseHostlinkConfig } from "@oh-my-pi/pi-coding-agent/hostlink/config";
import { TempDir } from "@oh-my-pi/pi-utils";

const PEER = { name: "box", address: "100.117.155.57" };

describe("hostlink config", () => {
	it("treats a missing key as absent", () => {
		expect(parseHostlinkConfig(undefined).kind).toBe("absent");
		expect(parseHostlinkConfig(null).kind).toBe("absent");
	});

	it("defaults the port and accepts the sample config", () => {
		const result = parseHostlinkConfig({ enabled: true, peer: PEER });
		expect(result).toEqual({ kind: "ok", config: { enabled: true, port: 47600, peer: PEER } });
	});

	it("keeps a disabled link out of operation but usable by /hostlink on", () => {
		expect(parseHostlinkConfig({ enabled: false, peer: PEER })).toEqual({
			kind: "ok",
			config: { enabled: false, port: 47600, peer: PEER },
		});
	});

	it.each([
		["not an object", "hostlink", true],
		["non-boolean enabled", { enabled: "yes", peer: PEER }, true],
		["bad port", { enabled: true, port: 70000, peer: PEER }, true],
		["fractional port", { enabled: true, port: 47600.5, peer: PEER }, true],
		["missing peer", { enabled: true }, true],
		["bad peer name", { enabled: true, peer: { name: "Box", address: PEER.address } }, true],
		["long peer name", { enabled: true, peer: { name: "a".repeat(33), address: PEER.address } }, true],
		["public peer address", { enabled: true, peer: { name: "box", address: "8.8.8.8" } }, true],
		["non-tailnet 100.128.0.1", { enabled: true, peer: { name: "box", address: "100.128.0.1" } }, true],
	] as const)("rejects %s", (_label, raw, enabled) => {
		const result = parseHostlinkConfig(raw);
		expect(result.kind).toBe("invalid");
		if (result.kind === "invalid") expect(result.enabled).toBe(enabled);
	});
});

describe("hostlink config source", () => {
	let tempDir: TempDir | undefined;

	afterEach(() => {
		tempDir?.removeSync();
		tempDir = undefined;
	});

	it("reads hostlink.yml in the agent directory, never config.yml, overlays, or the project layer", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		const agentDir = path.join(tempDir.path(), "agent");
		const projectDir = path.join(tempDir.path(), "project");
		fs.mkdirSync(agentDir);
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "hostlink.yml"),
			`enabled: false\npeer:\n  name: box\n  address: 100.117.155.57\n`,
		);
		const other = `hostlink:\n  enabled: true\n  peer:\n    name: pq9\n    address: 100.92.152.101\n`;
		fs.writeFileSync(path.join(agentDir, "config.yml"), other);
		fs.writeFileSync(path.join(agentDir, "overlay.yml"), other);
		fs.writeFileSync(path.join(projectDir, ".omp", "config.yml"), other);
		fs.writeFileSync(path.join(projectDir, ".omp", "hostlink.yml"), "enabled: true\n");
		expect(loadHostlinkConfig(agentDir)).toEqual({
			kind: "ok",
			config: { enabled: false, port: 47600, peer: PEER },
		});
	});

	it("ignores a hostlink block left in config.yml", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		fs.writeFileSync(
			path.join(tempDir.path(), "config.yml"),
			`hostlink:\n  enabled: true\n  peer:\n    name: box\n    address: 100.117.155.57\n`,
		);
		expect(loadHostlinkConfig(tempDir.path())).toEqual({ kind: "absent" });
	});

	it("reports absent when the file is missing or empty", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		expect(loadHostlinkConfig(tempDir.path())).toEqual({ kind: "absent" });
		fs.writeFileSync(path.join(tempDir.path(), "hostlink.yml"), "");
		expect(loadHostlinkConfig(tempDir.path())).toEqual({ kind: "absent" });
	});

	it("reports a non-ENOENT filesystem error as invalid", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		const file = path.join(tempDir.path(), "not-a-dir");
		fs.writeFileSync(file, "x");
		expect(loadHostlinkConfig(file)).toEqual({ kind: "invalid", reason: "read", enabled: false });
	});

	it("reports unreadable or broken YAML as invalid", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		fs.writeFileSync(path.join(tempDir.path(), "hostlink.yml"), "peer: [\n");
		// The file exists only for the link, so a broken one still means the user wanted it.
		expect(loadHostlinkConfig(tempDir.path())).toEqual({ kind: "invalid", reason: "yaml", enabled: true });
		expect(
			loadHostlinkConfig(tempDir.path(), {
				readFile: () => {
					throw new Error("EIO");
				},
			}),
		).toEqual({ kind: "invalid", reason: "read", enabled: false });
		expect(loadHostlinkConfig(tempDir.path(), { readFile: () => "- list\n" })).toEqual({
			kind: "invalid",
			reason: "not_object",
			enabled: true,
		});
	});
});
