import Link from "next/link";
import { contact } from "@/lib/contact";

export default function AdvertisePage() {
  const email = contact.advertisingEmail || "advertising@miahamarket.com";
  return (
    <div className="container mx-auto px-4 py-12 max-w-3xl">
      <h1 className="font-display text-3xl font-bold text-stone-100 mb-3">
        Advertise with Miaha international market
      </h1>
      <p className="text-ink-500 mb-8 text-sm">
        Reach buyers who are already looking for international products and services. We offer simple, transparent
        advertising options for serious businesses only.
      </p>

      <section className="card p-6 mb-6 space-y-3">
        <h2 className="font-medium text-stone-200 text-lg">What we offer & pricing (EUR)</h2>
        <ul className="list-disc list-inside text-sm text-ink-400 space-y-1">
          <li>
            <span className="font-medium text-stone-200">Homepage banner</span> — 40 € / week or 100 € / month
          </li>
          <li>
            <span className="font-medium text-stone-200">Featured product or category</span> — 25 € / week or 60 € / month
          </li>
          <li>Sponsored announcements or posts within our community (price on request).</li>
        </ul>
        <p className="text-xs text-ink-500">
          Introductory pricing while we grow. Book at least 3 weeks or 3 months in advance for the same placement and
          receive <span className="text-stone-200 font-semibold">10% off</span> the total fee. Final quotes may vary
          slightly depending on exact placement and dates; we will always confirm the total price with you before
          anything is published.
        </p>
      </section>

      <section className="card p-6 mb-6 space-y-3">
        <h2 className="font-medium text-stone-200 text-lg">Who can advertise</h2>
        <p className="text-sm text-ink-400">
          We work only with legitimate businesses and freelancers who respect local law and our content rules.
        </p>
        <ul className="list-disc list-inside text-sm text-ink-400 space-y-1">
          <li>No illegal, hateful, violent, adult or scam content.</li>
          <li>All claims in your ads (price, availability, promotions) must be honest and up to date.</li>
          <li>You are responsible for licences, permits, and taxes required in your country.</li>
        </ul>
      </section>

      <section className="card p-6 mb-6 space-y-3">
        <h2 className="font-medium text-stone-200 text-lg">Payment and conditions</h2>
        <ul className="list-disc list-inside text-sm text-ink-400 space-y-1">
          <li>All advertising is paid <strong className="text-stone-200">in advance</strong> by card or bank transfer.</li>
          <li>
            Once a campaign has started, fees are{" "}
            <strong className="text-stone-200">non‑refundable</strong>, except if we cancel for technical reasons.
          </li>
          <li>
            We reserve the right to refuse or stop any campaign that we judge misleading, dangerous or illegal. In that
            case, we may keep part or all of the fee to cover our costs.
          </li>
        </ul>
        <p className="text-xs text-ink-500">
          These conditions are a summary only. Full rules are described in our{" "}
          <Link href="/terms" className="underline text-ink-300 hover:text-brand-400">
            Terms &amp; Conditions
          </Link>
          .
        </p>
      </section>

      <section className="card p-6 space-y-3">
        <h2 className="font-medium text-stone-200 text-lg">Start a campaign</h2>
        <p className="text-sm text-ink-400">
          To discuss pricing and availability, send us a short message with:
        </p>
        <ul className="list-disc list-inside text-sm text-ink-400 space-y-1">
          <li>Your business name and country</li>
          <li>A link to your website or main social media page</li>
          <li>What you would like to promote and for how long</li>
        </ul>
        <p className="text-sm text-ink-400">
          Email:{" "}
          <a href={`mailto:${email}`} className="text-brand-400 hover:underline">
            {email}
          </a>
        </p>
        <p className="text-xs text-ink-500">
          By booking advertising you confirm that you are authorised to represent your business and that you accept our
          Terms &amp; Conditions.
        </p>
      </section>

      <p className="mt-8">
        <Link href="/" className="btn-ghost text-sm">
          ← Back to home
        </Link>
      </p>
    </div>
  );
}

