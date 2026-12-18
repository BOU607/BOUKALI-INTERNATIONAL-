/**
 * Operator workstation enrollment. Vercel functions never run this script.
 * It refuses a non-interactive terminal and writes the authenticator only after one current code verifies.
 * It does not ask for or change the administrator password.
 *
 * Local isolated test:
 *   node --experimental-strip-types --import ./tests/register-ts.mjs scripts/enroll-admin-totp.ts
 * Replace a working authenticator:
 *   node --experimental-strip-types --import ./tests/register-ts.mjs scripts/enroll-admin-totp.ts --replace
 * Lost authenticator, deleted record, or both Redis keys gone:
 *   node --experimental-strip-types --import ./tests/register-ts.mjs scripts/enroll-admin-totp.ts --recover
 *
 * Production ceremony, only from this workstation before the release serves traffic:
 * 1. Store a new 32-byte ADMIN_TOTP_KEY offline. Do not commit it or put it in the browser.
 * 2. Create a Redis user that can touch only miaha:admin-totp:v1 and miaha:admin-mfa-policy:v1
 *    (HGET, HSET, HDEL, HKEYS, EVAL). Refuse ~* and +@all.
 * 3. Set ADMIN_TOTP_REDIS_URL to that user's rediss:// URL. Do not point it at the application cache.
 * 4. Run this script with --production and type the confirmation it requests.
 * 5. Write the recovery codes on paper. They are shown once.
 * 6. Confirm one authenticator login, then deploy. Production rejects password-only sign-in
 *    when either Redis key or the test flag is missing, so enrollment has to exist first.
 * Do not set MIAHA_TOTP_TEST or the HTTP setup token in production.
 */
import { createInterface } from "readline";
import { createRequire } from "module";
import { retireAdministratorSessions } from "../lib/session-access.ts";
import {
  activateAdminTotp,
  authenticatorSecret,
  createRecoveryCodes,
  formatRecoveryCode,
  readAdminMfaSnapshot,
  replaceAdminTotp,
  totpFor,
  type TotpRedis,
} from "../lib/admin-totp.ts";

const require = createRequire(import.meta.url);
const replace = process.argv.includes("--replace");
const recover = process.argv.includes("--recover");
const production = process.argv.includes("--production");

function fail(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function loopbackUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "redis:" && url.protocol !== "rediss:") return null;
    if (url.hostname !== "127.0.0.1" && url.hostname !== "localhost") return null;
    return url;
  } catch {
    return null;
  }
}

async function operatorRedis(url: string): Promise<TotpRedis> {
  const { default: IORedis } = require("ioredis") as typeof import("ioredis");
  const redis = new IORedis(url, { maxRetriesPerRequest: 1, connectTimeout: 5_000 });
  redis.on("error", () => undefined);
  const version = String(await redis.info("server")).match(/redis_version:(.+)/)?.[1]?.trim() ?? "";
  let acl = false;
  try {
    await redis.call("ACL", "WHOAMI");
    acl = true;
  } catch {
    acl = false;
  }
  if (production && !acl) {
    redis.disconnect();
    fail("Production enrollment requires a Redis ACL user limited to the authenticator keys.");
  }
  if (!acl && !version.startsWith("5.")) {
    redis.disconnect();
    fail("Redis ACL is unavailable. Enrollment on this server is refused.");
  }
  if (acl) {
    const who = String(await redis.call("ACL", "WHOAMI"));
    const user = await redis.call("ACL", "GETUSER", who);
    const flat = JSON.stringify(user);
    const unrestricted = flat.includes("~*") || flat.includes("+@all");
    if (unrestricted && process.env.MIAHA_TOTP_TEST !== "1") {
      redis.disconnect();
      fail("The Redis user can read the whole server. Use a user limited to the authenticator key.");
    }
  } else {
    process.stdout.write("This local Redis 5 server has no ACL users. The connection sends only the authenticator script.\n");
  }
  return {
    eval(script, keys, args) {
      return redis.eval(script, keys.length, ...keys, ...args);
    },
  };
}

