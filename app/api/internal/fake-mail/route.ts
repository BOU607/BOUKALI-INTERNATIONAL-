import { NextRequest, NextResponse } from "next/server";
import { paymentFailure } from "@/lib/payment-admin";
import { paymentLedger } from "@/lib/payment-runtime";
import { paymentSimulationEnabled } from "@/lib/payment-sim";

/** Test mailbox. Production and live Stripe cannot open it. */
export async function GET(req: NextRequest) {
  if (!paymentSimulationEnabled()) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const email = req.nextUrl.searchParams.get("email")?.trim() ?? "";
  try {
    return NextResponse.json({ messages: await paymentLedger().mailbox(email) });
  } catch (error) {
    return paymentFailure(error);
  }
}
