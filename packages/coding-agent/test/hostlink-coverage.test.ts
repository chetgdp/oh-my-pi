import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { evaluateLcov, GATED_FILES } from "../scripts/hostlink-coverage-gate";

const PACKAGE_ROOT = path.dirname(import.meta.dir);
const GATE_SCRIPT = path.join(PACKAGE_ROOT, "scripts", "hostlink-coverage-gate.ts");

describe("hostlink AL2 coverage gate (R23)", () => {
	it("fails a gated file below 100% lines and a gated file that is absent", () => {
		const lcov = [
			"SF:src/hostlink/protocol.ts",
			"DA:1,1",
			"DA:2,1",
			"SF:src/hostlink/token.ts",
			"DA:1,1",
			"DA:2,0",
			"",
		].join("\n");
		const report = evaluateLcov(lcov);
		expect(report.files.get("src/hostlink/protocol.ts")).toEqual({ hit: 2, total: 2 });
		expect(report.files.get("src/hostlink/token.ts")).toEqual({ hit: 1, total: 2 });
		expect(report.failures).toContain("src/hostlink/token.ts: 1/2 lines");
		const missing = GATED_FILES.filter(
			file => file !== "src/hostlink/protocol.ts" && file !== "src/hostlink/token.ts",
		);
		for (const file of missing) expect(report.failures).toContain(`${file}: missing from the coverage report`);
	});

	it("passes every gated file at 100% lines", async () => {
		const proc = Bun.spawn([process.execPath, GATE_SCRIPT], {
			cwd: PACKAGE_ROOT,
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		expect(code, `${stdout}\n${stderr}`).toBe(0);
		expect(stdout).toContain("all gated files at 100% lines");
		for (const file of GATED_FILES) {
			const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			expect(stdout).toMatch(new RegExp(`^${escaped}: (\\d+)/\\1$`, "m"));
		}
	}, 900_000);
});
