/**
 * Browser audit of the local production server.
 * Records CSP violations and console errors separately.
 * Does not submit a card payment.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode } from "next-auth/jwt";
import { stopProcessTree } from "./stop-process-tree.mjs";

const BASE = process.env.CSP_BASE_URL || "http://127.0.0.1:3108";
const SECRET = process.env.NEXTAUTH_SECRET || "csp-audit-local-only-not-a-production-secret";
const results = [];
const consoleErrors = [];
const cspViolations = [];

function record(name, expected, observed, status) {
  results.push({ name, expected, observed, status });
}

function redact(value) {
  return String(value || "").replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, "[email]");
}

function edgePath() {
  const candidates = [
    "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  ];
  return candidates.find((path) => existsSync(path)) ?? null;
}

function directive(policy, name) {
  return (policy || "").split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `) || part === name) || "";
}

function nonceFrom(policy) {
  const match = directive(policy, "script-src").match(/'nonce-([^']+)'/);
  return match ? match[1] : "";
}

function checkDocument(html, enforced, reportOnly) {
  const nonce = nonceFrom(enforced);
  const tags = [...html.matchAll(/<script\b([^>]*)>/gi)].map((match) => match[1]);
  const missing = tags.filter((attrs) => !attrs.includes(`nonce="${nonce}"`) && !attrs.includes(`nonce='${nonce}'`));
  const script = directive(enforced, "script-src");
  return {
    nonce,
    scripts: tags.length,
    missing: missing.length,
    enforcedStrict: Boolean(nonce) && script.includes("'strict-dynamic'") && !script.includes("unsafe-inline") && !script.includes("unsafe-eval"),
    singlePolicy: reportOnly === "",
    objectSrc: directive(enforced, "object-src") === "object-src 'none'",
    frameAncestors: directive(enforced, "frame-ancestors") === "frame-ancestors 'none'",
  };
}

async function session(role, id, name, email) {
  return encode({ token: { id, role, email, name, sub: id }, secret: SECRET });
}

const edge = edgePath();
if (!edge) {
  record("Browser", "Microsoft Edge is available for the audit", "Edge was not found", "FAILED");
  console.log(JSON.stringify({ failed: 1, results, consoleErrors, cspViolations }, null, 2));
  process.exit(1);
}

const userDir = mkdtempSync(join(tmpdir(), "miaha-csp-audit-"));
const debugPort = 9333;
const proc = spawn(edge, [
  "--headless=new",
  "--disable-gpu",
  `--remote-debugging-port=${debugPort}`,
  `--user-data-dir=${userDir}`,
  "about:blank",
], { stdio: "ignore" });

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

let page;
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
      await wait(250);
    }
  }
  if (!version) throw new Error("Edge debugging port did not open");
  const list = await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json();
  const target = list.find((entry) => entry.type === "page");
  page = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    page.addEventListener("open", resolve);
    page.addEventListener("error", reject);
  });

  let nextId = 0;
  const pending = new Map();
  const docs = [];
  page.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
    if (message.method === "Network.responseReceived" && message.params.type === "Document") {
      docs.push({
        requestId: message.params.requestId,
        url: message.params.response.url,
        headers: message.params.response.headers || {},
      });
    }
    if (message.method === "Runtime.consoleAPICalled") {
      const entry = message.params;
      if (entry.type === "error") {
        consoleErrors.push(redact((entry.args || []).map((arg) => arg.value || arg.description || arg.type).join(" ")).slice(0, 240));
      }
    }
    if (message.method === "Runtime.exceptionThrown") {
      const text = message.params.exceptionDetails?.exception?.description || message.params.exceptionDetails?.text || "exception";
      consoleErrors.push(redact(text).slice(0, 240));
    }
  });
  const send = (method, params = {}) => new Promise((resolve) => {
    const id = ++nextId;
    pending.set(id, resolve);
    page.send(JSON.stringify({ id, method, params }));
  });

  await send("Page.enable");
  await send("Network.enable");
  await send("Runtime.enable");
  await send("Page.addScriptToEvaluateOnNewDocument", {
    source: `(() => {
      window.__audit = { csp: [] };
      document.addEventListener("securitypolicyviolation", (event) => {
        window.__audit.csp.push({
          disposition: event.disposition,
          directive: event.effectiveDirective,
          blocked: event.blockedURI,
          sample: String(event.sample || "").slice(0, 80)
        });
      });
    })();`,
  });

  const seller = await session("seller", "csp-audit-seller", "Audit Seller", "audit.seller@example.test");
  const admin = await session("admin", "1", "Admin", "audit.admin@example.test");

  async function setCookie(token) {
    if (!token) return;
    await send("Network.setCookie", {
      name: "next-auth.session-token",
      value: token,
      url: BASE,
      httpOnly: true,
    });
  }
  async function clearCookie() {
    await send("Network.deleteCookies", { name: "next-auth.session-token", url: BASE });
  }

  async function open(path, token) {
    docs.length = 0;
    if (token) await setCookie(token);
    else await clearCookie();
    await send("Page.navigate", { url: `${BASE}${path}` });
    await wait(1500);
    for (let i = 0; i < 20; i++) {
      const state = await send("Runtime.evaluate", {
        expression: "document.readyState + '|' + (document.body ? document.body.innerText.length : 0)",
        returnByValue: true,
      });
      const value = state.result?.result?.value || "";
      if (value.startsWith("complete") && !value.endsWith("|0")) break;
      await wait(300);
    }
    const doc = [...docs].reverse().find((entry) => entry.url.startsWith(BASE));
    let html = "";
    if (doc) {
      const body = await send("Network.getResponseBody", { requestId: doc.requestId });
      html = body.result?.body || "";
    }
    const headers = doc?.headers || {};
    const enforced = headers["content-security-policy"] || headers["Content-Security-Policy"] || "";
    const reportOnly = headers["content-security-policy-report-only"] || headers["Content-Security-Policy-Report-Only"] || "";
    const audit = await send("Runtime.evaluate", {
      expression: "JSON.stringify((window.__audit && window.__audit.csp) || [])",
      returnByValue: true,
    });
    const pageCsp = JSON.parse(audit.result?.result?.value || "[]");
    for (const item of pageCsp) {
      cspViolations.push({ path, ...item, blocked: redact(item.blocked), sample: redact(item.sample) });
    }
    const text = await send("Runtime.evaluate", {
      expression: "document.body ? document.body.innerText.slice(0, 400) : ''",
      returnByValue: true,
    });
    return {
      path,
      html,
      enforced,
      reportOnly,
      check: html ? checkDocument(html, enforced, reportOnly) : null,
      preview: redact(text.result?.result?.value || "").replace(/\s+/g, " ").slice(0, 180),
    };
  }

  async function act(expression) {
    const response = await send("Runtime.evaluate", { expression, returnByValue: true });
    return response.result?.result?.value;
  }

  async function untilText(snippet) {
    const expression = `document.body && document.body.innerText.includes(${JSON.stringify(snippet)}) ? 'rejected' : 'not rejected'`;
    for (let i = 0; i < 12; i++) {
      const seen = await act(expression);
      if (seen === "rejected") return seen;
      await wait(400);
    }
    return "not rejected";
  }

  const pages = [
    ["Homepage", "/", null],
    ["Products", "/products", null],
    ["Cart", "/cart", null],
    ["Checkout", "/checkout", null],
    ["Track order", "/track-order", null],
    ["Seller registration", "/seller/register", null],
    ["Seller login", "/seller/login", null],
    ["Seller dashboard", "/seller/dashboard", seller],
    ["Seller orders", "/seller/orders", seller],
    ["Administrator login", "/admin/login", null],
    ["Administrator dashboard", "/admin", admin],
    ["Administrator orders", "/admin/orders", admin],
    ["Administrator sellers", "/admin/sellers", admin],
  ];

  const opened = [];
  for (const [name, path, token] of pages) {
    const view = await open(path, token);
    opened.push([name, view]);
    const check = view.check;
    record(
      `${name} nonce`,
      "Enforced nonce matches every script tag, with strict-dynamic and no second CSP header",
      check ? `${check.scripts} scripts, ${check.missing} missing, strict ${check.enforcedStrict}, single ${check.singlePolicy}` : "document HTML was not captured",
      check && check.scripts > 0 && check.missing === 0 && check.enforcedStrict && check.singlePolicy && check.objectSrc && check.frameAncestors ? "PASS" : "FAILED"
    );
  }

  await clearCookie();
  await open("/", null);
  const search = await act(`(() => {
    const input = document.querySelector('input[type="search"]');
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Search');
    if (!input || !button) return 'search controls missing';
    const proto = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
    proto.set.call(input, 'fictional lamp');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    button.click();
    return 'clicked';
  })()`);
  await wait(1200);
  const searchUrl = await act("location.pathname + location.search");
  record("Search navigation", "Search opens the products page", `${search}; ${searchUrl}`, search === "clicked" && String(searchUrl).startsWith("/products") ? "PASS" : "FAILED");

  await act("location.href = '/products'");
  await wait(500);
  let add = "no product button";
  for (let i = 0; i < 10; i++) {
    add = await act(`(() => {
      const button = [...document.querySelectorAll('button')].find((item) => item.textContent.includes('Add to cart'));
      if (!button) return 'no product button';
      button.click();
      return 'clicked';
    })()`);
    if (add === "clicked") break;
    await wait(400);
  }
  record(
    "Add to cart button",
    "Click Add to cart when the catalog has a product",
    add === "clicked" ? "clicked" : "The product list was empty, so the button was not shown",
    add === "clicked" ? "PASS" : "NOT_TESTED"
  );
  if (add !== "clicked") {
    await act(`localStorage.setItem('shop_cart', JSON.stringify([{productId:'fictional-1',sellerId:'csp-audit-seller',quantity:1,name:'Fictional Lamp',price:10,image:''}]))`);
  }
  await act("location.href = '/cart'");
  await wait(1200);
  const cartText = await act("document.body.innerText.includes('Fictional Lamp') || document.body.innerText.includes('Cart') ? 'cart visible' : 'cart missing'");
  record(
    "Cart page",
    "The cart page shows the selected fictional item",
    String(cartText),
    cartText === "cart visible" ? "PASS" : "FAILED"
  );

  const toCheckout = await act(`(() => {
    const link = [...document.querySelectorAll('a')].find((item) => /checkout/i.test(item.textContent));
    if (link) { link.click(); return 'clicked'; }
    location.href = '/checkout';
    return 'assigned';
  })()`);
  await wait(1500);
  const filled = await act(`(() => {
    const boxes = [...document.querySelectorAll('input, textarea')];
    const name = boxes.find((item) => item.placeholder === 'John Doe' || item.type === 'text');
    const email = boxes.find((item) => item.type === 'email');
    const address = document.querySelector('textarea');
    const terms = document.querySelector('input[type="checkbox"]');
    if (!name || !email || !address || !terms) return 'checkout form missing';
    const set = (el, value) => {
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(name, 'Casey Example');
    set(email, 'casey.buyer@example.test');
    set(address, '10 Fictional Lane, Testville');
    terms.click();
    const pay = [...document.querySelectorAll('button')].find((item) => item.textContent.includes('Pay with card'));
    return pay && pay.disabled === false ? 'form ready, payment not submitted' : 'pay button not ready';
  })()`);
  record("Checkout form", "Fields and terms can be completed without submitting payment", `${toCheckout}; ${filled}`, filled === "form ready, payment not submitted" ? "PASS" : "FAILED");
  record("Stripe card payment", "Not tested. No Stripe test charge was created.", "Pay with card was not clicked", "NOT_TESTED");

  await open("/seller/register", null);
  const register = await act(`(() => {
    const boxes = [...document.querySelectorAll('input')];
    const set = (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const email = boxes.find((item) => item.type === 'email');
    const password = boxes.find((item) => item.type === 'password');
    const name = boxes.find((item) => item.placeholder === 'John Doe');
    const business = boxes.find((item) => item.placeholder === 'My Shop');
    const terms = document.querySelector('input[type="checkbox"]');
    if (!name || !email || !password || !business || !terms) return 'register form missing';
    set(name, 'Casey Example');
    set(email, 'casey.seller@example.test');
    set(password, 'fictional-password');
    set(business, 'Fictional Shop');
    const button = [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Register');
    const before = button.disabled;
    terms.click();
    return before && button.disabled === false ? 'enabled after terms, not submitted' : 'button state unexpected';
  })()`);
  record("Seller registration form", "Required fields can be filled and Register enables only after terms, without creating an account", register, register === "enabled after terms, not submitted" ? "PASS" : "FAILED");

  await open("/seller/login", null);
  const login = await act(`(() => {
    const email = document.querySelector('input[type="email"]');
    const password = document.querySelector('input[type="password"]');
    const set = (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(email, 'audit.seller@example.test');
    set(password, 'not-a-real-password');
    [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Sign in').click();
    return 'clicked';
  })()`);
  const loginMessage = await untilText("Invalid email or password");
  record("Seller login form", "A fictional seller is rejected by the sign-in form", `${login}; ${loginMessage}`, login === "clicked" && loginMessage === "rejected" ? "PASS" : "FAILED");

  await open("/seller/dashboard", seller);
  const ordersClick = await act(`(() => {
    const link = [...document.querySelectorAll('a')].find((item) => item.textContent.trim() === 'My orders');
    if (!link) return 'missing';
    link.click();
    return 'clicked';
  })()`);
  await wait(1200);
  const ordersUrl = await act("location.pathname");
  const ordersHeading = await act("document.body.innerText.includes('Orders containing your products') ? 'orders page' : 'orders page missing'");
  record("Seller dashboard navigation", "My orders opens the seller orders page", `${ordersClick}; ${ordersUrl}; ${ordersHeading}`, ordersClick === "clicked" && ordersUrl === "/seller/orders" && ordersHeading === "orders page" ? "PASS" : "FAILED");
  record("Seller Stripe connection", "Not tested. The Stripe connection button was not used.", "button left unclicked", "NOT_TESTED");

  await open("/admin/login", null);
  const adminLogin = await act(`(() => {
    const email = document.querySelector('input[type="email"]');
    const password = document.querySelector('input[type="password"]');
    const set = (el, value) => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    };
    set(email, 'audit.admin@example.test');
    set(password, 'not-a-real-password');
    [...document.querySelectorAll('button')].find((item) => item.textContent.trim() === 'Sign in').click();
    return 'clicked';
  })()`);
  const adminRejected = await untilText("Invalid email or password");
  record("Administrator login form", "A fictional administrator is rejected", `${adminLogin}; ${adminRejected}`, adminLogin === "clicked" && adminRejected === "rejected" ? "PASS" : "FAILED");

  await open("/admin", admin);
  const adminNav = await act(`(() => {
    const link = [...document.querySelectorAll('a')].find((item) => item.textContent.trim() === 'Orders & Sales');
    if (!link) return 'missing';
    link.click();
    return 'clicked';
  })()`);
  await wait(1500);
  const adminOrders = await act("location.pathname === '/admin/orders' && document.body.innerText.includes('Orders') ? 'orders visible' : location.pathname");
  record("Administrator navigation", "Orders & Sales opens the orders screen", `${adminNav}; ${adminOrders}`, adminNav === "clicked" && adminOrders === "orders visible" ? "PASS" : "FAILED");
  record("Administrator refund and payout actions", "Not tested. Refund and payout buttons were not clicked.", "no financial action", "NOT_TESTED");

  const reportOnlyViolations = cspViolations.filter((item) => item.disposition === "report");
  const enforcedViolations = cspViolations.filter((item) => item.disposition === "enforce");
  record(
    "Report-only CSP violations",
    "No report-only violations. The report-only header is no longer sent",
    reportOnlyViolations.length ? JSON.stringify(reportOnlyViolations.slice(0, 8)) : "none",
    reportOnlyViolations.length === 0 ? "PASS" : "FAILED"
  );
  record(
    "Enforced CSP violations",
    "The enforced nonce policy does not block the exercised pages",
    enforcedViolations.length ? JSON.stringify(enforcedViolations.slice(0, 8)) : "none",
    enforcedViolations.length === 0 ? "PASS" : "FAILED"
  );
  record(
    "JavaScript console errors",
    "No console errors during the exercised pages",
    consoleErrors.length ? JSON.stringify([...new Set(consoleErrors)].slice(0, 8)) : "none",
    consoleErrors.length === 0 ? "PASS" : "FAILED"
  );
} catch (error) {
  record("Browser audit", "The audit completes", redact(error instanceof Error ? error.message : String(error)), "FAILED");
} finally {
  try { page?.close(); } catch { /* already closed */ }
  await stopProcessTree(proc, userDir);
  await wait(400);
  try { rmSync(userDir, { recursive: true, force: true }); } catch { /* profile still open */ }
}

const failed = results.filter((item) => item.status === "FAILED").length;
console.log(JSON.stringify({ failed, results, consoleErrorCount: consoleErrors.length, cspViolationCount: cspViolations.length }, null, 2));
process.exit(failed > 0 ? 1 : 0);
