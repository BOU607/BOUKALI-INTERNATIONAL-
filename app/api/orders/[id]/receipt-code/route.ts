import { NextRequest, NextResponse } from "next/server";
import { paymentFailure } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await req.json().catch(() => null);
  try {
    await paymentLedger().requestReceiptCode(id, String(body?.email ?? ""), String(body?.sellerId ?? ""));
    return NextResponse.json({ sent: true });
  } catch (error) {
    return paymentFailure(error);
  }
}
