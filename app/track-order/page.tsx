"use client";

import { useState } from "react";
import Link from "next/link";
import { useI18n } from "@/components/LanguageProvider";

type TrackedOrder = {
  id: string;
  status: string;
};

const STATUS_LABELS: Record<string, string> = {
  pending: "Pending",
  unpaid: "Pending",
  captured: "Payment received",
  captured_unfulfillable: "Payment received",
  partially_refunded: "Partly refunded",
  refunded: "Refunded",
  failed: "Not completed",
};

export default function TrackOrderPage() {
  const { t } = useI18n();
  const [orderId, setOrderId] = useState("");
  const [email, setEmail] = useState("");
  const [order, setOrder] = useState<TrackedOrder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [sellerId, setSellerId] = useState("");
  const [receiptCode, setReceiptCode] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [confirmMessage, setConfirmMessage] = useState<string | null>(null);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setConfirmMessage(null);
    setOrder(null);
    setLoading(true);
    fetch(
      `/api/order-track?orderId=${encodeURIComponent(orderId)}&email=${encodeURIComponent(email)}`
    )
      .then((r) => {
        if (!r.ok) return r.json().then((d) => { throw new Error(d.error || "Not found"); });
        return r.json();
      })
      .then(setOrder)
      .catch((err) => setError(err.message || "Order not found."))
      .finally(() => setLoading(false));
  };

  const handleConfirmReceived = async () => {
    if (!order || !sellerId || !receiptCode) return;
    setConfirmMessage(null);
    setError(null);
    setConfirming(true);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(order.id)}/confirm-received`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sellerId, code: receiptCode }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error ?? "Failed to confirm delivery.");
        return;
      }
      setReceiptCode("");
      setConfirmMessage("Thanks. That seller's delivery is confirmed. This does not release a payout.");
    } catch {
      setError("Failed to confirm delivery.");
    } finally {
      setConfirming(false);
    }
  };

  return (
    <div className="container mx-auto px-4 py-12 max-w-lg">
      <h1 className="font-display text-2xl font-semibold text-stone-100 mb-2">
        {t("trackOrder.title")}
      </h1>
      <p className="text-ink-500 text-sm mb-8">
        {t("trackOrder.enterDetails")}
        {" "}
        Email and an order ID show the payment status only. A receipt code confirms one seller and does not release a payout.
      </p>

      <form onSubmit={handleSubmit} className="card p-6 space-y-4 mb-8">
        <div>
          <label htmlFor="orderId" className="block text-sm font-medium text-stone-300 mb-1">
            {t("trackOrder.orderId")}
          </label>
          <input
            id="orderId"
            type="text"
            value={orderId}
            onChange={(e) => setOrderId(e.target.value)}
            placeholder="e.g. ord-123..."
            className="input w-full"
            required
          />
        </div>
        <div>
          <label htmlFor="email" className="block text-sm font-medium text-stone-300 mb-1">
            {t("trackOrder.email")}
          </label>
          <input
            id="email"
            type="email"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            placeholder="your@email.com"
            className="input w-full"
            required
          />
        </div>
        {error && (
          <p className="text-red-400 text-sm">{error}</p>
        )}
        <button type="submit" disabled={loading} className="btn-primary w-full">
          {loading ? t("trackOrder.checking") : t("trackOrder.track")}
        </button>
      </form>

      {order && (
        <div className="card p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-ink-500 text-sm">{t("trackOrder.orderId")}: {order.id}</span>
            <span className="px-3 py-1 rounded-full text-sm font-medium bg-ink-700 text-ink-300">
              {STATUS_LABELS[order.status] ?? "Pending"}
            </span>
          </div>
          <p className="text-ink-500 text-sm">Payment status is the only detail available from an email lookup.</p>
          {order.status === "captured" && (
            <div className="pt-4 border-t border-ink-800 space-y-3">
              <label className="block text-sm text-stone-300" htmlFor="sellerId">Seller</label>
              <input id="sellerId" className="input w-full" value={sellerId} onChange={(e) => setSellerId(e.target.value)} />
              <label className="block text-sm text-stone-300" htmlFor="receiptCode">Receipt code</label>
              <input id="receiptCode" className="input w-full" value={receiptCode} onChange={(e) => setReceiptCode(e.target.value)} autoComplete="one-time-code" />
              <button
                type="button"
                className="btn-primary w-full py-3"
                disabled={confirming || !sellerId || !receiptCode}
                onClick={handleConfirmReceived}
              >
                {confirming ? "Confirming..." : "Confirm this seller"}
              </button>
              {confirmMessage && <p className="text-sm text-green-400">{confirmMessage}</p>}
            </div>
          )}
        </div>
      )}

      <p className="mt-8 text-center">
        <Link href="/" className="btn-ghost text-sm">
          ← {t("nav.home")}
        </Link>
      </p>
    </div>
  );
}
