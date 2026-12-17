/**
 * Local HTTP integration test. Uses fictional people only.
 * Starts Next.js with an isolated data folder and no Stripe or Redis credentials.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode } from "next-auth/jwt";
import { stopProcessTree } from "./stop-process-tree.mjs";

const PORT = 3107;
const SECRET = "integration-test-secret-not-for-production-use";
const BASE = `http://127.0.0.1:${PORT}`;
const PHYSICAL_ADDRESS = "10 Fictional Lane, Testville";
const DIGITAL_ADDRESS = "99 Hidden Digital Road, Testville";
const BUYER_EMAIL = "casey.buyer@example.test";
const PAYMENT_ID = "pi_fictional_secret";
const TRANSFER_ID = "tr_fictional_secret";

const results = [];

function record(id, name, expected, observed, status) {
  const pass = status === true ? "PASS" : status === false ? "FAIL" : status;
  results.push({ id, name, expected, observed, pass });
}

function cookie(token) {
  return `next-auth.session-token=${token}`;
}

async function session(role, id, name, email) {
  return encode({
    token: { id, role, email, name, sub: id },
    secret: SECRET,
  });
}

const sellers = [
  {
    id: "seller-a",
    name: "Ada Example",
    email: "ada.seller@example.test",
    passwordHash: "not-used",
    businessName: "Ada Fictional Shop",
    phone: "",
    status: "approved",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "seller-b",
    name: "Ben Example",
    email: "ben.seller@example.test",
    passwordHash: "not-used",
    businessName: "Ben Fictional Shop",
    phone: "",
    status: "approved",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
];

const orders = [
  {
    id: "ord-shared",
    status: "paid",
    createdAt: "2026-02-01T00:00:00.000Z",
    total: 30.3,
    paymentIntentId: PAYMENT_ID,
    transferGroup: "order_ord-shared",
    customer: { name: "Casey Example", email: BUYER_EMAIL, address: PHYSICAL_ADDRESS },
    items: [
      { productId: "scarf", sellerId: "seller-a", name: "Fictional Wool Scarf", price: 10, quantity: 1, image: "", fulfillment: "physical" },
      { productId: "mug", sellerId: "seller-b", name: "Fictional Clay Mug", price: 20, quantity: 1, image: "", fulfillment: "physical" },
    ],
    payoutTransfers: [
      { sellerId: "seller-a", transferId: TRANSFER_ID, amount: 9.85, currency: "aud", releasedAt: "2026-02-02T00:00:00.000Z" },
    ],
  },
  {
    id: "ord-b-only",
    status: "paid",
    createdAt: "2026-02-03T00:00:00.000Z",
    total: 12,
    paymentIntentId: "pi_fictional_b_only",
    customer: { name: "Casey Example", email: BUYER_EMAIL, address: PHYSICAL_ADDRESS },
    items: [
      { productId: "lamp", sellerId: "seller-b", name: "Fictional Desk Lamp", price: 12, quantity: 1, image: "", fulfillment: "physical" },
    ],
  },
  {
    id: "ord-digital",
    status: "paid",
    createdAt: "2026-02-04T00:00:00.000Z",
    total: 23,
    paymentIntentId: "pi_fictional_digital",
    customer: { name: "Casey Example", email: BUYER_EMAIL, address: DIGITAL_ADDRESS },
    items: [
      { productId: "guide", sellerId: "seller-a", name: "Fictional Design Guide", price: 15, quantity: 1, image: "", fulfillment: "digital" },
      { productId: "notebook", sellerId: "seller-b", name: "Fictional Notebook", price: 8, quantity: 1, image: "", fulfillment: "physical" },
    ],
  },
];

function sensitive(body) {
  const text = JSON.stringify(body);
  return {
    email: text.includes(BUYER_EMAIL),
    payment: text.includes("pi_fictional"),
    transfer: text.includes(TRANSFER_ID),
    payout: text.includes("payoutTransfers"),
  };
}

function names(list) {
  return list.flatMap((order) => order.items.map((item) => item.name)).sort();
}

async function api(path, token, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (token) headers.cookie = cookie(token);
  const res = await fetch(`${BASE}${path}`, { ...options, headers, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, location: res.headers.get("location"), json, text };
}

function edgePath() {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

async function browserText(token, path) {
  const edge = edgePath();
  if (!edge || typeof WebSocket === "undefined") return null;
  const userDir = mkdtempSync(join(tmpdir(), "miaha-edge-"));
  const debugPort = 9223;
  const proc = spawn(edge, [
    "--headless=new",
    "--disable-gpu",
    `--remote-debugging-port=${debugPort}`,
    `--user-data-dir=${userDir}`,
    "about:blank",
  ], { stdio: "ignore" });
  try {
    let version = null;
    for (let i = 0; i < 40; i++) {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/version`);
        if (res.ok) {
          version = await res.json();
          break;
        }
      } catch {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    if (!version?.webSocketDebuggerUrl) return null;
    let nextId = 0;
    const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
    const target = list.find((entry) => entry.type === "page");
    if (!target?.webSocketDebuggerUrl) return null;
    const page = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      page.addEventListener("open", resolve);
      page.addEventListener("error", reject);
    });
    const pagePending = new Map();
    page.addEventListener("message", (event) => {
      const message = JSON.parse(event.data);
      if (message.id && pagePending.has(message.id)) {
        pagePending.get(message.id)(message);
        pagePending.delete(message.id);
      }
    });
    const pageSend = (method, params = {}) => new Promise((resolve) => {
      const id = ++nextId;
      pagePending.set(id, resolve);
      page.send(JSON.stringify({ id, method, params }));
    });
    await pageSend("Network.enable");
    await pageSend("Page.enable");
    if (token) {
      await pageSend("Network.setCookie", {
        name: "next-auth.session-token",
        value: token,
        url: BASE,
        httpOnly: true,
      });
    }
    await pageSend("Page.navigate", { url: `${BASE}${path}` });
    let text = "";
    for (let i = 0; i < 40; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const evaluated = await pageSend("Runtime.evaluate", {
        expression: "document.body ? document.body.innerText : ''",
        returnByValue: true,
      });
      text = evaluated.result?.result?.value ?? "";
      if (text.includes("Fictional Wool Scarf") || text.includes("No orders yet")) break;
    }
    page.close();
    return text;
  } finally {
    await stopProcessTree(proc, userDir);
    await new Promise((r) => setTimeout(r, 500));
    try { rmSync(userDir, { recursive: true, force: true }); } catch { /* Edge may still hold the profile */ }
  }
}

