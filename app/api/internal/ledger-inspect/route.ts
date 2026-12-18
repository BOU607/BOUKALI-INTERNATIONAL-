import { NextRequest, NextResponse } from "next/server";
import { inspectPhase7Ledger } from "@/lib/payment-pg";
import { paymentSimulationEnabled } from "@/lib/payment-sim";

/** Read-only ledger view for the isolated verifier. It never returns a code or changes a row. */
export async function GET(req: NextRequest) {
  if (!paymentSimulationEnabled() || process.env.MIAHA_LEDGER !== "postgres") {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const token = process.env.MIAHA_LEDGER_INSPECT_TOKEN || "";
  const provided = req.headers.get("x-ledger-inspect") || "";
  if (!token || provided !== token) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const orderId = req.nextUrl.searchParams.get("orderId")?.trim() || "";
  if (orderId.length > 80) return NextResponse.json({ error: "Invalid order" }, { status: 400 });
  try {
    return NextResponse.json(await inspectPhase7Ledger(orderId));
  } catch {
    return NextResponse.json({ error: "Payment database is unavailable" }, { status: 503 });
  }
}
