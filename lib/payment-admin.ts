import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { isCurrentAdministrator } from "./admin-request-auth";
import { consumeAdminSecondFactor } from "./admin-totp";
import { PaymentError } from "./payment-ledger";
import { paymentLedger } from "./payment-runtime";

export function paymentFailure(error: unknown): NextResponse {
  if (error instanceof PaymentError) {
    return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
  }
  const message = error instanceof Error ? error.message : "Payment simulation is unavailable";
  const status = message.includes("disabled") || message.includes("database 4") ? 404 : 503;
  return NextResponse.json({ error: message }, { status });
}

/** A fresh authenticator code, bound to one order, amount, currency, and destination. */
export async function requireRecentTransferGrant(req: NextRequest, body: {
  code?: unknown;
  orderId?: unknown;
  amountMinor?: unknown;
  currency?: unknown;
  destination?: unknown;
}): Promise<NextResponse | { orderId: string; amountMinor: number; currency: string; destination: string }> {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  const token = await getToken({ req, secret }).catch(() => null);
  if (!(await isCurrentAdministrator(token))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
  const currency = typeof body.currency === "string" ? body.currency.trim().toLowerCase() : "";
  const destination = typeof body.destination === "string" ? body.destination.trim() : "";
  const amountMinor = body.amountMinor;
  if (!orderId || !currency || !destination || !Number.isInteger(amountMinor)) {
    return NextResponse.json({ error: "Financial action must name the order, amount, currency, and destination" }, { status: 400 });
  }
  const order = await paymentLedger().get(orderId);
  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  if (order.currency !== currency || !order.sellers.some((seller) => seller.connectedAccountId === destination)) {
    return NextResponse.json({ error: "Destination or currency does not match this order" }, { status: 409 });
  }
  const factor = await consumeAdminSecondFactor(body.code);
  if (!factor.ok || factor.amr !== "pwd+otp") {
    return NextResponse.json({ error: "A current authenticator code is required" }, { status: 401 });
  }
  return { orderId, amountMinor: amountMinor as number, currency, destination };
}