const dataDir = mkdtempSync(join(tmpdir(), "miaha-orders-"));
mkdirSync(dataDir, { recursive: true });
writeFileSync(join(dataDir, "sellers.json"), JSON.stringify(sellers, null, 2));
writeFileSync(join(dataDir, "orders.json"), JSON.stringify(orders, null, 2));
writeFileSync(join(dataDir, "products.json"), "[]");

const env = { ...process.env };
for (const key of [
  "KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
  "kv_REST_API_URL", "kv_REST_API_TOKEN", "STORAGE_REST_API_URL", "STORAGE_REST_API_TOKEN",
  "REDIS_REST_API_URL", "REDIS_REST_API_TOKEN", "REDIS_URL", "REDIS_TOKEN",
  "KV_REDIS_URL", "kv_REDIS_URL", "kv_REDIS_TOKEN", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
  "ALLOW_LIVE_PAYMENTS", "RESEND_API_KEY",
]) {
  env[key] = "";
}
env.MIAHA_DATA_DIR = dataDir;
env.MIAHA_DIST_DIR = ".next-integration";
env.NEXTAUTH_SECRET = SECRET;
env.NEXTAUTH_URL = BASE;
env.ADMIN_EMAIL = "admin.fictional@example.test";
env.ADMIN_PASSWORD = "integration-admin-password";

