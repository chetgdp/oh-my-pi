import * as path from "node:path";
import { getBaseConfigRoot } from "@oh-my-pi/pi-utils";

/** Default store dir: `OMP_OMEM_DIR`, else `~/.omp/omem` (profile-independent: one global chat). */
export function getOmemDir(): string {
	return process.env.OMP_OMEM_DIR || path.join(getBaseConfigRoot(), "omem");
}
