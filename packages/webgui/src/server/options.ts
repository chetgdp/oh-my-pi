import type { MountedApp } from "./apps";
import type { AuthStore } from "./auth";

export interface DaemonOptions {
	registryDir?: string;
	sessionsDir?: string;
	/** omp binary for `omp host start`; defaults to env WEBGUI_OMP_BIN, then `omp` on PATH. */
	ompBin?: string;
	/** omp agent dir holding `overlays/`; defaults to `getAgentDir()`. */
	agentDir?: string;
	appsConfigFile?: string;
	mounts?: Map<string, MountedApp>;
	allowedHosts?: string[];
	/** Session-key store. Without it every protected route answers 401 unless `noAuth` is set. */
	auth?: AuthStore;
	/** WEBGUI_NO_AUTH=1: skip the login gate entirely. */
	noAuth?: boolean;
}
