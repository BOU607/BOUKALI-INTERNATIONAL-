import { NextRequest, NextResponse } from "next/server";
import { paymentFailure, requireRecentTransferGrant } from "@/lib/payment-admin";
import { PaymentError } from "@/lib/payment-ledger";
import { paymentLedger } from "@/lib/payment-runtime";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => ({}));
  const grant = await requireRecentTransferGrant(req, { ...body, orderId: id }).catch((error) => paymentFailure(error));
  if (grant instanceof NextResponse) return grant;
  try {
    const order = await paymentLedger().refund({ ...grant, mode: body?.mode });
    await paymentLedger().audit({ ...grant, action: "refund", result: order.payment });
    return NextResponse.json({
      orderId: order.id,
      payment: order.payment,
      refundedMinor: order.refundedMinor,
      obligationMinor: order.obligationMinor,
      exceptions: order.exceptions,
      sellers: order.sellers.map((seller) => ({ sellerId: seller.sellerId, transferStatus: seller.transferStatus, reversedMinor: seller.reversedMinor })),
    });
  } catch (error) {
    if (error instanceof PaymentError) {
      await paymentLedger().audit({ ...grant, action: "refund", result: error.code }).catch(() => undefined);
    }
    return paymentFailure(error);
  }
}
