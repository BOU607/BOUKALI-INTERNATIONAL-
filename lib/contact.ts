/**
 * Contact info from env. Set NEXT_PUBLIC_* in .env.local or Vercel.
 * Phone/WhatsApp: use international format (e.g. +1234567890, no spaces for WhatsApp link).
 */
export const contact = {
  /** General public inquiries (footer / Contact page) */
  email: process.env.NEXT_PUBLIC_CONTACT_EMAIL || "contact@miahamarket.com",
  /** Buyer/seller help, order issues */
  supportEmail: process.env.NEXT_PUBLIC_SUPPORT_EMAIL || "support@miahamarket.com",
  /** Privacy / legal / Terms requests */
  legalEmail: process.env.NEXT_PUBLIC_LEGAL_EMAIL || "legal@miahamarket.com",
  /** Invoices, fees, payout questions */
  billingEmail: process.env.NEXT_PUBLIC_BILLING_EMAIL || "billing@miahamarket.com",
  /** Advertising / sponsored placements */
  advertisingEmail: process.env.NEXT_PUBLIC_ADVERTISING_EMAIL || "advertising@miahamarket.com",
  phone: process.env.NEXT_PUBLIC_CONTACT_PHONE || "",
  whatsapp: process.env.NEXT_PUBLIC_CONTACT_WHATSAPP || process.env.NEXT_PUBLIC_CONTACT_PHONE || "",
  address: process.env.NEXT_PUBLIC_CONTACT_ADDRESS || "30 N Gould St Ste R, Sheridan, WY 82801, United States",
  googleMapLink: process.env.NEXT_PUBLIC_GOOGLE_MAP_LINK || "",
  googleMapEmbedSrc: process.env.NEXT_PUBLIC_GOOGLE_MAP_EMBED_SRC || "",
};

/** WhatsApp link (wa.me with number without + or spaces) */
export function whatsappHref(phone: string): string {
  const digits = phone.replace(/\D/g, "");
  return `https://wa.me/${digits}`;
}
