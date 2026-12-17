import { NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";
import { addOrder } from "@/lib/orders-persist";
import type { Order, OrderItem } from "@/lib/types";
import {
  validateOrderPayload,
  sanitizeOrderItems,
  sanitizeString,
} from "@/lib/security";
import { getLocationFromRequest } from "@/lib/geo";
import { BUYER_FEE_PERCENT, computeFees } from "@/lib/fees";
import { notifySellersOfOrder } from "@/lib/notify-seller";
import { getSellerById } from "@/lib/sellers-persist";
import { getStripe, sellerTransferBlockReason, stripeUnavailableMessage } from "@/lib/stripe-server";

function getBaseUrl(req: NextRequest): string {
  const host = req.headers.get("host") || "";
  const protocol = req.headers.get("x-forwarded-proto") || "https";
  if (host && !host.includes("localhost")) {
    return `${protocol}://${host}`;
  }
  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (appUrl && (appUrl.startsWith("https://") || appUrl.startsWith("http://"))) {
    return appUrl.replace(/\/$/, "");
  }
  return "http://localhost:3000";
}

export async function POST(req: NextRequest) {
  let stripe: Stripe;
  try {
    stripe = getStripe();
  } catch (error) {
    return NextResponse.json({ error: stripeUnavailableMessage(error) }, { status: 503 });
  }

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

  const sellerIds = Array.from(
    new Set(items.map((item) => item.sellerId).filter((id): id is string => Boolean(id)))
  );
  if (sellerIds.length === 0) {
    return NextResponse.json(
      { error: "Each product must belong to a seller before checkout." },
      { status: 400 }
    );
  }
  for (const sellerId of sellerIds) {
    const seller = await getSellerById(sellerId);
    if (!seller?.connectedAccountId) {
      return NextResponse.json(
        { error: "A seller on this order must connect Stripe and finish identity verification." },
        { status: 409 }
      );
    }
    const block = await sellerTransferBlockReason(stripe, seller.connectedAccountId);
    if (block) {
      return NextResponse.json({ error: block }, { status: 409 });
    }
  }

  const orderId = `ord-${Date.now()}`;
  const transferGroup = `order_${orderId}`;
  const customer = {
    name: sanitizeString(payload.customer.name, 200),
    email: String(payload.customer.email).trim().toLowerCase(),
    address: sanitizeString(payload.customer.address, 500),
  };

  const visitorLocation = getLocationFromRequest(req);
  const order: Order = {
    id: orderId,
    items: items as OrderItem[],
    total: fees.total,
    customer,
    status: "pending",
    createdAt: new Date().toISOString(),
    visitorLocation: Object.keys(visitorLocation).length > 0 ? visitorLocation : undefined,
    subtotal: fees.subtotal,
    buyerFee: fees.buyerFee,
    sellerFee: fees.sellerFee,
    transferGroup,
  };
  await addOrder(order);
  notifySellersOfOrder(order).catch((e) => console.error("Notify sellers:", e));

  const baseUrl = getBaseUrl(req);
  const lineItems: Stripe.Checkout.SessionCreateParams.LineItem[] = items.map(
    (i) => ({
      price_data: {
        currency: "aud",
        product_data: {
          name: i.name,
          images: i.image ? [i.image] : undefined,
        },
        unit_amount: Math.round(i.price * 100),
      },
      quantity: i.quantity,
    })
  );
  if (fees.buyerFee > 0) {
    lineItems.push({
      price_data: {
        currency: "aud",
        product_data: { name: `Service fee (${BUYER_FEE_PERCENT}%)` },
        unit_amount: Math.round(fees.buyerFee * 100),
      },
      quantity: 1,
    });
  }
  const session = await stripe.checkout.sessions.create({
    line_items: lineItems,
    mode: "payment",
    success_url: `${baseUrl}/checkout/success?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${baseUrl}/checkout`,
    metadata: { orderId },
    customer_email: customer.email,
    payment_intent_data: {
      transfer_group: transferGroup,
      metadata: { orderId },
    },
  });

  return NextResponse.json({ url: session.url, orderId });
}
