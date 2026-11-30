/**
 * Programming-error assertions for the host link (cheisms/hostlink/SPEC.md 6.5).
 *
 * These guard invariants the wire format cannot violate. A failure means a
 * bug, so the listener stops and the session keeps running.
 */

export class HostlinkAssertionError extends Error {
	constructor(readonly code: string) {
		super(`hostlink assertion: ${code}`);
		this.name = "HostlinkAssertionError";
	}
}

export function assertLink(condition: unknown, code: string): asserts condition {
	if (!condition) throw new HostlinkAssertionError(code);
}
