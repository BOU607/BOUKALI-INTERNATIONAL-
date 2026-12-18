import { createHash, randomBytes, randomUUID } from "crypto";
import { BUYER_FEE_PERCENT, SELLER_FEE_PERCENT } from "./fees";
import { assertPaymentSimulation } from "./payment-sim";

export class PaymentError extends Error {
  status: number;
  code: string;

  constructor(status: number, message: string, code = "payment_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}

type Redis = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ...args: Array<string | number>): Promise<unknown>;
  del(...keys: string[]): Promise<number>;
  incr(key: string): Promise<number>;
  pexpire(key: string, ms: number): Promise<number>;
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  hset(key: string, field: string, value: string, ...rest: string[]): Promise<unknown>;
  hget(key: string, field: string): Promise<string | null>;
  hgetall(key: string): Promise<Record<string, string>>;
  sadd(key: string, member: string): Promise<number>;
  srem(key: string, member: string): Promise<number>;
  smembers(key: string): Promise<string[]>;
  rpush(key: string, value: string): Promise<number>;
  lrange(key: string, start: number, stop: number): Promise<string[]>;
};

export type StripeMode = "success" | "timeout" | "decline" | "crash" | "lookup_timeout" | "lookup_miss";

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

export type SellerLine = {
  sellerId: string;
  connectedAccountId: string;
  grossMinor: number;
  feeMinor: number;
  shippingMinor: number;
  allocationMinor: number;
  fulfillment: "unfulfilled" | "shipped" | "receipt_confirmed";
  transferredMinor: number;
  reversedMinor: number;
  transferStatus: "none" | "pending" | "succeeded" | "reversal_pending" | "partially_reversed" | "reversed" | "reversal_failed";
  transferId?: string;
  chargeId?: string;
};

export type LedgerOrder = {
  id: string;
  email: string;
  currency: string;
  subtotalMinor: number;
  buyerFeeMinor: number;
  shippingMinor: number;
  totalMinor: number;
  payment: "unpaid" | "pending" | "captured" | "failed" | "partially_refunded" | "refunded" | "captured_unfulfillable";
  dispute: "none" | "open" | "won" | "lost";
  refundedMinor: number;
  obligationMinor: number;
  items: Array<{ productId: string; sellerId: string; quantity: number; unitMinor: number; name: string }>;
  sellers: SellerLine[];
  reservations: string[];
  paymentIntentId?: string;
  chargeId?: string;
  customer?: { name: string; address: string };
  exceptions: Array<{ id: string; kind: string; amountMinor: number; currency: string; at: string }>;
};

type Operation = {
  key: string;
  kind: string;
  state: "reserved" | "submitted" | "succeeded_remote" | "committed" | "ambiguous" | "failed_definite";
  remoteId?: string;
  orderId?: string;
  reversalApplied?: boolean;
  refundApplied?: boolean;
};

const CLAIM_EVENT = `
local current = redis.call('GET', KEYS[1])
local token = ARGV[1]
local now = tonumber(ARGV[2])
local lease = tonumber(ARGV[3])
if not current or current == '' then
  redis.call('SET', KEYS[1], 'processing|' .. token .. '|' .. tostring(now + lease))
  return 'claimed'
end
if current == 'completed' or current == '1' then return 'duplicate' end
local state, owner, exp = string.match(current, '^([^|]+)|([^|]*)|(.*)$')
if state == 'processing' then
  if owner == token then return 'claimed' end
  if exp and tonumber(exp) <= now then
    redis.call('SET', KEYS[1], 'processing|' .. token .. '|' .. tostring(now + lease))
    return 'claimed'
  end
  return 'busy'
end
if current == 'retryable' or current == 'received' or state == 'retryable' or state == 'received' then
  redis.call('SET', KEYS[1], 'processing|' .. token .. '|' .. tostring(now + lease))
  return 'claimed'
end
return 'busy'
`;

const FINISH_EVENT = `
local current = redis.call('GET', KEYS[1])
local token = ARGV[1]
local nextState = ARGV[2]
if current == 'completed' or current == '1' then return 'duplicate' end
local state, owner = string.match(current or '', '^([^|]+)|([^|]*)|')
if state == 'processing' and owner == token then
  if nextState == 'completed' then redis.call('SET', KEYS[1], 'completed')
  elseif nextState == 'received' then redis.call('SET', KEYS[1], 'received')
  else redis.call('SET', KEYS[1], 'retryable') end
  return 'ok'
end
return 'lost'
`;

const RESERVE = `
local n = tonumber(ARGV[1])
for i = 1, n do
  local stock = tonumber(redis.call('GET', KEYS[i]) or '0')
  local qty = tonumber(ARGV[1 + i])
  if stock < qty then return 0 end
end
for i = 1, n do
  local qty = ARGV[1 + i]
  redis.call('DECRBY', KEYS[i], qty)
  redis.call('HSET', KEYS[n + i], 'qty', qty, 'exp', ARGV[1 + n + i], 'state', 'held', 'product', ARGV[1 + (2 * n) + i], 'stock', KEYS[i])
end
return 1
`;

