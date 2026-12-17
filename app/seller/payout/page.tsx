"use client";

import { useState } from "react";
import Link from "next/link";

export default function SellerPayoutPage() {
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [stripeLoading, setStripeLoading] = useState(false);

  const connectStripe = async () => {
    setStripeLoading(true);
    setMessage(null);
    try {
      const res = await fetch("/api/seller/stripe/onboard", { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data?.url) {
        setMessage({ type: "error", text: data?.error ?? "Failed to start Stripe onboarding." });
      } else {
        window.location.href = data.url;
      }
    } catch {
      setMessage({ type: "error", text: "Failed to start Stripe onboarding." });
    } finally {
      setStripeLoading(false);
    }
  };

  return (
    <div className="container mx-auto px-4 py-8 max-w-2xl">
      <div className="mb-6">
        <Link href="/seller/dashboard" className="text-sm text-ink-500 hover:text-stone-300">
          ← Back to dashboard
        </Link>
      </div>
      <div className="card p-6">
        <h1 className="font-display text-xl font-semibold text-stone-100">
          Payout details
        </h1>
        <p className="text-sm text-ink-500 mt-1 mb-6">
          Payouts are handled by Stripe. Bank account numbers are entered on Stripe, not on this website.
        </p>
        <div className="mb-6 p-4 rounded-lg border border-ink-800 bg-ink-900/40">
          <p className="text-sm text-stone-300 mb-2">
            Stripe Connect for automatic payouts
          </p>
          <p className="text-xs text-ink-500 mb-3">
            Finish Stripe&apos;s hosted verification. This site does not collect your IBAN or SWIFT code.
          </p>
          <button
            type="button"
            onClick={connectStripe}
            disabled={stripeLoading}
            className="btn-secondary text-sm py-2"
          >
            {stripeLoading ? "Opening Stripe..." : "Connect Stripe account"}
          </button>
          {message && (
            <p className={message.type === "success" ? "text-green-400 text-sm mt-3" : "text-red-400 text-sm mt-3"}>
              {message.text}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
