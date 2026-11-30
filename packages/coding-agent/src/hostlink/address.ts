/**
 * Tailnet bind address for the host link (cheisms/hostlink/SPEC.md 6.2).
 *
 * The listener binds only the address `tailscale ip -4` prints, and only when
 * that output is one strict dotted IPv4 address in 100.64.0.0/10.
 */

import { existsSync } from "node:fs";
import { type Clock, systemClock } from "./clock";

export type BindResult = { ok: true; address: string } | { ok: false; reason: string };

export interface TailscaleRunResult {
	code: number;
	stdout: string;
}

/** Runner, clock, and binary seam. Production wiring never passes this. */
export interface TailscaleEnv {
	clock: Clock;
	timeoutMs: number;
	binary: string;
	run: (signal: AbortSignal, binary: string) => Promise<TailscaleRunResult>;
}

export const TAILSCALE_TIMEOUT_MS = 2000;

export function isStrictIpv4(value: string): boolean {
	const parts = value.split(".");
	if (parts.length !== 4) return false;
	for (const part of parts) {
		if (!/^(0|[1-9]\d{0,2})$/.test(part)) return false;
		if (Number(part) > 255) return false;
	}
	return true;
}

/** 100.64.0.0/10 is 100.64.0.0 through 100.127.255.255. */
export function isTailnetIpv4(value: string): boolean {
	if (!isStrictIpv4(value)) return false;
	const [first, second] = value.split(".").map(Number);
	return first === 100 && second >= 64 && second <= 127;
}

export function parseTailscaleOutput(output: string): BindResult {
	const line = output.endsWith("\n") ? output.slice(0, -1) : output;
	if (line.includes("\n") || line.includes("\r")) return { ok: false, reason: "lines" };
	if (!isStrictIpv4(line)) return { ok: false, reason: "ipv4" };
	if (!isTailnetIpv4(line)) return { ok: false, reason: "not_tailnet" };
	return { ok: true, address: line };
}

function defaultTailscaleBinary(): string {
	const macPath = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
	return process.platform === "darwin" && existsSync(macPath) ? macPath : "tailscale";
}

async function runTailscale(signal: AbortSignal, binary: string): Promise<TailscaleRunResult> {
	const proc = Bun.spawn([binary, "ip", "-4"], { stdout: "pipe", stderr: "ignore" });
	const onAbort = () => proc.kill();
	signal.addEventListener("abort", onAbort, { once: true });
	const code = await proc.exited;
	const stdout = await new Response(proc.stdout).text();
	signal.removeEventListener("abort", onAbort);
	return { code, stdout };
}

export const systemTailscaleEnv: TailscaleEnv = Object.freeze({
	clock: systemClock,
	timeoutMs: TAILSCALE_TIMEOUT_MS,
	// Resolved on use: importing sdk.ts must not stat the filesystem for sessions with no omem.
	get binary(): string {
		return defaultTailscaleBinary();
	},
	run: runTailscale,
});

export function resolveBindAddress(): Promise<BindResult> {
	return resolveBindAddressWithEnv(systemTailscaleEnv);
}

/** Test seam: production wiring cannot select another runner or clock. */
export function resolveBindAddressWithEnv(env: TailscaleEnv): Promise<BindResult> {
	const controller = new AbortController();

	const { promise, resolve } = Promise.withResolvers<BindResult>();
	let settled = false;
	const timer = env.clock.setTimeout(() => {
		if (settled) return;
		settled = true;
		controller.abort();
		resolve({ ok: false, reason: "timeout" });
	}, env.timeoutMs);

	env.run(controller.signal, env.binary).then(
		result => {
			if (settled) return;
			settled = true;
			env.clock.clearTimeout(timer);
			if (result.code !== 0) {
				resolve({ ok: false, reason: "exit" });
				return;
			}
			resolve(parseTailscaleOutput(result.stdout));
		},
		() => {
			if (settled) return;
			settled = true;
			env.clock.clearTimeout(timer);
			resolve({ ok: false, reason: "spawn" });
		},
	);
	return promise;
}
