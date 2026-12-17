import Stripe from "stripe";

/**
 * Server-only Stripe client.
 * Card numbers, CVV, and bank passwords are never accepted by this app.
 * Live keys stay off until ALLOW_LIVE_PAYMENTS=true.
 */
export function getStripe(): Stripe {
  const key = process.env.STRIPE_SECRET_KEY?.trim() ?? "";
  if (!key) {
    throw new Error("Stripe is not configured. Set STRIPE_SECRET_KEY to an sk_test_ key.");
  }
  if (key.startsWith("sk_live_") && process.env.ALLOW_LIVE_PAYMENTS !== "true") {
    throw new Error(
      "Live payments are disabled. Use a Stripe test key (sk_test_) until the payment system is approved."
    );
  }
  if (!key.startsWith("sk_test_") && !key.startsWith("sk_live_")) {
    throw new Error("STRIPE_SECRET_KEY must be a Stripe secret key.");
  }
  return new Stripe(key);
}

export function stripeUnavailableMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Stripe is not available.";
}

/** Seller can receive a Connect transfer only after Stripe identity checks are complete. */
export async function sellerTransferBlockReason(
  stripe: Stripe,
  accountId: string
): Promise<string | null> {
  const account = await stripe.accounts.retrieve(accountId);
  if (!account.details_submitted) {
    return "Seller must finish Stripe Connect onboarding and identity verification.";
  }
  if (account.requirements?.disabled_reason) {
    return "Seller Stripe account is restricted and cannot be paid yet.";
  }
  const transfers = account.capabilities?.transfers;
  if (transfers !== "active") {
    return "Seller Stripe account is not enabled to receive transfers yet.";
  }
  return null;
}
