"use client";

import { useState } from "react";
import Link from "next/link";

export default function SellerRegisterPage() {
  const [form, setForm] = useState({
    name: "",
    email: "",
    password: "",
    businessName: "",
    phone: "",
    country: "",
    city: "",
    website: "",
    description: "",
  });
  const [message, setMessage] = useState<{ type: "success" | "error"; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [acceptedTerms, setAcceptedTerms] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!acceptedTerms) {
      setMessage({
        type: "error",
        text: "Please read and accept the seller terms before registering.",
      });
      return;
    }
    setMessage(null);
    setLoading(true);
    try {
      const res = await fetch("/api/sellers/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(form),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: "error", text: data.error || "Registration failed." });
        setLoading(false);
        return;
      }
      setMessage({
        type: "success",
        text: data.message || "Registration successful. Your account is pending approval.",
      });
      setForm({
        name: "",
        email: "",
        password: "",
        businessName: "",
        phone: "",
        country: "",
        city: "",
        website: "",
        description: "",
      });
    } catch {
      setMessage({ type: "error", text: "Registration failed. Please try again." });
    }
    setLoading(false);
  };

  return (
    <div className="min-h-[60vh] flex items-center justify-center px-4 py-12">
      <div className="card p-8 w-full max-w-md">
        <h1 className="font-display text-xl font-semibold text-stone-100">
          Become a seller
        </h1>
        <p className="text-ink-500 text-sm mt-1">
          Register to list your products on Miaha international market.
        </p>
        <form onSubmit={handleSubmit} className="mt-6 space-y-4">
          <label className="block">
            <span className="text-sm text-ink-500">Your name</span>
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
            <span className="text-sm text-ink-500">Email</span>
            <input
              type="email"
              required
              value={form.email}
              onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
              className="input mt-1"
              placeholder="seller@example.com"
            />
          </label>
          <label className="block">
            <span className="text-sm text-ink-500">Password (min 6 characters)</span>
            <input
              type="password"
              required
              minLength={6}
              value={form.password}
              onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
              className="input mt-1"
            />
          </label>
          <label className="block">
            <span className="text-sm text-ink-500">Business name</span>
            <input
              type="text"
              required
              value={form.businessName}
              onChange={(e) => setForm((f) => ({ ...f, businessName: e.target.value }))}
              className="input mt-1"
              placeholder="My Shop"
            />
          </label>
          <label className="block">
            <span className="text-sm text-ink-500">Phone (optional)</span>
            <input
              type="tel"
              value={form.phone}
              onChange={(e) => setForm((f) => ({ ...f, phone: e.target.value }))}
              className="input mt-1"
              placeholder="+1234567890"
            />
          </label>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <label className="block">
              <span className="text-sm text-ink-500">Country (optional)</span>
              <input
                type="text"
                value={form.country}
                onChange={(e) => setForm((f) => ({ ...f, country: e.target.value }))}
                className="input mt-1"
                placeholder="France, Qatar, Algeria…"
              />
            </label>
            <label className="block">
              <span className="text-sm text-ink-500">City (optional)</span>
              <input
                type="text"
                value={form.city}
                onChange={(e) => setForm((f) => ({ ...f, city: e.target.value }))}
                className="input mt-1"
                placeholder="Paris, Doha…"
              />
            </label>
          </div>
          <label className="block">
            <span className="text-sm text-ink-500">Website / Instagram / Facebook (optional)</span>
            <input
              type="text"
              value={form.website}
              onChange={(e) => setForm((f) => ({ ...f, website: e.target.value }))}
              className="input mt-1"
              placeholder="https://… or @username"
            />
          </label>
          <label className="block">
            <span className="text-sm text-ink-500">What do you sell? (optional)</span>
            <textarea
              value={form.description}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              className="input mt-1 min-h-[80px]"
              placeholder="Short description to help us verify your shop."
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
              , including my responsibility to comply with local law and the 14-day payout rule.
            </span>
          </label>
          {message && (
            <div className={`text-sm ${message.type === "success" ? "text-green-400" : "text-red-400"}`}>
              <p>{message.text}</p>
              {message.type === "error" && message.text.toLowerCase().includes("vercel kv") && (
                <a
                  href="https://vercel.com/docs/storage/vercel-kv"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block mt-2 text-brand-400 hover:underline"
                >
                  → Setup guide: Vercel Storage → Create Database → KV
                </a>
              )}
            </div>
          )}
          <button type="submit" disabled={loading || !acceptedTerms} className="btn-primary w-full py-3">
            {loading ? "Registering…" : "Register"}
          </button>
        </form>
        <p className="text-ink-500 text-xs mt-4">
          After registration, the platform will review your application. You will be able to add products once approved.
        </p>
        <div className="mt-6 flex gap-4">
          <Link href="/seller/login" className="text-sm text-brand-400 hover:underline">
            Already have an account? Sign in
          </Link>
          <Link href="/" className="text-sm text-ink-500 hover:text-stone-300">
            ← Back to store
          </Link>
        </div>
      </div>
    </div>
  );
}
