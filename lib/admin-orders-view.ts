import type { Order } from "@/lib/types";

export type OrdersLoadFailure = "unauthorized" | "forbidden" | "server" | "invalid" | "network";

export type OrdersLoad =
  | { ok: true; orders: Order[] }
  | { ok: false; failure: OrdersLoadFailure };

export type OrdersSummary =
  | { state: "ready"; total: number; count: number }
  | { state: "empty" }
  | { state: "unavailable"; failure: OrdersLoadFailure };

type OrdersFetcher = (input: string) => Promise<Response>;

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isOrderItem(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const item = value as { name?: unknown; price?: unknown; quantity?: unknown };
  return typeof item.name === "string" && isFiniteNumber(item.price) && isFiniteNumber(item.quantity);
}

function isOrder(value: unknown): value is Order {
  if (!value || typeof value !== "object") return false;
  const order = value as { id?: unknown; total?: unknown; items?: unknown; customer?: unknown };
  if (typeof order.id !== "string" || order.id.length === 0) return false;
  if (!isFiniteNumber(order.total)) return false;
  if (!Array.isArray(order.items) || !order.items.every(isOrderItem)) return false;
  if (!order.customer || typeof order.customer !== "object") return false;
  const customer = order.customer as { name?: unknown; email?: unknown; address?: unknown };
  return typeof customer.name === "string" && typeof customer.email === "string" && typeof customer.address === "string";
}

/** Accept only an HTTP 200 array of orders. Error bodies are not treated as an empty ledger. */
export function interpretOrdersResponse(status: number, body: unknown, parsed: boolean): OrdersLoad {
  if (status === 401) return { ok: false, failure: "unauthorized" };
  if (status === 403) return { ok: false, failure: "forbidden" };
  if (status >= 500) return { ok: false, failure: "server" };
  if (status !== 200 || !parsed || !Array.isArray(body) || !body.every(isOrder)) {
    return { ok: false, failure: "invalid" };
  }
  return { ok: true, orders: body };
}

export async function loadAdminOrders(fetchImpl: OrdersFetcher = fetch): Promise<OrdersLoad> {
  try {
    const response = await fetchImpl("/api/orders");
    const text = await response.text();
    let body: unknown = null;
    let parsed = text.length === 0;
    if (text.length > 0) {
      try {
        body = JSON.parse(text);
        parsed = true;
      } catch {
        parsed = false;
      }
    }
    return interpretOrdersResponse(response.status, body, parsed);
  } catch {
    return { ok: false, failure: "network" };
  }
}

/** A failed load has no total. An empty successful list is reported separately from a ready list. */
export function ordersSummary(result: OrdersLoad): OrdersSummary {
  if (!result.ok) return { state: "unavailable", failure: result.failure };
  if (result.orders.length === 0) return { state: "empty" };
  const total = result.orders.reduce((sum, order) => sum + order.total, 0);
  return { state: "ready", total, count: result.orders.length };
}

export function ordersFailureMessage(failure: OrdersLoadFailure): string {
  switch (failure) {
    case "unauthorized":
      return "Sign in as an administrator to view orders. Sales totals are unavailable.";
    case "forbidden":
      return "You do not have permission to view these orders. Sales totals are unavailable.";
    case "server":
      return "Orders could not be loaded because the server returned an error. Sales totals are unavailable.";
    case "network":
      return "Orders could not be loaded because the request failed. Sales totals are unavailable.";
    default:
      return "Orders could not be loaded because the response was not a list of orders. Sales totals are unavailable.";
  }
}
