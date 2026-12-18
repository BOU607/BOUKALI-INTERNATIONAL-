import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { paymentFailure } from "@/lib/payment-admin";
import { PaymentError } from "@/lib/payment-ledger";
import { paymentLedger } from "@/lib/payment-runtime";
import { paymentSimulationEnabled } from "@/lib/payment-sim";

function retryableFailure(error: unknown): boolean {
  if (!(error instanceof PaymentError)) return true;
  return error.code === "timeout" || error.code === "crash" || error.code === "ambiguous" || error.code === "busy" || error.code === "mismatch";
}

/**
 * Simulated webhooks are checked with the isolated secret.
 * A live webhook does not mark an order paid, refunded, or transferred.
 */
export async function POST(req: NextRequest) {
  if (!paymentSimulationEnabled()) {
    return NextResponse.json({ received: true, applied: false }, { status: 200 });
  }
  const secret = process.env.MIAHA_PAYMENT_SIM_SECRET || "";
  if (!secret) return NextResponse.json({ error: "Webhook not configured" }, { status: 503 });
  const provided = req.headers.get("x-sim-signature") ?? "";
  const body = await req.text();
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  const left = Buffer.from(provided);
  const right = Buffer.from(expected);
  if (left.length === 0 || left.length !== right.length || !timingSafeEqual(left, right)) {
    return NextResponse.json({ error: "Invalid signature" }, { status: 400 });
  }
  const event = JSON.parse(body) as {
    id?: string;
    type?: string;
    orderId?: string;
    result?: "won" | "lost";
    mode?: "success" | "timeout" | "decline" | "crash" | "lookup_timeout" | "lookup_miss";
  };
  if (!event.id || !event.type || !event.orderId) {
    return NextResponse.json({ error: "Invalid event" }, { status: 400 });
  }
  const ledger = paymentLedger();
  const token = randomUUID();
  const claim = await ledger.claimEvent(event.id, token).catch((error) => error);
  if (claim instanceof Error) return paymentFailure(claim);
  if (claim === "duplicate") return NextResponse.json({ received: true, duplicate: true, state: "completed" });
  if (claim === "busy") return NextResponse.json({ error: "Event is already being processed", code: "busy", state: "processing" }, { status: 409 });
  try {
    const lease = { eventId: event.id, token };
    if (event.type === "payment_intent.succeeded") {
      const order = await ledger.capture(event.orderId, { mode: event.mode, lease });
      await ledger.finishEvent(event.id, token, "completed");
      return NextResponse.json({ received: true, payment: order.payment, state: "completed" });
    }
    if (event.type === "payment_intent.payment_failed") {
      const order = await ledger.get(event.orderId);
      await ledger.finishEvent(event.id, token, "completed");
      return NextResponse.json({ received: true, payment: order?.payment ?? "pending", ignored: order?.payment === "captured", state: "completed" });
    }
    if (event.type === "charge.dispute.created") {
      const order = await ledger.openDispute(event.orderId, { lease });
      await ledger.finishEvent(event.id, token, "completed");
      return NextResponse.json({ received: true, dispute: order.dispute, payment: order.payment, state: "completed" });
    }
    if (event.type === "charge.dispute.closed") {
      const before = await ledger.get(event.orderId);
      const order = await ledger.closeDispute(event.orderId, event.result === "lost" ? "lost" : "won", { lease });
      await ledger.finishEvent(event.id, token, "completed");
      return NextResponse.json({
        received: true,
        dispute: order.dispute,
        payment: order.payment,
        unchangedPayment: before?.payment === order.payment,
        state: "completed",
      });
    }
    await ledger.finishEvent(event.id, token, "completed");
    return NextResponse.json({ received: true, ignored: true, state: "completed" });
  } catch (error) {
    const state = retryableFailure(error) ? "retryable" : "completed";
    await ledger.finishEvent(event.id, token, state).catch(() => undefined);
    const response = paymentFailure(error);
    const body = await response.json().catch(() => ({ error: "Payment simulation is unavailable" }));
    return NextResponse.json({ ...body, state }, { status: response.status });
  }
}
