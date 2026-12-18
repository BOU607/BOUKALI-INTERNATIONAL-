type Env = Record<string, string | undefined>;

/**
 * Simulated payments exist only on the isolated development server.
 * Production, Vercel, a live key, and the live-payment flag cannot enable them.
 */
export function paymentSimulationEnabled(env: Env = process.env): boolean {
  if (env.NODE_ENV === "production") return false;
  if (env.VERCEL === "1" || env.VERCEL_ENV === "production") return false;
  if (env.ALLOW_LIVE_PAYMENTS === "true") return false;
  const key = env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (key.startsWith("sk_live_") || key.startsWith("rk_live_")) return false;
  return env.MIAHA_PAYMENT_SIM === "1";
}

export function assertPaymentSimulation(env: Env = process.env): void {
  if (!paymentSimulationEnabled(env)) {
    throw new Error("Payment simulation is disabled");
  }
}
