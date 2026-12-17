/**
 * Checks a locally running production server. Does not deploy or call Stripe.
 */
import { request as httpRequest } from "node:http";
import { encode } from "next-auth/jwt";

const BASE = process.env.CSP_BASE_URL || "http://127.0.0.1:3108";
const SECRET = process.env.NEXTAUTH_SECRET || "csp-report-only-local-test-secret-32chars";
const results = [];

function record(name, expected, observed, status) {
  results.push({ name, expected, observed, status });
}

function directive(policy, name) {
  return (policy || "").split(";").map((part) => part.trim()).find((part) => part === name || part.startsWith(`${name} `)) || "";
}

function nonceFrom(policy) {
  const match = directive(policy, "script-src").match(/'nonce-([^']+)'/);
  return match ? match[1] : "";
}

async function get(path, token) {
  const headers = token ? { cookie: `next-auth.session-token=${token}` } : {};
  const res = await fetch(`${BASE}${path}`, { headers, redirect: "manual" });
  const text = await res.text();
  return {
    status: res.status,
    location: res.headers.get("location"),
    enforced: res.headers.get("content-security-policy") || "",
    reportOnly: res.headers.get("content-security-policy-report-only") || "",
    cacheControl: res.headers.get("cache-control") || "",
    text,
  };
}

async function session(role, id, name, email) {
  return encode({ token: { id, role, email, name, sub: id }, secret: SECRET });
}

const seller = await session("seller", "seller-a", "Ada Example", "ada.seller@example.test");
const buyer = await session("buyer", "buyer-casey", "Casey Example", "casey.buyer@example.test");
const admin = await session("admin", "1", "Admin", "admin.fictional@example.test");

function headerNames(url) {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, (res) => {
      const names = [];
      for (let i = 0; i < res.rawHeaders.length; i += 2) names.push(res.rawHeaders[i].toLowerCase());
      res.resume();
      res.on("end", () => resolve(names));
    });
    req.on("error", reject);
    req.end();
  });
}

const first = await get("/");
const second = await get("/");
const nonceA = nonceFrom(first.enforced);
const nonceB = nonceFrom(second.enforced);
const headerList = await headerNames(`${BASE}/`);
const enforcedCount = headerList.filter((name) => name === "content-security-policy").length;
const reportOnlyCount = headerList.filter((name) => name === "content-security-policy-report-only").length;
const scriptsA = [...first.text.matchAll(/<script\b([^>]*)>/g)].map((match) => match[1]);
const nonceScriptsA = scriptsA.filter((attrs) => attrs.includes(`nonce="${nonceA}"`) || attrs.includes(`nonce='${nonceA}'`));
const bareScripts = scriptsA.filter((attrs) => !attrs.includes("nonce="));

