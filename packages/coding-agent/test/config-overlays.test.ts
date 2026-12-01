import { describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

describe("--config overlay names", () => {
	test("bare name loads <agentDir>/overlays/<name>.yml; cwd file of that name does not shadow it", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-overlays-"));
		const cwd = path.join(root, "project");
		const agentDir = path.join(root, "agent");
		try {
			await Bun.write(path.join(agentDir, "config.yml"), "modelRoles:\n  smol: base/global\n");
			await Bun.write(path.join(agentDir, "overlays", "ompus.yml"), "modelRoles:\n  smol: overlay/named\n");
			await Bun.write(path.join(cwd, "ompus"), "modelRoles:\n  smol: cwd/file\n");
			const settings = await Settings.loadReadOnly({ cwd, agentDir, configFiles: ["ompus"] });
			expect(settings.getModelRole("smol")).toBe("overlay/named");
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});

	test("unknown bare name stays a cwd path and fails as missing", async () => {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-overlays-"));
		try {
			await expect(
				Settings.loadReadOnly({ cwd: root, agentDir: path.join(root, "agent"), configFiles: ["nope"] }),
			).rejects.toThrow(path.join(root, "nope"));
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	});
});