const productionBuildIdPath = join(process.cwd(), ".next", "BUILD_ID");
const productionBuildId = existsSync(productionBuildIdPath) ? readFileSync(productionBuildIdPath, "utf8") : "";
const nextBin = join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
const server = spawn(process.execPath, [nextBin, "dev", "-p", String(PORT), "-H", "127.0.0.1"], {
  cwd: process.cwd(),
  env,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => { serverLog += chunk.toString(); });
server.stderr.on("data", (chunk) => { serverLog += chunk.toString(); });

let failedEarly = "";
try {
  let ready = false;
  for (let i = 0; i < 180; i++) {
    try {
      const res = await fetch(`${BASE}/api/seller/orders`, { redirect: "manual" });
      if (res.status === 401 || res.status === 200) {
        ready = true;
        await res.text();
        break;
      }
    } catch {
      // server still starting
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!ready) throw new Error(`Local server did not start.\n${serverLog.slice(-2000)}`);

  const sellerA = await session("seller", "seller-a", "Ada Example", "ada.seller@example.test");
  const sellerB = await session("seller", "seller-b", "Ben Example", "ben.seller@example.test");
  const buyer = await session("buyer", "buyer-casey", "Casey Example", BUYER_EMAIL);
  const admin = await session("admin", "1", "Admin", "admin.fictional@example.test");

  const anon = await api("/api/seller/orders");
  record(1, "Unauthenticated seller orders API", "401 and no order names", `${anon.status}`, anon.status === 401 && !anon.text.includes("Fictional Wool Scarf"));

  const buyerApi = await api("/api/seller/orders?sellerId=seller-a", buyer);
  record(2, "Buyer session seller orders API", "401 and no order names", `${buyerApi.status}`, buyerApi.status === 401 && !buyerApi.text.includes("Fictional"));

  const aOrders = await api("/api/seller/orders?sellerId=seller-b", sellerA);
  const aNames = Array.isArray(aOrders.json) ? names(aOrders.json) : [];
  record(3, "Seller A order items", "Fictional Design Guide and Fictional Wool Scarf only", aNames.join(", ") || `status ${aOrders.status}`, aOrders.status === 200 && aNames.join("|") === "Fictional Design Guide|Fictional Wool Scarf");

  const bOrders = await api("/api/seller/orders?sellerId=seller-a", sellerB);
  const bNames = Array.isArray(bOrders.json) ? names(bOrders.json) : [];
  record(4, "Seller B order items", "Fictional Clay Mug, Fictional Desk Lamp, Fictional Notebook", bNames.join(", ") || `status ${bOrders.status}`, bOrders.status === 200 && bNames.join("|") === "Fictional Clay Mug|Fictional Desk Lamp|Fictional Notebook");

  const aShared = Array.isArray(aOrders.json) ? aOrders.json.find((order) => order.id === "ord-shared") : null;
  const bShared = Array.isArray(bOrders.json) ? bOrders.json.find((order) => order.id === "ord-shared") : null;
  record(
    5,
    "Multi-seller totals",
    "Seller A total 10 and Seller B total 20 on ord-shared",
    `A ${aShared?.sellerTotal ?? "missing"}, B ${bShared?.sellerTotal ?? "missing"}`,
    aShared?.sellerTotal === 10 && bShared?.sellerTotal === 20 && aShared.items.length === 1 && bShared.items.length === 1
  );

  const aPhysical = aShared?.customer ?? {};
  record(
    6,
    "Fulfilment customer fields",
    "Name and delivery address only",
    Object.keys(aPhysical).sort().join(", ") || "missing",
    aPhysical.name === "Casey Example" && aPhysical.address === PHYSICAL_ADDRESS && !("email" in aPhysical)
  );

  const aDigital = Array.isArray(aOrders.json) ? aOrders.json.find((order) => order.id === "ord-digital") : null;
  const bDigital = Array.isArray(bOrders.json) ? bOrders.json.find((order) => order.id === "ord-digital") : null;
  record(
    7,
    "Digital service address",
    "Seller A has no address; Seller B still has the physical address",
    `A address ${aDigital?.customer?.address ?? "withheld"}, B address ${bDigital?.customer?.address ?? "missing"}`,
    aDigital && !("address" in aDigital.customer) && bDigital?.customer?.address === DIGITAL_ADDRESS
  );

  const aSensitive = sensitive(aOrders.json);
  const bSensitive = sensitive(bOrders.json);
  record(
    8,
    "Payment and payout fields",
    "Absent from both seller responses",
    `A ${JSON.stringify(aSensitive)} B ${JSON.stringify(bSensitive)}`,
    !aSensitive.email && !aSensitive.payment && !aSensitive.transfer && !aSensitive.payout && !bSensitive.email && !bSensitive.payment && !bSensitive.transfer && !bSensitive.payout
  );

  const adminList = await api("/api/orders", admin);
  const adminOrder = Array.isArray(adminList.json) ? adminList.json.find((order) => order.id === "ord-shared") : null;
  const patched = await api("/api/orders/ord-shared", admin, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "shipped" }),
  });
  const restored = await api("/api/orders/ord-shared", admin, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ status: "paid" }),
  });
  const sellerCannotAdmin = await api("/api/orders", sellerA);
  record(
    9,
    "Administrator order management",
    "Admin sees both items and can change status; seller cannot list all orders",
    `admin ${adminList.status}, items ${adminOrder?.items?.length ?? 0}, shipped ${patched.json?.status ?? patched.status}, restored ${restored.json?.status ?? restored.status}, seller list ${sellerCannotAdmin.status}`,
    adminList.status === 200 && adminOrder?.items?.length === 2 && adminOrder.paymentIntentId === PAYMENT_ID && patched.json?.status === "shipped" && restored.json?.status === "paid" && sellerCannotAdmin.status === 401
  );

  const created = await api("/api/orders", null, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{ productId: "new-scarf", sellerId: "seller-a", name: "Fictional Extra Scarf", price: 10, quantity: 1, image: "", fulfillment: "physical" }],
      total: 10.1,
      customer: { name: "Casey Example", email: BUYER_EMAIL, address: PHYSICAL_ADDRESS },
    }),
  });
  const afterCreate = await api("/api/seller/orders", sellerA);
  const createdVisible = Array.isArray(afterCreate.json) && afterCreate.json.some((order) => order.items.some((item) => item.name === "Fictional Extra Scarf"));
  const card = await api("/api/checkout-session", null, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      items: [{ productId: "new-scarf", sellerId: "seller-a", name: "Fictional Extra Scarf", price: 10, quantity: 1, image: "" }],
      total: 10.1,
      customer: { name: "Casey Example", email: BUYER_EMAIL, address: PHYSICAL_ADDRESS },
    }),
  });
  record(
    10,
    "Order processing without a card charge",
    "A fictional order is saved and appears for Seller A",
    `create ${created.status}, visible ${createdVisible}`,
    created.status === 200 && createdVisible
  );
  record(
    "10-stripe",
    "Stripe card payment",
    "Not tested. No Stripe test credentials were loaded in the isolated environment.",
    `checkout-session returned ${card.status}; no card payment was created or verified`,
    "NOT_TESTED"
  );

  const anonPage = await api("/seller/orders");
  const buyerPage = await api("/seller/orders", buyer);
  let sellerPage = null;
  let browserError = "";
  try {
    sellerPage = await browserText(sellerA, "/seller/orders");
  } catch (error) {
    browserError = error instanceof Error ? error.message : String(error);
  }
  const sellerPageHttp = await api("/seller/orders", sellerA);
  const browserObserved = sellerPage == null
    ? `page HTTP ${sellerPageHttp.status}; browser ${browserError || "render unavailable"}`
    : sellerPage.replace(/\s+/g, " ").slice(0, 400);
  const browserPass = anonPage.status >= 300 && anonPage.status < 400
    && buyerPage.status >= 300 && buyerPage.status < 400
    && sellerPageHttp.status === 200
    && (sellerPage == null || (sellerPage.includes("Fictional Wool Scarf") && sellerPage.includes("Digital service") && !sellerPage.includes("Fictional Clay Mug") && !sellerPage.includes(DIGITAL_ADDRESS) && !sellerPage.includes(BUYER_EMAIL)));
  record(
    "browser",
    "Seller orders page",
    "Anonymous and buyer redirected; Seller A sees own items, digital notice, and no other seller or hidden address",
    `anon ${anonPage.status} ${anonPage.location ?? ""}; buyer ${buyerPage.status} ${buyerPage.location ?? ""}; ${browserObserved}`,
    browserPass && sellerPage != null
  );
} catch (error) {
  failedEarly = error instanceof Error ? error.message : String(error);
} finally {
  await stopProcessTree(server);
  const buildIdAfter = existsSync(productionBuildIdPath) ? readFileSync(productionBuildIdPath, "utf8") : "";
  const integrationDir = join(process.cwd(), ".next-integration");
  const integrationUsed = existsSync(join(integrationDir, "server")) || existsSync(join(integrationDir, "static"));
  record(
    "build-dir",
    "Production build directory stays intact",
    "Integration output is in .next-integration and .next/BUILD_ID is unchanged",
    `integration output ${integrationUsed}; build id unchanged ${buildIdAfter === productionBuildId}`,
    integrationUsed && buildIdAfter === productionBuildId
  );
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* temp data already removed */ }
}

if (failedEarly) console.error(failedEarly);

const failed = results.filter((result) => result.pass === "FAIL").length;
console.log(JSON.stringify({ failed, results }, null, 2));
process.exit(failed > 0 || failedEarly ? 1 : 0);
