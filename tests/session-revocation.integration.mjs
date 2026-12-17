/**
 * Server-side revocation checks against http://localhost:3109.
 * Prints statuses and order ids only. Does not print tokens, fingerprints, or secrets.
 */
import { readFileSync, statSync, writeFileSync, utimesSync } from "node:fs";
import { join } from "node:path";

const BASE = process.env.SESSION_TEST_BASE || "http://localhost:3109";
const dataDir = process.env.MIAHA_DATA_DIR || "";
const sellerA = { email: "ada.seller@example.test", password: process.env.SELLER_A_PASSWORD || "" };
const sellerB = { email: "ben.seller@example.test", password: process.env.SELLER_B_PASSWORD || "" };
const admin = { email: "admin.monitor@example.test", password: process.env.ADMIN_PASSWORD || "" };
const results = [];

function record(name, ok, observed) {
  results.push({ name, pass: ok ? "PASS" : "FAIL", observed });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${observed}`);
}

function cookieFlags(header) {
  const parts = header.split(";").map((part) => part.trim());
  return {
    name: parts[0].split("=")[0],
    httpOnly: parts.some((part) => part.toLowerCase() === "httponly"),
    secure: parts.some((part) => part.toLowerCase() === "secure"),
    sameSite: (parts.find((part) => part.toLowerCase().startsWith("samesite=")) || "").split("=")[1] || "",
  };
}

function sessionCookie(response) {
  const headers = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const raw = headers.find((header) => header.startsWith("next-auth.session-token=") || header.startsWith("__Secure-next-auth.session-token="));
  if (!raw) return null;
  return { flags: cookieFlags(raw), value: raw.split(";")[0].slice(raw.indexOf("=") + 1) };
}

async function login(provider, email, password) {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
  const csrf = await csrfRes.json();
  const csrfCookie = (typeof csrfRes.headers.getSetCookie === "function" ? csrfRes.headers.getSetCookie() : [])
    .map((header) => header.split(";")[0])
    .join("; ");
  const res = await fetch(`${BASE}/api/auth/callback/${provider}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: csrfCookie },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken, email, password, callbackUrl: `${BASE}/`, json: "true" }),
    redirect: "manual",
  });
  const session = sessionCookie(res);
  return { status: res.status, flags: session?.flags || null, value: session?.value || "" };
}

async function authed(path, value, method = "GET", body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      cookie: `next-auth.session-token=${value}`,
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    redirect: "manual",
  });
  let ids = [];
  if (res.status === 200 && path === "/api/seller/orders") {
    const parsed = await res.json().catch(() => null);
    ids = Array.isArray(parsed) ? parsed.map((order) => order.id) : [];
  }
  return { status: res.status, location: res.headers.get("location") || "", ids };
}

