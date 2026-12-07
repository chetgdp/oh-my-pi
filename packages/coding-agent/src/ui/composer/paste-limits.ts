/** Lines over which a paste collapses into a text chip. */
export const PASTE_MAX_LINES = 10;
/** Characters over which a paste collapses into a text chip. */
export const PASTE_MAX_CHARS = 1000;

/** Whether pasted `text` collapses into a text chip. Dependency-free so the webgui bundle can share it. */
export function collapsesPaste(text: string): boolean {
	return text.split("\n").length > PASTE_MAX_LINES || text.length > PASTE_MAX_CHARS;
}
