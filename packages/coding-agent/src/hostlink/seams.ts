/**
 * Environment seam for the host link (cheisms/hostlink/SPEC.md 8, 9).
 *
 * The public entry points take no injection points. Tests call the
 * `*WithEnv` functions with a fake environment; production wiring only ever
 * reaches `systemEnv`, so no config value, env var, or tool input can change
 * the bind address, the source address check, the clock, or the nonces.
 */

import { type Clock, systemClock } from "./clock";
import { newNonce } from "./crypto";

export interface HostlinkEnv extends Clock {
	listen(options: Bun.TCPSocketListenOptions<undefined>): Bun.TCPSocketListener<undefined>;
	connect(options: Bun.TCPSocketConnectOptions<undefined>): Promise<Bun.Socket>;
	remoteAddress(socket: Bun.Socket): string;
	nonce(): Buffer;
}

export const CONNECTION_DEADLINE_MS = 5000;
export const CONNECT_TIMEOUT_MS = 3000;
export const SEND_TIMEOUT_MS = 10_000;
export const LOG_LIMIT = 10;
export const LOG_WINDOW_MS = 60_000;
export const CLOSE_TIMEOUT_SECONDS = 1;

// Frozen so in-process code cannot swap the bind, connect, clock, or nonce behaviour (SPEC 9).
const env: HostlinkEnv = {
	...systemClock,
	listen: options => Bun.listen(options),
	connect: options => Bun.connect(options),
	remoteAddress: socket => socket.remoteAddress.replace(/^::ffff:/, ""),
	nonce: newNonce,
};
export const systemEnv: HostlinkEnv = Object.freeze(env);