async function ask(prompt: string): Promise<string> {
  const input = createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise<string>((resolve) => input.question(prompt, resolve));
  input.close();
  return answer.trim();
}

function productionUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== "rediss:") return false;
    if (url.hostname === "127.0.0.1" || url.hostname === "localhost") return false;
    return true;
  } catch {
    return false;
  }
}

async function main() {
  if (replace && recover) fail("Choose either replacement or recovery.");
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail("Enrollment requires an interactive terminal.");
  if (process.env.MIAHA_TOTP_TEST === "1" && production) fail("The local test flag cannot authorize production enrollment.");
  const redisUrl = process.env.ADMIN_TOTP_REDIS_URL?.trim() ?? "";
  if (production) {
    if (!productionUrl(redisUrl)) fail("Production enrollment requires a TLS Redis URL that is not loopback.");
  } else if (!loopbackUrl(redisUrl)) {
    fail("ADMIN_TOTP_REDIS_URL must be a loopback Redis URL.");
  }
  if (!process.env.ADMIN_TOTP_KEY?.trim()) fail("ADMIN_TOTP_KEY is missing.");
  const backup = await ask("Type backup-confirmed after ADMIN_TOTP_KEY is stored offline: ");
  if (backup !== "backup-confirmed") fail("Enrollment stopped. Store the encryption key offline first.");
  if (production) {
    const confirm = await ask("Type enroll production authenticator: ");
    if (confirm !== "enroll production authenticator") fail("Production enrollment was not confirmed.");
  }
  const redis = await operatorRedis(redisUrl);
  const snapshot = await readAdminMfaSnapshot();
  if (replace && (!snapshot.required || snapshot.unavailable || snapshot.generation === null)) {
    fail("The current authenticator cannot be replaced. Run with --recover to issue a new authentication epoch.");
  }
  if (!replace && snapshot.required && !snapshot.unavailable) {
    fail("An authenticator is already active. Run with --replace.");
  }
  const secret = authenticatorSecret();
  const recoveryCodes = createRecoveryCodes();
  const account = process.env.ADMIN_EMAIL?.trim() || "administrator";
  const uri = totpFor(secret, account).toString();
  process.stdout.write(replace ? "Replacement authenticator\n" : recover ? "Recovery authenticator\n" : "New authenticator\n");
  try {
    const qrcode = require("qrcode") as { toString: (value: string, options: { type: string }) => Promise<string> };
    process.stdout.write(`${await qrcode.toString(uri, { type: "terminal" })}\n`);
  } catch {
    process.stdout.write("QR rendering is unavailable. Enter this URI in the authenticator:\n");
  }
  process.stdout.write(`${uri}\n`);
  process.stdout.write("Recovery codes, shown once:\n");
  for (const code of recoveryCodes) process.stdout.write(`${formatRecoveryCode(code)}\n`);
  const code = await ask("Current authenticator code: ");
  if (replace) {
    const result = await replaceAdminTotp({
      redis,
      expectedGeneration: snapshot.generation ?? 0,
      secret,
      code,
      recoveryCodes,
    });
    if (!result.ok) fail("Replacement was not written. The previous authenticator is unchanged.");
    if (!(await retireAdministratorSessions())) {
      fail("Authenticator was saved, but existing sessions could not be revoked. Retry after the session registry recovers.");
    }
    process.stdout.write(`Replaced authentication epoch ${result.generation}. Previous administrator sessions are no longer valid.\n`);
  } else {
    const result = await activateAdminTotp({ redis, secret, code, recoveryCodes });
    if (!result.ok) fail(recover ? "Recovery was not written." : "Enrollment was not written.");
    if (!(await retireAdministratorSessions())) {
      fail("Authenticator was saved, but existing sessions could not be revoked. Retry after the session registry recovers.");
    }
    process.stdout.write(`${recover ? "Recovered" : "Activated"} authentication epoch ${result.generation}. Previous administrator sessions are no longer valid.\n`);
  }
  process.exit(0);
}

main().catch(() => fail("Enrollment failed."));
