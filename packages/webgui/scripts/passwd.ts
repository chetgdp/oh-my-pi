/**
 * Sets the webgui login password, or with `--revoke-all` signs out every device.
 * On a TTY it prompts twice without echo; otherwise it reads the password from the first line of stdin.
 */
import { AuthStore, defaultAuthFile } from "../src/server/auth";

async function promptHidden(prompt: string): Promise<string> {
	process.stdout.write(prompt);
	const stdin = process.stdin;
	stdin.setRawMode(true);
	stdin.resume();
	stdin.setEncoding("utf8");
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	let value = "";
	const onData = (chunk: string): void => {
		for (const ch of chunk) {
			if (ch === "\r" || ch === "\n") {
				finish();
				resolve(value);
				return;
			}
			if (ch === "\u0003" || ch === "\u0004") {
				finish();
				reject(new Error("aborted"));
				return;
			}
			if (ch === "\u007f" || ch === "\b") value = value.slice(0, -1);
			else value += ch;
		}
	};
	const finish = (): void => {
		stdin.off("data", onData);
		stdin.setRawMode(false);
		stdin.pause();
		process.stdout.write("\n");
	};
	stdin.on("data", onData);
	return promise;
}

async function readPassword(): Promise<string> {
	if (!process.stdin.isTTY) {
		return (await Bun.stdin.text()).split(/\r?\n/, 1)[0] ?? "";
	}
	const first = await promptHidden("New webgui password: ");
	const second = await promptHidden("Repeat password: ");
	if (first !== second) throw new Error("passwords do not match");
	return first;
}

const file = defaultAuthFile();
const store = await AuthStore.load(file);
try {
	if (process.argv.includes("--revoke-all")) {
		await store.revokeAll();
		console.log(`Revoked all session keys in ${file}. Every device must log in again.`);
	} else {
		const password = await readPassword();
		await store.setPassword(password);
		console.log(`Password saved to ${file}. Existing session keys were revoked.`);
	}
} catch (err) {
	console.error(`passwd: ${(err as Error).message}`);
	process.exit(1);
}