const RELEASE_HELD = `
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'held' then return state or 'missing' end
local qty = tonumber(redis.call('HGET', KEYS[1], 'qty') or '0')
local stock = redis.call('HGET', KEYS[1], 'stock')
if stock and qty > 0 then redis.call('INCRBY', stock, qty) end
redis.call('HSET', KEYS[1], 'state', 'released')
return 'released'
`;

const RELEASE_IF_EXPIRED = `
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'held' then return state or 'missing' end
local exp = tonumber(redis.call('HGET', KEYS[1], 'exp') or '0')
local now = tonumber(ARGV[1])
if exp > now then return 'held' end
local qty = tonumber(redis.call('HGET', KEYS[1], 'qty') or '0')
redis.call('INCRBY', KEYS[2], qty)
redis.call('HSET', KEYS[1], 'state', 'released')
return 'released'
`;

const COMMIT_RESERVATION = `
local state = redis.call('HGET', KEYS[1], 'state')
if state ~= 'held' then return state or 'missing' end
local exp = tonumber(redis.call('HGET', KEYS[1], 'exp') or '0')
local now = tonumber(ARGV[1])
if exp <= now then
  local qty = tonumber(redis.call('HGET', KEYS[1], 'qty') or '0')
  redis.call('INCRBY', KEYS[2], qty)
  redis.call('HSET', KEYS[1], 'state', 'released')
  return 'expired'
end
redis.call('HSET', KEYS[1], 'state', 'committed')
return 'committed'
`;

const UNLOCK = `
if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end
`;

const RESERVE_ATTEMPT = `
local limit = tonumber(ARGV[1])
local windowMs = tonumber(ARGV[2])
local count = redis.call('INCR', KEYS[1])
local ttl = redis.call('PTTL', KEYS[1])
if count == 1 or ttl < 0 then redis.call('PEXPIRE', KEYS[1], windowMs) end
if count > limit then return 0 end
return 1
`;

