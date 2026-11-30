import { afterEach, describe, expect, it } from "bun:test";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	readTokenFile,
	readTokenFileWithEnv,
	systemTokenEnv,
	TOKEN_FILE_NAME,
	type TokenFileEnv,
} from "@oh-my-pi/pi-coding-agent/hostlink/token";

const tempDirs: string[] = [];
afterEach(() => {
	for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function makeAgentDir(mode = 0o700): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostlink-token-"));
	tempDirs.push(dir);
	fs.chmodSync(dir, mode);
	return dir;
}

function writeToken(dir: string, content: string, mode = 0o600): string {
	const file = path.join(dir, TOKEN_FILE_NAME);
	fs.writeFileSync(file, content);
	fs.chmodSync(file, mode);
	return file;
}

const TOKEN = randomBytes(32).toString("hex");

function env(overrides: Partial<TokenFileEnv> = {}): TokenFileEnv {
	return { ...systemTokenEnv, euid: () => process.geteuid?.() ?? -1, ...overrides };
}

describe("hostlink token file", () => {
	it("accepts 64 lowercase hex characters with or without a final newline", () => {
		for (const content of [TOKEN, `${TOKEN}\n`]) {
			const dir = makeAgentDir();
			writeToken(dir, content);
			const result = readTokenFile(dir);
			expect(result).toEqual({ ok: true, token: Buffer.from(TOKEN, "hex") });
		}
	});

	it("refuses a file that other users can read", () => {
		const dir = makeAgentDir();
		writeToken(dir, TOKEN, 0o644);
		expect(readTokenFile(dir)).toEqual({ ok: false, reason: "file_mode" });
	});

	it("refuses a parent directory that other users can read", () => {
		const dir = makeAgentDir(0o755);
		writeToken(dir, TOKEN);
		expect(readTokenFile(dir)).toEqual({ ok: false, reason: "dir_mode" });
	});

	it("refuses a symlink", () => {
		const target = writeToken(makeAgentDir(), TOKEN);
		const dir = makeAgentDir();
		fs.symlinkSync(target, path.join(dir, TOKEN_FILE_NAME));
		expect(readTokenFile(dir)).toEqual({ ok: false, reason: "open" });
	});

	it("refuses a file with another owner", () => {
		const dir = makeAgentDir();
		writeToken(dir, TOKEN);
		const result = readTokenFileWithEnv(
			env({
				fstat: () => ({
					mode: 0o100600,
					uid: (process.geteuid?.() ?? -1) + 1,
					size: TOKEN.length,
					isFile: () => true,
					isDirectory: () => false,
				}),
			}),
			dir,
		);
		expect(result).toEqual({ ok: false, reason: "file_owner" });
	});

	it("refuses a parent directory with another owner", () => {
		const dir = makeAgentDir();
		writeToken(dir, TOKEN);
		const result = readTokenFileWithEnv(
			env({
				stat: () => ({
					mode: 0o040700,
					uid: (process.geteuid?.() ?? -1) + 1,
					size: 0,
					isFile: () => false,
					isDirectory: () => true,
				}),
			}),
			dir,
		);
		expect(result).toEqual({ ok: false, reason: "dir_owner" });
	});

	it("refuses uppercase hex, 63 characters, and a carriage return", () => {
		const cases: Array<[string, string]> = [
			[TOKEN.toUpperCase(), "hex"],
			[TOKEN.slice(0, 63), "length"],
			[`${TOKEN}\r\n`, "length"],
			[`${TOKEN}\r`, "length"],
		];
		for (const [content, reason] of cases) {
			const dir = makeAgentDir();
			writeToken(dir, content);
			expect(readTokenFile(dir)).toEqual({ ok: false, reason });
		}
	});

	it("refuses a missing token and a non-directory parent", () => {
		const dir = makeAgentDir();
		expect(readTokenFile(dir)).toEqual({ ok: false, reason: "open" });
		const file = path.join(dir, "not-a-dir");
		fs.writeFileSync(file, "x");
		expect(readTokenFile(file)).toEqual({ ok: false, reason: "dir_not_directory" });
	});

	it("refuses a missing directory, a non-file token, and a read error, and closes the fd", () => {
		expect(readTokenFile(path.join(os.tmpdir(), `hostlink-missing-${TOKEN}`))).toEqual({
			ok: false,
			reason: "dir_missing",
		});

		const dirToken = makeAgentDir();
		fs.mkdirSync(path.join(dirToken, TOKEN_FILE_NAME), { mode: 0o700 });
		expect(readTokenFile(dirToken)).toEqual({ ok: false, reason: "not_file" });

		const dir = makeAgentDir();
		writeToken(dir, TOKEN);
		const closed: number[] = [];
		const result = readTokenFileWithEnv(
			env({
				read: () => {
					throw new Error("EIO");
				},
				close: fd => {
					closed.push(fd);
					fs.closeSync(fd);
				},
			}),
			dir,
		);
		expect(result).toEqual({ ok: false, reason: "read" });
		expect(closed).toHaveLength(1);
	});

	it("opens with O_NOFOLLOW and O_NONBLOCK and bounds the read", () => {
		const dir = makeAgentDir();
		writeToken(dir, TOKEN);
		let flags = -1;
		let maxBytes = -1;
		const result = readTokenFileWithEnv(
			env({
				open: (file, openFlags) => {
					flags = openFlags;
					return systemTokenEnv.open(file, openFlags);
				},
				read: (fd, limit) => {
					maxBytes = limit;
					return systemTokenEnv.read(fd, limit);
				},
			}),
			dir,
		);
		expect(result).toEqual({ ok: true, token: Buffer.from(TOKEN, "hex") });
		expect(flags & fs.constants.O_NOFOLLOW).not.toBe(0);
		expect(flags & fs.constants.O_NONBLOCK).not.toBe(0);
		expect(maxBytes).toBe(65);
	});

	it("refuses a size outside 64 to 65 bytes before reading", () => {
		for (const size of [0, 63, 66, 4096]) {
			const dir = makeAgentDir();
			writeToken(dir, TOKEN);
			let read = false;
			const result = readTokenFileWithEnv(
				env({
					fstat: () => ({
						mode: 0o100600,
						uid: process.geteuid?.() ?? -1,
						size,
						isFile: () => true,
						isDirectory: () => false,
					}),
					read: () => {
						read = true;
						return Buffer.alloc(0);
					},
				}),
				dir,
			);
			expect(result, String(size)).toEqual({ ok: false, reason: "length" });
			expect(read).toBe(false);
		}

		const dir = makeAgentDir();
		writeToken(dir, `${TOKEN}00`);
		expect(readTokenFile(dir)).toEqual({ ok: false, reason: "length" });
	});

	it("refuses a FIFO at the token path without blocking", () => {
		const dir = makeAgentDir();
		const fifo = path.join(dir, TOKEN_FILE_NAME);
		const made = Bun.spawnSync(["mkfifo", fifo]);
		expect(made.exitCode, made.stderr.toString()).toBe(0);
		expect(readTokenFile(dir)).toEqual({ ok: false, reason: "not_file" });
	});
});
