import { NextRequest, NextResponse } from "next/server";
import { PaymentError } from "@/lib/payment-ledger";
import { paymentFailure } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";
import { paymentSimulationEnabled } from "@/lib/payment-sim";

/** Isolated checkout. Live Stripe checkout is outside this approval. */
export async function POST(req: NextRequest) {
  if (!paymentSimulationEnabled()) {
    return NextResponse.json({ error: "Card checkout is not configured" }, { status: 503 });
  }
  const body = await req.json().catch(() => null);
  const email = typeof body?.customer?.email === "string" ? body.customer.email : body?.email;
  const items = Array.isArray(body?.items) ? body.items : [];
  try {
    const order = await paymentLedger().checkout({
      email: String(email ?? ""),
      items,
      customer: body?.customer,
      mode: body?.mode,
      holdMs: body?.holdMs,
      now: body?.now,
      shippingMinor: body?.shippingMinor,
    });
    return NextResponse.json({
      orderId: order.id,
      totalMinor: order.totalMinor,
      currency: order.currency,
      paymentIntentId: order.paymentIntentId,
    });
  } catch (error) {
    if (error instanceof PaymentError) return paymentFailure(error);
    return paymentFailure(error);
  }
}
