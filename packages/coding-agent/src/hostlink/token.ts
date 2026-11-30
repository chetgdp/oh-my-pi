/**
 * Token file read for the host link (cheisms/hostlink/SPEC.md 5.2).
 *
 * The token is the only credential, so the read is strict: no symlink, no
 * group or other access, same owner as the process, and a 0700 parent. A
 * failure is operational, not a programming error; the caller turns it into
 * one notice and `not_configured`.
 */
import * as fs from "node:fs";
import * as path from "node:path";

export const TOKEN_FILE_NAME = "hostlink.token";
export const TOKEN_HEX_RE = /^[0-9a-f]{64}$/;
export const TOKEN_FILE_MAX_BYTES = 65;

/** The parts of `fs.Stats` this module needs; tests inject their own. */
export interface TokenFileStat {
	readonly mode: number;
	readonly uid: number;
	readonly size: number;
	isFile(): boolean;
	isDirectory(): boolean;
}

/** Filesystem seam. Production wiring never passes this; tests do. */
export interface TokenFileEnv {
	open(file: string, flags: number): number;
	close(fd: number): void;
	fstat(fd: number): TokenFileStat;
	stat(file: string): TokenFileStat;
	read(fd: number, maxBytes: number): Buffer;
	euid(): number;
}

export type TokenFileResult = { ok: true; token: Buffer } | { ok: false; reason: string };

function fail(reason: string): TokenFileResult {
	return { ok: false, reason };
}

const tokenEnv: TokenFileEnv = {
	open: (file, flags) => fs.openSync(file, flags),
	close: fd => fs.closeSync(fd),
	fstat: fd => fs.fstatSync(fd),
	stat: file => fs.statSync(file),
	// A FIFO or a file that grew after fstat cannot make the read unbounded.
	read: (fd, maxBytes) => {
		const buffer = Buffer.alloc(maxBytes + 1);
		const count = fs.readSync(fd, buffer, 0, maxBytes + 1, 0);
		return buffer.subarray(0, count);
	},
	euid: () => process.geteuid?.() ?? -1,
};

/** Frozen so in-process code cannot swap the filesystem checks behind the token read. */
export const systemTokenEnv: TokenFileEnv = Object.freeze(tokenEnv);

export function readTokenFile(agentDir: string): TokenFileResult {
	return readTokenFileWithEnv(systemTokenEnv, agentDir);
}

/** Test seam: the public `readTokenFile` cannot select another environment. */
export function readTokenFileWithEnv(env: TokenFileEnv, agentDir: string): TokenFileResult {
	const euid = env.euid();

	let dirStat: TokenFileStat;
	try {
		dirStat = env.stat(agentDir);
	} catch {
		return fail("dir_missing");
	}
	if (!dirStat.isDirectory()) return fail("dir_not_directory");
	if (dirStat.uid !== euid) return fail("dir_owner");
	if ((dirStat.mode & 0o777) !== 0o700) return fail("dir_mode");

	let fd: number;
	try {
		// O_NONBLOCK makes a FIFO at the path open instead of blocking startup.
		const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
		fd = env.open(path.join(agentDir, TOKEN_FILE_NAME), flags);
	} catch {
		return fail("open");
	}
	try {
		const fileStat = env.fstat(fd);
		if (!fileStat.isFile()) return fail("not_file");
		if (fileStat.uid !== euid) return fail("file_owner");
		if ((fileStat.mode & 0o777) !== 0o600) return fail("file_mode");
		if (fileStat.size < 64 || fileStat.size > TOKEN_FILE_MAX_BYTES) return fail("length");
		return parseTokenFile(env.read(fd, TOKEN_FILE_MAX_BYTES));
	} catch {
		return fail("read");
	} finally {
		env.close(fd);
	}
}

function parseTokenFile(bytes: Buffer): TokenFileResult {
	const newline = bytes.length === 65 && bytes[64] === 0x0a;
	if (bytes.length !== 64 && !newline) return fail("length");
	const text = bytes.subarray(0, 64).toString("latin1");
	if (!TOKEN_HEX_RE.test(text)) return fail("hex");
	return { ok: true, token: Buffer.from(text, "hex") };
}
