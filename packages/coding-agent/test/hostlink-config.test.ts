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

	it("reads only the agent directory file, never the project layer", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		const agentDir = path.join(tempDir.path(), "agent");
		const projectDir = path.join(tempDir.path(), "project");
		fs.mkdirSync(agentDir);
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			`hostlink:\n  enabled: true\n  peer:\n    name: box\n    address: 100.117.155.57\n`,
		);
		// A project layer that turns the link on toward another peer must not matter.
		fs.writeFileSync(
			path.join(projectDir, ".omp", "config.yml"),
			`hostlink:\n  enabled: false\n  peer:\n    name: pq9\n    address: 100.92.152.101\n`,
		);
		const result = loadHostlinkConfig(agentDir);
		expect(result).toEqual({ kind: "ok", config: { enabled: true, port: 47600, peer: PEER } });
		expect(loadHostlinkConfig(projectDir)).toEqual({ kind: "absent" });
	});

	it("falls back to config.yaml", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		fs.writeFileSync(
			path.join(tempDir.path(), "config.yaml"),
			`hostlink:\n  enabled: false\n  peer:\n    name: box\n    address: 100.117.155.57\n`,
		);
		expect(loadHostlinkConfig(tempDir.path()).kind).toBe("ok");
	});

	it("reports absent when neither file exists", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		expect(loadHostlinkConfig(tempDir.path())).toEqual({ kind: "absent" });
	});

	it("reports a non-ENOENT filesystem error as invalid", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		const file = path.join(tempDir.path(), "not-a-dir");
		fs.writeFileSync(file, "x");
		expect(loadHostlinkConfig(file)).toEqual({ kind: "invalid", reason: "read", enabled: false });
	});

	it("T12: a sibling YAML file, an overlay file, and a project layer never win", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		const agentDir = path.join(tempDir.path(), "agent");
		const projectDir = path.join(tempDir.path(), "project");
		fs.mkdirSync(agentDir);
		fs.mkdirSync(path.join(projectDir, ".omp"), { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "config.yml"),
			`hostlink:\n  enabled: false\n  peer:\n    name: box\n    address: 100.117.155.57\n`,
		);
		// Neither the second global file, nor an overlay file, nor the project layer is consulted.
		fs.writeFileSync(
			path.join(agentDir, "config.yaml"),
			`hostlink:\n  enabled: true\n  peer:\n    name: yaml\n    address: 100.64.0.5\n`,
		);
		fs.writeFileSync(
			path.join(agentDir, "overlay.yml"),
			`hostlink:\n  enabled: true\n  peer:\n    name: overlay\n    address: 100.64.0.6\n`,
		);
		fs.writeFileSync(
			path.join(projectDir, ".omp", "config.yml"),
			`hostlink:\n  enabled: true\n  peer:\n    name: pq9\n    address: 100.92.152.101\n`,
		);
		expect(loadHostlinkConfig(agentDir)).toEqual({
			kind: "ok",
			config: { enabled: false, port: 47600, peer: PEER },
		});
	});

	it("reports unreadable or broken YAML as invalid and keeps the enabled intent", () => {
		tempDir = TempDir.createSync("@pi-hostlink-config-");
		fs.writeFileSync(path.join(tempDir.path(), "config.yml"), "hostlink: [\n");
		// The broken file names hostlink, so the user meant to configure it.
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
			reason: "yaml",
			enabled: false,
		});
	});
});