const RELEASE_ATTEMPT = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
local count = redis.call('DECR', KEYS[1])
if count <= 0 then redis.call('DEL', KEYS[1]) end
return 1
`;

const TAKE_CODE = `
local raw = redis.call('GET', KEYS[1])
if not raw then return '' end
redis.call('DEL', KEYS[1])
return raw
`;

function minorPercent(base: number, percent: number): number {
  return Math.round((base * percent) / 100);
}

function hashCode(code: string): string {
  return createHash("sha256").update(code).digest("hex");
}

function newCode(): string {
  return randomBytes(5).toString("hex");
}

export function createPaymentLedger(redis: Redis, prefix = "p6:") {
  const key = (suffix: string) => `${prefix}${suffix}`;

  async function readOrder(id: string): Promise<LedgerOrder | null> {
    const raw = await redis.get(key(`order:${id}`));
    return raw ? JSON.parse(raw) as LedgerOrder : null;
  }

  async function writeOrder(order: LedgerOrder): Promise<void> {
    await redis.set(key(`order:${order.id}`), JSON.stringify(order));
  }

  async function withLock<T>(orderId: string, fn: () => Promise<T>): Promise<T> {
    const token = randomUUID();
    const lock = key(`lock:${orderId}`);
    const got = await redis.set(lock, token, "PX", 5000, "NX");
    if (got !== "OK") throw new PaymentError(409, "This order is already being updated", "busy");
    try {
      return await fn();
    } finally {
      await redis.eval(UNLOCK, 1, lock, token);
    }
  }

  async function reserveAttempt(bucket: string, limit: number, windowMs: number): Promise<void> {
    const reserved = Number(await redis.eval(RESERVE_ATTEMPT, 1, key(`rate:${bucket}`), String(limit), String(windowMs)));
    if (reserved !== 1) throw new PaymentError(429, "Too many attempts", "rate_limited");
  }

  async function rememberMail(email: string, entry: Record<string, string>): Promise<void> {
    await redis.rpush(key(`mail:${email}`), JSON.stringify(entry));
  }

  async function issueCode(email: string, purpose: string, orderId: string, sellerId = ""): Promise<void> {
    await reserveAttempt(`code:${purpose}:${orderId || email}`, 3, 15 * 60 * 1000);
    const setKey = key(`codes:${purpose}:${orderId}:${sellerId}`);
    const previous = await redis.smembers(setKey);
    if (previous.length > 0) await redis.del(...previous.map((hash) => key(`code:${hash}`)), setKey);
    const code = newCode();
    const digest = hashCode(`${purpose}:${orderId}:${sellerId}:${code}`);
    await redis.set(key(`code:${digest}`), JSON.stringify({ email, purpose, orderId, sellerId }), "PX", 10 * 60 * 1000);
    await redis.sadd(setKey, digest);
    await rememberMail(email, { purpose, code, orderId, sellerId, at: new Date().toISOString() });
  }

  async function consumeCode(code: string, purpose: string, orderId: string, sellerId = ""): Promise<void> {
    const attemptKey = key(`rate:verify:${purpose}:${orderId}:${sellerId}`);
    const reserved = Number(await redis.eval(RESERVE_ATTEMPT, 1, attemptKey, "5", String(15 * 60 * 1000)));
    if (reserved !== 1) throw new PaymentError(429, "Too many attempts", "rate_limited");
    const digest = hashCode(`${purpose}:${orderId}:${sellerId}:${code}`);
    const raw = String(await redis.eval(TAKE_CODE, 1, key(`code:${digest}`)));
    if (!raw) throw new PaymentError(401, "Code is invalid", "code");
    const parsed = JSON.parse(raw) as { purpose: string; orderId: string; sellerId: string };
    if (parsed.purpose !== purpose || parsed.orderId !== orderId || parsed.sellerId !== sellerId) {
      throw new PaymentError(401, "Code is invalid", "code");
    }
    await redis.eval(RELEASE_ATTEMPT, 1, attemptKey);
    await redis.srem(key(`codes:${purpose}:${orderId}:${sellerId}`), digest);
  }

  async function readOp(opKey: string): Promise<Operation | null> {
    const raw = await redis.get(key(`op:${opKey}`));
    return raw ? JSON.parse(raw) as Operation : null;
  }

  async function writeOp(op: Operation): Promise<void> {
    await redis.set(key(`op:${op.key}`), JSON.stringify(op));
  }

  function remoteKey(opKey: string): string {
    return key(`remote:${opKey}`);
  }

  async function stripeCreate(opKey: string, mode: StripeMode, body: Record<string, unknown>): Promise<{ id: string } | { declined: true }> {
    const existing = await redis.get(remoteKey(opKey));
    if (existing) return JSON.parse(existing) as { id: string };
    if (mode === "timeout" || mode === "lookup_timeout") throw new PaymentError(504, "Stripe timed out", "timeout");
    if (mode === "decline") return { declined: true };
    const object = { id: `sim_${randomUUID()}`, ...body };
    await redis.set(remoteKey(opKey), JSON.stringify(object));
    if (mode === "crash") throw new PaymentError(500, "Process stopped after the remote operation", "crash");
    return { id: object.id };
  }

  async function stripeLookup(opKey: string, mode: StripeMode): Promise<{ id: string } | null | "unknown"> {
    if (mode === "lookup_timeout" || mode === "timeout") return "unknown";
    if (mode === "lookup_miss") return null;
    const existing = await redis.get(remoteKey(opKey));
    return existing ? JSON.parse(existing) as { id: string } : null;
  }

  async function releaseExpired(reservationId: string, now: number): Promise<string> {
    const resKey = key(`res:${reservationId}`);
    const product = await redis.hget(resKey, "product");
    if (!product) return "missing";
    return String(await redis.eval(RELEASE_IF_EXPIRED, 2, resKey, key(`stock:${product}`), String(now)));
  }

  return {
    async seed(catalog: Catalog): Promise<void> {
      assertPaymentSimulation();
      await redis.set(key("catalog"), JSON.stringify(catalog));
      for (const product of catalog.products) {
        await redis.set(key(`stock:${product.id}`), String(product.stock));
      }
    },

    async catalog(): Promise<Catalog> {
      const raw = await redis.get(key("catalog"));
      if (!raw) throw new PaymentError(503, "Catalog is not ready", "catalog");
      return JSON.parse(raw) as Catalog;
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
      await redis.set(key(`verified:${normalized}`), "1", "PX", 30 * 60 * 1000);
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
      if (input.shippingMinor !== undefined && input.shippingMinor !== 0) {
        throw new PaymentError(400, "Shipping is calculated by the server", "shipping");
      }
      const email = input.email.trim().toLowerCase();
      if (await redis.get(key(`verified:${email}`)) !== "1") {
        throw new PaymentError(401, "Verify the mailbox before checkout", "mailbox");
      }
      const catalog = JSON.parse((await redis.get(key("catalog"))) || "null") as Catalog | null;
      if (!catalog) throw new PaymentError(503, "Catalog is not ready", "catalog");
      if (!Array.isArray(input.items) || input.items.length === 0) throw new PaymentError(400, "Missing items", "items");
      const now = input.now ?? Date.now();
      const holdMs = input.holdMs ?? 30 * 60 * 1000;
      const lines: Array<{ product: CatalogProduct; seller: CatalogSeller; quantity: number }> = [];
      for (const item of input.items) {
        const product = catalog.products.find((entry) => entry.id === item.productId);
        if (!product) throw new PaymentError(400, "Unknown product", "product");
        const seller = catalog.sellers.find((entry) => entry.id === product.sellerId);
        if (!seller || seller.status !== "approved" || !seller.connectedAccountId) {
          throw new PaymentError(409, "Seller cannot sell this product", "seller");
        }
        if (!Number.isInteger(item.quantity) || item.quantity < 1) throw new PaymentError(400, "Invalid quantity", "quantity");
        if (item.price !== undefined && item.price !== product.unitMinor) throw new PaymentError(400, "Price does not match the catalog", "price");
        if (item.sellerId !== undefined && item.sellerId !== product.sellerId) throw new PaymentError(400, "Seller does not match the catalog", "seller");
        if (item.currency !== undefined && item.currency.toLowerCase() !== product.currency) throw new PaymentError(400, "Currency does not match the catalog", "currency");
        if (item.shippingMinor !== undefined && item.shippingMinor !== 0) throw new PaymentError(400, "Shipping is calculated by the server", "shipping");
        lines.push({ product, seller, quantity: item.quantity });
      }
      const currencies = new Set(lines.map((line) => line.product.currency));
      if (currencies.size !== 1) throw new PaymentError(400, "Items must share one currency", "currency");
      for (const line of lines) {
        const ids = await redis.smembers(key(`res-of:${line.product.id}`));
        for (const id of ids) await releaseExpired(id, now);
      }
      const reservationIds = lines.map(() => randomUUID());
      const stockKeys = lines.map((line) => key(`stock:${line.product.id}`));
      const resKeys = reservationIds.map((id) => key(`res:${id}`));
      const args: Array<string | number> = [lines.length];
      for (const line of lines) args.push(line.quantity);
      for (const id of reservationIds) args.push(now + holdMs);
      for (const line of lines) args.push(line.product.id);
      const reserved = await redis.eval(RESERVE, stockKeys.length + resKeys.length, ...stockKeys, ...resKeys, ...args);
      if (Number(reserved) !== 1) throw new PaymentError(409, "Not enough stock", "stock");
      for (const [index, id] of reservationIds.entries()) {
        await redis.sadd(key(`res-of:${lines[index].product.id}`), id);
      }
      const subtotalMinor = lines.reduce((sum, line) => sum + line.product.unitMinor * line.quantity, 0);
      const buyerFeeMinor = minorPercent(subtotalMinor, BUYER_FEE_PERCENT);
      const shippingMinor = 0;
      const gross = new Map<string, { seller: CatalogSeller; gross: number; shipping: number }>();
      for (const line of lines) {
        const current = gross.get(line.product.sellerId) ?? { seller: line.seller, gross: 0, shipping: 0 };
        current.gross += line.product.unitMinor * line.quantity;
        gross.set(line.product.sellerId, current);
      }
      const sellerFeeTotal = minorPercent(subtotalMinor, SELLER_FEE_PERCENT);
      const ids = Array.from(gross.keys()).sort((a, b) => a.localeCompare(b));
      let allocatedFee = 0;
      const sellers: SellerLine[] = ids.map((id, index) => {
        const row = gross.get(id)!;
        const fee = index === ids.length - 1 ? sellerFeeTotal - allocatedFee : Math.round((sellerFeeTotal * row.gross) / subtotalMinor);
        allocatedFee += index === ids.length - 1 ? 0 : fee;
        return {
          sellerId: id,
          connectedAccountId: row.seller.connectedAccountId,
          grossMinor: row.gross,
          feeMinor: fee,
          shippingMinor: row.shipping,
          allocationMinor: row.gross - fee + row.shipping,
          fulfillment: "unfulfilled",
          transferredMinor: 0,
          reversedMinor: 0,
          transferStatus: "none",
        };
      });
      const order: LedgerOrder = {
        id: `ord_${randomUUID()}`,
        email,
        currency: lines[0].product.currency,
        subtotalMinor,
        buyerFeeMinor,
        shippingMinor,
        totalMinor: subtotalMinor + buyerFeeMinor + shippingMinor,
        payment: "pending",
        dispute: "none",
        refundedMinor: 0,
        obligationMinor: 0,
        items: lines.map((line) => ({
          productId: line.product.id,
          sellerId: line.product.sellerId,
          quantity: line.quantity,
          unitMinor: line.product.unitMinor,
          name: line.product.name,
        })),
        sellers,
        reservations: reservationIds,
        customer: input.customer,
        exceptions: [],
      };
      const opKey = `checkout:${order.id}`;
      await writeOrder(order);
      await redis.sadd(key(`by-email:${email}`), order.id);
      await writeOp({ key: opKey, kind: "checkout", state: "submitted", orderId: order.id });
      let remote: { id: string } | { declined: true };
      try {
        remote = await stripeCreate(opKey, input.mode ?? "success", { orderId: order.id, amountMinor: order.totalMinor, currency: order.currency });
      } catch (error) {
        const code = error instanceof PaymentError ? error.code : "";
        await writeOp({
          key: opKey,
          kind: "checkout",
          state: code === "crash" ? "succeeded_remote" : "ambiguous",
          orderId: order.id,
        });
        throw error;
      }
      if ("declined" in remote) {
        for (const reservationId of order.reservations) {
          await redis.eval(RELEASE_HELD, 1, key(`res:${reservationId}`));
        }
        order.payment = "failed";
        await writeOrder(order);
        await writeOp({ key: opKey, kind: "checkout", state: "failed_definite", orderId: order.id });
        throw new PaymentError(402, "Payment was declined", "declined");
      }
      order.paymentIntentId = remote.id;
      await writeOp({ key: opKey, kind: "checkout", state: "succeeded_remote", remoteId: remote.id, orderId: order.id });
      await writeOrder(order);
      await writeOp({ key: opKey, kind: "checkout", state: "committed", remoteId: remote.id, orderId: order.id });
      return order;
    },

    async capture(orderId: string, opts?: { now?: number; mode?: StripeMode; lease?: { eventId: string; token: string } }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withLock(orderId, async () => {
        const order = await readOrder(orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        const opKey = `capture:${order.id}`;
        const existing = await readOp(opKey);
        if (existing?.state === "committed" && (order.payment === "captured" || order.payment === "captured_unfulfillable")) return order;
        const retry = existing?.state === "ambiguous" || existing?.state === "succeeded_remote";
        const now = opts?.now ?? Date.now();
        const requested = opts?.mode ?? "success";
        const mode = retry && requested !== "lookup_miss" && requested !== "lookup_timeout" ? "success" : requested;
        if (!retry) await writeOp({ key: opKey, kind: "capture", state: "submitted", orderId });
        let looked: { id: string } | null | "unknown" | { declined: true };
        try {
          looked = await stripeLookup(`checkout:${order.id}`, mode);
          if (looked === "unknown") {
            await writeOp({ key: opKey, kind: "capture", state: "ambiguous", orderId });
            throw new PaymentError(504, "Payment outcome is ambiguous", "ambiguous");
          }
          if (!looked) {
            await writeOp({ key: opKey, kind: "capture", state: "ambiguous", orderId });
            throw new PaymentError(409, "Payment outcome is ambiguous until reconciliation finds the object", "ambiguous");
          }
          if (mode === "decline") looked = { declined: true };
        } catch (error) {
          if (error instanceof PaymentError) throw error;
          await writeOp({ key: opKey, kind: "capture", state: "ambiguous", orderId });
          throw new PaymentError(504, "Payment outcome is ambiguous", "ambiguous");
        }
        if ("declined" in looked) {
          await writeOp({ key: opKey, kind: "capture", state: "failed_definite", orderId });
          order.payment = "failed";
          await writeOrder(order);
          throw new PaymentError(402, "Payment was declined", "declined");
        }
        const remote = looked as { id: string; amountMinor?: number; currency?: string; chargeId?: string; status?: string; orderId?: string };
        const stored = JSON.parse((await redis.get(remoteKey(`checkout:${order.id}`))) || "{}") as { amountMinor?: number; currency?: string; orderId?: string };
        const amount = stored.amountMinor ?? order.totalMinor;
        const currency = stored.currency ?? order.currency;
        const associated = stored.orderId ?? order.id;
        if (associated !== order.id || amount !== order.totalMinor || currency !== order.currency || !remote.id) {
          await writeOp({ key: opKey, kind: "capture", state: "ambiguous", orderId });
          throw new PaymentError(409, "Captured payment does not match the order", "mismatch");
        }
        const chargeId = `ch_${remote.id}`;
        let fulfillable = true;
        for (const reservationId of order.reservations) {
          const resKey = key(`res:${reservationId}`);
          const product = await redis.hget(resKey, "product");
          const result = String(await redis.eval(COMMIT_RESERVATION, 2, resKey, key(`stock:${product ?? ""}`), String(now)));
          if (result !== "committed") fulfillable = false;
        }
        order.chargeId = chargeId;
        order.paymentIntentId = remote.id;
        if (!fulfillable) {
          order.payment = "captured_unfulfillable";
          order.obligationMinor = order.totalMinor;
          order.exceptions.push({
            id: randomUUID(),
            kind: "refund_obligation",
            amountMinor: order.totalMinor,
            currency: order.currency,
            at: new Date(now).toISOString(),
          });
        } else {
          order.payment = "captured";
        }
        for (const seller of order.sellers) seller.chargeId = chargeId;
        await writeOrder(order);
        await writeOp({ key: opKey, kind: "capture", state: "committed", remoteId: remote.id, orderId });
        const stock = await Promise.all(order.items.map(async (item) => Number(await redis.get(key(`stock:${item.productId}`)) ?? "0")));
        if (stock.some((value) => value < 0)) throw new PaymentError(500, "Stock went negative", "stock");
        if (requested === "crash" && !retry) {
          throw new PaymentError(500, "Process stopped after the remote operation", "crash");
        }
        return order;
      });
    },

    async reconcile(opKey: string, mode: StripeMode = "success"): Promise<LedgerOrder> {
      assertPaymentSimulation();
      const op = await readOp(opKey);
      if (!op?.orderId) throw new PaymentError(404, "Operation not found", "operation");
      const found = await stripeLookup(opKey.includes("capture") ? `checkout:${op.orderId}` : opKey, mode);
      if (found === "unknown" || found === null) {
        op.state = "ambiguous";
        await writeOp(op);
        throw new PaymentError(409, "Operation remains ambiguous", "ambiguous");
      }
      const order = await readOrder(op.orderId);
      if (!order) throw new PaymentError(404, "Order not found", "order");
      if (op.kind === "checkout" && !order.paymentIntentId) order.paymentIntentId = found.id;
      if (op.kind === "transfer" && op.state !== "committed") {
        const seller = order.sellers.find((entry) => entry.transferId === found.id || entry.transferStatus === "pending" || entry.transferStatus === "none");
        const stored = JSON.parse((await redis.get(remoteKey(opKey))) || "{}") as { amountMinor?: number };
        if (seller && seller.transferStatus !== "succeeded") {
          seller.transferStatus = "succeeded";
          seller.transferId = found.id;
          seller.transferredMinor = stored.amountMinor ?? seller.allocationMinor;
          seller.chargeId = order.chargeId;
        }
      }
      op.state = "committed";
      op.remoteId = found.id;
      await writeOp(op);
      await writeOrder(order);
      return order;
    },

    async requestReceiptCode(orderId: string, email: string, sellerId: string): Promise<void> {
      assertPaymentSimulation();
      const order = await readOrder(orderId);
      if (!order || order.email !== email.trim().toLowerCase()) throw new PaymentError(404, "Order not found", "order");
      if (order.payment !== "captured") throw new PaymentError(409, "Receipt is not available yet", "payment");
      if (!order.sellers.some((seller) => seller.sellerId === sellerId)) throw new PaymentError(404, "Seller not found", "seller");
      await issueCode(order.email, "receipt", order.id, sellerId);
    },

    async confirmReceipt(orderId: string, sellerId: string, code: string): Promise<LedgerOrder> {
      assertPaymentSimulation();
      await consumeCode(code, "receipt", orderId, sellerId);
      return withLock(orderId, async () => {
        const order = await readOrder(orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        const seller = order.sellers.find((entry) => entry.sellerId === sellerId);
        if (!seller) throw new PaymentError(404, "Seller not found", "seller");
        if (seller.fulfillment === "unfulfilled" && order.payment !== "captured") {
          throw new PaymentError(409, "This product cannot be fulfilled", "fulfillment");
        }
        seller.fulfillment = "receipt_confirmed";
        await writeOrder(order);
        return order;
      });
    },

    async requestAccessCode(orderId: string, email: string): Promise<void> {
      assertPaymentSimulation();
      const order = await readOrder(orderId);
      if (!order || order.email !== email.trim().toLowerCase()) throw new PaymentError(404, "Order not found", "order");
      if (await redis.get(key(`verified:${order.email}`)) !== "1") throw new PaymentError(401, "Mailbox is not verified", "mailbox");
      await issueCode(order.email, "access", order.id);
    },

    async publicTrack(orderId: string, email: string): Promise<{ id: string; status: string }> {
      assertPaymentSimulation();
      const order = await readOrder(orderId);
      if (!order || order.email !== email.trim().toLowerCase()) throw new PaymentError(404, "Order not found", "order");
      return { id: order.id, status: order.payment };
    },

    async confidentialTrack(orderId: string, code: string): Promise<LedgerOrder> {
      assertPaymentSimulation();
      await consumeCode(code, "access", orderId);
      const order = await readOrder(orderId);
      if (!order) throw new PaymentError(404, "Order not found", "order");
      return order;
    },

    async mailbox(email: string): Promise<Array<Record<string, string>>> {
      assertPaymentSimulation();
      const rows = await redis.lrange(key(`mail:${email.trim().toLowerCase()}`), 0, -1);
      return rows.map((row) => JSON.parse(row) as Record<string, string>);
    },

    async refund(input: {
      orderId: string;
      amountMinor: number;
      currency: string;
      destination: string;
      mode?: StripeMode;
    }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withLock(input.orderId, async () => {
        const order = await readOrder(input.orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (order.dispute === "open") throw new PaymentError(409, "Dispute blocks a new refund", "dispute");
        if (input.currency !== order.currency) throw new PaymentError(409, "Currency does not match", "currency");
        const seller = order.sellers.find((entry) => entry.connectedAccountId === input.destination);
        if (!seller) throw new PaymentError(409, "Destination does not match this order", "destination");
        const remaining = order.totalMinor - order.refundedMinor;
        if (!Number.isInteger(input.amountMinor) || input.amountMinor < 1 || input.amountMinor > remaining) {
          throw new PaymentError(409, "Refund exceeds the remaining capture", "amount");
        }
        const reversible = seller.transferredMinor - seller.reversedMinor;
        const reversalAmount = Math.min(input.amountMinor, reversible);
        const opKey = `refund:${order.id}:${order.refundedMinor}:${input.amountMinor}`;
        const prior = await readOp(opKey);
        if (prior?.state === "committed" || prior?.refundApplied) return order;
        if (prior?.state === "ambiguous" || prior?.state === "succeeded_remote") {
          const reversalWasApplied = Boolean(prior.reversalApplied);
          const lookupMode = input.mode === "timeout" || input.mode === "lookup_timeout" ? "lookup_timeout" : input.mode === "lookup_miss" ? "lookup_miss" : "success";
          const reversalRemote = await stripeLookup(`${opKey}:reversal`, lookupMode);
          const chargeRemote = await stripeLookup(opKey, lookupMode);
          if (reversalRemote === "unknown" || chargeRemote === "unknown") {
            await writeOp({ ...prior, state: "ambiguous" });
            throw new PaymentError(409, "Refund outcome is ambiguous", "ambiguous");
          }
          const reversalKnown = Boolean(reversalRemote && typeof reversalRemote === "object");
          const chargeKnown = Boolean(chargeRemote && typeof chargeRemote === "object");
          if (!reversalKnown && !chargeKnown) {
            await writeOp({ ...prior, state: "ambiguous" });
            throw new PaymentError(409, "Refund outcome is ambiguous", "ambiguous");
          }
          if (reversalKnown && !prior.reversalApplied) {
            const amount = Math.min(input.amountMinor, seller.transferredMinor - seller.reversedMinor);
            if (amount > 0) seller.reversedMinor += amount;
            seller.transferStatus = seller.reversedMinor >= seller.transferredMinor ? "reversed" : "partially_reversed";
            prior.reversalApplied = true;
          }
          if (chargeKnown && !prior.refundApplied) {
            order.refundedMinor += input.amountMinor;
            order.obligationMinor = Math.max(0, order.obligationMinor - input.amountMinor);
            order.payment = order.refundedMinor >= order.totalMinor ? "refunded" : "partially_refunded";
            prior.refundApplied = true;
            prior.state = "committed";
            prior.remoteId = (chargeRemote as { id: string }).id;
            await writeOp(prior);
            await writeOrder(order);
            return order;
          }
          if (reversalWasApplied || !prior.reversalApplied) {
            await writeOp({ ...prior, state: "ambiguous" });
            throw new PaymentError(409, "Refund outcome is ambiguous", "ambiguous");
          }
          const resumed = await stripeCreate(opKey, "success", { amountMinor: input.amountMinor, currency: order.currency });
          if ("declined" in resumed) throw new PaymentError(409, "Refund was rejected", "refund");
          order.refundedMinor += input.amountMinor;
          order.obligationMinor = Math.max(0, order.obligationMinor - input.amountMinor);
          order.payment = order.refundedMinor >= order.totalMinor ? "refunded" : "partially_refunded";
          await writeOp({ ...prior, state: "committed", remoteId: resumed.id, refundApplied: true });
          await writeOrder(order);
          return order;
        }
        await writeOp({ key: opKey, kind: "refund", state: "submitted", orderId: order.id });
        if (reversalAmount > 0) {
          seller.transferStatus = "reversal_pending";
          try {
            const remote = await stripeCreate(`${opKey}:reversal`, input.mode ?? "success", {
              amountMinor: reversalAmount,
              currency: order.currency,
              destination: seller.connectedAccountId,
              chargeId: order.chargeId,
            });
            if ("declined" in remote) throw new PaymentError(409, "Reversal was rejected", "reversal");
            seller.reversedMinor += reversalAmount;
            seller.transferStatus = seller.reversedMinor >= seller.transferredMinor ? "reversed" : "partially_reversed";
            await writeOp({ key: opKey, kind: "refund", state: "submitted", orderId: order.id, reversalApplied: true });
          } catch (error) {
            const code = error instanceof PaymentError ? error.code : "";
            if (code === "timeout" || code === "crash") {
              await writeOp({
                key: opKey,
                kind: "refund",
                state: code === "crash" ? "succeeded_remote" : "ambiguous",
                orderId: order.id,
              });
              order.obligationMinor += input.amountMinor;
              await writeOrder(order);
              throw new PaymentError(code === "crash" ? 500 : 504, "Refund outcome is ambiguous", "ambiguous");
            }
            seller.transferStatus = "reversal_failed";
            order.obligationMinor += input.amountMinor;
            order.exceptions.push({
              id: randomUUID(),
              kind: "reversal_failed",
              amountMinor: input.amountMinor,
              currency: order.currency,
              at: new Date().toISOString(),
            });
            await writeOp({ key: opKey, kind: "refund", state: "failed_definite", orderId: order.id });
            await writeOrder(order);
            throw new PaymentError(409, "Reversal failed and the buyer refund remains outstanding", "reversal_failed");
          }
        }
        try {
          const remote = await stripeCreate(opKey, input.mode ?? "success", { amountMinor: input.amountMinor, currency: order.currency });
          if ("declined" in remote) throw new PaymentError(409, "Refund was rejected", "refund");
          order.refundedMinor += input.amountMinor;
          order.obligationMinor = Math.max(0, order.obligationMinor - input.amountMinor);
          order.payment = order.refundedMinor >= order.totalMinor ? "refunded" : "partially_refunded";
          await writeOp({ key: opKey, kind: "refund", state: "committed", remoteId: remote.id, orderId: order.id });
          await writeOrder(order);
          return order;
        } catch (error) {
          if (error instanceof PaymentError && error.code !== "timeout" && error.code !== "crash") throw error;
          await writeOp({ key: opKey, kind: "refund", state: "ambiguous", orderId: order.id });
          await writeOrder(order);
          throw new PaymentError(504, "Refund outcome is ambiguous", "ambiguous");
        }
      });
    },

    async transfer(input: {
      orderId: string;
      amountMinor: number;
      currency: string;
      destination: string;
      mode?: StripeMode;
    }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withLock(input.orderId, async () => {
        const order = await readOrder(input.orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (order.dispute === "open") throw new PaymentError(409, "Dispute blocks a transfer", "dispute");
        if (order.payment !== "captured") throw new PaymentError(409, "Payment is not captured", "payment");
        if (input.currency !== order.currency) throw new PaymentError(409, "Currency does not match", "currency");
        const seller = order.sellers.find((entry) => entry.connectedAccountId === input.destination);
        if (!seller || !order.chargeId) throw new PaymentError(409, "Destination does not match this order", "destination");
        if (seller.transferStatus === "succeeded" && seller.transferredMinor === input.amountMinor && seller.transferId) return order;
        const remaining = seller.allocationMinor - seller.transferredMinor;
        if (!Number.isInteger(input.amountMinor) || input.amountMinor < 1 || input.amountMinor > remaining) {
          throw new PaymentError(409, "Transfer exceeds the seller allocation", "amount");
        }
        const opKey = `transfer:${order.id}:${seller.sellerId}:${seller.transferredMinor}`;
        const prior = await readOp(opKey);
        if (prior?.state === "committed") return order;
        if (prior?.state === "ambiguous" || prior?.state === "succeeded_remote") {
          return this.reconcile(opKey, input.mode ?? "success");
        }
        await writeOp({ key: opKey, kind: "transfer", state: "submitted", orderId: order.id });
        seller.transferStatus = "pending";
        try {
          const remote = await stripeCreate(opKey, input.mode ?? "success", {
            amountMinor: input.amountMinor,
            currency: order.currency,
            destination: seller.connectedAccountId,
            chargeId: order.chargeId,
          });
          if ("declined" in remote) throw new PaymentError(402, "Transfer was declined", "declined");
          await writeOp({ key: opKey, kind: "transfer", state: "succeeded_remote", remoteId: remote.id, orderId: order.id });
          seller.transferId = remote.id;
          seller.transferredMinor += input.amountMinor;
          seller.transferStatus = "succeeded";
          seller.chargeId = order.chargeId;
          await writeOrder(order);
          await writeOp({ key: opKey, kind: "transfer", state: "committed", remoteId: remote.id, orderId: order.id });
          return order;
        } catch (error) {
          if (error instanceof PaymentError && (error.code === "timeout" || error.code === "crash")) {
            await writeOp({ key: opKey, kind: "transfer", state: error.code === "crash" ? "succeeded_remote" : "ambiguous", orderId: order.id });
            await writeOrder(order);
          }
          throw error;
        }
      });
    },

    async openDispute(orderId: string, _opts?: { lease?: { eventId: string; token: string } }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withLock(orderId, async () => {
        const order = await readOrder(orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        if (order.payment === "refunded") return order;
        order.dispute = "open";
        await writeOrder(order);
        return order;
      });
    },

    async closeDispute(orderId: string, result: "won" | "lost", _opts?: { lease?: { eventId: string; token: string } }): Promise<LedgerOrder> {
      assertPaymentSimulation();
      return withLock(orderId, async () => {
        const order = await readOrder(orderId);
        if (!order) throw new PaymentError(404, "Order not found", "order");
        order.dispute = result;
        await writeOrder(order);
        return order;
      });
    },

    async audit(entry: { orderId: string; action: string; amountMinor: number; currency: string; destination: string; result: string }): Promise<void> {
      assertPaymentSimulation();
      await redis.rpush(key(`audit:${entry.orderId}`), JSON.stringify({ ...entry, at: new Date().toISOString() }));
    },

    async audits(orderId: string): Promise<Array<Record<string, string | number>>> {
      const rows = await redis.lrange(key(`audit:${orderId}`), 0, -1);
      return rows.map((row) => JSON.parse(row) as Record<string, string | number>);
    },

    async claimEvent(eventId: string, token: string, now = Date.now()): Promise<"claimed" | "duplicate" | "busy"> {
      assertPaymentSimulation();
      const result = String(await redis.eval(CLAIM_EVENT, 1, key(`event:${eventId}`), token, String(now), "15000"));
      if (result === "claimed" || result === "duplicate" || result === "busy") return result;
      return "busy";
    },

    async finishEvent(eventId: string, token: string, next: "completed" | "retryable" | "received"): Promise<void> {
      assertPaymentSimulation();
      await redis.eval(FINISH_EVENT, 1, key(`event:${eventId}`), token, next);
    },

    async eventState(eventId: string): Promise<"received" | "processing" | "retryable" | "completed" | "missing"> {
      const current = await redis.get(key(`event:${eventId}`));
      if (!current || current === "received") return current ? "received" : "missing";
      if (current === "completed" || current === "1") return "completed";
      if (current === "retryable" || current.startsWith("retryable|")) return "retryable";
      if (current.startsWith("processing|")) return "processing";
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
      return readOrder(orderId);
    },

    async stock(productId: string): Promise<number> {
      return Number(await redis.get(key(`stock:${productId}`)) ?? "0");
    },

    async operation(opKey: string): Promise<Operation | null> {
      return readOp(opKey);
    },

    key,
  };
}

export type PaymentLedger = ReturnType<typeof createPaymentLedger>;
