/**
 * Hash-mode administrator login on a temporary server.
 * Uses fictional credentials and does not use ports 3108 or 3109.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash } from "bcryptjs";

const port = 3114;
const base = `http://127.0.0.1:${port}`;
const secret = "admin-password-test-secret-not-for-production";
const adminEmail = "admin.hash-check@example.test";
const adminPassword = "correct-fictional-password";
const plaintextOnly = "plaintext-must-not-work";
const sellerPassword = "seller-fictional-password";
const dataDir = mkdtempSync(join(tmpdir(), "miaha-admin-password-"));
mkdirSync(dataDir, { recursive: true });

const adminHash = await hash(adminPassword, 12);
const sellerHash = await hash(sellerPassword, 4);
writeFileSync(join(dataDir, "sellers.json"), JSON.stringify([{
  id: "seller-a",
  name: "Ada Example",
  email: "ada.seller@example.test",
  passwordHash: sellerHash,
  businessName: "Ada Fictional Shop",
  phone: "",
  status: "approved",
  createdAt: "2026-01-01T00:00:00.000Z",
}], null, 2));
writeFileSync(join(dataDir, "products.json"), "[]");
writeFileSync(join(dataDir, "orders.json"), "[]");
writeFileSync(join(dataDir, "jobs.json"), "[]");
writeFileSync(join(dataDir, "services.json"), "[]");
writeFileSync(join(dataDir, "visits.json"), "[]");
writeFileSync(join(dataDir, "admin-credential-version"), "isolated-v1");

const env = { ...process.env, NODE_ENV: "development" };
for (const key of [
  "KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
  "kv_REST_API_URL", "kv_REST_API_TOKEN", "STORAGE_REST_API_URL", "STORAGE_REST_API_TOKEN",
  "REDIS_REST_API_URL", "REDIS_REST_API_TOKEN", "REDIS_URL", "REDIS_TOKEN",
  "KV_REDIS_URL", "kv_REDIS_URL", "kv_REDIS_TOKEN", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
  "ALLOW_LIVE_PAYMENTS", "ALLOW_DEV_SELLER", "RESEND_API_KEY",
]) env[key] = "";
env.MIAHA_DATA_DIR = dataDir;
env.MIAHA_DIST_DIR = ".next-integration";
env.MIAHA_SESSION_TEST = "1";
env.MIAHA_SESSION_ABSOLUTE_SECONDS = "3600";
env.MIAHA_SESSION_IDLE_SECONDS = "300";
env.NEXTAUTH_SECRET = secret;
env.NEXTAUTH_URL = base;
env.ADMIN_EMAIL = adminEmail;
env.ADMIN_PASSWORD = plaintextOnly;
env.ADMIN_PASSWORD_HASH = adminHash;

const server = spawn(process.execPath, [join(process.cwd(), "node_modules", "next", "dist", "bin", "next"), "dev", "-p", String(port), "-H", "127.0.0.1"], {
  cwd: process.cwd(),
  env,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
let log = "";
server.stdout.on("data", (chunk) => { log += chunk.toString(); });
server.stderr.on("data", (chunk) => { log += chunk.toString(); });

const results = [];
function record(name, pass, observed) {
  results.push(pass);
  console.log((pass ? "PASS" : "FAIL") + " " + name + " — " + observed);
}

async function login(provider, email, password) {
  const csrfRes = await fetch(base + "/api/auth/csrf");
  const csrf = await csrfRes.json();
  const csrfCookie = (csrfRes.headers.getSetCookie?.() || []).map((header) => header.split(";")[0]).join("; ");
  const res = await fetch(base + "/api/auth/callback/" + provider, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: csrfCookie },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken, email, password, callbackUrl: base + "/", json: "true" }),
    redirect: "manual",
  });
  const set = res.headers.getSetCookie?.() || [];
  const raw = set.find((header) => header.startsWith("next-auth.session-token="));
  const value = raw ? raw.split(";")[0].slice("next-auth.session-token=".length) : "";
  const text = await res.text();
  return { status: res.status, cookie: Boolean(value), value, leaked: text.includes(adminPassword) || text.includes(adminHash) || text.includes(plaintextOnly) };
}

async function authed(path, value) {
  const res = await fetch(base + path, { headers: { cookie: "next-auth.session-token=" + value }, redirect: "manual" });
  const text = await res.text();
  return { status: res.status, leaked: text.includes(adminPassword) || text.includes(adminHash) };
}

async function signOut(value) {
  const csrfRes = await fetch(base + "/api/auth/csrf", { headers: { cookie: "next-auth.session-token=" + value } });
  const csrf = await csrfRes.json();
  const csrfCookie = (csrfRes.headers.getSetCookie?.() || []).map((header) => header.split(";")[0]).join("; ");
  const res = await fetch(base + "/api/auth/signout", {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: [csrfCookie, "next-auth.session-token=" + value].filter(Boolean).join("; "),
    },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken, callbackUrl: base + "/", json: "true" }),
    redirect: "manual",
  });
  return res.status;
}

try {
  let ready = false;
  for (let i = 0; i < 180; i++) {
    try {
      const res = await fetch(base + "/api/auth/csrf");
      if (res.status === 200) { ready = true; await res.text(); break; }
    } catch { /* starting */ }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  if (!ready) throw new Error("Temporary server did not start. " + log.slice(-1500));

  const wrong = await login("admin", adminEmail, "wrong-fictional-password");
  const plaintext = await login("admin", adminEmail, plaintextOnly);
  const spaced = await login("admin", adminEmail, " " + adminPassword);
  const good = await login("admin", adminEmail, adminPassword);
  record(
    "Hash login accepts only the untrimmed fictional password",
    wrong.status === 401 && !wrong.cookie && plaintext.status === 401 && !plaintext.cookie && spaced.status === 401 && !spaced.cookie && good.status === 200 && good.cookie && !good.leaked,
    "wrong " + wrong.status + " plaintext " + plaintext.status + " spaced " + spaced.status + " good " + good.status
  );
  const visits = await authed("/api/visits", good.value);
  const session = await authed("/api/auth/session", good.value);
  record(
    "Administrator session can read visits without revealing the hash",
    visits.status === 200 && session.status === 200 && !visits.leaked && !session.leaked,
    "visits " + visits.status + " session " + session.status
  );
  const signedOut = await signOut(good.value);
  const after = await authed("/api/visits", good.value);
  record("Sign-out revokes the administrator session", signedOut < 400 && after.status === 401, "signout " + signedOut + " visits " + after.status);
  const seller = await login("seller", "ada.seller@example.test", sellerPassword);
  const orders = seller.cookie ? await authed("/api/seller/orders", seller.value) : { status: 0 };
  record("Seller login still reaches seller orders", seller.status === 200 && seller.cookie && orders.status === 200, "login " + seller.status + " orders " + orders.status);
  const failed = results.filter((pass) => !pass).length;
  console.log("RESULTS " + (results.length - failed) + "/" + results.length);
  if (failed) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  if (server.pid) spawn("taskkill.exe", ["/PID", String(server.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  rmSync(dataDir, { recursive: true, force: true });
}
