import { NextRequest, NextResponse } from "next/server";
import { patchOrder } from "@/lib/orders-persist";
import { getStripe, stripeUnavailableMessage } from "@/lib/stripe-server";

export async function GET(req: NextRequest) {
  let stripe: ReturnType<typeof getStripe>;
  try {
    stripe = getStripe();
  } catch (error) {
    return NextResponse.json({ error: stripeUnavailableMessage(error) }, { status: 503 });
  }

  const sessionId = req.nextUrl.searchParams.get("session_id");
  if (!sessionId) {
    return NextResponse.json({ error: "Missing session_id" }, { status: 400 });
  }

  const session = await stripe.checkout.sessions.retrieve(sessionId);
  if (session.payment_status !== "paid") {
    return NextResponse.json({ error: "Payment not completed" }, { status: 400 });
  }

  const orderId = session.metadata?.orderId;
  if (!orderId) {
    return NextResponse.json({ error: "Order not found" }, { status: 400 });
  }

  const paymentIntentId =
    typeof session.payment_intent === "string" ? session.payment_intent : undefined;
  await patchOrder(orderId, { status: "paid", paymentIntentId });
  return NextResponse.json({ orderId, paymentIntentId });
}
