import Redis from "ioredis";
import { createPaymentLedger, type PaymentLedger } from "./payment-ledger";
import { createPaymentLedgerPg } from "./payment-ledger-pg";
import { phase7AdapterPool, phase7AppPool } from "./payment-pg";
import { assertPaymentSimulation } from "./payment-sim";

let ledger: PaymentLedger | null = null;

export function paymentLedger(): PaymentLedger {
  assertPaymentSimulation();
  if (!ledger) {
    if (process.env.MIAHA_LEDGER === "postgres") {
      ledger = createPaymentLedgerPg(phase7AppPool(), phase7AdapterPool());
      return ledger;
    }
    const url = process.env.REDIS_URL?.trim() || "";
    if (!url.startsWith("redis://127.0.0.1:6398/4") && !url.startsWith("redis://localhost:6398/4")) {
      throw new Error("Payment simulation redis must be the isolated database 4");
    }
    const redis = new Redis(url, { maxRetriesPerRequest: 1, connectTimeout: 2000, commandTimeout: 2000 });
    ledger = createPaymentLedger(redis as unknown as Parameters<typeof createPaymentLedger>[0], "p6:");
  }
  return ledger;
}
