import { createHash, randomUUID } from "crypto";
import type { Pool, PoolClient } from "pg";
import { BUYER_FEE_PERCENT, SELLER_FEE_PERCENT } from "./fees";
import { PaymentError, type LedgerOrder, type SellerLine, type StripeMode } from "./payment-ledger";
import { assertPaymentSimulation } from "./payment-sim";

type Operation = {
  key: string;
  kind: string;
  state: "reserved" | "submitted" | "succeeded_remote" | "committed" | "ambiguous" | "failed_definite";
  remoteId?: string;
  orderId?: string;
  reversalApplied?: boolean;
  refundApplied?: boolean;
};

type CatalogProduct = {
  id: string;
  name: string;
  unitMinor: number;
  stock: number;
  sellerId: string;
  currency: string;
  fulfillment: "physical" | "digital";
};

type CatalogSeller = {
  id: string;
  email: string;
  status: "approved" | "suspended";
  connectedAccountId: string;
};

type Catalog = { products: CatalogProduct[]; sellers: CatalogSeller[] };
type Lease = { eventId: string; token: string };
type Remote = { id: string; amountMinor: number; currency: string; orderId: string };

const RETRYABLE = new Set(["40001", "40P01", "57014"]);

function minorPercent(base: number, percent: number): number {
  return Math.round((base * percent) / 100);
}

function mapDb(error: unknown): Error {
  if (error instanceof PaymentError) return error;
  const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
  if (code === "23514" || code === "23505" || code === "23503") {
    return new PaymentError(409, "The financial record conflicts with the ledger", "conflict");
  }
  return new PaymentError(503, "Payment database is unavailable", "database");
}

async function withTx<T>(pool: Pool, work: (client: PoolClient) => Promise<T>): Promise<T> {
  let last: unknown;
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const value = await work(client);
      await client.query("COMMIT");
      return value;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      if (error instanceof PaymentError) throw error;
      const code = typeof error === "object" && error && "code" in error ? String(error.code) : "";
      if (RETRYABLE.has(code) && attempt < 5) {
        last = error;
        continue;
      }
      throw mapDb(error);
    } finally {
      client.release();
    }
  }
  throw mapDb(last);
}

export function paymentCodeDigest(purpose: string, orderId: string, sellerId: string, code: string): string {
  return createHash("sha256").update(`${purpose}:${orderId}:${sellerId}:${code}`).digest("hex");
}

/** Same logical checkout always maps to one order id and therefore one checkout operation key. */
export function phase7CheckoutOrderId(idempotencyKey: string): string {
  if (!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) {
    throw new PaymentError(400, "Invalid idempotency key", "idempotency");
  }
  return `ord_${createHash("sha256").update(`phase7-checkout:${idempotencyKey}`).digest("hex").slice(0, 32)}`;
}

function checkoutFingerprint(email: string, items: Array<{ productId: string; quantity: number }>): string {
  const lines = items.map((item) => `${item.productId}:${item.quantity}`).sort().join(",");
  return createHash("sha256").update(`${email}|${lines}`).digest("hex");
}