async function signOut(value) {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`, { headers: { cookie: `next-auth.session-token=${value}` } });
  const csrf = await csrfRes.json();
  const csrfCookie = (typeof csrfRes.headers.getSetCookie === "function" ? csrfRes.headers.getSetCookie() : [])
    .map((header) => header.split(";")[0])
    .join("; ");
  const res = await fetch(`${BASE}/api/auth/signout`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: [csrfCookie, `next-auth.session-token=${value}`].filter(Boolean).join("; "),
    },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken, callbackUrl: `${BASE}/`, json: "true" }),
    redirect: "manual",
  });
  return res.status;
}

function versionFile() {
  return join(dataDir, "admin-credential-version");
}

function readVersion() {
  return readFileSync(versionFile(), "utf8").trim();
}

function writeVersion(value) {
  writeFileSync(versionFile(), value);
}

async function main() {
  if (!sellerA.password || !sellerB.password || !admin.password || !dataDir) {
    record("configuration", false, "missing isolated test configuration");
    process.exitCode = 1;
    return;
  }
  const sellersFile = join(dataDir, "sellers.json");
  const ordersFile = join(dataDir, "orders.json");
  const sellersBefore = readFileSync(sellersFile);
  const sellersTime = statSync(sellersFile);
  const ordersTime = statSync(ordersFile).mtimeMs;
  const restoreFiles = () => {
    writeFileSync(sellersFile, sellersBefore);
    utimesSync(sellersFile, sellersTime.atime, sellersTime.mtime);
  };

  try {
  const check = await fetch(`${BASE}/api/internal/session-check`, { cache: "no-store" });
  const checkBody = await check.json().catch(() => null);
  record("unauthenticated registry check", check.status === 200 && checkBody?.ok === false, `status ${check.status}`);

  const warm = await login("seller", sellerA.email, sellerA.password);
  await authed("/api/seller/orders", warm.value);

  const first = await login("seller", sellerA.email, sellerA.password);
  const second = await login("seller", sellerA.email, sellerA.password);
  record("two seller sessions issued", first.status === 200 && second.status === 200 && Boolean(first.value) && Boolean(second.value) && first.value !== second.value, `statuses ${first.status},${second.status}`);
  record(
    "seller cookie flags",
    first.flags?.httpOnly === true && first.flags?.secure === false && first.flags?.sameSite.toLowerCase() === "lax" && first.flags?.name === "next-auth.session-token",
    `httpOnly ${first.flags?.httpOnly} secure ${first.flags?.secure} sameSite ${first.flags?.sameSite}`
  );

  const signedOut = await signOut(first.value);
  const firstAfter = await authed("/api/seller/orders", first.value);
  const secondAfter = await authed("/api/seller/orders", second.value);
  record("logout revokes only that session", signedOut < 400 && firstAfter.status === 401 && secondAfter.status === 200, `signout ${signedOut} first ${firstAfter.status} second ${secondAfter.status}`);

  const third = await login("seller", sellerA.email, sellerA.password);
  const thirdReady = await authed("/api/seller/orders", third.value);
  const secondReady = await authed("/api/seller/orders", second.value);
  const sellerBControl = await login("seller", sellerB.email, sellerB.password);
  const sellerBReady = await authed("/api/seller/orders", sellerBControl.value);
  const suspensionStarted = Date.now();
  const adminSession = await login("admin", admin.email, admin.password);
  const suspended = await authed("/api/admin/sellers/seller-a", adminSession.value, "PATCH", { status: "pending" });
  const suspendedAccess = await authed("/api/seller/orders", second.value);
  const suspendedThird = await authed("/api/seller/orders", third.value);
  const suspendedPage = await authed("/seller/dashboard", second.value);
  const sellerBDuring = await authed("/api/seller/orders", sellerBControl.value);
  const suspensionElapsed = (Date.now() - suspensionStarted) / 1000;
  record(
    "account revocation ends every previous seller session",
    thirdReady.status === 200 && secondReady.status === 200 && sellerBReady.status === 200 && suspended.status === 200 && suspendedAccess.status === 401 && suspendedThird.status === 401 && suspendedPage.status === 307 && sellerBDuring.status === 200 && suspensionElapsed < 15,
    `patch ${suspended.status} sessions ${suspendedAccess.status},${suspendedThird.status} page ${suspendedPage.status} control ${sellerBDuring.status} elapsed ${suspensionElapsed.toFixed(1)}s`
  );

  const restored = await authed("/api/admin/sellers/seller-a", adminSession.value, "PATCH", { status: "approved" });
  const oldStillBlocked = await authed("/api/seller/orders", second.value);
  const thirdStillBlocked = await authed("/api/seller/orders", third.value);
  const fresh = await login("seller", sellerA.email, sellerA.password);
  const freshOrders = await authed("/api/seller/orders", fresh.value);
  const sellerOnAdmin = await authed("/api/admin/sellers", fresh.value);
  record(
    "restored seller needs a new session and stays isolated",
    restored.status === 200 && oldStillBlocked.status === 401 && thirdStillBlocked.status === 401 && fresh.status === 200 && freshOrders.ids.join(",") === "ord-seller-a,ord-mixed" && sellerOnAdmin.status === 401,
    `restore ${restored.status} old ${oldStillBlocked.status},${thirdStillBlocked.status} orders ${freshOrders.ids.join(",") || "none"} admin ${sellerOnAdmin.status}`
  );

  const other = await login("seller", sellerB.email, sellerB.password);
  const otherOrders = await authed("/api/seller/orders", other.value);
  record("seller B isolation", otherOrders.status === 200 && otherOrders.ids.join(",") === "ord-seller-b,ord-mixed", otherOrders.ids.join(",") || `status ${otherOrders.status}`);

  const adminOne = await login("admin", admin.email, admin.password);
  const adminTwo = await login("admin", admin.email, admin.password);
  const adminOut = await signOut(adminOne.value);
  const adminOneAfter = await authed("/api/admin/sellers", adminOne.value);
  const adminTwoAfter = await authed("/api/admin/sellers", adminTwo.value);
  record(
    "administrator logout revokes only that session",
    adminOut < 400 && adminOneAfter.status === 401 && adminTwoAfter.status === 200,
    `signout ${adminOut} first ${adminOneAfter.status} second ${adminTwoAfter.status}`
  );
  const credentialStarted = Date.now();
  const previousVersion = readVersion();
  const rotatedVersion = `gen${Date.now()}`;
  writeVersion(rotatedVersion);
  const afterCredential = await authed("/api/admin/sellers", adminTwo.value);
  const afterPage = await authed("/admin", adminTwo.value);
  const sellerDuringCredential = await authed("/api/seller/orders", sellerBControl.value);
  const adminFresh = await login("admin", admin.email, admin.password);
  const adminFreshApi = await authed("/api/admin/sellers", adminFresh.value);
  const credentialElapsed = (Date.now() - credentialStarted) / 1000;
  record(
    "administrator credential version change revokes earlier sessions",
    previousVersion !== rotatedVersion && afterCredential.status === 401 && afterPage.status === 307 && sellerDuringCredential.status === 200 && adminFresh.status === 200 && adminFreshApi.status === 200 && credentialElapsed < 15,
    `api ${afterCredential.status} page ${afterPage.status} control ${sellerDuringCredential.status} fresh ${adminFreshApi.status} elapsed ${credentialElapsed.toFixed(1)}s`
  );
  writeVersion(previousVersion);
  const rolledBack = await authed("/api/admin/sellers", adminTwo.value);
  const forwardVersion = `gen${Date.now()}b`;
  writeVersion(forwardVersion);
  const adminUsable = await login("admin", admin.email, admin.password);
  const adminUsableApi = await authed("/api/admin/sellers", adminUsable.value);
  record(
    "restoring an old credential version does not reactivate sessions",
    rolledBack.status === 401 && adminUsable.status === 200 && adminUsableApi.status === 200,
    `rolled back ${rolledBack.status} fresh ${adminUsableApi.status}`
  );

  } finally {
    restoreFiles();
  }
  const sellersSame = readFileSync(sellersFile).equals(sellersBefore);
  const ordersSame = statSync(ordersFile).mtimeMs === ordersTime;
  record("fictional seller and order files restored", sellersSame && ordersSame, `sellers ${sellersSame} orders ${ordersSame}`);

  const failed = results.filter((item) => item.pass === "FAIL").length;
  console.log(JSON.stringify({ failed, passed: results.length - failed, total: results.length }));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "revocation test failed");
  process.exitCode = 1;
});
