import { mkdir, readFile, rename, writeFile } from "fs/promises";
import { dirname, join } from "path";

type Env = Record<string, string | undefined>;

const VERSION_FILE = "admin-credential-version";
const INITIAL_LOCAL_VERSION = "isolated-v1";

/** A version label is not a password and is not derived from one. */
export function isCredentialVersion(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(value);
}

export function adminCredentialVersion(env: Env): string | null {
  const value = env.ADMIN_CREDENTIAL_VERSION?.trim() ?? "";
  return isCredentialVersion(value) ? value : null;
}

/** Production and any configured Redis deployment take the version from the server environment. */
export function credentialVersionFromEnvironment(env: Env): boolean {
  if (env.NODE_ENV === "production") return true;
  const restUrl = env.KV_REST_API_URL?.trim() || env.UPSTASH_REDIS_REST_URL?.trim() || env.kv_REST_API_URL?.trim() || "";
  const restToken = env.KV_REST_API_TOKEN?.trim() || env.UPSTASH_REDIS_REST_TOKEN?.trim() || env.kv_REST_API_TOKEN?.trim() || "";
  if (restUrl && restToken) return true;
  const tcp = (env.KV_REDIS_URL || env.REDIS_URL || "").trim();
  return tcp.startsWith("redis://") || tcp.startsWith("rediss://");
}

export function credentialVersionPath(env: Env, directory?: string): string {
  const folder = directory || env.MIAHA_DATA_DIR?.trim() || join(process.cwd(), "data");
  return join(folder, VERSION_FILE);
}

/**
 * Current administrator credential generation.
 * Isolated local testing reads a version file so the value is not derived from the password.
 * Production reads ADMIN_CREDENTIAL_VERSION.
 */
export async function readAdminCredentialVersion(env: Env = process.env, directory?: string): Promise<string | null> {
  if (credentialVersionFromEnvironment(env)) return adminCredentialVersion(env);
  return readOrCreateLocalVersion(credentialVersionPath(env, directory));
}

async function readOrCreateLocalVersion(file: string): Promise<string | null> {
  try {
    return versionFromText(await readFile(file, "utf8"));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT") throw new Error("CredentialVersionUnavailable");
  }
  try {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, INITIAL_LOCAL_VERSION, { encoding: "utf8", flag: "wx" });
    return INITIAL_LOCAL_VERSION;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") throw new Error("CredentialVersionUnavailable");
    return versionFromText(await readFile(file, "utf8"));
  }
}

export async function writeLocalAdminCredentialVersion(next: string, env: Env = process.env, directory?: string): Promise<void> {
  if (credentialVersionFromEnvironment(env)) throw new Error("CredentialVersionEnvironment");
  if (!isCredentialVersion(next)) throw new Error("CredentialVersionInvalid");
  const file = credentialVersionPath(env, directory);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, next, "utf8");
  await rename(temporary, file);
}

function versionFromText(text: string): string | null {
  const value = text.trim();
  return isCredentialVersion(value) ? value : null;
}
