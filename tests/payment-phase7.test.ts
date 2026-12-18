import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { after, describe, it } from "node:test";
import { BUYER_FEE_PERCENT, SELLER_FEE_PERCENT } from "../lib/fees.ts";
import { PaymentError, type PaymentLedger } from "../lib/payment-ledger.ts";
import { createPaymentLedgerPg, paymentCodeDigest, phase7CheckoutOrderId } from "../lib/payment-ledger-pg.ts";
import { assertPhase7DatabaseUrl } from "../lib/payment-pg.ts";
import { paymentSimulationEnabled } from "../lib/payment-sim.ts";

const require = createRequire(import.meta.url);
const { Pool } = require("pg");
const secrets = JSON.parse(readFileSync("C:/Users/attaf/AppData/Local/Temp/miaha-phase7-db.json", "utf8"));
assertPhase7DatabaseUrl(secrets.appUrl, "miaha_phase7_app");
assertPhase7DatabaseUrl(secrets.readerUrl, "miaha_phase7_reader");
const pool = new Pool({ connectionString: secrets.appUrl, max: 8, connectionTimeoutMillis: 2000, query_timeout: 8000, statement_timeout: 8000 });
const adapter = new Pool({ connectionString: secrets.adapterAppUrl, max: 4, connectionTimeoutMillis: 2000, query_timeout: 8000, statement_timeout: 8000 });
pool.on("error", () => undefined);
adapter.on("error", () => undefined);
const migrator = new Pool({ connectionString: secrets.migratorUrl, max: 1, connectionTimeoutMillis: 2000, query_timeout: 20000, statement_timeout: 20000 });
const reader = new Pool({ connectionString: secrets.readerUrl, max: 1, connectionTimeoutMillis: 2000, query_timeout: 8000, statement_timeout: 8000 });
const ledger = createPaymentLedgerPg(pool, adapter) as PaymentLedger & {
  orderIds(): Promise<string[]>;
  remoteCount(prefix: string): Promise<number>;
  readRemote(opKey: string): Promise<{ id: string; amountMinor: number } | null>;
  expireAttempt(bucket: string): Promise<void>;
  expireCode(digest: string): Promise<void>;
  codeExists(digest: string): Promise<boolean>;
  settleRemote(opKey: string, body: Record<string, unknown>, mode?: "success" | "timeout" | "decline" | "crash" | "lookup_timeout" | "lookup_miss"): Promise<string>;
  adapterRemoteCount(opKey: string): Promise<number>;
};

const catalog = {
  products: [
    { id: "phase6-widget", name: "Widget", unitMinor: 1000, stock: 5, sellerId: "seller-phase6-a", currency: "aud", fulfillment: "physical" as const },
    { id: "phase6-gadget", name: "Gadget", unitMinor: 2500, stock: 5, sellerId: "seller-phase6-b", currency: "aud", fulfillment: "physical" as const },
    { id: "phase6-last", name: "Last", unitMinor: 500, stock: 1, sellerId: "seller-phase6-a", currency: "aud", fulfillment: "physical" as const },
    { id: "phase6-blocked", name: "Blocked", unitMinor: 100, stock: 2, sellerId: "seller-phase6-c", currency: "aud", fulfillment: "physical" as const },
  ],
  sellers: [
    { id: "seller-phase6-a", email: "ada.phase6@example.test", status: "approved" as const, connectedAccountId: "acct_sim_phase6_a" },
    { id: "seller-phase6-b", email: "ben.phase6@example.test", status: "approved" as const, connectedAccountId: "acct_sim_phase6_b" },
    { id: "seller-phase6-c", email: "cam.phase6@example.test", status: "suspended" as const, connectedAccountId: "acct_sim_phase6_c" },
  ],
};

function totals(unitMinor: number, quantity = 1) {
  const subtotal = unitMinor * quantity;
  const buyerFee = Math.round((subtotal * BUYER_FEE_PERCENT) / 100);
  const sellerFee = Math.round((subtotal * SELLER_FEE_PERCENT) / 100);
  return { total: subtotal + buyerFee, allocation: subtotal - sellerFee };
}