record(
  "Single enforced CSP header",
  "One Content-Security-Policy header and no report-only header",
  `enforced ${enforcedCount}, report-only ${reportOnlyCount}`,
  enforcedCount === 1 && reportOnlyCount === 0 ? "PASS" : "FAILED"
);
record(
  "Enforced script policy",
  "Nonce and strict-dynamic, without unsafe-inline or unsafe-eval",
  directive(first.enforced, "script-src") || "missing",
  directive(first.enforced, "script-src").includes(`'nonce-${nonceA}'`) &&
    directive(first.enforced, "script-src").includes("'strict-dynamic'") &&
    !directive(first.enforced, "script-src").includes("unsafe-inline") &&
    !directive(first.enforced, "script-src").includes("unsafe-eval")
    ? "PASS" : "FAILED"
);
record(
  "object-src and frame-ancestors",
  "object-src 'none' and frame-ancestors 'none' on the enforced policy",
  `${directive(first.enforced, "object-src")}; ${directive(first.enforced, "frame-ancestors")}`,
  directive(first.enforced, "object-src") === "object-src 'none'" && directive(first.enforced, "frame-ancestors") === "frame-ancestors 'none'" ? "PASS" : "FAILED"
);
record(
  "Style policy preserved",
  "style-src keeps unsafe-inline and Google fonts",
  directive(first.enforced, "style-src") || "missing",
  directive(first.enforced, "style-src") === "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com" ? "PASS" : "FAILED"
);
record(
  "Stripe directives preserved",
  "connect-src and frame-src still allow Stripe",
  `${directive(first.enforced, "connect-src")}; ${directive(first.enforced, "frame-src")}`,
  directive(first.enforced, "connect-src") === "connect-src 'self' https://api.stripe.com https://*.stripe.com" &&
    directive(first.enforced, "frame-src") === "frame-src https://js.stripe.com https://hooks.stripe.com"
    ? "PASS" : "FAILED"
);
record(
  "Distinct nonces",
  "Two homepage responses use different nonces",
  `${nonceA} | ${nonceB}`,
  nonceA && nonceB && nonceA !== nonceB ? "PASS" : "FAILED"
);
record(
  "Nonce applied to framework scripts",
  "Every script tag on the homepage carries the response nonce",
  `${nonceScriptsA.length} tagged, ${bareScripts.length} without nonce, ${scriptsA.length} total`,
  scriptsA.length > 0 && bareScripts.length === 0 && nonceScriptsA.length === scriptsA.length ? "PASS" : "FAILED"
);
record(
  "Second response nonce matches its scripts",
  "The second homepage nonce appears on that response's scripts",
  nonceB,
  nonceB && second.text.includes(`nonce="${nonceB}"`) && !second.text.includes(`nonce="${nonceA}"`) ? "PASS" : "FAILED"
);

async function page(name, path, token, expectStatus, needle) {
  const res = await get(path, token);
  const ok = res.status === expectStatus && (!needle || res.text.includes(needle) || (res.location || "").includes(needle));
  record(name, `HTTP ${expectStatus}${needle ? ` and ${needle}` : ""}`, `HTTP ${res.status} ${res.location || ""}`.trim(), ok ? "PASS" : "FAILED");
  return res;
}

const home = first;
record(
  "Homepage",
  "HTTP 200 and a products link",
  `HTTP ${home.status}`,
  home.status === 200 && home.text.includes('href="/products"') ? "PASS" : "FAILED"
);
await page("Products navigation", "/products", null, 200, "Products");
await page("Checkout page", "/checkout", null, 200, "Checkout");
await page("Seller registration", "/seller/register", null, 200, "Become a seller");
await page("Seller login", "/seller/login", null, 200, "Seller login");
await page("Seller dashboard signed out", "/seller/dashboard", null, 307, "/seller/login");
await page("Seller dashboard signed in", "/seller/dashboard", seller, 200, "Seller dashboard");
await page("Buyer cannot open seller dashboard", "/seller/dashboard", buyer, 307, "/seller/login");
await page("Administrator login", "/admin/login", null, 200, "Admin login");
await page("Administrator area signed out", "/admin", null, 307, "/admin/login");
await page("Administrator area signed in", "/admin", admin, 200, "Admin");
await page("Seller cannot open administrator area", "/admin", seller, 307, "/admin/login");

const orders = await get("/api/seller/orders");
record(
  "Seller orders API remains protected",
  "Signed-out request is rejected",
  `HTTP ${orders.status}`,
  orders.status === 401 ? "PASS" : "FAILED"
);

const card = await fetch(`${BASE}/api/checkout-session`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ items: [], total: 0, customer: {} }),
});
await card.text();
record(
  "Stripe card payment",
  "Not tested. This server has no Stripe test credentials and no payment was created.",
  `checkout-session HTTP ${card.status}`,
  "NOT_TESTED"
);

record(
  "Homepage cache header",
  "Cache-Control is present on the dynamic homepage",
  first.cacheControl || "no cache-control header",
  first.cacheControl ? "PASS" : "FAILED"
);

const failed = results.filter((item) => item.status === "FAILED").length;
console.log(JSON.stringify({ failed, results }, null, 2));
process.exit(failed > 0 ? 1 : 0);
