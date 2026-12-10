/**
 * Images on the host laptop, referenced by absolute path in agent replies, are
 * served by the daemon at `/api/file` behind the bearer gate. An `<img src>`
 * cannot carry the bearer (remote daemons are cross-site), so markdown emits a
 * placeholder and this module fetches the bytes and swaps in an object URL.
 */
import { createContext } from "react";
import type { FetchLike } from "./sessions-api";

/** Fetches a host file by absolute path from the transcript's daemon. */
export type LocalFileFetch = (path: string) => Promise<Response>;

export const LocalFileContext = createContext<LocalFileFetch | null>(null);

/** `fetch` is expected to add the server's bearer (see `AuthStore.fetcherFor`). */
export function localFileFetcher(baseUrl: string, fetch: FetchLike): LocalFileFetch {
	return path => fetch(`${baseUrl}/api/file?path=${encodeURIComponent(path)}`);
}

/**
 * Object URLs keyed by path, owned by one Markdown instance. Streaming deltas
 * rebuild the tail block's nodes, so the URL must outlive the node to avoid a
 * refetch per delta.
 */
export class LocalImageCache {
	#urls = new Map<string, Promise<string | null>>();
	#revoked = false;

	resolve(path: string, fetchFile: LocalFileFetch): Promise<string | null> {
		let url = this.#urls.get(path);
		if (url === undefined) {
			url = fetchFile(path)
				.then(async res => {
					if (!res.ok) return null;
					const blob = await res.blob();
					// Unmounted while loading: nothing will revoke a URL created now.
					if (this.#revoked) return null;
					return URL.createObjectURL(blob);
				})
				.catch(() => null);
			this.#urls.set(path, url);
		}
		return url;
	}

	revokeAll(): void {
		this.#revoked = true;
		for (const url of this.#urls.values()) {
			void url.then(u => {
				if (u !== null) URL.revokeObjectURL(u);
			});
		}
		this.#urls.clear();
	}
}

/** Resolves every not-yet-claimed `img[data-local-src]` under `root`. */
export function hydrateLocalImages(root: HTMLElement, fetchFile: LocalFileFetch, cache: LocalImageCache): void {
	for (const img of root.querySelectorAll("img[data-local-src]")) {
		const path = img.getAttribute("data-local-src");
		img.removeAttribute("data-local-src");
		if (!path) continue;
		void cache.resolve(path, fetchFile).then(url => {
			if (url !== null) img.setAttribute("src", url);
			else img.replaceWith(img.getAttribute("alt") || path);
		});
	}
}
