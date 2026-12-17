"use client";

import { useEffect, useState } from "react";
import { useSession } from "next-auth/react";
import { SignOutButton } from "@/components/ConfidentialSession";
import Link from "next/link";
import type { Product } from "@/lib/types";
import { formatAUD } from "@/lib/currency";

export default function SellerDashboardPage() {
  const { data: session } = useSession();
  const [products, setProducts] = useState<Product[]>([]);
  const [loading, setLoading] = useState(true);
  const [stripeStatus, setStripeStatus] = useState<{
    status: "not_connected" | "needs_onboarding" | "restricted" | "ready";
    onboardingUrl: string | null;
  } | null>(null);
  const [stripeStatusLoading, setStripeStatusLoading] = useState(false);
  const [payoutMessage, setPayoutMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [stripeLoading, setStripeLoading] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    fetch("/api/seller/products", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        if (!response.ok) return [] as Product[];
        const data = await response.json().catch(() => null);
        return Array.isArray(data) ? (data as Product[]) : [];
      })
      .then((products) => {
        if (active) setProducts(products);
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (active) setProducts([]);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setStripeStatusLoading(true);
    fetch("/api/seller/stripe/status", { signal: controller.signal, cache: "no-store" })
      .then(async (response) => {
        const data = await response.json().catch(() => null);
        if (!active || !response.ok || !data) return;
        setStripeStatus({
          status: data.status,
          onboardingUrl: data.onboardingUrl ?? null,
        });
      })
      .catch((error: unknown) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        if (active) setStripeStatus(null);
      })
      .finally(() => {
        if (active) setStripeStatusLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  const connectStripe = async () => {
    setStripeLoading(true);
    setPayoutMessage(null);
    try {
      const res = await fetch("/api/seller/stripe/onboard", { method: "POST" });
      const data = await res.json();
      if (!res.ok || !data?.url) {
        setPayoutMessage({ type: "error", text: data?.error ?? "Failed to start Stripe onboarding." });
      } else {
        window.location.href = data.url;
      }
    } catch {
      setPayoutMessage({ type: "error", text: "Failed to start Stripe onboarding." });
    } finally {
      setStripeLoading(false);
    }
  };

  return (
    <div className="container mx-auto px-4 py-8">
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4 mb-8">
        <div>
          <h1 className="font-display text-2xl font-semibold text-stone-100">
            Seller dashboard
          </h1>
          <p className="text-ink-500 text-sm mt-1">
            Welcome, {session?.user?.name ?? "Seller"}
          </p>
        </div>
        <div className="flex gap-2">
          <Link href="/seller/products/new" className="btn-primary text-sm py-2">
            Add product
          </Link>
          <Link href="/seller/orders" className="btn-secondary text-sm py-2">
            My orders
          </Link>
          <Link href="/seller/payout" className="btn-secondary text-sm py-2">
            Payout details
          </Link>
          <SignOutButton />
        </div>
      </div>

      <div className="card p-6">
        <h2 className="font-medium text-stone-200 mb-4">Your products</h2>
        {loading ? (
          <p className="text-ink-500">Loading…</p>
        ) : products.length === 0 ? (
          <p className="text-ink-500">
            No products yet.{" "}
            <Link href="/seller/products/new" className="text-brand-400 hover:underline">
              Add your first product
            </Link>
          </p>
        ) : (
          <ul className="space-y-4">
            {products.map((p) => (
              <li
                key={p.id}
                className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 p-4 rounded-xl bg-ink-900/50 border border-ink-800"
              >
                <div className="flex gap-4">
                  <div className="w-16 h-16 rounded-lg overflow-hidden bg-ink-800 flex-shrink-0">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={p.image} alt={p.name} className="w-full h-full object-cover" />
                  </div>
                  <div>
                    <p className="font-medium text-stone-200">{p.name}</p>
                    <p className="text-brand-400 font-semibold">{formatAUD(p.price)}</p>
                    <p className="text-xs text-ink-500">Stock: {p.stock}</p>
                  </div>
                </div>
                <Link
                  href={`/seller/products/${p.id}`}
                  className="btn-secondary text-sm py-2 w-fit"
                >
                  Edit
                </Link>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div id="payout-details" className="card p-6 mt-6 scroll-mt-4">
        <h2 className="font-medium text-stone-200 mb-1">Payout details</h2>
        <p className="text-sm text-ink-500 mb-4">
          Payouts are sent through Stripe. This page does not collect a bank account number.
        </p>
        <div className="mb-4 p-4 rounded-lg border border-ink-800 bg-ink-900/60 max-w-md">
          <p className="text-sm text-stone-200 mb-1">Stripe payout status</p>
          {stripeStatusLoading ? (
            <p className="text-xs text-ink-500">Checking status…</p>
          ) : !stripeStatus ? (
            <p className="text-xs text-ink-500">
              Unable to load Stripe status right now. You can still try connecting Stripe below.
            </p>
          ) : (
            <>
              <p className="text-xs text-ink-500 mb-2">
                {stripeStatus.status === "ready" && "Your Stripe account is ready to receive payouts."}
                {stripeStatus.status === "not_connected" &&
                  "You have not connected a Stripe account yet. Connect below to enable automatic payouts."}
                {stripeStatus.status === "needs_onboarding" &&
                  "Stripe needs a bit more information from you before payouts can be sent."}
                {stripeStatus.status === "restricted" &&
                  "Your Stripe account is currently restricted. Please continue onboarding in Stripe."}
              </p>
              {stripeStatus.onboardingUrl && (
                <a
                  href={stripeStatus.onboardingUrl}
                  className="inline-flex items-center text-xs px-3 py-1.5 rounded-md border border-brand-400 text-brand-300 hover:bg-brand-500/10"
                >
                  Continue Stripe onboarding
                </a>
              )}
            </>
          )}
        </div>
        <div className="mb-6 p-4 rounded-lg border border-ink-800 bg-ink-900/40 max-w-md">
          <p className="text-sm text-stone-300 mb-2">Stripe Connect for automatic payouts</p>
          <p className="text-xs text-ink-500 mb-3">
            Payouts are sent by Stripe after you finish hosted verification. Do not enter a bank account number here.
          </p>
          <button
            type="button"
            onClick={connectStripe}
            disabled={stripeLoading}
            className="btn-secondary text-sm py-2"
          >
            {stripeLoading ? "Opening Stripe..." : "Connect Stripe account"}
          </button>
          {payoutMessage && (
            <p className={payoutMessage.type === "success" ? "text-green-400 text-sm mt-3" : "text-red-400 text-sm mt-3"}>
              {payoutMessage.text}
            </p>
          )}
        </div>
      </div>

      <Link href="/" className="inline-block mt-6 text-sm text-ink-500 hover:text-stone-300">
        ← Back to store
      </Link>
    </div>
  );
}