export function createPaymentLedgerPg(pool: Pool, adapterPool?: Pool) {
  async function autocommit<T extends { rows: unknown[]; rowCount?: number | null }>(text: string, values: unknown[] = []): Promise<T> {
    try {
      return await pool.query(text, values) as unknown as T;
    } catch (error) {
      throw mapDb(error);
    }
  }

  async function reserveAttempt(bucket: string, limit: number): Promise<void> {
    const result = await autocommit<{ rows: Array<{ count: number }> }>(`
      INSERT INTO ledger.attempt (bucket, count, expires_at)
      VALUES ($1, 1, now() + interval '15 minutes')
      ON CONFLICT (bucket) DO UPDATE SET
        count = CASE WHEN ledger.attempt.expires_at <= now() THEN 1 ELSE ledger.attempt.count + 1 END,
        expires_at = CASE WHEN ledger.attempt.expires_at <= now() THEN now() + interval '15 minutes' ELSE ledger.attempt.expires_at END
      RETURNING count
    `, [bucket]);
    if (Number(result.rows[0]?.count) > limit) throw new PaymentError(429, "Too many attempts", "rate_limited");
  }

  async function assertLease(client: PoolClient, lease?: Lease): Promise<void> {
    if (!lease) return;
    const current = await client.query<{ lease_owner: string | null; state: string }>(
      "SELECT lease_owner, state FROM ledger.payment_event WHERE event_id = $1 FOR UPDATE",
      [lease.eventId],
    );
    const row = current.rows[0];
    if (!row || row.state !== "processing" || row.lease_owner !== lease.token) {
      throw new PaymentError(409, "The worker lease is no longer current", "stale_lease");
    }
  }

  async function loadOrder(client: PoolClient, id: string): Promise<LedgerOrder | null> {
    const order = await client.query<{
      id: string; email: string; currency: string; subtotal_minor: number; buyer_fee_minor: number; shipping_minor: number;
      total_minor: number; payment: LedgerOrder["payment"]; dispute: LedgerOrder["dispute"]; refunded_minor: number;
      obligation_minor: number; payment_intent_id: string | null; charge_id: string | null; customer_name: string | null;
      customer_address: string | null; exceptions: LedgerOrder["exceptions"];
    }>(`SELECT * FROM ledger."order" WHERE id = $1`, [id]);
    const row = order.rows[0];
    if (!row) return null;
    const items = await client.query<{ product_id: string; seller_id: string; quantity: number; unit_minor: number; name: string }>(
      "SELECT product_id, seller_id, quantity, unit_minor, name FROM ledger.order_item WHERE order_id = $1 ORDER BY product_id",
      [id],
    );
    const sellers = await client.query<{
      seller_id: string; connected_account_id: string; gross_minor: number; fee_minor: number; shipping_minor: number;
      allocation_minor: number; fulfillment: SellerLine["fulfillment"]; transferred_minor: number; reversed_minor: number;
      transfer_status: SellerLine["transferStatus"]; transfer_id: string | null; charge_id: string | null;
    }>("SELECT * FROM ledger.seller_line WHERE order_id = $1 ORDER BY seller_id", [id]);
    const reservations = await client.query<{ id: string }>("SELECT id FROM ledger.reservation WHERE order_id = $1 ORDER BY id", [id]);
    return {
      id: row.id,
      email: row.email,
      currency: row.currency,
      subtotalMinor: row.subtotal_minor,
      buyerFeeMinor: row.buyer_fee_minor,
      shippingMinor: row.shipping_minor,
      totalMinor: row.total_minor,
      payment: row.payment,
      dispute: row.dispute,
      refundedMinor: row.refunded_minor,
      obligationMinor: row.obligation_minor,
      items: items.rows.map((item) => ({
        productId: item.product_id, sellerId: item.seller_id, quantity: item.quantity, unitMinor: item.unit_minor, name: item.name,
      })),
      sellers: sellers.rows.map((seller) => ({
        sellerId: seller.seller_id,
        connectedAccountId: seller.connected_account_id,
        grossMinor: seller.gross_minor,
        feeMinor: seller.fee_minor,
        shippingMinor: seller.shipping_minor,
        allocationMinor: seller.allocation_minor,
        fulfillment: seller.fulfillment,
        transferredMinor: seller.transferred_minor,
        reversedMinor: seller.reversed_minor,
        transferStatus: seller.transfer_status,
        ...(seller.transfer_id ? { transferId: seller.transfer_id } : {}),
        ...(seller.charge_id ? { chargeId: seller.charge_id } : {}),
      })),
      reservations: reservations.rows.map((reservation) => reservation.id),
      ...(row.payment_intent_id ? { paymentIntentId: row.payment_intent_id } : {}),
      ...(row.charge_id ? { chargeId: row.charge_id } : {}),
      ...(row.customer_name || row.customer_address ? { customer: { name: row.customer_name ?? "", address: row.customer_address ?? "" } } : {}),
      exceptions: Array.isArray(row.exceptions) ? row.exceptions : [],
    };
  }

  async function lockOrder(client: PoolClient, id: string): Promise<LedgerOrder | null> {
    const locked = await client.query("SELECT id FROM ledger.\"order\" WHERE id = $1 FOR UPDATE", [id]);
    if (!locked.rowCount) return null;
    return loadOrder(client, id);
  }

  async function saveOrder(client: PoolClient, order: LedgerOrder): Promise<void> {
    await client.query(`
      UPDATE ledger."order"
      SET payment = $2, dispute = $3, refunded_minor = $4, obligation_minor = $5,
          payment_intent_id = $6, charge_id = $7, exceptions = $8::jsonb, version = version + 1
      WHERE id = $1
    `, [order.id, order.payment, order.dispute, order.refundedMinor, order.obligationMinor, order.paymentIntentId ?? null, order.chargeId ?? null, JSON.stringify(order.exceptions)]);
    await client.query("UPDATE ledger.dispute SET state = $2 WHERE order_id = $1", [order.id, order.dispute]);
    for (const seller of order.sellers) {
      await client.query(`
        UPDATE ledger.seller_line
        SET fulfillment = $3, transferred_minor = $4, reversed_minor = $5, transfer_status = $6, transfer_id = $7, charge_id = $8
        WHERE order_id = $1 AND seller_id = $2
      `, [order.id, seller.sellerId, seller.fulfillment, seller.transferredMinor, seller.reversedMinor, seller.transferStatus, seller.transferId ?? null, seller.chargeId ?? null]);
    }
  }

  async function readOp(client: PoolClient, key: string): Promise<Operation | null> {
    const result = await client.query<{
      op_key: string; kind: string; state: Operation["state"]; remote_id: string | null; order_id: string | null;
      reversal_applied: boolean; refund_applied: boolean;
    }>("SELECT * FROM ledger.operation WHERE op_key = $1", [key]);
    const row = result.rows[0];
    if (!row) return null;
    return {
      key: row.op_key,
      kind: row.kind,
      state: row.state,
      ...(row.remote_id ? { remoteId: row.remote_id } : {}),
      ...(row.order_id ? { orderId: row.order_id } : {}),
      reversalApplied: row.reversal_applied,
      refundApplied: row.refund_applied,
    };
  }

  async function saveOp(client: PoolClient, op: Operation, amountMinor?: number, currency?: string): Promise<void> {
    await client.query(`
      INSERT INTO ledger.operation (op_key, kind, state, remote_id, order_id, reversal_applied, refund_applied, amount_minor, currency)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
      ON CONFLICT (op_key) DO UPDATE SET
        state = EXCLUDED.state,
        remote_id = COALESCE(EXCLUDED.remote_id, ledger.operation.remote_id),
        reversal_applied = EXCLUDED.reversal_applied,
        refund_applied = EXCLUDED.refund_applied,
        amount_minor = COALESCE(ledger.operation.amount_minor, EXCLUDED.amount_minor),
        currency = COALESCE(ledger.operation.currency, EXCLUDED.currency)
    `, [op.key, op.kind, op.state, op.remoteId ?? null, op.orderId ?? null, Boolean(op.reversalApplied), Boolean(op.refundApplied), amountMinor ?? null, currency ?? null]);
  }

  function requireAdapter(): Pool {
    if (!adapterPool) throw new PaymentError(503, "Payment database is unavailable", "database");
    return adapterPool;
  }

  async function adapterRemote(opKey: string): Promise<Remote | null> {
    const result = await requireAdapter().query<{ remote_id: string; amount_minor: number; currency: string; order_id: string | null }>(
      "SELECT remote_id, amount_minor, currency, order_id FROM adapter.remote WHERE op_key = $1",
      [opKey],
    );
    const row = result.rows[0];
    return row ? { id: row.remote_id, amountMinor: Number(row.amount_minor), currency: row.currency, orderId: row.order_id ?? "" } : null;
  }

  async function adapterCheckout(opKey: string): Promise<(Remote & { fingerprint: string }) | null> {
    const result = await requireAdapter().query<{ remote_id: string; amount_minor: number; currency: string; order_id: string | null; body: { fingerprint?: unknown } | null }>(
      "SELECT remote_id, amount_minor, currency, order_id, body FROM adapter.remote WHERE op_key = $1",
      [opKey],
    );
    const row = result.rows[0];
    if (!row) return null;
    const parsed = typeof row.body === "string" ? JSON.parse(row.body) as { fingerprint?: unknown } : row.body;
    const fingerprint = parsed && typeof parsed.fingerprint === "string" ? parsed.fingerprint : "";
    return { id: row.remote_id, amountMinor: Number(row.amount_minor), currency: row.currency, orderId: row.order_id ?? "", fingerprint };
  }

  async function copyRemote(opKey: string, remote: Remote, body: Record<string, unknown>): Promise<void> {
    try {
      await pool.query(
        `INSERT INTO ledger.remote_object (op_key, remote_id, amount_minor, currency, order_id, body)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT (op_key) DO NOTHING`,
        [opKey, remote.id, remote.amountMinor, remote.currency, remote.orderId || null, JSON.stringify({ ...body, id: remote.id })],
      );
    } catch (error) {
      const code = typeof error === "object" && error && "code" in error ? String((error as { code?: string }).code) : "";
      if (code !== "23503" && code !== "23505") throw mapDb(error);
    }
  }

  async function rememberRemote(opKey: string, remoteId: string, amountMinor: number, currency: string, orderId: string | null, body: Record<string, unknown>): Promise<Remote> {
    await requireAdapter().query(
      `INSERT INTO adapter.remote (op_key, remote_id, amount_minor, currency, order_id, body)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb) ON CONFLICT (op_key) DO NOTHING`,
      [opKey, remoteId, amountMinor, currency, orderId, JSON.stringify({ ...body, id: remoteId })],
    );
    const stored = await adapterRemote(opKey);
    if (!stored) throw new PaymentError(503, "Payment database is unavailable", "database");
    await copyRemote(opKey, stored, body);
    return stored;
  }

  async function lookupRemote(client: PoolClient, opKey: string, mode: StripeMode): Promise<Remote | null | "unknown"> {
    if (mode === "timeout" || mode === "lookup_timeout") return "unknown";
    if (mode === "lookup_miss") return null;
    const result = await client.query<{ remote_id: string; amount_minor: number; currency: string; order_id: string | null }>(
      "SELECT remote_id, amount_minor, currency, order_id FROM ledger.remote_object WHERE op_key = $1",
      [opKey],
    );
    const row = result.rows[0];
    if (row) return { id: row.remote_id, amountMinor: Number(row.amount_minor), currency: row.currency, orderId: row.order_id ?? "" };
    const saved = await adapterRemote(opKey);
    if (!saved) return null;
    await copyRemote(opKey, saved, { amountMinor: saved.amountMinor, currency: saved.currency, orderId: saved.orderId });
    return saved;
  }

  async function stripeCreate(opKey: string, mode: StripeMode, body: Record<string, unknown>): Promise<{ id: string } | { declined: true }> {
    const existing = await lookupRemote({ query: pool.query.bind(pool) } as PoolClient, opKey, "success");
    if (existing && existing !== "unknown") return { id: existing.id };
    if (mode === "timeout" || mode === "lookup_timeout") throw new PaymentError(504, "Stripe timed out", "timeout");
    if (mode === "decline") return { declined: true };
    const remoteId = `sim_${randomUUID()}`;
    const amountMinor = Number(body.amountMinor);
    const currency = String(body.currency ?? "");
    const orderId = typeof body.orderId === "string" ? body.orderId : null;
    const stored = await rememberRemote(opKey, remoteId, amountMinor, currency, orderId, body);
    if (mode === "crash") throw new PaymentError(500, "Process stopped after the remote operation", "crash");
    return { id: stored.id };
  }

  async function releaseHeld(client: PoolClient, reservationId: string): Promise<void> {
    const released = await client.query<{ quantity: number; product_id: string }>(`
      UPDATE ledger.reservation SET state = 'released'
      WHERE id = $1 AND state = 'held'
      RETURNING quantity, product_id
    `, [reservationId]);
    const row = released.rows[0];
    if (row) await client.query("UPDATE ledger.product SET stock = stock + $2 WHERE id = $1", [row.product_id, row.quantity]);
  }

  async function consumeCode(code: string, purpose: string, orderId: string, sellerId = ""): Promise<void> {
    await reserveAttempt(`verify:${purpose}:${orderId}:${sellerId}`, 5);
    const digest = paymentCodeDigest(purpose, orderId, sellerId, code);
    await withTx(pool, async (client) => {
      const removed = await client.query(
        "DELETE FROM ledger.mailbox_code WHERE digest = $1 AND purpose = $2 AND order_id = $3 AND seller_id = $4 AND expires_at > now() RETURNING digest",
        [digest, purpose, orderId, sellerId],
      );
      if (!removed.rowCount) throw new PaymentError(401, "Code is invalid", "code");
      await client.query("UPDATE ledger.attempt SET count = GREATEST(count - 1, 0) WHERE bucket = $1", [`verify:${purpose}:${orderId}:${sellerId}`]);
      await client.query("DELETE FROM ledger.attempt WHERE bucket = $1 AND count <= 0", [`verify:${purpose}:${orderId}:${sellerId}`]);
    });
  }

  async function issueCode(email: string, purpose: string, orderId: string, sellerId = ""): Promise<void> {
    await reserveAttempt(`code:${purpose}:${orderId || email}`, 3);
    const code = randomUUID().replace(/-/g, "").slice(0, 10);
    const digest = paymentCodeDigest(purpose, orderId, sellerId, code);
    await withTx(pool, async (client) => {
      await client.query("DELETE FROM ledger.mailbox_code WHERE purpose = $1 AND order_id = $2 AND seller_id = $3", [purpose, orderId, sellerId]);
      await client.query(
        "INSERT INTO ledger.mailbox_code (digest, email, purpose, order_id, seller_id, expires_at) VALUES ($1, $2, $3, $4, $5, now() + interval '10 minutes')",
        [digest, email, purpose, orderId, sellerId],
      );
      await client.query(
        "INSERT INTO ledger.mail_message (email, purpose, code, order_id, seller_id) VALUES ($1, $2, $3, $4, $5)",
        [email, purpose, code, orderId, sellerId],
      );
    });
  }

  async function catalog(client: PoolClient): Promise<Catalog> {
    const products = await client.query<CatalogProduct & { unit_minor: number; seller_id: string }>(
      "SELECT id, name, unit_minor, stock, seller_id, currency, fulfillment FROM ledger.product ORDER BY id",
    );
    const sellers = await client.query<{ id: string; email: string; status: CatalogSeller["status"]; connected_account_id: string }>(
      "SELECT id, email, status, connected_account_id FROM ledger.seller ORDER BY id",
    );
    return {
      products: products.rows.map((product) => ({
        id: product.id, name: product.name, unitMinor: product.unit_minor, stock: product.stock,
        sellerId: product.seller_id, currency: product.currency, fulfillment: product.fulfillment,
      })),
      sellers: sellers.rows.map((seller) => ({
        id: seller.id, email: seller.email, status: seller.status, connectedAccountId: seller.connected_account_id,
      })),
    };
  }

  return {
    async seed(next: Catalog): Promise<void> {
      assertPaymentSimulation();
      await withTx(pool, async (client) => {
        for (const seller of next.sellers) {
          await client.query(`
            INSERT INTO ledger.seller (id, email, status, connected_account_id) VALUES ($1, $2, $3, $4)
            ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, status = EXCLUDED.status, connected_account_id = EXCLUDED.connected_account_id
          `, [seller.id, seller.email, seller.status, seller.connectedAccountId]);
        }
        await client.query("UPDATE ledger.reservation SET state = 'released' WHERE state = 'held'");
        for (const product of next.products) {
          await client.query(`
            INSERT INTO ledger.product (id, name, unit_minor, stock, seller_id, currency, fulfillment)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, unit_minor = EXCLUDED.unit_minor, stock = EXCLUDED.stock,
              seller_id = EXCLUDED.seller_id, currency = EXCLUDED.currency, fulfillment = EXCLUDED.fulfillment
          `, [product.id, product.name, product.unitMinor, product.stock, product.sellerId, product.currency, product.fulfillment]);
        }
      });
    },

    async catalog(): Promise<Catalog> {
      assertPaymentSimulation();
      return withTx(pool, (client) => catalog(client));
    },

    async requestMailboxCode(email: string): Promise<void> {
      assertPaymentSimulation();
      const normalized = email.trim().toLowerCase();
      if (!normalized.includes("@")) throw new PaymentError(400, "Invalid email", "email");
      await issueCode(normalized, "mailbox", normalized);
    },

    async verifyMailbox(email: string, code: string): Promise<void> {
      assertPaymentSimulation();
      const normalized = email.trim().toLowerCase();
      await consumeCode(code, "mailbox", normalized);
      await autocommit(
        "INSERT INTO ledger.verified_email (email, expires_at) VALUES ($1, now() + interval '30 minutes') ON CONFLICT (email) DO UPDATE SET expires_at = EXCLUDED.expires_at",
        [normalized],
      );
    },

    async checkout(input: {
      email: string;
      items: Array<{ productId: string; quantity: number; price?: number; sellerId?: string; currency?: string; shippingMinor?: number }>;
      customer?: { name: string; address: string };
      holdMs?: number;
      now?: number;
      mode?: StripeMode;
      shippingMinor?: unknown;
      idempotencyKey?: string;
    }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      if (input.shippingMinor !== undefined && input.shippingMinor !== 0) throw new PaymentError(400, "Shipping is calculated by the server", "shipping");
      const email = input.email.trim().toLowerCase();
      const idempotencyKey = typeof input.idempotencyKey === "string" ? input.idempotencyKey.trim() : "";
      const stableOrderId = idempotencyKey ? phase7CheckoutOrderId(idempotencyKey) : "";
      const verified = await autocommit<{ rows: unknown[]; rowCount: number | null }>("SELECT 1 FROM ledger.verified_email WHERE email = $1 AND expires_at > now()", [email]);
      if (!verified.rowCount) throw new PaymentError(401, "Verify the mailbox before checkout", "mailbox");
      if (!Array.isArray(input.items) || input.items.length === 0) throw new PaymentError(400, "Missing items", "items");
      const prepared = await withTx(pool, async (client) => {
        const current = await catalog(client);
        if (current.products.length === 0) throw new PaymentError(503, "Catalog is not ready", "catalog");
        const lines: Array<{ product: CatalogProduct; seller: CatalogSeller; quantity: number }> = [];
        for (const item of input.items) {
          const product = current.products.find((entry) => entry.id === item.productId);
          if (!product) throw new PaymentError(400, "Unknown product", "product");
          const seller = current.sellers.find((entry) => entry.id === product.sellerId);
          if (!seller || seller.status !== "approved" || !seller.connectedAccountId) throw new PaymentError(409, "Seller cannot sell this product", "seller");
          if (!Number.isInteger(item.quantity) || item.quantity < 1) throw new PaymentError(400, "Invalid quantity", "quantity");
          if (item.price !== undefined && item.price !== product.unitMinor) throw new PaymentError(400, "Price does not match the catalog", "price");
          if (item.sellerId !== undefined && item.sellerId !== product.sellerId) throw new PaymentError(400, "Seller does not match the catalog", "seller");
          if (item.currency !== undefined && item.currency.toLowerCase() !== product.currency) throw new PaymentError(400, "Currency does not match the catalog", "currency");
          if (item.shippingMinor !== undefined && item.shippingMinor !== 0) throw new PaymentError(400, "Shipping is calculated by the server", "shipping");
          lines.push({ product, seller, quantity: item.quantity });
        }
        if (new Set(lines.map((line) => line.product.currency)).size !== 1) throw new PaymentError(400, "Items must share one currency", "currency");
        const sellerIds = [...new Set(lines.map((line) => line.product.sellerId))].sort();
        const productIds = [...new Set(lines.map((line) => line.product.id))].sort();
        await client.query("SELECT id FROM ledger.seller WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE", [sellerIds]);
        await client.query("SELECT id FROM ledger.product WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE", [productIds]);
        const freshSellers = await client.query<{ status: string; connected_account_id: string }>(
          "SELECT status, connected_account_id FROM ledger.seller WHERE id = ANY($1::text[])",
          [sellerIds],
        );
        if (freshSellers.rows.some((seller) => seller.status !== "approved" || !seller.connected_account_id)) {
          throw new PaymentError(409, "Seller cannot sell this product", "seller");
        }
        const now = input.now ?? Date.now();
        for (const productId of productIds) {
          const expired = await client.query<{ quantity: number }>(`
            UPDATE ledger.reservation SET state = 'released'
            WHERE product_id = $1 AND state = 'held' AND expires_at <= $2
            RETURNING quantity
          `, [productId, new Date(now)]);
          const restore = expired.rows.reduce((sum, row) => sum + row.quantity, 0);
          if (restore > 0) await client.query("UPDATE ledger.product SET stock = stock + $2 WHERE id = $1", [productId, restore]);
        }
        const quantities = new Map<string, number>();
        for (const line of lines) quantities.set(line.product.id, (quantities.get(line.product.id) ?? 0) + line.quantity);
        const subtotalMinor = lines.reduce((sum, line) => sum + line.product.unitMinor * line.quantity, 0);
        const buyerFeeMinor = minorPercent(subtotalMinor, BUYER_FEE_PERCENT);
        const sellerFeeTotal = minorPercent(subtotalMinor, SELLER_FEE_PERCENT);
        const fingerprint = checkoutFingerprint(email, lines.map((line) => ({ productId: line.product.id, quantity: line.quantity })));
        const orderId = stableOrderId || `ord_${randomUUID()}`;
        if (stableOrderId) {
          const existing = await lockOrder(client, orderId);
          if (existing) {
            const existingFingerprint = checkoutFingerprint(existing.email, existing.items.map((item) => ({ productId: item.productId, quantity: item.quantity })));
            if (existingFingerprint !== fingerprint) throw new PaymentError(409, "Idempotency key was used for a different checkout", "idempotency");
            return { order: existing, replay: true, fingerprint };
          }
          const saved = await adapterCheckout(`checkout:${orderId}`);
          const totalMinor = subtotalMinor + buyerFeeMinor;
          if (saved && (saved.amountMinor !== totalMinor || saved.currency !== lines[0].product.currency || saved.orderId !== orderId || (saved.fingerprint && saved.fingerprint !== fingerprint))) {
            throw new PaymentError(409, "Idempotency key was used for a different checkout", "idempotency");
          }
        }
        for (const [productId, quantity] of quantities) {
          const updated = await client.query("UPDATE ledger.product SET stock = stock - $2 WHERE id = $1 AND stock >= $2", [productId, quantity]);
          if (!updated.rowCount) throw new PaymentError(409, "Not enough stock", "stock");
        }
        const gross = new Map<string, { seller: CatalogSeller; gross: number }>();
        for (const line of lines) {
          const row = gross.get(line.product.sellerId) ?? { seller: line.seller, gross: 0 };
          row.gross += line.product.unitMinor * line.quantity;
          gross.set(line.product.sellerId, row);
        }
        const ids = [...gross.keys()].sort((left, right) => left.localeCompare(right));
        let allocatedFee = 0;
        const sellers: SellerLine[] = ids.map((id, index) => {
          const row = gross.get(id)!;
          const fee = index === ids.length - 1 ? sellerFeeTotal - allocatedFee : Math.round((sellerFeeTotal * row.gross) / subtotalMinor);
          if (index !== ids.length - 1) allocatedFee += fee;
          return {
            sellerId: id, connectedAccountId: row.seller.connectedAccountId, grossMinor: row.gross, feeMinor: fee,
            shippingMinor: 0, allocationMinor: row.gross - fee, fulfillment: "unfulfilled", transferredMinor: 0,
            reversedMinor: 0, transferStatus: "none",
          };
        });
        const holdMs = input.holdMs ?? 30 * 60 * 1000;
        await client.query(`
          INSERT INTO ledger."order" (
            id, email, currency, subtotal_minor, buyer_fee_minor, seller_fee_minor, shipping_minor, total_minor,
            payment, dispute, refunded_minor, obligation_minor, customer_name, customer_address
          ) VALUES ($1,$2,$3,$4,$5,$6,0,$7,'pending','none',0,0,$8,$9)
        `, [orderId, email, lines[0].product.currency, subtotalMinor, buyerFeeMinor, sellerFeeTotal, subtotalMinor + buyerFeeMinor, input.customer?.name ?? null, input.customer?.address ?? null]);
        await client.query("INSERT INTO ledger.dispute (order_id, state) VALUES ($1, 'none')", [orderId]);
        for (const line of lines) {
          await client.query(
            "INSERT INTO ledger.order_item (id, order_id, product_id, seller_id, quantity, unit_minor, name) VALUES ($1,$2,$3,$4,$5,$6,$7)",
            [randomUUID(), orderId, line.product.id, line.product.sellerId, line.quantity, line.product.unitMinor, line.product.name],
          );
          await client.query(
            "INSERT INTO ledger.reservation (id, order_id, product_id, quantity, state, expires_at) VALUES ($1,$2,$3,$4,'held',$5)",
            [randomUUID(), orderId, line.product.id, line.quantity, new Date(now + holdMs)],
          );
        }
        for (const seller of sellers) {
          await client.query(`
            INSERT INTO ledger.seller_line (
              order_id, seller_id, connected_account_id, gross_minor, fee_minor, shipping_minor, allocation_minor,
              fulfillment, transferred_minor, reversed_minor, transfer_status
            ) VALUES ($1,$2,$3,$4,$5,0,$6,'unfulfilled',0,0,'none')
          `, [orderId, seller.sellerId, seller.connectedAccountId, seller.grossMinor, seller.feeMinor, seller.allocationMinor]);
        }
        await saveOp(client, { key: `checkout:${orderId}`, kind: "checkout", state: "submitted", orderId }, subtotalMinor + buyerFeeMinor, lines[0].product.currency);
        const order = await loadOrder(client, orderId);
        if (!order) throw new PaymentError(503, "Payment database is unavailable", "database");
        return { order, replay: false, fingerprint };
      });
      if (prepared.replay) {
        if (prepared.order.payment === "failed") throw new PaymentError(402, "Payment was declined", "declined");
        if (prepared.order.paymentIntentId) return prepared.order;
      }
      const opKey = `checkout:${prepared.order.id}`;
      try {
        const remote = await stripeCreate(opKey, input.mode ?? "success", {
          orderId: prepared.order.id, amountMinor: prepared.order.totalMinor, currency: prepared.order.currency, fingerprint: prepared.fingerprint,
        });
        if ("declined" in remote) {
          await withTx(pool, async (client) => {
            const order = await lockOrder(client, prepared.order.id);
            if (!order) throw new PaymentError(404, "Order not found", "order");
            for (const reservationId of order.reservations) await releaseHeld(client, reservationId);
            order.payment = "failed";
            await saveOrder(client, order);
            await saveOp(client, { key: opKey, kind: "checkout", state: "failed_definite", orderId: order.id });
          });
          throw new PaymentError(402, "Payment was declined", "declined");
        }
        return await withTx(pool, async (client) => {
          const order = await lockOrder(client, prepared.order.id);
          if (!order) throw new PaymentError(404, "Order not found", "order");
          order.paymentIntentId = remote.id;
          await saveOrder(client, order);
          await saveOp(client, { key: opKey, kind: "checkout", state: "committed", remoteId: remote.id, orderId: order.id });
          return order;
        });
      } catch (error) {
        if (error instanceof PaymentError && (error.code === "timeout" || error.code === "crash")) {
          await withTx(pool, async (client) => {
            await saveOp(client, {
              key: opKey, kind: "checkout", state: error.code === "crash" ? "succeeded_remote" : "ambiguous", orderId: prepared.order.id,
            });
          });
        }
        throw error;
      }
    },

    async capture(orderId: string, opts?: { now?: number; mode?: StripeMode; lease?: Lease }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      const requested = opts?.mode ?? "success";
      const outcome = await withTx(pool, async (client) => {
        await assertLease(client, opts?.lease);
        const order = await lockOrder(client, orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        const opKey = `capture:${order.id}`;
        const existing = await readOp(client, opKey);
        if (existing?.state === "committed" && (order.payment === "captured" || order.payment === "captured_unfulfillable")) {
          return { order, crash: false };
        }
        const retry = existing?.state === "ambiguous" || existing?.state === "succeeded_remote";
        const mode: StripeMode = retry && requested !== "lookup_miss" && requested !== "lookup_timeout" ? "success" : requested;
        if (!retry) await saveOp(client, { key: opKey, kind: "capture", state: "submitted", orderId });
        const looked = mode === "decline" ? null : await lookupRemote(client, `checkout:${order.id}`, mode);
        if (looked === "unknown") {
          await saveOp(client, { key: opKey, kind: "capture", state: "ambiguous", orderId });
          return { error: new PaymentError(504, "Payment outcome is ambiguous", "ambiguous") };
        }
        if (!looked) {
          await saveOp(client, { key: opKey, kind: "capture", state: mode === "decline" ? "failed_definite" : "ambiguous", orderId });
          if (mode === "decline") {
            order.payment = "failed";
            await saveOrder(client, order);
            return { error: new PaymentError(402, "Payment was declined", "declined") };
          }
          return { error: new PaymentError(409, "Payment outcome is ambiguous until reconciliation finds the object", "ambiguous") };
        }
        const remote = looked;
        if (remote.orderId !== order.id || remote.amountMinor !== order.totalMinor || remote.currency !== order.currency || !remote.id) {
          await saveOp(client, { key: opKey, kind: "capture", state: "ambiguous", orderId });
          return { error: new PaymentError(409, "Captured payment does not match the order", "mismatch") };
        }
        const now = opts?.now ?? Date.now();
        let fulfillable = true;
        for (const reservationId of order.reservations) {
          const committed = await client.query("UPDATE ledger.reservation SET state = 'committed' WHERE id = $1 AND state = 'held' AND expires_at > $2", [reservationId, new Date(now)]);
          if (committed.rowCount) continue;
          const expired = await client.query<{ quantity: number; product_id: string }>(`
            UPDATE ledger.reservation SET state = 'released'
            WHERE id = $1 AND state = 'held' AND expires_at <= $2
            RETURNING quantity, product_id
          `, [reservationId, new Date(now)]);
          if (expired.rows[0]) {
            await client.query("UPDATE ledger.product SET stock = stock + $2 WHERE id = $1", [expired.rows[0].product_id, expired.rows[0].quantity]);
          }
          fulfillable = false;
        }
        const negative = await client.query<{ stock: number }>("SELECT stock FROM ledger.product WHERE id = ANY($1::text[]) AND stock < 0", [order.items.map((item) => item.productId)]);
        if (negative.rowCount) throw new PaymentError(500, "Stock went negative", "stock");
        const chargeId = `ch_${remote.id}`;
        order.chargeId = chargeId;
        order.paymentIntentId = remote.id;
        if (!fulfillable) {
          order.payment = "captured_unfulfillable";
          order.obligationMinor = order.totalMinor;
          order.exceptions.push({ id: randomUUID(), kind: "refund_obligation", amountMinor: order.totalMinor, currency: order.currency, at: new Date(now).toISOString() });
          await client.query(
            "INSERT INTO ledger.obligation (id, order_id, kind, amount_minor, currency) VALUES ($1,$2,'refund_obligation',$3,$4)",
            [order.exceptions.at(-1)?.id, order.id, order.totalMinor, order.currency],
          );
        } else {
          order.payment = "captured";
        }
        for (const seller of order.sellers) seller.chargeId = chargeId;
        await saveOrder(client, order);
        await saveOp(client, { key: opKey, kind: "capture", state: "committed", remoteId: remote.id, orderId });
        return { order, crash: requested === "crash" && !retry };
      });
      if ("error" in outcome && outcome.error) throw outcome.error;
      if (outcome.crash) throw new PaymentError(500, "Process stopped after the remote operation", "crash");
      return outcome.order;
    },

    async reconcile(opKey: string, mode: StripeMode = "success"): Promise<LedgerOrder> {
      assertPaymentSimulation();
      const result = await withTx(pool, async (client) => {
        const op = await readOp(client, opKey);
        if (!op?.orderId) throw new PaymentError(404, "Operation not found", "operation");
        const found = await lookupRemote(client, opKey.includes("capture") ? `checkout:${op.orderId}` : opKey, mode);
        if (found === "unknown" || found === null) {
          op.state = "ambiguous";
          await saveOp(client, op);
          return { error: new PaymentError(409, "Operation remains ambiguous", "ambiguous") };
        }
        const order = await lockOrder(client, op.orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (op.kind === "checkout" && !order.paymentIntentId) order.paymentIntentId = found.id;
        if (op.kind === "transfer" && op.state !== "committed") {
          const seller = order.sellers.find((entry) => entry.transferId === found.id || entry.transferStatus === "pending" || entry.transferStatus === "none");
          if (seller && seller.transferStatus !== "succeeded") {
            seller.transferStatus = "succeeded";
            seller.transferId = found.id;
            seller.transferredMinor = found.amountMinor;
            seller.chargeId = order.chargeId;
            await client.query(
              "INSERT INTO ledger.transfer (id, op_key, order_id, seller_id, amount_minor, currency, destination, remote_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (op_key) DO NOTHING",
              [randomUUID(), opKey, order.id, seller.sellerId, found.amountMinor, order.currency, seller.connectedAccountId, found.id],
            );
          }
        }
        op.state = "committed";
        op.remoteId = found.id;
        await saveOp(client, op);
        await saveOrder(client, order);
        return { order };
      });
      if ("error" in result && result.error) throw result.error;
      return result.order;
    },

    async requestReceiptCode(orderId: string, email: string, sellerId: string): Promise<void> {
      assertPaymentSimulation();
      const order = await withTx(pool, (client) => loadOrder(client, orderId));
      if (!order || order.email !== email.trim().toLowerCase()) throw new PaymentError(404, "Order not found", "order");
      if (order.payment !== "captured") throw new PaymentError(409, "Receipt is not available yet", "payment");
      if (!order.sellers.some((seller) => seller.sellerId === sellerId)) throw new PaymentError(404, "Seller not found", "seller");
      await issueCode(order.email, "receipt", order.id, sellerId);
    },

    async confirmReceipt(orderId: string, sellerId: string, code: string): Promise<LedgerOrder> {
      assertPaymentSimulation();
      await consumeCode(code, "receipt", orderId, sellerId);
      return withTx(pool, async (client) => {
        const order = await lockOrder(client, orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        const seller = order.sellers.find((entry) => entry.sellerId === sellerId);
        if (!seller) throw new PaymentError(404, "Seller not found", "seller");
        if (seller.fulfillment === "unfulfilled" && order.payment !== "captured") throw new PaymentError(409, "This product cannot be fulfilled", "fulfillment");
        seller.fulfillment = "receipt_confirmed";
        await saveOrder(client, order);
        return order;
      });
    },

    async requestAccessCode(orderId: string, email: string): Promise<void> {
      assertPaymentSimulation();
      const order = await withTx(pool, (client) => loadOrder(client, orderId));
      if (!order || order.email !== email.trim().toLowerCase()) throw new PaymentError(404, "Order not found", "order");
      const verified = await autocommit<{ rows: unknown[]; rowCount: number | null }>("SELECT 1 FROM ledger.verified_email WHERE email = $1 AND expires_at > now()", [order.email]);
      if (!verified.rowCount) throw new PaymentError(401, "Mailbox is not verified", "mailbox");
      await issueCode(order.email, "access", order.id);
    },

    async publicTrack(orderId: string, email: string): Promise<{ id: string; status: string }> {
      assertPaymentSimulation();
      const order = await withTx(pool, (client) => loadOrder(client, orderId));
      if (!order || order.email !== email.trim().toLowerCase()) throw new PaymentError(404, "Order not found", "order");
      return { id: order.id, status: order.payment };
    },

    async confidentialTrack(orderId: string, code: string): Promise<LedgerOrder> {
      assertPaymentSimulation();
      await consumeCode(code, "access", orderId);
      const order = await withTx(pool, (client) => loadOrder(client, orderId));
      if (!order) throw new PaymentError(404, "Order not found", "order");
      return order;
    },

    async mailbox(email: string): Promise<Array<Record<string, string>>> {
      assertPaymentSimulation();
      const rows = await autocommit<{ rows: Array<Record<string, string>> }>(
        "SELECT purpose, code, order_id, seller_id, created_at FROM ledger.mail_message WHERE email = $1 ORDER BY id",
        [email.trim().toLowerCase()],
      );
      return rows.rows.map((row) => ({
        purpose: row.purpose, code: row.code, orderId: row.order_id, sellerId: row.seller_id, at: new Date(row.created_at).toISOString(),
      }));
    },

    async refund(input: {
      orderId: string; amountMinor: number; currency: string; destination: string; mode?: StripeMode; lease?: Lease;
    }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      const mode = input.mode ?? "success";
      const planned = await withTx(pool, async (client) => {
        await assertLease(client, input.lease);
        const order = await lockOrder(client, input.orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (order.dispute === "open") throw new PaymentError(409, "Dispute blocks a new refund", "dispute");
        if (input.currency !== order.currency) throw new PaymentError(409, "Currency does not match", "currency");
        const seller = order.sellers.find((entry) => entry.connectedAccountId === input.destination);
        if (!seller) throw new PaymentError(409, "Destination does not match this order", "destination");
        const remaining = order.totalMinor - order.refundedMinor;
        if (!Number.isInteger(input.amountMinor) || input.amountMinor < 1 || input.amountMinor > remaining) {
          throw new PaymentError(409, "Refund exceeds the remaining capture", "amount");
        }
        const opKey = `refund:${order.id}:${order.refundedMinor}:${input.amountMinor}`;
        const prior = await readOp(client, opKey);
        if (prior?.state === "committed" || prior?.refundApplied) return { done: order, opKey, sellerId: seller.sellerId, reversalAmount: 0, resume: false };
        const reversalAmount = Math.min(input.amountMinor, seller.transferredMinor - seller.reversedMinor);
        if (prior?.state === "ambiguous" || prior?.state === "succeeded_remote") return { done: null, opKey, sellerId: seller.sellerId, reversalAmount, resume: true };
        await saveOp(client, { key: opKey, kind: "refund", state: "submitted", orderId: order.id }, input.amountMinor, order.currency);
        if (reversalAmount > 0) await saveOp(client, { key: `${opKey}:reversal`, kind: "reversal", state: "submitted", orderId: order.id }, reversalAmount, order.currency);
        if (reversalAmount > 0) {
          seller.transferStatus = "reversal_pending";
          await saveOrder(client, order);
        }
        return { done: null, opKey, sellerId: seller.sellerId, reversalAmount, resume: false };
      });
      if (planned.done) return planned.done;
      const applyRefund = async (remoteId: string) => withTx(pool, async (client) => {
        const order = await lockOrder(client, input.orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        const prior = await readOp(client, planned.opKey);
        if (prior?.refundApplied || prior?.state === "committed") return order;
        order.refundedMinor += input.amountMinor;
        order.obligationMinor = Math.max(0, order.obligationMinor - input.amountMinor);
        order.payment = order.refundedMinor >= order.totalMinor ? "refunded" : "partially_refunded";
        await saveOrder(client, order);
        await saveOp(client, { key: planned.opKey, kind: "refund", state: "committed", remoteId, orderId: order.id, reversalApplied: prior?.reversalApplied, refundApplied: true });
        await client.query(
          "INSERT INTO ledger.refund (id, op_key, order_id, seller_id, amount_minor, currency, destination, refund_remote_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (op_key) DO UPDATE SET refund_remote_id = EXCLUDED.refund_remote_id",
          [randomUUID(), planned.opKey, order.id, planned.sellerId, input.amountMinor, order.currency, input.destination, remoteId],
        );
        return order;
      });
      if (planned.resume) {
        const lookupMode: StripeMode = mode === "timeout" || mode === "lookup_timeout" ? "lookup_timeout" : mode === "lookup_miss" ? "lookup_miss" : "success";
        const reversalRemote = await lookupRemote({ query: pool.query.bind(pool) } as PoolClient, `${planned.opKey}:reversal`, lookupMode);
        const chargeRemote = await lookupRemote({ query: pool.query.bind(pool) } as PoolClient, planned.opKey, lookupMode);
        if (reversalRemote === "unknown" || chargeRemote === "unknown" || (!reversalRemote && !chargeRemote)) {
          await withTx(pool, (client) => saveOp(client, { key: planned.opKey, kind: "refund", state: "ambiguous", orderId: input.orderId }));
          throw new PaymentError(409, "Refund outcome is ambiguous", "ambiguous");
        }
        const resumed = await withTx(pool, async (client) => {
          const order = await lockOrder(client, input.orderId);
          if (!order) throw new PaymentError(404, "Order not found", "order");
          const prior = await readOp(client, planned.opKey);
          const seller = order.sellers.find((entry) => entry.sellerId === planned.sellerId);
          if (!prior || !seller) throw new PaymentError(404, "Operation not found", "operation");
          const reversalWasApplied = Boolean(prior.reversalApplied);
          if (reversalRemote && !prior.reversalApplied) {
            const amount = Math.min(input.amountMinor, seller.transferredMinor - seller.reversedMinor);
            if (amount > 0) seller.reversedMinor += amount;
            seller.transferStatus = seller.reversedMinor >= seller.transferredMinor ? "reversed" : "partially_reversed";
            prior.reversalApplied = true;
            await saveOrder(client, order);
            await saveOp(client, prior);
          }
          if (chargeRemote && !prior.refundApplied) {
            order.refundedMinor += input.amountMinor;
            order.obligationMinor = Math.max(0, order.obligationMinor - input.amountMinor);
            order.payment = order.refundedMinor >= order.totalMinor ? "refunded" : "partially_refunded";
            prior.refundApplied = true;
            prior.state = "committed";
            prior.remoteId = chargeRemote.id;
            await saveOrder(client, order);
            await saveOp(client, prior);
            return { order, createCharge: false };
          }
          if (reversalWasApplied || !prior.reversalApplied) return { order, createCharge: false, ambiguous: true };
          return { order, createCharge: true, ambiguous: false };
        });
        if ("ambiguous" in resumed && resumed.ambiguous) {
          await withTx(pool, (client) => saveOp(client, { key: planned.opKey, kind: "refund", state: "ambiguous", orderId: input.orderId, reversalApplied: true }));
          throw new PaymentError(409, "Refund outcome is ambiguous", "ambiguous");
        }
        if (!resumed.createCharge) return resumed.order;
        const created = await stripeCreate(planned.opKey, "success", { amountMinor: input.amountMinor, currency: input.currency, orderId: input.orderId });
        if ("declined" in created) throw new PaymentError(409, "Refund was rejected", "refund");
        return applyRefund(created.id);
      }
      if (planned.reversalAmount > 0) {
        try {
          const remote = await stripeCreate(`${planned.opKey}:reversal`, mode, {
            amountMinor: planned.reversalAmount, currency: input.currency, destination: input.destination, orderId: input.orderId,
          });
          if ("declined" in remote) throw new PaymentError(409, "Reversal was rejected", "reversal");
          await withTx(pool, async (client) => {
            const order = await lockOrder(client, input.orderId);
            if (!order) throw new PaymentError(404, "Order not found", "order");
            const seller = order.sellers.find((entry) => entry.sellerId === planned.sellerId);
            if (!seller) throw new PaymentError(404, "Seller not found", "seller");
            seller.reversedMinor += planned.reversalAmount;
            seller.transferStatus = seller.reversedMinor >= seller.transferredMinor ? "reversed" : "partially_reversed";
            await saveOrder(client, order);
            await saveOp(client, { key: planned.opKey, kind: "refund", state: "submitted", orderId: order.id, reversalApplied: true });
          });
        } catch (error) {
          const code = error instanceof PaymentError ? error.code : "";
          if (code === "timeout" || code === "crash") {
            await withTx(pool, async (client) => {
              const order = await lockOrder(client, input.orderId);
              if (!order) throw new PaymentError(404, "Order not found", "order");
              order.obligationMinor += input.amountMinor;
              await saveOrder(client, order);
              await saveOp(client, { key: planned.opKey, kind: "refund", state: code === "crash" ? "succeeded_remote" : "ambiguous", orderId: order.id });
            });
            throw new PaymentError(code === "crash" ? 500 : 504, "Refund outcome is ambiguous", "ambiguous");
          }
          if (code === "reversal") {
            await withTx(pool, async (client) => {
              const order = await lockOrder(client, input.orderId);
              if (!order) throw new PaymentError(404, "Order not found", "order");
              const seller = order.sellers.find((entry) => entry.sellerId === planned.sellerId);
              if (seller) seller.transferStatus = "reversal_failed";
              order.obligationMinor += input.amountMinor;
              order.exceptions.push({ id: randomUUID(), kind: "reversal_failed", amountMinor: input.amountMinor, currency: order.currency, at: new Date().toISOString() });
              await client.query("INSERT INTO ledger.obligation (id, order_id, kind, amount_minor, currency) VALUES ($1,$2,'reversal_failed',$3,$4)", [order.exceptions.at(-1)?.id, order.id, input.amountMinor, order.currency]);
              await saveOrder(client, order);
              await saveOp(client, { key: planned.opKey, kind: "refund", state: "failed_definite", orderId: order.id });
            });
            throw new PaymentError(409, "Reversal failed and the buyer refund remains outstanding", "reversal_failed");
          }
          throw error;
        }
      }
      try {
        const remote = await stripeCreate(planned.opKey, mode, { amountMinor: input.amountMinor, currency: input.currency, orderId: input.orderId });
        if ("declined" in remote) throw new PaymentError(409, "Refund was rejected", "refund");
        return await applyRefund(remote.id);
      } catch (error) {
        if (error instanceof PaymentError && error.code !== "timeout" && error.code !== "crash") throw error;
        await withTx(pool, (client) => saveOp(client, { key: planned.opKey, kind: "refund", state: "ambiguous", orderId: input.orderId }));
        throw new PaymentError(504, "Refund outcome is ambiguous", "ambiguous");
      }
    },

    async transfer(input: {
      orderId: string; amountMinor: number; currency: string; destination: string; mode?: StripeMode; lease?: Lease;
    }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      const mode = input.mode ?? "success";
      const planned = await withTx(pool, async (client) => {
        await assertLease(client, input.lease);
        const order = await lockOrder(client, input.orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (order.dispute === "open") throw new PaymentError(409, "Dispute blocks a transfer", "dispute");
        if (order.payment !== "captured") throw new PaymentError(409, "Payment is not captured", "payment");
        if (input.currency !== order.currency) throw new PaymentError(409, "Currency does not match", "currency");
        const seller = order.sellers.find((entry) => entry.connectedAccountId === input.destination);
        if (!seller || !order.chargeId) throw new PaymentError(409, "Destination does not match this order", "destination");
        if (seller.transferStatus === "succeeded" && seller.transferredMinor === input.amountMinor && seller.transferId) return { order, create: false, opKey: "" };
        const opKey = `transfer:${order.id}:${seller.sellerId}:${seller.transferredMinor}`;
        const prior = await readOp(client, opKey);
        if (prior?.state === "committed") return { order, create: false, opKey };
        if (prior?.state === "ambiguous" || prior?.state === "succeeded_remote") return { order, create: false, opKey, reconcile: true };
        const remaining = seller.allocationMinor - seller.transferredMinor;
        if (!Number.isInteger(input.amountMinor) || input.amountMinor < 1 || input.amountMinor > remaining) {
          throw new PaymentError(409, "Transfer exceeds the seller allocation", "amount");
        }
        seller.transferStatus = "pending";
        await saveOrder(client, order);
        await saveOp(client, { key: opKey, kind: "transfer", state: "submitted", orderId: order.id }, input.amountMinor, order.currency);
        return { order, create: true, opKey };
      });
      if (planned.reconcile) return this.reconcile(planned.opKey, mode);
      if (!planned.create) return planned.order;
      try {
        const remote = await stripeCreate(planned.opKey, mode, {
          amountMinor: input.amountMinor, currency: input.currency, destination: input.destination, orderId: input.orderId,
        });
        if ("declined" in remote) throw new PaymentError(402, "Transfer was declined", "declined");
        return await withTx(pool, async (client) => {
          const order = await lockOrder(client, input.orderId);
          if (!order) throw new PaymentError(404, "Order not found", "order");
          const seller = order.sellers.find((entry) => entry.connectedAccountId === input.destination);
          if (!seller) throw new PaymentError(409, "Destination does not match this order", "destination");
          seller.transferId = remote.id;
          seller.transferredMinor += input.amountMinor;
          seller.transferStatus = "succeeded";
          seller.chargeId = order.chargeId;
          await saveOrder(client, order);
          await saveOp(client, { key: planned.opKey, kind: "transfer", state: "committed", remoteId: remote.id, orderId: order.id });
          await client.query(
            "INSERT INTO ledger.transfer (id, op_key, order_id, seller_id, amount_minor, currency, destination, remote_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (op_key) DO NOTHING",
            [randomUUID(), planned.opKey, order.id, seller.sellerId, input.amountMinor, order.currency, input.destination, remote.id],
          );
          return order;
        });
      } catch (error) {
        if (error instanceof PaymentError && (error.code === "timeout" || error.code === "crash")) {
          await withTx(pool, async (client) => {
            await saveOp(client, {
              key: planned.opKey, kind: "transfer", state: error.code === "crash" ? "succeeded_remote" : "ambiguous", orderId: input.orderId,
            });
          });
        }
        throw error;
      }
    },

    async openDispute(orderId: string, opts?: { lease?: Lease }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withTx(pool, async (client) => {
        await assertLease(client, opts?.lease);
        const order = await lockOrder(client, orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (order.payment === "refunded") return order;
        order.dispute = "open";
        await saveOrder(client, order);
        return order;
      });
    },

    async closeDispute(orderId: string, result: "won" | "lost", opts?: { lease?: Lease }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withTx(pool, async (client) => {
        await assertLease(client, opts?.lease);
        const order = await lockOrder(client, orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        order.dispute = result;
        await saveOrder(client, order);
        return order;
      });
    },

    async audit(entry: { orderId: string; action: string; amountMinor: number; currency: string; destination: string; result: string }): Promise<void> {
      assertPaymentSimulation();
      await autocommit(
        "INSERT INTO ledger.audit (order_id, action, amount_minor, currency, destination, result) VALUES ($1,$2,$3,$4,$5,$6)",
        [entry.orderId, entry.action, entry.amountMinor, entry.currency, entry.destination, entry.result],
      );
    },

    async audits(orderId: string): Promise<Array<Record<string, string | number>>> {
      const rows = await autocommit<{ rows: Array<Record<string, string | number>> }>(
        "SELECT action, amount_minor, currency, destination, result, created_at FROM ledger.audit WHERE order_id = $1 ORDER BY id",
        [orderId],
      );
      return rows.rows.map((row) => ({ ...row, at: new Date(String(row.created_at)).toISOString(), amountMinor: Number(row.amount_minor) }));
    },

    async claimEvent(eventId: string, token: string): Promise<"claimed" | "duplicate" | "busy"> {
      assertPaymentSimulation();
      return withTx(pool, async (client) => {
        const inserted = await client.query(
          "INSERT INTO ledger.payment_event (event_id, state, lease_owner, lease_generation, lease_expires_at) VALUES ($1, 'processing', $2, 1, now() + interval '15 seconds') ON CONFLICT (event_id) DO NOTHING RETURNING event_id",
          [eventId, token],
        );
        if (inserted.rowCount) return "claimed";
        const current = await client.query<{ state: string; lease_owner: string | null; lease_expires_at: Date | null }>(
          "SELECT state, lease_owner, lease_expires_at FROM ledger.payment_event WHERE event_id = $1 FOR UPDATE",
          [eventId],
        );
        const row = current.rows[0];
        if (!row || row.state === "completed") return row ? "duplicate" : "busy";
        if (row.state === "processing" && row.lease_owner === token) return "claimed";
        if (row.state === "processing" && row.lease_expires_at && row.lease_expires_at.getTime() > Date.now()) return "busy";
        await client.query(
          "UPDATE ledger.payment_event SET state = 'processing', lease_owner = $2, lease_generation = lease_generation + 1, lease_expires_at = now() + interval '15 seconds' WHERE event_id = $1",
          [eventId, token],
        );
        return "claimed";
      });
    },

    async finishEvent(eventId: string, token: string, next: "completed" | "retryable" | "received"): Promise<void> {
      assertPaymentSimulation();
      const state = next === "completed" ? "completed" : next === "received" ? "received" : "retryable";
      await autocommit(
        "UPDATE ledger.payment_event SET state = $3, lease_owner = NULL, lease_expires_at = NULL WHERE event_id = $1 AND lease_owner = $2 AND state = 'processing'",
        [eventId, token, state],
      );
    },

    async eventState(eventId: string): Promise<"received" | "processing" | "retryable" | "completed" | "missing"> {
      const result = await autocommit<{ rows: Array<{ state: string }> }>("SELECT state FROM ledger.payment_event WHERE event_id = $1", [eventId]);
      const state = result.rows[0]?.state;
      if (state === "received" || state === "processing" || state === "retryable" || state === "completed") return state;
      return "missing";
    },

    async acceptEvent(eventId: string): Promise<boolean> {
      const token = randomUUID();
      const claim = await this.claimEvent(eventId, token);
      if (claim !== "claimed") return false;
      await this.finishEvent(eventId, token, "completed");
      return true;
    },

    async get(orderId: string): Promise<LedgerOrder | null> {
      return withTx(pool, (client) => loadOrder(client, orderId));
    },

    async stock(productId: string): Promise<number> {
      const result = await autocommit<{ rows: Array<{ stock: number }> }>("SELECT stock FROM ledger.product WHERE id = $1", [productId]);
      return Number(result.rows[0]?.stock ?? 0);
    },

    async operation(opKey: string): Promise<Operation | null> {
      return withTx(pool, (client) => readOp(client, opKey));
    },

    async orderIds(): Promise<string[]> {
      const result = await autocommit<{ rows: Array<{ id: string }> }>("SELECT id FROM ledger.\"order\" ORDER BY created_at");
      return result.rows.map((row) => row.id);
    },

    async remoteCount(prefix: string): Promise<number> {
      const result = await autocommit<{ rows: Array<{ count: number }> }>(
        "SELECT count(*)::int AS count FROM ledger.remote_object WHERE op_key LIKE $1",
        [`${prefix}%`],
      );
      return Number(result.rows[0]?.count ?? 0);
    },

    async readRemote(opKey: string): Promise<Remote | null> {
      const found = await lookupRemote({ query: pool.query.bind(pool) } as PoolClient, opKey, "success");
      return found && found !== "unknown" ? found : null;
    },

    async expireAttempt(bucket: string): Promise<void> {
      await autocommit("UPDATE ledger.attempt SET expires_at = now() - interval '1 second' WHERE bucket = $1", [bucket]);
    },

    async expireCode(digest: string): Promise<void> {
      await autocommit("UPDATE ledger.mailbox_code SET expires_at = now() - interval '1 second' WHERE digest = $1", [digest]);
    },

    async codeExists(digest: string): Promise<boolean> {
      const result = await autocommit<{ rows: unknown[]; rowCount: number | null }>("SELECT 1 FROM ledger.mailbox_code WHERE digest = $1", [digest]);
      return Boolean(result.rowCount);
    },

    async settleRemote(opKey: string, body: Record<string, unknown>, mode: StripeMode = "success"): Promise<string> {
      assertPaymentSimulation();
      const remote = await stripeCreate(opKey, mode, body);
      if ("declined" in remote) throw new PaymentError(402, "The simulated payment was declined", "declined");
      return remote.id;
    },

    async adapterRemoteCount(opKey: string): Promise<number> {
      const result = await requireAdapter().query<{ count: number }>("SELECT count(*)::int AS count FROM adapter.remote WHERE op_key = $1", [opKey]);
      return Number(result.rows[0]?.count ?? 0);
    },

    key(suffix: string): string {
      return `p7:${suffix}`;
    },
  };
}
