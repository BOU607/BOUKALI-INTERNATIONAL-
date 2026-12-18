import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";
import { getOrders, addOrder } from "@/lib/orders-persist";
import type { Order } from "@/lib/types";
import {
  validateOrderPayload,
  sanitizeOrderItems,
  sanitizeString,
} from "@/lib/security";
import { getLocationFromRequest } from "@/lib/geo";
import { computeFees } from "@/lib/fees";
import { notifySellersOfOrder } from "@/lib/notify-seller";

/** GET orders: admin only — prevents data leak to unauthenticated users */
export async function GET(req: NextRequest) {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) {
    return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  }
  let token = null;
  try {
    token = await getToken({ req, secret });
  } catch {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!token) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!(await isCurrentAdministrator(token))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const orders = await getOrders();
  return NextResponse.json(orders);
}

/** POST order: validate and sanitize to prevent injection / abuse */
export async function POST(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const err = validateOrderPayload(body);
  if (err) {
    return NextResponse.json({ error: err.error }, { status: 400 });
  }
  const submitted = body as Record<string, unknown>;
  const financial = ["paymentIntentId", "chargeId", "transferId", "refund", "payout", "destination", "amountMinor", "mode", "opKey"];
  if (financial.some((field) => Object.prototype.hasOwnProperty.call(submitted, field))) {
    return NextResponse.json({ error: "Shop orders cannot authorize a ledger payment" }, { status: 400 });
  }

  const payload = body as {
    items: unknown[];
    total: number;
    customer: { name: unknown; email: unknown; address: unknown };
  };
  const items = sanitizeOrderItems(payload.items);
  if (!items) {
    return NextResponse.json({ error: "Invalid items" }, { status: 400 });
  }

  const subtotalFromItems = items.reduce(
    (sum, i) => sum + i.price * i.quantity,
    0
  );
  const fees = computeFees(subtotalFromItems);
  const total = Number(payload.total);
  if (!Number.isFinite(total) || total < 0) {
    return NextResponse.json({ error: "Invalid total" }, { status: 400 });
  }
  if (Math.abs(total - fees.total) > 0.02) {
    return NextResponse.json(
      { error: "Total does not match subtotal + buyer fee" },
      { status: 400 }
    );
  }

  const visitorLocation = getLocationFromRequest(req);
  const order: Order = {
    id: `ord-${Date.now()}`,
    items,
    total: fees.total,
    customer: {
      name: sanitizeString(payload.customer.name, 200),
      email: String(payload.customer.email).trim().toLowerCase(),
      address: sanitizeString(payload.customer.address, 500),
    },
    status: "pending",
    createdAt: new Date().toISOString(),
    visitorLocation: Object.keys(visitorLocation).length > 0 ? visitorLocation : undefined,
    subtotal: fees.subtotal,
    buyerFee: fees.buyerFee,
    sellerFee: fees.sellerFee,
  };
  await addOrder(order);
  notifySellersOfOrder(order).catch((e) => console.error("Notify sellers:", e));
  return NextResponse.json(order);
}
