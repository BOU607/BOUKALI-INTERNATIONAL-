import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { isCurrentAdministrator } from "@/lib/admin-request-auth";
import { getOrderById, patchOrder } from "@/lib/orders-persist";
import { getStripe, stripeUnavailableMessage } from "@/lib/stripe-server";

/** Admin refund. Uses the stored PaymentIntent id only. Card details are never read. */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const secret = process.env.NEXTAUTH_SECRET;
  if (!secret) return NextResponse.json({ error: "Server not configured" }, { status: 503 });
  const token = await getToken({ req, secret }).catch(() => null);
  if (!(await isCurrentAdministrator(token))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { id } = await params;
  const order = await getOrderById(String(id ?? "").trim());
  if (!order) return NextResponse.json({ error: "Order not found" }, { status: 404 });
  if (order.status === "refunded") {
    return NextResponse.json({ error: "Order is already refunded" }, { status: 400 });
  }
  if (!order.paymentIntentId) {
    return NextResponse.json({ error: "This order has no card payment to refund" }, { status: 400 });
  }

  let stripe: ReturnType<typeof getStripe>;
  try {
    stripe = getStripe();
  } catch (error) {
    return NextResponse.json({ error: stripeUnavailableMessage(error) }, { status: 503 });
  }

  for (const transfer of order.payoutTransfers ?? []) {
    if (!transfer.transferId.startsWith("tr_")) continue;
    try {
      await stripe.transfers.createReversal(transfer.transferId, {
        metadata: { orderId: order.id },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Could not reverse seller transfer";
      return NextResponse.json({ error: message }, { status: 502 });
    }
  }

  try {
    const refund = await stripe.refunds.create({
      payment_intent: order.paymentIntentId,
      metadata: { orderId: order.id },
    });
    await patchOrder(order.id, { status: "refunded" });
    return NextResponse.json({ refundId: refund.id, status: "refunded" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Refund failed";
    return NextResponse.json({ error: message }, { status: 502 });
  }
}
