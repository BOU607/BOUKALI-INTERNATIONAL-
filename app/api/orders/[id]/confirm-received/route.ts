import { NextRequest, NextResponse } from "next/server";
import { getToken } from "next-auth/jwt";
import { paymentFailure } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";

/** Records receipt for one seller. It does not create a transfer. */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const secret = process.env.NEXTAUTH_SECRET;
  if (secret) {
    const token = await getToken({ req, secret }).catch(() => null);
    if (token?.role === "seller") return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  const { id } = await params;
  const body = await req.json().catch(() => null);
  if (!body?.code || !body?.sellerId) {
    return NextResponse.json({ error: "A receipt code and seller are required" }, { status: 401 });
  }
  try {
    const order = await paymentLedger().confirmReceipt(id, String(body.sellerId), String(body.code));
    return NextResponse.json({
      orderId: order.id,
      sellers: order.sellers.map((seller) => ({ sellerId: seller.sellerId, fulfillment: seller.fulfillment, transferStatus: seller.transferStatus })),
    });
  } catch (error) {
    return paymentFailure(error);
  }
}
