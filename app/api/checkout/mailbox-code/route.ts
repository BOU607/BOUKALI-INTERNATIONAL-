import { NextRequest, NextResponse } from "next/server";
import { paymentFailure } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";

export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  try {
    await paymentLedger().requestMailboxCode(String(body?.email ?? ""));
    return NextResponse.json({ sent: true });
  } catch (error) {
    return paymentFailure(error);
  }
}
