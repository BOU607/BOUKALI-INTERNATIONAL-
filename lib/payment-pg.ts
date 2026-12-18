import { Pool, type QueryResultRow } from "pg";

const HOSTS = new Set(["127.0.0.1", "localhost"]);

export function assertPhase7DatabaseUrl(url: string, account: "miaha_phase7_app" | "miaha_phase7_reader", database = "miaha_phase7"): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Payment database must be the isolated phase 7 database");
  }
  const name = parsed.pathname.replace(/^\//, "");
  if (
    (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:")
    || !HOSTS.has(parsed.hostname)
    || parsed.port !== "5437"
    || name !== database
    || parsed.username !== account
  ) {
    throw new Error("Payment database must be the isolated phase 7 database");
  }
  return parsed;
}

let appPool: Pool | null = null;
let readerPool: Pool | null = null;
let adapterPool: Pool | null = null;

export function phase7AppPool(): Pool {
  if (!appPool) {
    const url = process.env.DATABASE_URL?.trim() || "";
    assertPhase7DatabaseUrl(url, "miaha_phase7_app");
    appPool = new Pool({ connectionString: url, max: 8, connectionTimeoutMillis: 2000, statement_timeout: 8000 });
  }
  return appPool;
}

export function phase7AdapterPool(): Pool {
  if (!adapterPool) {
    const url = process.env.MIAHA_LEDGER_ADAPTER_URL?.trim() || "";
    assertPhase7DatabaseUrl(url, "miaha_phase7_app", "miaha_phase7_adapter");
    adapterPool = new Pool({ connectionString: url, max: 4, connectionTimeoutMillis: 2000, statement_timeout: 8000 });
  }
  return adapterPool;
}

export function phase7ReaderPool(): Pool {
  if (!readerPool) {
    const url = process.env.MIAHA_LEDGER_READER_URL?.trim() || "";
    assertPhase7DatabaseUrl(url, "miaha_phase7_reader");
    readerPool = new Pool({ connectionString: url, max: 2, connectionTimeoutMillis: 2000, statement_timeout: 8000 });
  }
  return readerPool;
}

export async function inspectPhase7Ledger(orderId = ""): Promise<Record<string, QueryResultRow[]>> {
  const reader = phase7ReaderPool();
  const filter = orderId ? " WHERE order_id = $1" : "";
  const args = orderId ? [orderId] : [];
  const orderFilter = orderId ? " WHERE id = $1" : "";
  const [stock, orders, items, sellers, operations, remotes, events, reservations, obligations, audits, transfers, refunds] = await Promise.all([
    reader.query("SELECT id, stock, seller_id, unit_minor, currency FROM ledger.product ORDER BY id"),
    reader.query(`SELECT id, email, currency, subtotal_minor, buyer_fee_minor, seller_fee_minor, shipping_minor, total_minor, payment, dispute, refunded_minor, obligation_minor, payment_intent_id, charge_id, version FROM ledger."order"${orderFilter} ORDER BY created_at`, args),
    reader.query(`SELECT order_id, product_id, seller_id, quantity, unit_minor, name FROM ledger.order_item${filter} ORDER BY product_id`, args),
    reader.query(`SELECT order_id, seller_id, gross_minor, fee_minor, allocation_minor, fulfillment, transferred_minor, reversed_minor, transfer_status, transfer_id FROM ledger.seller_line${filter} ORDER BY seller_id`, args),
    reader.query(`SELECT op_key, kind, state, remote_id, order_id, reversal_applied, refund_applied, amount_minor, currency FROM ledger.operation${filter} ORDER BY op_key`, args),
    reader.query(`SELECT op_key, remote_id, amount_minor, currency, order_id FROM ledger.remote_object${orderId ? " WHERE order_id = $1" : ""} ORDER BY op_key`, args),
    reader.query("SELECT event_id, state, lease_generation, lease_expires_at IS NOT NULL AS leased FROM ledger.payment_event ORDER BY event_id"),
    reader.query(`SELECT id, order_id, product_id, quantity, state, expires_at FROM ledger.reservation${filter} ORDER BY id`, args),
    reader.query(`SELECT id, order_id, kind, amount_minor, currency FROM ledger.obligation${filter} ORDER BY created_at`, args),
    reader.query(`SELECT order_id, action, amount_minor, currency, destination, result FROM ledger.audit${filter} ORDER BY id`, args),
    reader.query(`SELECT op_key, order_id, seller_id, amount_minor, currency, destination, remote_id FROM ledger.transfer${filter} ORDER BY op_key`, args),
    reader.query(`SELECT op_key, order_id, seller_id, amount_minor, currency, destination, reversal_remote_id, refund_remote_id FROM ledger.refund${filter} ORDER BY op_key`, args),
  ]);
  return {
    stock: stock.rows,
    orders: orders.rows,
    items: items.rows,
    sellers: sellers.rows,
    operations: operations.rows,
    remotes: remotes.rows,
    events: events.rows,
    reservations: reservations.rows,
    obligations: obligations.rows,
    audits: audits.rows,
    transfers: transfers.rows,
    refunds: refunds.rows,
  };
}
