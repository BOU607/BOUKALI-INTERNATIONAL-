import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { after, describe, it } from "node:test";
import { BUYER_FEE_PERCENT, SELLER_FEE_PERCENT } from "../lib/fees.ts";
import { createPaymentLedger, PaymentError, type PaymentLedger } from "../lib/payment-ledger.ts";
import { paymentSimulationEnabled } from "../lib/payment-sim.ts";

const require = createRequire(import.meta.url);
const Redis = require("ioredis");
const redis = new Redis("redis://127.0.0.1:6398/4", { maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 2000 });
const prefixes: string[] = [];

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

function digest(purpose: string, orderId: string, sellerId: string, code: string): string {
  return createHash("sha256").update(`${purpose}:${orderId}:${sellerId}:${code}`).digest("hex");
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

async function open(): Promise<PaymentLedger> {
  const prefix = `p6unit:${randomUUID()}:`;
  prefixes.push(prefix);
  const ledger = createPaymentLedger(redis, prefix);
  await ledger.seed(catalog);
  return ledger;
}

async function buyer(ledger: PaymentLedger): Promise<string> {
  const email = `buyer.${randomUUID()}@example.test`;
  await ledger.requestMailboxCode(email);
  const [message] = await ledger.mailbox(email);
  assert.equal(message.purpose, "mailbox");
  await ledger.verifyMailbox(email, message.code);
  return email;
}

function totals(unitMinor: number, quantity = 1) {
  const subtotal = unitMinor * quantity;
  const buyerFee = Math.round((subtotal * BUYER_FEE_PERCENT) / 100);
  const sellerFee = Math.round((subtotal * SELLER_FEE_PERCENT) / 100);
  return { subtotal, buyerFee, sellerFee, total: subtotal + buyerFee, allocation: subtotal - sellerFee };
}

describe("phase 6 payment ledger", { concurrency: 1 }, () => {
  it("refuses the fake adapter in production, on Vercel, and with a live key", async () => {
    for (const env of [
      { NODE_ENV: "production", MIAHA_PAYMENT_SIM: "1" },
      { NODE_ENV: "development", VERCEL: "1", MIAHA_PAYMENT_SIM: "1" },
      { NODE_ENV: "development", VERCEL_ENV: "production", MIAHA_PAYMENT_SIM: "1" },
      { NODE_ENV: "development", ALLOW_LIVE_PAYMENTS: "true", MIAHA_PAYMENT_SIM: "1" },
      { NODE_ENV: "development", STRIPE_SECRET_KEY: "sk_live_simulated", MIAHA_PAYMENT_SIM: "1" },
      { NODE_ENV: "development", STRIPE_SECRET_KEY: "rk_live_simulated", MIAHA_PAYMENT_SIM: "1" },
      { NODE_ENV: "development" },
    ]) {
      assert.equal(paymentSimulationEnabled(env), false);
    }
    assert.equal(paymentSimulationEnabled({ NODE_ENV: "development", MIAHA_PAYMENT_SIM: "1" }), true);
  });

  it("issues a single-use mailbox code and keeps it out of the checkout response", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = `buyer.${randomUUID()}@example.test`;
    await ledger.requestMailboxCode(email);
    const [message] = await ledger.mailbox(email);
    await ledger.verifyMailbox(email, message.code);
    const replay = await expectStatus(ledger.verifyMailbox(email, message.code), 401);
    assert.equal(replay.code, "code");
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    assert.equal(JSON.stringify(order).includes(message.code), false);
    assert.equal(order.totalMinor, totals(1000).total);
    assert.equal(order.sellers[0].allocationMinor, totals(1000).allocation);
  });

  it("rate-limits code requests and invalidates a replaced receipt code", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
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

  it("reserves a failed guess before reading the code and recovers after the window", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = `guess.${randomUUID()}@example.test`;
    await ledger.requestMailboxCode(email);
    const [message] = await ledger.mailbox(email);
    const prefix = prefixes.at(-1)!;
    const codeKey = `${prefix}code:${digest("mailbox", email, "", message.code)}`;
    const guesses = await Promise.all(
      Array.from({ length: 8 }, () => ledger.verifyMailbox(email, "0000000000").then(() => 200, (error: unknown) => (error instanceof PaymentError ? error.status : 0))),
    );
    assert.equal(guesses.filter((status) => status === 401).length, 5);
    assert.equal(guesses.filter((status) => status === 429).length, 3);
    const blocked = await expectStatus(ledger.verifyMailbox(email, message.code), 429);
    assert.equal(blocked.code, "rate_limited");
    assert.equal(await redis.exists(codeKey), 1);
    await redis.pexpire(`${prefix}rate:verify:mailbox:${email}:`, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await ledger.verifyMailbox(email, message.code);
    await expectStatus(ledger.verifyMailbox(email, message.code), 401);
    assert.equal(await redis.exists(codeKey), 0);

    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    await ledger.capture(order.id);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const receipt = (await ledger.mailbox(email)).find((entry) => entry.purpose === "receipt");
    assert.ok(receipt);
    const receiptKey = `${prefix}code:${digest("receipt", order.id, "seller-phase6-a", receipt.code)}`;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expectStatus(ledger.confirmReceipt(order.id, "seller-phase6-a", "0000000000"), 401);
    }
    await expectStatus(ledger.confirmReceipt(order.id, "seller-phase6-a", receipt.code), 429);
    assert.equal(await redis.exists(receiptKey), 1);
    await redis.pexpire(`${prefix}rate:verify:receipt:${order.id}:seller-phase6-a`, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const confirmed = await ledger.confirmReceipt(order.id, "seller-phase6-a", receipt.code);
    assert.equal(confirmed.sellers[0].transferredMinor, 0);

    await ledger.requestAccessCode(order.id, email);
    const access = (await ledger.mailbox(email)).find((entry) => entry.purpose === "access");
    assert.ok(access);
    const accessKey = `${prefix}code:${digest("access", order.id, "", access.code)}`;
    const accessGuesses = await Promise.all(
      Array.from({ length: 8 }, () => ledger.confidentialTrack(order.id, "0000000000").then(() => 200, (error: unknown) => (error instanceof PaymentError ? error.status : 0))),
    );
    assert.equal(accessGuesses.filter((status) => status === 401).length, 5);
    assert.equal(accessGuesses.filter((status) => status === 429).length, 3);
    await expectStatus(ledger.confidentialTrack(order.id, access.code), 429);
    assert.equal(await redis.exists(accessKey), 1);
    await redis.pexpire(`${prefix}rate:verify:access:${order.id}:`, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    const tracked = await ledger.confidentialTrack(order.id, access.code);
    assert.equal(tracked.id, order.id);
    assert.equal(JSON.stringify(tracked).includes(access.code), false);
  });

  it("expires a receipt code after ten minutes", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    await ledger.capture(order.id);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const [code] = (await ledger.mailbox(email)).filter((entry) => entry.purpose === "receipt").map((entry) => entry.code);
    const hash = digest("receipt", order.id, "seller-phase6-a", code);
    await redis.pexpire(`${prefixes.at(-1)}code:${hash}`, 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await expectStatus(ledger.confirmReceipt(order.id, "seller-phase6-a", code), 401);
  });

  it("returns only payment status for an email lookup", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const order = await ledger.checkout({
      email,
      customer: { name: "Buyer Phase6", address: "1 Test Street" },
      items: [{ productId: "phase6-widget", quantity: 1 }],
    });
    const pub = await ledger.publicTrack(order.id, email);
    assert.deepEqual(pub, { id: order.id, status: "pending" });
    await expectStatus(ledger.publicTrack(order.id, "other@example.test"), 404);
    await expectStatus(ledger.confidentialTrack(order.id, "0000000000"), 401);
    await ledger.requestAccessCode(order.id, email);
    const access = (await ledger.mailbox(email)).find((entry) => entry.purpose === "access");
    assert.ok(access);
    const privateOrder = await ledger.confidentialTrack(order.id, access.code);
    assert.equal(privateOrder.customer?.address, "1 Test Street");
    assert.equal(privateOrder.totalMinor, order.totalMinor);
    await expectStatus(ledger.confidentialTrack(order.id, access.code), 401);
  });

  it("rejects client price, seller, shipping, and quantity above stock without going negative", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1, price: 1 }] }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1, sellerId: "seller-phase6-b" }] }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1, shippingMinor: 500 }] }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], shippingMinor: 250 }), 400);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 9 }] }), 409);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-blocked", quantity: 1 }] }), 409);
    assert.equal(await ledger.stock("phase6-widget"), 5);
    assert.equal(await ledger.stock("phase6-blocked"), 2);
    assert.ok((await ledger.stock("phase6-widget")) >= 0);
  });

  it("lets only one checkout reserve the last unit", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const results = await Promise.allSettled([
      ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }] }),
      ledger.checkout({ email, items: [{ productId: "phase6-last", quantity: 1 }] }),
    ]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(await ledger.stock("phase6-last"), 0);
  });

  it("keeps a mismatched payment pending and ignores a repeated or older webhook", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const remoteKey = ledger.key(`remote:checkout:${order.id}`);
    const remote = JSON.parse(String(await redis.get(remoteKey)));
    remote.amountMinor = 1;
    await redis.set(remoteKey, JSON.stringify(remote));
    const mismatch = await expectStatus(ledger.capture(order.id), 409);
    assert.equal(mismatch.code, "mismatch");
    assert.equal((await ledger.get(order.id))?.payment, "pending");
    remote.amountMinor = order.totalMinor;
    await redis.set(remoteKey, JSON.stringify(remote));
    const captured = await ledger.capture(order.id);
    assert.equal(captured.payment, "captured");
    const again = await ledger.capture(order.id);
    assert.equal(again.payment, "captured");
    assert.equal(await ledger.acceptEvent("evt_repeat"), true);
    assert.equal(await ledger.acceptEvent("evt_repeat"), false);
    const closed = await ledger.closeDispute(order.id, "won");
    assert.equal(closed.payment, "captured");
    assert.equal(closed.dispute, "won");
  });

  it("recovers a crash and leaves a timeout with no object ambiguous", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const crashed = await expectStatus(ledger.checkout({
      email,
      items: [{ productId: "phase6-widget", quantity: 1 }],
      mode: "crash",
    }), 500);
    assert.equal(crashed.code, "crash");
    const pending = await redis.keys(`${prefixes.at(-1)}order:*`);
    assert.equal(pending.length, 1);
    const orderId = JSON.parse(String(await redis.get(pending[0]))).id as string;
    const checkoutOp = await ledger.operation(`checkout:${orderId}`);
    assert.equal(checkoutOp?.state, "succeeded_remote");
    const recovered = await ledger.reconcile(`checkout:${orderId}`);
    assert.ok(recovered.paymentIntentId);
    const remotes = await redis.keys(`${prefixes.at(-1)}remote:checkout:${orderId}`);
    assert.equal(remotes.length, 1);
    const repeat = await ledger.reconcile(`checkout:${orderId}`);
    assert.equal(repeat.paymentIntentId, recovered.paymentIntentId);

    const missing = await expectStatus(ledger.checkout({
      email,
      items: [{ productId: "phase6-gadget", quantity: 1 }],
      mode: "timeout",
    }), 504);
    assert.equal(missing.code, "timeout");
    const before = (await redis.keys(`${prefixes.at(-1)}remote:checkout:*`)).length;
    const orders = await Promise.all((await redis.keys(`${prefixes.at(-1)}order:*`)).map(async (key) => JSON.parse(String(await redis.get(key)))));
    const gadgetId = orders.find((order) => order.items[0].productId === "phase6-gadget").id as string;
    await expectStatus(ledger.capture(gadgetId), 409);
    assert.equal((await ledger.operation(`capture:${gadgetId}`))?.state, "ambiguous");
    await expectStatus(ledger.capture(gadgetId), 409);
    assert.equal((await ledger.operation(`capture:${gadgetId}`))?.state, "ambiguous");
    assert.notEqual((await ledger.operation(`capture:${gadgetId}`))?.state, "failed_definite");
    assert.equal((await redis.keys(`${prefixes.at(-1)}remote:checkout:*`)).length, before);
    assert.ok(await ledger.stock("phase6-widget") >= 0);
    assert.ok(await ledger.stock("phase6-gadget") >= 0);
  });

  it("does not fulfill a late payment after the reservation expires", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const now = 1_700_000_000_000;
    const order = await ledger.checkout({
      email,
      items: [{ productId: "phase6-last", quantity: 1 }],
      now,
      holdMs: 1_000,
    });
    assert.equal(await ledger.stock("phase6-last"), 0);
    const late = await ledger.capture(order.id, { now: now + 5_000 });
    assert.equal(late.payment, "captured_unfulfillable");
    assert.equal(late.sellers[0].fulfillment, "unfulfilled");
    assert.equal(late.obligationMinor, late.totalMinor);
    assert.equal(late.exceptions[0]?.kind, "refund_obligation");
    assert.equal(await ledger.stock("phase6-last"), 1);
    await expectStatus(ledger.requestReceiptCode(order.id, email, "seller-phase6-a"), 409);
  });

  it("confirms one seller without releasing the other seller's payment", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const order = await ledger.checkout({
      email,
      items: [
        { productId: "phase6-widget", quantity: 1 },
        { productId: "phase6-gadget", quantity: 1 },
      ],
    });
    await ledger.capture(order.id);
    await ledger.requestReceiptCode(order.id, email, "seller-phase6-a");
    const code = (await ledger.mailbox(email)).filter((entry) => entry.sellerId === "seller-phase6-a").at(-1)?.code ?? "";
    const confirmed = await ledger.confirmReceipt(order.id, "seller-phase6-a", code);
    const ada = confirmed.sellers.find((seller) => seller.sellerId === "seller-phase6-a");
    const ben = confirmed.sellers.find((seller) => seller.sellerId === "seller-phase6-b");
    assert.equal(ada?.fulfillment, "receipt_confirmed");
    assert.equal(ben?.fulfillment, "unfulfilled");
    assert.equal(ada?.transferredMinor, 0);
    assert.equal(ben?.transferredMinor, 0);
    assert.equal((await ledger.mailbox("ada.phase6@example.test")).length, 0);
    assert.equal((await ledger.mailbox("ben.phase6@example.test")).length, 0);
    assert.equal(JSON.stringify(confirmed).includes(code), false);
  });

  it("records a failed reversal without completing the refund", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const captured = await ledger.capture(order.id);
    const paid = await ledger.transfer({
      orderId: order.id,
      amountMinor: captured.sellers[0].allocationMinor,
      currency: "aud",
      destination: "acct_sim_phase6_a",
    });
    const partial = await ledger.refund({
      orderId: order.id,
      amountMinor: 100,
      currency: "aud",
      destination: "acct_sim_phase6_a",
    });
    assert.equal(partial.payment, "partially_refunded");
    assert.equal(partial.refundedMinor, 100);
    assert.equal(partial.sellers[0].reversedMinor, 100);
    await expectStatus(ledger.refund({
      orderId: order.id,
      amountMinor: paid.totalMinor,
      currency: "aud",
      destination: "acct_sim_phase6_a",
    }), 409);
    assert.equal((await ledger.get(order.id))?.refundedMinor, 100);

    const failed = await ledger.refund({
      orderId: order.id,
      amountMinor: 50,
      currency: "aud",
      destination: "acct_sim_phase6_a",
      mode: "decline",
    }).then(() => { throw new Error("decline should fail"); }, (error) => error as PaymentError);
    assert.equal(failed.code, "reversal_failed");
    const after = await ledger.get(order.id);
    assert.equal(after?.refundedMinor, 100);
    assert.notEqual(after?.payment, "refunded");
    assert.ok((after?.obligationMinor ?? 0) >= 50);
    assert.equal(after?.exceptions.some((entry) => entry.kind === "reversal_failed"), true);
    assert.equal(after?.sellers[0].transferStatus, "reversal_failed");
  });

  it("serializes concurrent refunds, transfers, and disputes", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const first = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const captured = await ledger.capture(first.id);
    const amount = captured.sellers[0].allocationMinor;
    await Promise.allSettled([
      ledger.transfer({ orderId: first.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a" }),
      ledger.transfer({ orderId: first.id, amountMinor: amount, currency: "aud", destination: "acct_sim_phase6_a" }),
    ]);
    assert.equal((await ledger.get(first.id))?.sellers[0].transferredMinor, amount);
    await expectStatus(ledger.transfer({
      orderId: first.id,
      amountMinor: 1,
      currency: "aud",
      destination: "acct_sim_phase6_b",
    }), 409);

    const second = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    await ledger.capture(second.id);
    await Promise.allSettled([
      ledger.refund({ orderId: second.id, amountMinor: second.totalMinor, currency: "aud", destination: "acct_sim_phase6_b" }),
      ledger.refund({ orderId: second.id, amountMinor: second.totalMinor, currency: "aud", destination: "acct_sim_phase6_b" }),
      ledger.openDispute(second.id),
    ]);
    const disputed = await ledger.get(second.id);
    assert.ok(disputed);
    assert.ok(disputed.refundedMinor === 0 || disputed.refundedMinor === disputed.totalMinor);
    if (disputed.dispute === "open") assert.equal(disputed.refundedMinor, 0);
    assert.notEqual(disputed.payment, "captured_unfulfillable");
    assert.ok(disputed.refundedMinor <= disputed.totalMinor);
  });

  it("keeps an explicit decline definite and a lookup miss ambiguous", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    await expectStatus(ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }], mode: "decline" }), 402);
    const declinedId = JSON.parse(String(await redis.get((await redis.keys(`${prefixes.at(-1)}order:*`))[0]))).id as string;
    assert.equal((await ledger.operation(`checkout:${declinedId}`))?.state, "failed_definite");
    assert.equal((await ledger.get(declinedId))?.payment, "failed");
    assert.equal(await ledger.stock("phase6-widget"), 5);
    assert.equal(await redis.get(ledger.key(`remote:checkout:${declinedId}`)), null);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    await expectStatus(ledger.capture(order.id, { mode: "lookup_miss" }), 409);
    assert.equal((await ledger.operation(`capture:${order.id}`))?.state, "ambiguous");
    assert.equal((await ledger.get(order.id))?.payment, "pending");
  });

  it("resumes the same webhook event after a timeout or crash and does not repeat a completed event", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const pending = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const timeoutToken = randomUUID();
    assert.equal(await ledger.claimEvent("evt_before_payment", timeoutToken), "claimed");
    await expectStatus(ledger.capture(pending.id, { mode: "timeout" }), 504);
    await ledger.finishEvent("evt_before_payment", timeoutToken, "retryable");
    assert.equal(await ledger.eventState("evt_before_payment"), "retryable");
    assert.equal((await ledger.get(pending.id))?.payment, "pending");
    const resume = randomUUID();
    assert.equal(await ledger.claimEvent("evt_before_payment", resume), "claimed");
    const captured = await ledger.capture(pending.id);
    await ledger.finishEvent("evt_before_payment", resume, "completed");
    assert.equal(captured.payment, "captured");
    assert.equal(await ledger.claimEvent("evt_before_payment", randomUUID()), "duplicate");
    assert.equal(await ledger.eventState("evt_before_payment"), "completed");

    const recorded = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    const crashToken = randomUUID();
    assert.equal(await ledger.claimEvent("evt_after_remote", crashToken), "claimed");
    await expectStatus(ledger.capture(recorded.id, { mode: "crash" }), 500);
    assert.equal((await ledger.get(recorded.id))?.payment, "captured");
    await ledger.finishEvent("evt_after_remote", crashToken, "retryable");
    const remoteBefore = (await redis.keys(`${prefixes.at(-1)}remote:*`)).length;
    const retryToken = randomUUID();
    assert.equal(await ledger.claimEvent("evt_after_remote", retryToken), "claimed");
    const again = await ledger.capture(recorded.id);
    await ledger.finishEvent("evt_after_remote", retryToken, "completed");
    assert.equal(again.paymentIntentId, recorded.paymentIntentId);
    assert.equal((await redis.keys(`${prefixes.at(-1)}remote:*`)).length, remoteBefore);
    assert.equal(await ledger.claimEvent("evt_after_remote", randomUUID()), "duplicate");

    const claims = await Promise.all([
      ledger.claimEvent("evt_concurrent", "worker-a"),
      ledger.claimEvent("evt_concurrent", "worker-b"),
    ]);
    assert.equal(claims.filter((claim) => claim === "claimed").length, 1);
    assert.equal(claims.filter((claim) => claim === "busy").length, 1);
  });

  it("recovers a crashed transfer and reversal from the same request and leaves a timeout ambiguous", async () => {
    process.env.MIAHA_PAYMENT_SIM = "1";
    const ledger = await open();
    const email = await buyer(ledger);
    const order = await ledger.checkout({ email, items: [{ productId: "phase6-widget", quantity: 1 }] });
    const captured = await ledger.capture(order.id);
    const amount = captured.sellers[0].allocationMinor;
    await expectStatus(ledger.transfer({
      orderId: order.id,
      amountMinor: amount,
      currency: "aud",
      destination: "acct_sim_phase6_a",
      mode: "crash",
    }), 500);
    const recovered = await ledger.transfer({
      orderId: order.id,
      amountMinor: amount,
      currency: "aud",
      destination: "acct_sim_phase6_a",
    });
    assert.equal(recovered.sellers[0].transferStatus, "succeeded");
    assert.equal(recovered.sellers[0].transferredMinor, amount);
    const transferId = recovered.sellers[0].transferId;
    const repeat = await ledger.transfer({
      orderId: order.id,
      amountMinor: amount,
      currency: "aud",
      destination: "acct_sim_phase6_a",
    });
    assert.equal(repeat.sellers[0].transferId, transferId);

    await expectStatus(ledger.refund({
      orderId: order.id,
      amountMinor: 80,
      currency: "aud",
      destination: "acct_sim_phase6_a",
      mode: "crash",
    }), 500);
    const refunded = await ledger.refund({
      orderId: order.id,
      amountMinor: 80,
      currency: "aud",
      destination: "acct_sim_phase6_a",
    });
    assert.equal(refunded.refundedMinor, 80);
    assert.equal(refunded.sellers[0].reversedMinor, 80);
    const timed = await ledger.checkout({ email, items: [{ productId: "phase6-gadget", quantity: 1 }] });
    await ledger.capture(timed.id);
    await expectStatus(ledger.transfer({
      orderId: timed.id,
      amountMinor: (await ledger.get(timed.id))!.sellers[0].allocationMinor,
      currency: "aud",
      destination: "acct_sim_phase6_b",
      mode: "timeout",
    }), 504);
    const before = (await redis.keys(`${prefixes.at(-1)}remote:transfer:*`)).length;
    await expectStatus(ledger.transfer({
      orderId: timed.id,
      amountMinor: (await ledger.get(timed.id))!.sellers[0].allocationMinor,
      currency: "aud",
      destination: "acct_sim_phase6_b",
    }), 409);
    assert.equal((await redis.keys(`${prefixes.at(-1)}remote:transfer:*`)).length, before);
  });
});

after(async () => {
  for (const prefix of prefixes) {
    let cursor = "0";
    do {
      const [next, keys] = await redis.scan(cursor, "MATCH", `${prefix}*`, "COUNT", 200);
      cursor = next;
      if (keys.length > 0) await redis.del(...keys);
    } while (cursor !== "0");
  }
  await redis.quit();
});
