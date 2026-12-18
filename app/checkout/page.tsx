"use client";

import { useState, useMemo } from "react";
import Link from "next/link";
import { useCart } from "@/components/CartProvider";
import { useI18n } from "@/components/LanguageProvider";
import type { OrderItem } from "@/lib/types";
import { formatAUD } from "@/lib/currency";
import { computeFees } from "@/lib/fees";

export default function CheckoutPage() {
  const { items, totalPrice, clearCart } = useCart();
  const { t } = useI18n();
  const [submitting, setSubmitting] = useState(false);
  const [confirmation, setConfirmation] = useState<{ orderId: string; totalMinor: number; currency: string } | null>(null);
  const [form, setForm] = useState({
    name: "",
    email: "",
    address: "",
  });
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  const { subtotal, buyerFee, total } = useMemo(
    () => computeFees(totalPrice),
    [totalPrice]
  );

  if (confirmation) {
    const totalLabel = Number.isFinite(confirmation.totalMinor) ? formatAUD(confirmation.totalMinor / 100) : null;
    return (
      <div className="container mx-auto px-4 py-8">
        <div className="max-w-xl card p-6 space-y-4">
          <h1 className="font-display text-2xl font-semibold text-stone-100">Order confirmed</h1>
          <p className="text-sm text-ink-400">
            Your order is recorded. Payment stays pending until the payment provider reports the result.
          </p>
          <p className="text-sm text-stone-200">
            Order ID <span className="font-mono text-brand-400">{confirmation.orderId}</span>
            {totalLabel ? ` · ${totalLabel} ${confirmation.currency.toUpperCase()}` : ""}
          </p>
          <p className="text-sm text-ink-400">
            Track this order with the order ID and the same email address. The tracking page shows payment status only.
          </p>
          <Link href="/track-order" className="btn-primary inline-block px-4 py-2">
            Track this order
          </Link>
        </div>
      </div>
    );
  }

  if (items.length === 0) {
    return (
      <div className="container mx-auto px-4 py-16 text-center">
        <h1 className="font-display text-2xl font-semibold text-stone-100">{t("checkout.title")}</h1>
        <p className="text-ink-500 mt-2">{t("cart.empty")}</p>
        <Link href="/products" className="btn-primary mt-6 inline-block">
          {t("home.browseProducts")}
        </Link>
      </div>
    );
  }

  const orderItems: OrderItem[] = items.map((i) => ({
    productId: i.productId,
    sellerId: i.sellerId,
    name: i.name ?? "Product",
    price: i.price ?? 0,
    quantity: i.quantity,
    image: i.image ?? "",
    ...(i.fulfillment ? { fulfillment: i.fulfillment } : {}),
  }));

  const handlePayWithCard = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!acceptedTerms) {
      alert("Please read and accept the Terms & Conditions before placing your order.");
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch("/api/checkout-session", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          items: orderItems,
          total,
          customer: form,
        }),
      });
      const data = await res.json();
      if (res.status === 503) {
        alert(t("checkout.cardNotConfigured"));
        setSubmitting(false);
        return;
      }
      if (!res.ok) throw new Error(data.error || "Order failed");
      if (data.url) {
        window.location.href = data.url;
        return;
      }
      if (typeof data.orderId !== "string" || !data.orderId) throw new Error("Checkout did not return an order");
      clearCart();
      setConfirmation({
        orderId: data.orderId,
        totalMinor: Number(data.totalMinor),
        currency: typeof data.currency === "string" ? data.currency : "aud",
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "Something went wrong. Please try again.";
      alert(msg);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="container mx-auto px-4 py-8">
      <h1 className="font-display text-2xl font-semibold text-stone-100 mb-8">
        {t("checkout.title")}
      </h1>
      <div className="max-w-2xl grid md:grid-cols-2 gap-10">
        <form
          onSubmit={handlePayWithCard}
          className="space-y-4"
        >
          <label className="block">
            <span className="text-sm text-ink-500">{t("checkout.name")}</span>
            <input
              type="text"
              required
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              className="input mt-1"
              placeholder="John Doe"
            />
          </label>
          <label className="block">
            <span className="text-sm text-ink-500">{t("checkout.email")}</span>
            <input
              type="email"
              required
              value={form.email}
              onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
              className="input mt-1"
              placeholder="john@example.com"
            />
          </label>
          <label className="block">
            <span className="text-sm text-ink-500">{t("checkout.address")}</span>
            <textarea
              required
              value={form.address}
              onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
              className="input mt-1 min-h-[100px]"
              placeholder="Street, city, postal code"
              rows={3}
            />
          </label>
          <label className="flex items-start gap-2 text-xs text-ink-500">
            <input
              type="checkbox"
              checked={acceptedTerms}
              onChange={(e) => setAcceptedTerms(e.target.checked)}
              className="mt-0.5 h-4 w-4 rounded border-ink-600 bg-ink-900"
            />
            <span>
              I have read and agree to the{" "}
              <Link href="/terms" className="underline text-ink-300 hover:text-brand-400">
                Terms &amp; Conditions
              </Link>
              , including the 14-day confirmation rule for releasing payouts to sellers.
            </span>
          </label>
          <button
            type="submit"
            disabled={submitting || !acceptedTerms}
            className="btn-primary w-full py-3"
          >
            {submitting ? t("checkout.redirecting") : t("checkout.payWithCard")}
          </button>
          <p className="text-xs text-ink-500">
            Card payments are handled by Stripe. This page does not show a bank account.
          </p>
        </form>
        <div className="card p-6">
          <h2 className="font-medium text-stone-200 mb-4">{t("checkout.orderSummary")}</h2>
          <ul className="space-y-2">
            {items.map((i) => (
              <li key={i.productId} className="flex justify-between text-sm">
                <span className="text-ink-500">
                  {i.name} × {i.quantity}
                </span>
                <span className="text-stone-200">
                  {formatAUD((i.price ?? 0) * i.quantity)}
                </span>
              </li>
            ))}
          </ul>
          <div className="mt-4 pt-4 border-t border-ink-700 space-y-2 text-sm">
            <div className="flex justify-between text-ink-500">
              <span>{t("checkout.subtotal")}</span>
              <span>{formatAUD(subtotal)}</span>
            </div>
            <div className="flex justify-between text-ink-500">
              <span>{t("checkout.serviceFee")}</span>
              <span>{formatAUD(buyerFee)}</span>
            </div>
            <div className="flex justify-between font-semibold text-stone-200 pt-2">
              <span>{t("checkout.total")}</span>
              <span className="text-brand-400">{formatAUD(total)}</span>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
