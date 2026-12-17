import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { getOrderById, getOrders, patchOrder } from "@/lib/orders-persist";
import { getStripe, stripeUnavailableMessage } from "@/lib/stripe-server";
import type { Order } from "@/lib/types";

async function orderIdForPayment(paymentIntentId?: string | null, metadataOrderId?: string | null) {
  if (metadataOrderId) return metadataOrderId;
  if (!paymentIntentId) return undefined;
  const orders = await getOrders();
  return orders.find((order) => order.paymentIntentId === paymentIntentId)?.id;
}

async function markOrder(orderId: string, updates: Partial<Order>) {
  const order = await getOrderById(orderId);
  if (!order) return;
  await patchOrder(orderId, updates);
}

/**
 * Verified Stripe webhooks are the record of payment, failure, refund, and dispute.
 * The raw body is used only to check the signature. Card data is never stored.
 */
export async function POST(req: NextRequest) {
  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    return NextResponse.json({ error: "Webhook not configured" }, { status: 503 });
  }

  let stripe: Stripe;
  try {
    stripe = getStripe();
  } catch (error) {
    return NextResponse.json({ error: stripeUnavailableMessage(error) }, { status: 503 });
  }

  const signature = req.headers.get("stripe-signature");
  if (!signature) {
    return NextResponse.json({ error: "Missing stripe signature" }, { status: 400 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(await req.text(), signature, webhookSecret);
  } catch (error) {
    return NextResponse.json(
      { error: `Invalid signature: ${error instanceof Error ? error.message : "rejected"}` },
      { status: 400 }
    );
  }

  switch (event.type) {
    case "checkout.session.completed": {
      const session = event.data.object as Stripe.Checkout.Session;
      if (session.payment_status !== "paid") break;
      const orderId = session.metadata?.orderId;
      if (!orderId) break;
      const paymentIntentId =
        typeof session.payment_intent === "string" ? session.payment_intent : undefined;
      const order = await getOrderById(orderId);
      if (!order || order.status === "refunded" || order.status === "disputed") break;
      if (order.status === "pending") {
        await markOrder(orderId, { status: "paid", paymentIntentId });
      } else if (paymentIntentId && !order.paymentIntentId) {
        await markOrder(orderId, { paymentIntentId });
      }
      break;
    }
    case "payment_intent.payment_failed": {
      const intent = event.data.object as Stripe.PaymentIntent;
      const orderId = await orderIdForPayment(intent.id, intent.metadata?.orderId);
      if (!orderId) break;
      const order = await getOrderById(orderId);
      if (!order || order.status !== "pending") break;
      await markOrder(orderId, {
        paymentIntentId: intent.id,
        paymentFailureReason: intent.last_payment_error?.message || "Card payment failed",
      });
      break;
    }
    case "charge.refunded": {
      const charge = event.data.object as Stripe.Charge;
      const paymentIntentId = typeof charge.payment_intent === "string" ? charge.payment_intent : undefined;
      const orderId = await orderIdForPayment(paymentIntentId, charge.metadata?.orderId);
      if (!orderId) break;
      await markOrder(orderId, { status: "refunded", paymentIntentId });
      break;
    }
    case "charge.dispute.created": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : undefined;
      const orderId = await orderIdForPayment(paymentIntentId, dispute.metadata?.orderId);
      if (!orderId) break;
      await markOrder(orderId, { status: "disputed", paymentIntentId });
      break;
    }
    case "charge.dispute.closed": {
      const dispute = event.data.object as Stripe.Dispute;
      const paymentIntentId = typeof dispute.payment_intent === "string" ? dispute.payment_intent : undefined;
      const orderId = await orderIdForPayment(paymentIntentId, dispute.metadata?.orderId);
      if (!orderId) break;
      const lost = dispute.status === "lost";
      await markOrder(orderId, {
        status: lost ? "refunded" : "paid",
        paymentIntentId,
      });
      break;
    }
    default:
      break;
  }

  return NextResponse.json({ received: true });
}