async function expectStatus(work: Promise<unknown>, status: number): Promise<PaymentError> {
  try {
    await work;
  } catch (error) {
    assert.ok(error instanceof PaymentError, error instanceof Error ? error.message : "unknown error");
    assert.equal(error.status, status);
    return error;
  }
  assert.fail(`expected HTTP ${status}`);
}

async function buyer(): Promise<string> {
  const email = `buyer.${randomUUID()}@example.test`;
  await ledger.requestMailboxCode(email);
  const [message] = await ledger.mailbox(email);
  await ledger.verifyMailbox(email, message.code);
  return email;
}

async function freshOrderIds(before: Set<string>): Promise<string[]> {
  return (await ledger.orderIds()).filter((id) => !before.has(id));
}

describe("phase 7 postgres ledger", { concurrency: 1 }, () => {
  it("rejects every database except the restricted phase 7 account", () => {
    assert.throws(() => assertPhase7DatabaseUrl("postgresql://miaha_phase7_app:local@127.0.0.1:5432/miaha_phase7", "miaha_phase7_app"));
    assert.throws(() => assertPhase7DatabaseUrl("postgresql://miaha_phase7_migrator:local@127.0.0.1:5437/miaha_phase7", "miaha_phase7_app"));
    assert.throws(() => assertPhase7DatabaseUrl("postgresql://miaha_phase7_app:local@neon.tech:5437/miaha_phase7", "miaha_phase7_app"));
    assert.throws(() => assertPhase7DatabaseUrl("postgresql://miaha_phase7_app:local@127.0.0.1:5437/miaha_phase7_adapter", "miaha_phase7_app"));
    assert.equal(assertPhase7DatabaseUrl("postgresql://miaha_phase7_app:local@127.0.0.1:5437/miaha_phase7_adapter", "miaha_phase7_app", "miaha_phase7_adapter").pathname, "/miaha_phase7_adapter");
    assert.equal(paymentSimulationEnabled({ MIAHA_PAYMENT_SIM: "1", NODE_ENV: "development" }), true);
    for (const env of [
      { NODE_ENV: "production" },
      { VERCEL: "1" },
      { VERCEL_ENV: "production" },
      { ALLOW_LIVE_PAYMENTS: "true" },
      { STRIPE_SECRET_KEY: "sk_live_test" },
      { STRIPE_SECRET_KEY: "rk_live_test" },
    ]) {
      assert.equal(paymentSimulationEnabled({ MIAHA_PAYMENT_SIM: "1", MIAHA_LEDGER: "postgres", ...env }), false);
    }
  });

  it("keeps the application and reader accounts from bypassing the ledger", async () => {
    await assert.rejects(reader.query("INSERT INTO ledger.audit (order_id, action, amount_minor, currency, destination, result) VALUES ('x','x',1,'aud','x','x')"));
    await assert.rejects(pool.query("DELETE FROM ledger.\"order\" WHERE false"));
    await assert.rejects(pool.query("UPDATE ledger.remote_object SET amount_minor = 0"));
    await assert.rejects(reader.query("SELECT * FROM public.\"MarketplaceOrder\""));
  });

  it("issues a single-use mailbox code and prices the order on the server", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = `buyer.${randomUUID()}@example.test`;
    await ledger.requestMailboxCode(email);
    const [message] = await ledger.mailbox(email);
    await ledger.verifyMailbox(email, message.code);
    await expectStatus(ledger.verifyMailbox(email, message.code), 401);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    assert.equal(JSON.stringify(order).includes(message.code), false);
    assert.equal(order.totalMinor, totals(1000).total);
    assert.equal(order.sellers[0].allocationMinor, totals(1000).allocation);
    assert.equal(order.shippingMinor, 0);
  });

  it("reserves a failed guess before reading the code and recovers after the window", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = `guess.${randomUUID()}@example.test`;
    await ledger.requestMailboxCode(email);
    const [message] = await ledger.mailbox(email);
    const digest = paymentCodeDigest("mailbox", email, "", message.code);
    const guesses = await Promise.all(Array.from({ length: 8 }, () => ledger.verifyMailbox(email, "0000000000").then(() => 200, (error: unknown) => error instanceof PaymentError ? error.status : 0)));
    assert.equal(guesses.filter((status) => status === 401).length, 5);
    assert.equal(guesses.filter((status) => status === 429).length, 3);
    const blocked = await expectStatus(ledger.verifyMailbox(email, message.code), 429);
    assert.equal(blocked.code, "rate_limited");
    assert.equal(await ledger.codeExists(digest), true);
    await ledger.expireAttempt(`verify:mailbox:${email}:`);
    await ledger.verifyMailbox(email, message.code);
    await expectStatus(ledger.verifyMailbox(email, message.code), 401);
    assert.equal(await ledger.codeExists(digest), false);
  });

  it("rejects client price, shipping, and suspended sellers without negative stock", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1, price: 1 }] }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1, sellerId: "seller-phase6-b" }] }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], shippingMinor: 250 }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 9 }] }), 409);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-blocked", quantity: 1 }] }), 409);
    assert.equal(await ledger.stock("phase6-widget"), 5);
    assert.equal(await ledger.stock("phase6-blocked"), 2);
  });

  it("lets only one checkout reserve the last unit", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const results = await Promise.allSettled([
      ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }] }),
      ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }] }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(await ledger.stock("phase6-last"), 0);
  });

  it("keeps a mismatched payment pending and recovers one remote object", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const before = new Set(await ledger.orderIds());
    const crashed = await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], mode: "crash" }), 500);
    assert.equal(crashed.code, "crash");
    const [crashedId] = await freshOrderIds(before);
    assert.equal((await ledger.operation(`checkout:${crashedId}`))?.state, "succeeded_remote");
    const recovered = await ledger.reconcile(`checkout:${crashedId}`);
    const remote = await ledger.readRemote(`checkout:${crashedId}`);
    assert.equal(recovered.paymentIntentId, remote?.id);
    const repeat = await ledger.reconcile(`checkout:${crashedId}`);
    assert.equal(repeat.paymentIntentId, recovered.paymentIntentId);

    const order = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    await migrator.query("UPDATE ledger.remote_object SET amount_minor = 1 WHERE op_key = $1", [`checkout:${order.id}`]);
    const mismatch = await expectStatus(ledger.capture(order.id), 409);
    assert.equal(mismatch.code, "mismatch");
    assert.equal((await ledger.get(order.id))?.payment, "pending");
    await migrator.query("UPDATE ledger.remote_object SET amount_minor = $2 WHERE op_key = $1", [`checkout:${order.id}`, order.totalMinor]);
    assert.equal((await ledger.capture(order.id)).payment, "captured");
    assert.equal((await ledger.capture(order.id)).payment, "captured");
  });

  it("leaves a timeout ambiguous and a late capture unfulfillable", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const beforeRemotes = await ledger.remoteCount("checkout:");
    const before = new Set(await ledger.orderIds());
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }], mode: "timeout" }), 504);
    const [gadgetId] = await freshOrderIds(before);
    await expectStatus(ledger.capture(gadgetId), 409);
    assert.equal((await ledger.operation(`capture:${gadgetId}`))?.state, "ambiguous");
    assert.equal(await ledger.remoteCount("checkout:"), beforeRemotes);
    const now = 1_700_000_000_000;
    const late = await ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }], now, holdMs: 1000 });
    const captured = await ledger.capture(late.id, { now: now + 5000 });
    assert.equal(captured.payment, "captured_unfulfillable");
    assert.equal(captured.obligationMinor, captured.totalMinor);
    assert.equal(await ledger.stock("phase6-last"), 1);
  });

  it("confirms one seller and records a failed reversal without a payout", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }, { productId: "phase6-gadget", quantity: 1 }] });
    await ledger.capture(order.id);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const code = (await ledger.mailbox(email)).filter((entry) => entry.sellerId === "seller-phase6-a").at(-1)?.code ?? "";
    const confirmed = await ledger.confirmReceipt(order.id, "seller-phase6-a", code);
    assert.equal(confirmed.sellers.find((seller) => seller.sellerId === "seller-phase6-a")?.fulfillment, "receipt_confirmed");
    assert.equal(confirmed.sellers.find((seller) => seller.sellerId === "seller-phase6-b")?.transferredMinor, 0);
    assert.equal(JSON.stringify(confirmed).includes(code), false);

    const single = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const captured = await ledger.capture(single.id);
    await ledger.transfer({ orderId: single.id, amountMinor: captured.sellers[0].allocationMinor, currency: "aud", destination: "acct_sim_phase6_a" });
    const failed = await ledger.refund({ orderId: single.id, amountMinor: 50, currency: "aud", destination: "acct_sim_phase6_a", mode: "decline" }).then(() => {
      throw new Error("decline should fail");
    }, (error) => error as PaymentError);
    assert.equal(failed.code, "reversal_failed");
    const after = await ledger.get(single.id);
    assert.equal(after?.refundedMinor, 0);
    assert.equal(after?.sellers[0].transferStatus, "reversal_failed");
    assert.ok((after?.obligationMinor ?? 0) >= 50);
  });

  it("serializes transfers and resumes the same remote object", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const captured = await ledger.capture(order.id);
    const amount = captured.sellers[0].allocationMinor;
    await Promise.allSettled([
      ledger.transfer({ orderId: order.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a" }),
      ledger.transfer({ orderId: order.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a" }),
    ]);
    assert.equal((await ledger.get(order.id))?.sellers[0].transferredMinor, amount);
    const second = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    const secondCaptured = await ledger.capture(second.id);
    const secondAmount = secondCaptured.sellers[0].allocationMinor;
    const before = await ledger.remoteCount("transfer:");
    await expectStatus(ledger.transfer({ orderId: second.id, amountMinor: secondAmount, currency: "aud", destination: "acct_sim_phase6_b", mode: "crash" }), 500);
    const resumed = await ledger.transfer({ orderId: second.id, amountMinor: secondAmount, currency: "aud", destination: "acct_sim_phase6_b" });
    assert.equal(resumed.sellers[0].transferredMinor, secondAmount);
    assert.equal(await ledger.remoteCount("transfer:"), before + 1);
    const restarted = new Pool({ connectionString: secrets.appUrl, max: 1, connectionTimeoutMillis: 2000, query_timeout: 8000 });
    try {
      const repeated = await (createPaymentLedgerPg(restarted, adapter) as typeof ledger).transfer({ orderId: second.id, amountMinor: secondAmount, currency: "aud", destination: "acct_sim_phase6_b" });
      assert.equal(repeated.sellers[0].transferId, resumed.sellers[0].transferId);
    } finally {
      await restarted.end();
    }
  });

  it("stops a stale worker from replacing a newer dispute decision", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }] });
    await ledger.capture(order.id);
    const eventId = `evt_${randomUUID()}`;
    const stale = randomUUID();
    const current = randomUUID();
    assert.equal(await ledger.claimEvent(eventId, stale), "claimed");
    await pool.query("UPDATE ledger.payment_event SET lease_expires_at = now() - interval '1 second' WHERE event_id = $1", [eventId]);
    assert.equal(await ledger.claimEvent(eventId, current), "claimed");
    await ledger.openDispute(order.id, { lease: { eventId, token: current } });
    const rejected = await expectStatus(ledger.closeDispute(order.id, "won", { lease: { eventId, token: stale } }), 409);
    assert.equal(rejected.code, "stale_lease");
    assert.equal((await ledger.get(order.id))?.dispute, "open");
    await ledger.finishEvent(eventId, stale, "completed");
    assert.equal(await ledger.eventState(eventId), "processing");
    await ledger.finishEvent(eventId, current, "completed");
    assert.equal(await ledger.eventState(eventId), "completed");
  });

  it("replaces a receipt code and stops a fourth request", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    await ledger.capture(order.id);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const first = (await ledger.mailbox(email)).find((entry) => entry.purpose === "receipt");
    assert.ok(first);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const replacement = (await ledger.mailbox(email)).filter((entry) => entry.purpose === "receipt").at(-1);
    assert.ok(replacement && replacement.code !== first.code);
    await expectStatus(ledger.confirmReceipt(order.id, "seller-phase6-a", first.code), 401);
    const confirmed = await ledger.confirmReceipt(order.id, "seller-phase6-a", replacement.code);
    assert.equal(confirmed.sellers[0].fulfillment, "receipt_confirmed");
    assert.equal(confirmed.sellers[0].transferredMinor, 0);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    await expectStatus(ledger.requestReceiptCode(order.id, email, "seller-phase6-a"), 429);
  });

  it("expires a receipt code and returns only public tracking status", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({
      email,
      customer: { name: "Buyer Phase7", address: "1 Test Street" },
      items: [{ productId: "phase6-widget", quantity: 1 }],
    });
    assert.deepEqual(await ledger.publicTrack(order.id, email), { id: order.id, status: "pending" });
    await expectStatus(ledger.publicTrack(order.id, "other@example.test"), 404);
    await ledger.capture(order.id);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const code = (await ledger.mailbox(email)).find((entry) => entry.purpose === "receipt")?.code ?? "";
    await ledger.expireCode(paymentCodeDigest("receipt", order.id, "seller-phase6-a", code));
    await expectStatus(ledger.confirmReceipt(order.id, "seller-phase6-a", code), 401);
    await ledger.requestAccessCode(order.id, email);
    const access = (await ledger.mailbox(email)).find((entry) => entry.purpose === "access");
    assert.ok(access);
    const tracked = await ledger.confidentialTrack(order.id, access.code);
    assert.equal(tracked.customer?.address, "1 Test Street");
    assert.equal(JSON.stringify(tracked).includes(access.code), false);
    await expectStatus(ledger.confidentialTrack(order.id, access.code), 401);
  });

  it("keeps a declined checkout definite and a missed lookup ambiguous", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const before = new Set(await ledger.orderIds());
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], mode: "decline" }), 402);
    const [declinedId] = await freshOrderIds(before);
    assert.equal((await ledger.operation(`checkout:${declinedId}`))?.state, "failed_definite");
    assert.equal((await ledger.get(declinedId))?.payment, "failed");
    assert.equal(await ledger.stock("phase6-widget"), 5);
    assert.equal(await ledger.readRemote(`checkout:${declinedId}`), null);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    await expectStatus(ledger.capture(order.id, { mode: "lookup_miss" }), 409);
    assert.equal((await ledger.operation(`capture:${order.id}`))?.state, "ambiguous");
    assert.equal((await ledger.get(order.id))?.payment, "pending");
  });

  it("resumes one webhook after a crash and lets only one worker claim it", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const pending = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const beforeId = `evt_before_${randomUUID()}`;
    const timeoutToken = randomUUID();
    assert.equal(await ledger.claimEvent(beforeId, timeoutToken), "claimed");
    await expectStatus(ledger.capture(pending.id, { mode: "timeout" }), 504);
    await ledger.finishEvent(beforeId, timeoutToken, "retryable");
    const resume = randomUUID();
    assert.equal(await ledger.claimEvent(beforeId, resume), "claimed");
    assert.equal((await ledger.capture(pending.id)).payment, "captured");
    await ledger.finishEvent(beforeId, resume, "completed");
    assert.equal(await ledger.claimEvent(beforeId, randomUUID()), "duplicate");
    const recorded = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    const before = await ledger.remoteCount("checkout:");
    await expectStatus(ledger.capture(recorded.id, { mode: "crash" }), 500);
    const again = await ledger.capture(recorded.id);
    assert.equal(again.paymentIntentId, recorded.paymentIntentId);
    assert.equal(await ledger.remoteCount("checkout:"), before);
    const concurrent = `evt_concurrent_${randomUUID()}`;
    const claims = await Promise.all([
      ledger.claimEvent(concurrent, "worker-a"),
      ledger.claimEvent(concurrent, "worker-b"),
    ]);
    assert.equal(claims.filter((claim) => claim === "claimed").length, 1);
    assert.equal(claims.filter((claim) => claim === "busy").length, 1);
    const repeat = `evt_repeat_${randomUUID()}`;
    assert.equal(await ledger.acceptEvent(repeat), true);
    assert.equal(await ledger.acceptEvent(repeat), false);
  });

  it("serializes refunds and resumes one crashed reversal", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const first = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const captured = await ledger.capture(first.id);
    const amount = captured.sellers[0].allocationMinor;
    await expectStatus(ledger.transfer({ orderId: first.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a", mode: "crash" }), 500);
    const recovered = await ledger.transfer({ orderId: first.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a" });
    assert.equal(recovered.sellers[0].transferredMinor, amount);
    const transferId = recovered.sellers[0].transferId;
    assert.equal((await ledger.transfer({ orderId: first.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a" })).sellers[0].transferId, transferId);
    await expectStatus(ledger.refund({ orderId: first.id, amountMinor: 80, currency: "aud", destination: "acct_sim_phase6_a", mode: "crash" }), 500);
    const refunded = await ledger.refund({ orderId: first.id, amountMinor: 80, currency: "aud", destination: "acct_sim_phase6_a" });
    assert.equal(refunded.refundedMinor, 80);
    assert.equal(refunded.sellers[0].reversedMinor, 80);
    const timed = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    await ledger.capture(timed.id);
    const timedAmount = (await ledger.get(timed.id))?.sellers[0].allocationMinor ?? 0;
    const before = await ledger.remoteCount("transfer:");
    await expectStatus(ledger.transfer({ orderId: timed.id, amountMinor: timedAmount, currency: "aud", destination: "acct_sim_phase6_b", mode: "timeout" }), 504);
    await expectStatus(ledger.transfer({ orderId: timed.id, amountMinor: timedAmount, currency: "aud", destination: "acct_sim_phase6_b" }), 409);
    assert.equal(await ledger.remoteCount("transfer:"), before);
    const second = await ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }] });
    await ledger.capture(second.id);
    await Promise.allSettled([
      ledger.refund({ orderId: second.id, amountMinor: second.totalMinor, currency: "aud", destination: "acct_sim_phase6_a" }),
      ledger.refund({ orderId: second.id, amountMinor: second.totalMinor, currency: "aud", destination: "acct_sim_phase6_a" }),
      ledger.openDispute(second.id),
    ]);
    const disputed = await ledger.get(second.id);
    assert.ok(disputed);
    assert.ok(disputed.refundedMinor === 0 || disputed.refundedMinor === disputed.totalMinor);
    assert.ok(disputed.refundedMinor <= disputed.totalMinor);
  });

  it("keeps audit rows append-only for the application account", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    await ledger.audit({ orderId: order.id, action: "note", amountMinor: 1, currency: "aud", destination: "acct_sim_phase6_a", result: "recorded" });
    await assert.rejects(pool.query("UPDATE ledger.audit SET result = 'changed' WHERE order_id = $1", [order.id]));
    await assert.rejects(pool.query("DELETE FROM ledger.audit WHERE order_id = $1", [order.id]));
    await assert.rejects(pool.query("TRUNCATE ledger.audit"));
    const saved = await pool.query("SELECT result FROM ledger.audit WHERE order_id = $1", [order.id]);
    assert.equal(saved.rows[0]?.result, "recorded");
  });

  it("reuses the original checkout order and remote after restoring an earlier backup", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const key = `logical-${randomUUID()}`;
    const dump = "C:/Users/attaf/AppData/Local/Temp/miaha-phase7-logical.dump";
    const dumped = spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_dump.exe", ["-h", "127.0.0.1", "-p", "5437", "-U", "miaha_phase7_migrator", "-d", "miaha_phase7", "-Fc", "-f", dump], { env: { ...process.env, PGPASSWORD: secrets.migratorPassword }, encoding: "utf8" });
    assert.equal(dumped.status, 0, String(dumped.stderr || dumped.error || ""));
    const first = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], idempotencyKey: key });
    assert.equal(first.id, phase7CheckoutOrderId(key));
    const opKey = `checkout:${first.id}`;
    assert.equal(await ledger.adapterRemoteCount(opKey), 1);
    const repeated = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], idempotencyKey: key });
    assert.equal(repeated.id, first.id);
    assert.equal(repeated.paymentIntentId, first.paymentIntentId);
    assert.equal(Number((await pool.query("SELECT stock FROM ledger.product WHERE id = 'phase6-widget'")).rows[0].stock), 4);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }], idempotencyKey: key }), 409);
    assert.equal(await ledger.adapterRemoteCount(opKey), 1);
    await migrator.query("TRUNCATE ledger.mail_message, ledger.audit, ledger.obligation, ledger.transfer, ledger.refund, ledger.remote_object, ledger.reservation, ledger.seller_line, ledger.order_item, ledger.operation, ledger.payment_event, ledger.dispute, ledger.\"order\", ledger.mailbox_code, ledger.attempt, ledger.verified_email, ledger.product, ledger.seller RESTART IDENTITY CASCADE");
    const restored = spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_restore.exe", ["-h", "127.0.0.1", "-p", "5437", "-U", "miaha_phase7_migrator", "-d", "miaha_phase7", "--data-only", "--disable-triggers", "--single-transaction", dump], { env: { ...process.env, PGPASSWORD: secrets.migratorPassword }, encoding: "utf8" });
    assert.equal(restored.status, 0, String(restored.stderr || restored.error || ""));
    const resumed = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], idempotencyKey: key });
    assert.equal(resumed.id, first.id);
    assert.equal(resumed.paymentIntentId, first.paymentIntentId);
    assert.equal(await ledger.adapterRemoteCount(opKey), 1);
    await expectStatus(ledger.checkout({ email, idempotencyKey: "short" , items: [{ productId: "phase6-widget", quantity: 1 }] }), 400);
    await ledger.seed(catalog);
  });

  it("reuses one simulated remote after a stale ledger restore and under concurrent retries", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const dump = "C:/Users/attaf/AppData/Local/Temp/miaha-phase7-stale.dump";
    const dumped = spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_dump.exe", ["-h", "127.0.0.1", "-p", "5437", "-U", "miaha_phase7_migrator", "-d", "miaha_phase7", "-Fc", "-f", dump], { env: { ...process.env, PGPASSWORD: secrets.migratorPassword }, encoding: "utf8" });
    assert.equal(dumped.status, 0, String(dumped.stderr || dumped.error || ""));
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const opKey = `checkout:${order.id}`;
    assert.equal(await ledger.adapterRemoteCount(opKey), 1);
    await migrator.query("TRUNCATE ledger.mail_message, ledger.audit, ledger.obligation, ledger.transfer, ledger.refund, ledger.remote_object, ledger.reservation, ledger.seller_line, ledger.order_item, ledger.operation, ledger.payment_event, ledger.dispute, ledger.\"order\", ledger.mailbox_code, ledger.attempt, ledger.verified_email, ledger.product, ledger.seller RESTART IDENTITY CASCADE");
    const restored = spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_restore.exe", ["-h", "127.0.0.1", "-p", "5437", "-U", "miaha_phase7_migrator", "-d", "miaha_phase7", "--data-only", "--disable-triggers", "--single-transaction", dump], { env: { ...process.env, PGPASSWORD: secrets.migratorPassword }, encoding: "utf8" });
    assert.equal(restored.status, 0, String(restored.stderr || restored.error || ""));
    const body = { amountMinor: order.totalMinor, currency: order.currency, orderId: order.id };
    const [first, second] = await Promise.all([ledger.settleRemote(opKey, body), ledger.settleRemote(opKey, body)]);
    assert.equal(first, order.paymentIntentId);
    assert.equal(second, order.paymentIntentId);
    assert.equal(await ledger.adapterRemoteCount(opKey), 1);
    await ledger.seed(catalog);
  });

  it("fails closed while the database is down and restores the same remote object", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    await ledger.seed(catalog);
    const email = await buyer();
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const remoteBefore = (await ledger.readRemote(`checkout:${order.id}`))?.id;
    const dump = "C:/Users/attaf/AppData/Local/Temp/miaha-phase7-backup.dump";
    const dumped = spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_dump.exe", ["-h", "127.0.0.1", "-p", "5437", "-U", "miaha_phase7_migrator", "-d", "miaha_phase7", "-Fc", "-f", dump], { env: { ...process.env, PGPASSWORD: secrets.migratorPassword } });
    assert.equal(dumped.status, 0, String(dumped.stderr || dumped.error || ""));
    await migrator.query("TRUNCATE ledger.mail_message, ledger.audit, ledger.obligation, ledger.transfer, ledger.refund, ledger.remote_object, ledger.reservation, ledger.seller_line, ledger.order_item, ledger.operation, ledger.payment_event, ledger.dispute, ledger.\"order\", ledger.mailbox_code, ledger.attempt, ledger.verified_email, ledger.product, ledger.seller RESTART IDENTITY CASCADE");
    const restored = spawnSync("C:/Program Files/PostgreSQL/16/bin/pg_restore.exe", ["-h", "127.0.0.1", "-p", "5437", "-U", "miaha_phase7_migrator", "-d", "miaha_phase7", "--data-only", "--disable-triggers", "--single-transaction", dump], { env: { ...process.env, PGPASSWORD: secrets.migratorPassword }, encoding: "utf8" });
    assert.equal(restored.status, 0, String(restored.stderr || restored.error || ""));
    assert.equal((await ledger.readRemote(`checkout:${order.id}`))?.id, remoteBefore);
    const redisStock = spawnSync("C:/Users/attaf/AppData/Local/Temp/miaha-redis-bin/redis-cli.exe", ["-h", "127.0.0.1", "-p", "6398", "-n", "4", "GET", "p6:stock:phase6-widget"], { encoding: "utf8" });
    assert.equal(redisStock.stdout.trim(), "5");
    await pool.end();
    await adapter.end();
    await migrator.end();
    await reader.end();
    const dataDir = "C:/Users/attaf/AppData/Local/Temp/miaha-phase7-pg";
    const bin = "C:/Program Files/PostgreSQL/16/bin/pg_ctl.exe";
    const stopped = spawnSync(bin, ["-D", dataDir, "stop", "-m", "fast", "-w", "-t", "20"], { encoding: "utf8" });
    assert.equal(stopped.status, 0, String(stopped.stderr || stopped.stdout || ""));
    const closed = new Pool({ connectionString: secrets.appUrl, max: 1, connectionTimeoutMillis: 2000, query_timeout: 4000 });
    try {
      await expectStatus((createPaymentLedgerPg(closed) as typeof ledger).checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] }), 503);
    } finally {
      await closed.end();
    }
    const started = spawnSync(bin, ["-D", dataDir, "-l", `${dataDir}.log`, "start", "-W"], { stdio: "ignore" });
    assert.equal(started.status, 0);
    const revived = new Pool({ connectionString: secrets.appUrl, max: 1, connectionTimeoutMillis: 2000, query_timeout: 8000, statement_timeout: 8000 });
    try {
      let paymentIntentId = "";
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try {
          paymentIntentId = (await (createPaymentLedgerPg(revived) as typeof ledger).get(order.id))?.paymentIntentId ?? "";
          break;
        } catch (error) {
          if (attempt === 19) throw error;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      assert.equal(paymentIntentId, remoteBefore);
    } finally {
      await revived.end();
    }
    assert.equal(spawnSync("C:/Users/attaf/AppData/Local/Temp/miaha-redis-bin/redis-cli.exe", ["-h", "127.0.0.1", "-p", "6398", "-n", "4", "GET", "p6:stock:phase6-widget"], { encoding: "utf8" }).stdout.trim(), "5");
  });
});

after(async () => {
  await Promise.all([pool.end(), adapter.end(), migrator.end(), reader.end()].map((ending) => ending.catch(() => undefined)));
});
