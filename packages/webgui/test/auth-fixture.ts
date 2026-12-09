import * as path from "node:path";
import { AuthStore } from "../src/server/auth";

export const TEST_PASSWORD = "correct horse battery";

/** An auth store in `dir` with a password and one issued session key. */
export async function authFixture(
	dir: string,
): Promise<{ auth: AuthStore; token: string; bearer: { authorization: string } }> {
	const auth = await AuthStore.load(path.join(dir, "auth", "auth.json"));
	await auth.setPassword(TEST_PASSWORD);
	const { token } = await auth.issueToken();
	return { auth, token, bearer: { authorization: `Bearer ${token}` } };
}
