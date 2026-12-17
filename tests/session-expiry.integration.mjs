/**
 * Timed session checks against the isolated server at http://localhost:3109.
 * Prints statuses, cookie flags, and timestamp deltas. Does not print tokens or secrets.
 */
import { decode } from "next-auth/jwt";

const BASE = process.env.SESSION_TEST_BASE || "http://localhost:3109";
const secret = process.env.NEXTAUTH_SECRET || "";
const sellerA = { email: "ada.seller@example.test", password: process.env.SELLER_A_PASSWORD || "" };
const sellerB = { email: "ben.seller@example.test", password: process.env.SELLER_B_PASSWORD || "" };
const admin = { email: "admin.monitor@example.test", password: process.env.ADMIN_PASSWORD || "" };

const results = [];

function record(name, ok, observed) {
  results.push({ name, pass: ok ? "PASS" : "FAIL", observed });
  console.log(`${ok ? "PASS" : "FAIL"} ${name} ${observed}`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cookieFlags(header) {
  const parts = header.split(";").map((part) => part.trim());
  const name = parts[0].split("=")[0];
  const expires = parts.find((part) => part.toLowerCase().startsWith("expires="));
  const maxAge = parts.find((part) => part.toLowerCase().startsWith("max-age="));
  let lifetimeSeconds = null;
  if (maxAge) lifetimeSeconds = Number(maxAge.split("=")[1]);
  else if (expires) lifetimeSeconds = Math.round((Date.parse(expires.slice(8)) - Date.now()) / 1000);
  return {
    name,
    httpOnly: parts.some((part) => part.toLowerCase() === "httponly"),
    secure: parts.some((part) => part.toLowerCase() === "secure"),
    sameSite: (parts.find((part) => part.toLowerCase().startsWith("samesite=")) || "").split("=")[1] || "",
    lifetimeSeconds,
  };
}

function sessionCookie(response) {
  const headers = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const raw = headers.find((header) => header.startsWith("next-auth.session-token=") || header.startsWith("__Secure-next-auth.session-token="));
  if (!raw) return null;
  const value = raw.split(";")[0].slice(raw.indexOf("=") + 1);
  return { flags: cookieFlags(raw), value };
}

async function claimsOf(value) {
  if (!value || !secret) return null;
  const claims = await decode({ token: value, secret });
  if (!claims) return null;
  return { loginAt: claims.loginAt, lastActive: claims.lastActive, role: claims.role };
}

async function login(provider, email, password) {
  const csrfRes = await fetch(`${BASE}/api/auth/csrf`);
  const csrf = await csrfRes.json();
  const csrfCookie = (typeof csrfRes.headers.getSetCookie === "function" ? csrfRes.headers.getSetCookie() : [])
    .map((header) => header.split(";")[0])
    .join("; ");
  const started = Date.now();
  const res = await fetch(`${BASE}/api/auth/callback/${provider}`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", cookie: csrfCookie },
    body: new URLSearchParams({ csrfToken: csrf.csrfToken, email, password, callbackUrl: `${BASE}/`, json: "true" }),
    redirect: "manual",
  });
  const session = sessionCookie(res);
  const claims = await claimsOf(session?.value);
  return { status: res.status, started, flags: session?.flags || null, value: session?.value || "", claims };
}

async function authed(path, value, method = "GET") {
  const res = await fetch(`${BASE}${path}`, { method, headers: { cookie: `next-auth.session-token=${value}` }, redirect: "manual" });
  const session = sessionCookie(res);
  let ids = [];
  if (path === "/api/seller/orders" && res.status === 200) {
    const body = await res.json();
    ids = Array.isArray(body) ? body.map((order) => order.id) : [];
  }
  return { status: res.status, location: res.headers.get("location"), ids, value: session?.value || value, flags: session?.flags || null };
}

async function main() {
  if (!secret || !sellerA.password || !sellerB.password || !admin.password) {
    throw new Error("Missing isolated test credentials in the environment");
  }

  const first = await login("seller", sellerA.email, sellerA.password);
  record(
    "Seller A login cookie",
    first.status === 200 && first.flags?.name === "next-auth.session-token" && first.flags.httpOnly === true && first.flags.secure === false && first.flags.sameSite.toLowerCase() === "lax" && first.flags.lifetimeSeconds <= 45 && first.flags.lifetimeSeconds >= 30,
    `callback ${first.status}; HttpOnly ${first.flags?.httpOnly}; Secure ${first.flags?.secure}; SameSite ${first.flags?.sameSite}; lifetime ${first.flags?.lifetimeSeconds}s`
  );

  const ordersA = await authed("/api/seller/orders", first.value);
  record(
    "Seller A orders while fresh",
    ordersA.status === 200 && ordersA.ids.includes("ord-seller-a") && ordersA.ids.includes("ord-mixed") && !ordersA.ids.includes("ord-seller-b"),
    `status ${ordersA.status}; ids ${ordersA.ids.join(",")}`
  );
  const touched = await claimsOf(ordersA.value);
  record(
    "Seller A activity keeps loginAt and moves lastActive",
    touched?.loginAt === first.claims?.loginAt && typeof touched?.lastActive === "number" && touched.lastActive >= (first.claims?.lastActive || 0),
    `loginAt unchanged ${touched?.loginAt === first.claims?.loginAt}; lastActive moved ${(touched?.lastActive || 0) - (first.claims?.lastActive || 0)}s`
  );

  const sellerBLogin = await login("seller", sellerB.email, sellerB.password);
  const ordersB = await authed("/api/seller/orders", sellerBLogin.value);
  record(
    "Seller B isolation",
    ordersB.status === 200 && ordersB.ids.includes("ord-seller-b") && ordersB.ids.includes("ord-mixed") && !ordersB.ids.includes("ord-seller-a"),
    `status ${ordersB.status}; ids ${ordersB.ids.join(",")}`
  );
  const sellerOnAdmin = await authed("/api/admin/sellers", sellerBLogin.value);
  record("Seller token cannot call administrator API", sellerOnAdmin.status === 401, `status ${sellerOnAdmin.status}`);

  const refreshLogin = await login("seller", sellerA.email, sellerA.password);
  const refresh = await fetch(`${BASE}/api/auth/session`, { headers: { cookie: `next-auth.session-token=${refreshLogin.value}` } });
  const refreshed = sessionCookie(refresh);
  const refreshedClaims = await claimsOf(refreshed?.value || "");
  record(
    "Background session refresh does not move loginAt or lastActive",
    refresh.status === 200 && refreshedClaims?.loginAt === refreshLogin.claims?.loginAt && refreshedClaims?.lastActive === refreshLogin.claims?.lastActive,
    `session ${refresh.status}; loginAt unchanged ${refreshedClaims?.loginAt === refreshLogin.claims?.loginAt}; lastActive unchanged ${refreshedClaims?.lastActive === refreshLogin.claims?.lastActive}`
  );
  await sleep(22_000);
  const idleOrders = await authed("/api/seller/orders", refreshed?.value || refreshLogin.value);
  const idlePage = await authed("/seller/dashboard", refreshed?.value || refreshLogin.value);
  record(
    "Seller A idle timeout",
    idleOrders.status === 401 && idlePage.status === 307 && (idlePage.location || "").includes("/seller/login"),
    `orders ${idleOrders.status}; dashboard ${idlePage.status} ${idlePage.location || ""}`
  );

  const absolute = await login("seller", sellerA.email, sellerA.password);
  let current = absolute.value;
  let loginAt = absolute.claims?.loginAt;
  const marks = [18_000, 36_000];
  let activityOk = true;
  for (const mark of marks) {
    await sleep(Math.max(0, absolute.started + mark - Date.now()));
    const step = await authed("/api/seller/orders", current);
    const stepClaims = await claimsOf(step.value);
    current = step.value;
    activityOk &&= step.status === 200 && stepClaims?.loginAt === loginAt;
  }
  await sleep(Math.max(0, absolute.started + 50_000 - Date.now()));
  const expired = await authed("/api/seller/orders", current);
  record(
    "Seller A absolute limit survives activity and session use",
    activityOk && expired.status === 401,
    `activity before limit ${activityOk}; orders after 50s ${expired.status}`
  );

  const adminLogin = await login("admin", admin.email, admin.password);
  const adminFresh = await authed("/api/admin/sellers", adminLogin.value);
  record(
    "Administrator login cookie and API",
    adminLogin.flags?.httpOnly === true && adminLogin.flags?.secure === false && adminLogin.flags?.sameSite.toLowerCase() === "lax" && adminFresh.status === 200,
    `lifetime ${adminLogin.flags?.lifetimeSeconds}s; sellers API ${adminFresh.status}`
  );
  await sleep(22_000);
  const adminIdle = await authed("/api/admin/sellers", adminLogin.value);
  const adminPage = await authed("/admin", adminLogin.value);
  record(
    "Administrator idle timeout",
    adminIdle.status === 401 && adminPage.status === 307 && (adminPage.location || "").includes("/admin/login"),
    `API ${adminIdle.status}; dashboard ${adminPage.status} ${adminPage.location || ""}`
  );

  const adminAbsolute = await login("admin", admin.email, admin.password);
  let adminCookie = adminAbsolute.value;
  await sleep(Math.max(0, adminAbsolute.started + 15_000 - Date.now()));
  const adminEarly = await authed("/api/admin/sellers", adminCookie);
  adminCookie = adminEarly.value;
  await sleep(Math.max(0, adminAbsolute.started + 32_000 - Date.now()));
  const adminMid = await authed("/api/admin/sellers", adminCookie);
  adminCookie = adminMid.value;
  await sleep(Math.max(0, adminAbsolute.started + 50_000 - Date.now()));
  const adminEnd = await authed("/api/admin/sellers", adminCookie);
  record(
    "Administrator absolute limit",
    adminEarly.status === 200 && adminMid.status === 200 && adminEnd.status === 401,
    `API at 15s ${adminEarly.status}; API at 32s ${adminMid.status}; API at 50s ${adminEnd.status}`
  );

  const failed = results.filter((item) => item.pass === "FAIL").length;
  console.log(JSON.stringify({ failed, passed: results.length - failed, total: results.length }));
  if (failed) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "session test failed");
  process.exit(1);
});
