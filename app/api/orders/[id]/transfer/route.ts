import { NextRequest, NextResponse } from "next/server";
import { paymentFailure, requireRecentTransferGrant } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const grant = await requireRecentTransferGrant(req, { ...body, orderId: id }).catch((error) => paymentFailure(error));
  if (grant instanceof NextResponse) return grant;
  try {
    const order = await paymentLedger().transfer({ ...grant, mode: body?.mode });
    await paymentLedger().audit({ ...grant, action: "transfer", result: "committed" });
    return NextResponse.json({
      orderId: order.id,
      sellers: order.sellers.map((seller) => ({
        sellerId: seller.sellerId,
        transferStatus: seller.transferStatus,
        transferredMinor: seller.transferredMinor,
        transferId: seller.transferId ?? null,
      })),
    });
  } catch (error) {
    return paymentFailure(error);
  }
}
