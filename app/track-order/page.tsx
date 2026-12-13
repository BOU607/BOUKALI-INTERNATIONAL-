"use client";

import { useState } from "react";
import Link from "next/link";
import { useI18n } from "@/components/LanguageProvider";
import { formatAUD } from "@/lib/currency";

type OrderStatus = "pending" | "paid" | "shipped" | "delivered" | "refunded" | "disputed";

type TrackedOrder = {
  id: string;
  status: OrderStatus;
  items: { name: string; quantity: number; price: number }[];
  total: number;
  createdAt: string;
};

const STATUS_STEPS: { id: Exclude<OrderStatus, "refunded" | "disputed">; label: string }[] = [
  { id: "pending", label: "Order placed" },
  { id: "paid", label: "Payment received" },
  { id: "shipped", label: "On the way" },
  { id: "delivered", label: "Delivered" },
];

const STATUS_LABELS: Record<OrderStatus, string> = {
  pending: "Pending",
  paid: "Paid",
  shipped: "Shipped",
  delivered: "Delivered",
  refunded: "Refunded",
  disputed: "Disputed",
};

export default function TrackOrderPage() {
  const { t } = useI18n();
  const [orderId, setOrderId] = useState("");
  const [email, setEmail] = useState("");
  const [order, setOrder] = useState<TrackedOrder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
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
    if (!order) return;
    setConfirmMessage(null);
    setError(null);
    setConfirming(true);
    try {
      const res = await fetch(`/api/orders/${encodeURIComponent(order.id)}/confirm-received`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error ?? "Failed to confirm delivery.");
        return;
      }

      const refreshed = await fetch(
        `/api/order-track?orderId=${encodeURIComponent(order.id)}&email=${encodeURIComponent(email)}`
      ).then((r) => r.json());

      setOrder(refreshed ?? null);
      setConfirmMessage("Thanks! We confirmed your receipt.");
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
        We only release the seller&apos;s payout after you confirm that you received your order.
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
            <span
              className={`px-3 py-1 rounded-full text-sm font-medium ${
                order.status === "refunded" || order.status === "disputed"
                  ? "bg-red-500/20 text-red-400"
                  : order.status === "delivered"
                    ? "bg-green-500/20 text-green-400"
                    : order.status === "shipped"
                      ? "bg-blue-500/20 text-blue-400"
                      : order.status === "paid"
                        ? "bg-amber-500/20 text-amber-400"
                        : "bg-ink-700 text-ink-300"
              }`}
            >
              {STATUS_LABELS[order.status]}
            </span>
          </div>
          <div className="mt-4">
            <p className="text-xs uppercase tracking-wide text-ink-500 mb-2">
              Order journey
            </p>
            <ol className="flex justify-between items-center gap-2 text-xs">
              {STATUS_STEPS.map((step) => {
                const isCompleted =
                  order.status === "refunded" ||
                  order.status === "disputed"
                    ? false
                    : STATUS_STEPS.findIndex((s) => s.id === step.id) <=
                      STATUS_STEPS.findIndex((s) => s.id === (order.status as Exclude<OrderStatus, "refunded" | "disputed">));
                const isCurrent = !isCompleted && step.id === order.status;
                return (
                  <li key={step.id} className="flex-1 flex flex-col items-center">
                    <div
                      className={[
                        "w-7 h-7 rounded-full flex items-center justify-center border text-[11px] font-medium",
                        isCompleted
                          ? "bg-green-500/20 border-green-500/60 text-green-300"
                          : isCurrent
                            ? "bg-brand-500/20 border-brand-400 text-brand-300"
                            : "bg-ink-900 border-ink-700 text-ink-500",
                      ].join(" ")}
                    >
                      {STATUS_STEPS.findIndex((s) => s.id === step.id) + 1}
                    </div>
                    <span className="mt-1 text-center text-ink-400">{step.label}</span>
                  </li>
                );
              })}
            </ol>
          </div>
          <p className="text-ink-500 text-sm">
            {t("trackOrder.placed")}: {new Date(order.createdAt).toLocaleString()}
          </p>
          <ul className="border-t border-ink-800 pt-4 space-y-2">
            {order.items.map((item, i) => (
              <li key={i} className="flex justify-between text-sm">
                <span className="text-stone-200">
                  {item.name} × {item.quantity}
                </span>
                <span className="text-ink-500">{formatAUD(item.price * item.quantity)}</span>
              </li>
            ))}
          </ul>
          <p className="flex justify-between font-medium text-stone-100 pt-2 border-t border-ink-800">
            {t("cart.total")}
            <span>{formatAUD(order.total)}</span>
          </p>

          {(order.status === "paid" || order.status === "shipped") && (
            <div className="pt-4 border-t border-ink-800">
              <button
                type="button"
                className="btn-primary w-full py-3"
                disabled={confirming}
                onClick={handleConfirmReceived}
              >
                {confirming ? "Confirming..." : "I received the order"}
              </button>
              {confirmMessage && (
                <p className="text-sm text-green-400 mt-3">
                  {confirmMessage}
                </p>
              )}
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
