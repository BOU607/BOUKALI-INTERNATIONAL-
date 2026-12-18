import { NextRequest, NextResponse } from "next/server";
import { paymentFailure } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";

/** Email and order id return a status label only. */
export async function GET(req: NextRequest) {
  const orderId = req.nextUrl.searchParams.get("orderId")?.trim() ?? "";
  const email = req.nextUrl.searchParams.get("email")?.trim() ?? "";
  try {
    return NextResponse.json(await paymentLedger().publicTrack(orderId, email));
  } catch (error) {
    return paymentFailure(error);
  }
}

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  try {
    const order = await paymentLedger().confidentialTrack(String(body?.orderId ?? ""), String(body?.code ?? ""));
    return NextResponse.json({
      id: order.id,
      email: order.email,
      totalMinor: order.totalMinor,
      currency: order.currency,
      payment: order.payment,
      customer: order.customer ?? null,
      items: order.items,
      sellers: order.sellers.map((seller) => ({
        sellerId: seller.sellerId,
        fulfillment: seller.fulfillment,
        allocationMinor: seller.allocationMinor,
      })),
    });
  } catch (error) {
    return paymentFailure(error);
  }
}
