"use client";

import Link from "next/link";

export default function TermsPage() {
  return (
    <div className="container mx-auto px-4 py-12 max-w-4xl">
      <div className="mb-6 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3">
        <p className="text-sm text-amber-200">
          <strong>Legal notice:</strong> This page reflects your current company formation details.
          It is not a substitute for advice from a licensed attorney. Have a lawyer review these terms
          before relying on them for customers, taxes, or cross-border marketplace compliance.
        </p>
      </div>
      <h1 className="font-display text-3xl font-bold text-stone-100 mb-6 border-b border-ink-800 pb-3">
        Terms of Service & Legal Mentions
      </h1>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          1. Legal Identity
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed">
          This website (<strong>www.miahamarket.com</strong>) is operated by{" "}
          <strong>miahamarket LLC</strong>, a limited liability company formed in the State of Wyoming,
          United States.
        </p>
        <ul className="mt-3 space-y-1 text-stone-300 text-sm leading-relaxed list-disc list-inside">
          <li>
            <strong>Legal name:</strong> miahamarket LLC
          </li>
          <li>
            <strong>Formation state:</strong> Wyoming
          </li>
          <li>
            <strong>Formation date:</strong> December 10, 2026
          </li>
          <li>
            <strong>Wyoming State Entity ID:</strong> 2026-002156441
          </li>
          <li>
            <strong>Management:</strong> Member Managed
          </li>
          <li>
            <strong>Member:</strong> Attaf Ahmed
          </li>
          <li>
            <strong>Industry (NAICS):</strong> 455219 — Auctions, general merchandise (new and used),
            Internet retail
          </li>
          <li>
            <strong>Principal / mailing address:</strong> 30 N Gould St Ste R, Sheridan, WY 82801,
            United States
          </li>
          <li>
            <strong>EIN (US Employer Identification Number):</strong> To be added when issued
          </li>
          <li>
            <strong>Hosting:</strong> Vercel (cloud infrastructure)
          </li>
        </ul>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          2. Our Role: Digital Intermediary
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed">
          We operate a marketplace platform that connects buyers and sellers. We do not own, store, or
          ship the items listed by sellers. Unless otherwise stated, the sales contract is between the
          buyer and the seller. miahamarket LLC provides the platform, payment facilitation tools, and
          related services as an intermediary.
        </p>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          3. Payments & Release
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed">
          Payments are processed securely by Stripe (including Stripe Connect for seller payouts where
          enabled). Seller payouts may be delayed until delivery confirmation, until a waiting period
          ends, or while a payment dispute is open. We may hold or block payout release when an order
          is disputed or when fraud or policy risk is reasonably suspected.
        </p>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          4. Platform Fees
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed">
          Platform fees may include a buyer service fee and a seller commission. Fee percentages are
          displayed at checkout and in order details. Advertising and other optional services may have
          separate fees, confirmed before publication.
        </p>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          5. Seller & Buyer Responsibilities
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed mb-2">
          Sellers are responsible for accurate listings, lawful products, delivery, and any licences,
          taxes, or permits required where they operate. Buyers are responsible for providing correct
          delivery details and for reviewing listings before purchase.
        </p>
        <p className="text-stone-300 text-sm leading-relaxed">
          Illegal, fraudulent, hateful, violent, adult, or scam content is prohibited. We may refuse,
          suspend, or remove accounts and listings that violate these rules or applicable law.
        </p>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          6. Disputes
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed">
          If an item is not received or significantly differs from its description, buyers should
          contact support promptly and may also use their payment provider’s dispute process (for
          example a Stripe/card chargeback). We may hold or delay payout release while reviewing
          evidence. Card network and Stripe dispute rules may apply in addition to these terms.
        </p>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          7. Limitation of Liability
        </h2>
        <p className="text-stone-300 text-sm leading-relaxed">
          To the fullest extent permitted by law, miahamarket LLC is not liable for seller product
          quality, shipping delays by sellers, or disputes arising solely between buyers and sellers,
          except where required by mandatory consumer protection or other applicable law. Nothing in
          these terms excludes liability that cannot be excluded by law.
        </p>
      </section>

      <section className="mb-8">
        <h2 className="font-display text-xl font-semibold text-stone-200 mb-3">
          8. Contact
        </h2>
        <ul className="space-y-1 text-stone-300 text-sm leading-relaxed list-disc list-inside">
          <li>
            General:{" "}
            <a href="mailto:contact@miahamarket.com" className="text-brand-400 hover:underline">
              contact@miahamarket.com
            </a>
          </li>
          <li>
            Support:{" "}
            <a href="mailto:support@miahamarket.com" className="text-brand-400 hover:underline">
              support@miahamarket.com
            </a>
          </li>
          <li>
            Billing:{" "}
            <a href="mailto:billing@miahamarket.com" className="text-brand-400 hover:underline">
              billing@miahamarket.com
            </a>
          </li>
          <li>
            Legal / privacy:{" "}
            <a href="mailto:legal@miahamarket.com" className="text-brand-400 hover:underline">
              legal@miahamarket.com
            </a>
          </li>
        </ul>
      </section>

      <section className="mb-8 border-t border-ink-800 pt-4">
        <p className="text-ink-500 text-sm leading-relaxed">
          These terms are governed by the laws of the State of Wyoming and the applicable laws of the
          United States, without regard to conflict-of-law rules, except where mandatory consumer
          protection laws of another country apply to you. By using this site, you agree to these
          terms.
        </p>
        <p className="text-ink-500 text-sm mt-2">
          Last updated: December 15, 2026.
        </p>
      </section>

      <div className="flex flex-wrap gap-3">
        <Link href="/contact" className="btn-secondary">
          Contact support
        </Link>
        <Link href="/privacy" className="btn-ghost text-sm">
          Privacy Policy
        </Link>
        <Link href="/" className="btn-ghost text-sm">
          Back to home
        </Link>
      </div>
    </div>
  );
}
