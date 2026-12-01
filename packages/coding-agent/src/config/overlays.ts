import * as fs from "node:fs";
import * as path from "node:path";
import { expandTilde } from "@oh-my-pi/pi-utils";

const OVERLAY_EXTENSIONS = [".yml", ".yaml", ".json"];

export function overlayDir(agentDir: string): string {
	return path.join(agentDir, "overlays");
}

/** Overlay names in `<agentDir>/overlays`, sorted, extensions stripped. */
export function listConfigOverlays(agentDir: string): string[] {
	let entries: string[];
	try {
		entries = fs.readdirSync(overlayDir(agentDir));
	} catch {
		return [];
	}
	const names = new Set<string>();
	for (const entry of entries) {
		const ext = path.extname(entry);
		if (OVERLAY_EXTENSIONS.includes(ext)) names.add(entry.slice(0, -ext.length));
	}
	return [...names].sort();
}

/**
 * `--config` value to an absolute overlay file, or null when none exists. A bare name
 * (`ompus`) means `<agentDir>/overlays/ompus.yml|.yaml|.json`; anything with a slash or
 * extension is a path from `cwd`.
 */
export function resolveConfigOverlay(value: string, cwd: string, agentDir: string): string | null {
	const candidates =
		value.includes("/") || value.startsWith("~") || /\.(ya?ml|json)$/.test(value)
			? [path.resolve(cwd, expandTilde(value))]
			: OVERLAY_EXTENSIONS.map(ext => path.join(overlayDir(agentDir), `${value}${ext}`));
	return candidates.find(file => fs.existsSync(file)) ?? null;
}
