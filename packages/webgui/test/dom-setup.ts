import { afterAll, beforeAll } from "bun:test";
import { Window } from "happy-dom";

export const win = new Window();
export const NativeEvent = globalThis.Event;

const g = globalThis as Record<string, unknown>;
g.window = win;
g.document = win.document;
g.navigator = win.navigator;
g.Event = win.Event;
g.location = win.location;
g.history = win.history;
g.KeyboardEvent = win.KeyboardEvent;
g.IS_REACT_ACT_ENVIRONMENT = true;

/**
 * Timer-backed animation frames for files that mount ControlCenter, whose open and close settle per frame.
 * File-scoped, not global: other files install their own frame control (or none) and must not inherit this one.
 * File, not per test: unmounts in a file's own afterEach still cancel frames.
 */
export function installAnimationFrames(): void {
	let prev: [unknown, unknown] = [undefined, undefined];
	beforeAll(() => {
		prev = [g.requestAnimationFrame, g.cancelAnimationFrame];
		g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(performance.now()), 16);
		g.cancelAnimationFrame = (id: Timer) => clearTimeout(id);
	});
	afterAll(() => {
		[g.requestAnimationFrame, g.cancelAnimationFrame] = prev;
	});
}
