#!/usr/bin/env bun
/**
 * SPEC R23 gate: the AL2 handshake files must reach 100% line coverage from
 * `bun test --coverage`. Runs only the hostlink tests, parses the lcov report
 * they produce, and exits 1 when any gated file is below 100% or absent.
 *
 * The files here are the ones SPEC 2 and R23 name. The coverage test in
 * `test/hostlink-coverage.test.ts` spawns this script, so a regression fails
 * the normal `bun test ./test/hostlink-*.test.ts` run.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const ROOT = path.dirname(import.meta.dir);
const COVERAGE_TEST = "hostlink-coverage.test.ts";

export const GATED_FILES = [
	"src/hostlink/protocol.ts",
	"src/hostlink/token.ts",
	"src/hostlink/address.ts",
	"src/hostlink/crypto.ts",
	"src/hostlink/listener.ts",
	"src/hostlink/sender.ts",
	"src/hostlink/state-machine.ts",
	"src/hostlink/injection.ts",
] as const;

export interface FileLines {
	hit: number;
	total: number;
}

export interface CoverageReport {
	readonly files: ReadonlyMap<string, FileLines>;
	readonly failures: readonly string[];
}

function normalize(sourceFile: string): string {
	return sourceFile.replace(/^\.\//, "");
}

/** Line counts per file from lcov `SF:`/`DA:` records, plus the R23 verdict. */
export function evaluateLcov(lcov: string): CoverageReport {
	const files = new Map<string, FileLines>();
	let current: string | undefined;
	for (const line of lcov.split("\n")) {
		if (line.startsWith("SF:")) {
			current = normalize(line.slice(3).trim());
			if (!files.has(current)) files.set(current, { hit: 0, total: 0 });
			continue;
		}
		if (!line.startsWith("DA:") || current === undefined) continue;
		const comma = line.indexOf(",");
		if (comma === -1) continue;
		const hits = Number(line.slice(comma + 1));
		const counts = files.get(current)!;
		counts.total += 1;
		if (Number.isFinite(hits) && hits > 0) counts.hit += 1;
	}
	const failures: string[] = [];
	for (const gated of GATED_FILES) {
		const counts = files.get(gated);
		if (counts === undefined) {
			failures.push(`${gated}: missing from the coverage report`);
			continue;
		}
		if (counts.total === 0) {
			failures.push(`${gated}: no instrumented lines`);
			continue;
		}
		if (counts.hit !== counts.total) {
			failures.push(`${gated}: ${counts.hit}/${counts.total} lines`);
		}
	}
	return { files, failures };
}

async function main(): Promise<number> {
	const testDir = path.join(ROOT, "test");
	const testFiles = fs
		.readdirSync(testDir)
		.filter(name => name.startsWith("hostlink-") && name.endsWith(".test.ts") && name !== COVERAGE_TEST)
		.sort()
		.map(name => `./test/${name}`);
	if (testFiles.length === 0) {
		console.error("hostlink coverage gate: no hostlink test files found");
		return 1;
	}

	const coverageDir = fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-coverage-"));
	try {
		const proc = Bun.spawn(
			[
				process.execPath,
				"test",
				"--coverage",
				"--coverage-reporter=lcov",
				`--coverage-dir=${coverageDir}`,
				...testFiles,
			],
			{ cwd: ROOT, stdout: "pipe", stderr: "pipe" },
		);
		const [stdout, stderr, code] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		if (code !== 0) {
			console.error(stdout.trim());
			console.error(stderr.trim());
			console.error(`hostlink coverage gate: the test run failed with exit code ${code}`);
			return 1;
		}
		const lcovFile = path.join(coverageDir, "lcov.info");
		if (!fs.existsSync(lcovFile)) {
			console.error(`hostlink coverage gate: no lcov report at ${lcovFile}`);
			return 1;
		}
		const report = evaluateLcov(fs.readFileSync(lcovFile, "utf8"));
		for (const gated of GATED_FILES) {
			const counts = report.files.get(gated);
			const label = counts === undefined ? "missing" : `${counts.hit}/${counts.total}`;
			console.log(`${gated}: ${label}`);
		}
		if (report.failures.length > 0) {
			for (const failure of report.failures) console.error(`hostlink coverage gate: ${failure}`);
			return 1;
		}
		console.log("hostlink coverage gate: all gated files at 100% lines");
		return 0;
	} finally {
		fs.rmSync(coverageDir, { recursive: true, force: true });
	}
}

if (import.meta.main) {
	process.exit(await main());
}
