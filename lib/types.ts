/** Seller on the marketplace - registers and lists products */
export type Seller = {
  id: string;
  name: string;
  email: string;
  passwordHash: string;
  businessName: string;
  phone: string;
  /** pending = awaiting admin approval, approved = can list products */
  status: "pending" | "approved";
  createdAt: string;
  /** Optional extra info to help verify legitimacy */
  country?: string;
  city?: string;
  website?: string;
  description?: string;
  /** Marked by admin after manual checks (ID, website, etc.) */
  isVerified?: boolean;
  /**
   * How the platform should pay this seller.
   * - stripe: automated (requires connectedAccountId)
   * - manual: admin pays outside the system (bank/mobile money/etc.)
   */
  payoutProvider?: "stripe" | "manual";
  /** Payout: where to send seller's money */
  bankName?: string;
  accountHolder?: string;
  iban?: string;
  swift?: string;
  /** Stripe Connect account id (e.g. acct_...) for automated transfers */
  connectedAccountId?: string;
};

export type Product = {
  id: string;
  sellerId?: string;
  name: string;
  description: string;
  price: number;
  image: string;
  category: string;
  stock: number;
  createdAt: string;
  /** Digital services are delivered without a shipping address. */
  fulfillment?: "physical" | "digital";
};

export type CartItem = {
  productId: string;
  sellerId?: string;
  quantity: number;
  name?: string;
  price?: number;
  image?: string;
  fulfillment?: "physical" | "digital";
};

export type OrderItem = {
  productId: string;
  sellerId?: string;
  name: string;
  price: number;
  quantity: number;
  image: string;
  /** Omitted or physical: the seller needs the delivery address. Digital: address is withheld. */
  fulfillment?: "physical" | "digital";
};

/** Approximate location from IP (e.g. Vercel geo headers) */
export type OrderLocation = {
  country?: string;
  countryRegion?: string;
  city?: string;
  postalCode?: string;
  latitude?: string;
  longitude?: string;
  timezone?: string;
};

export type Order = {
  id: string;
  items: OrderItem[];
  total: number;
  customer: { name: string; email: string; address: string };
  status: "pending" | "paid" | "shipped" | "delivered" | "refunded" | "disputed";
  createdAt: string;
  /** Detected location when order was placed (from request IP) */
  visitorLocation?: OrderLocation;
  /** Subtotal (items only). Present when platform fees applied. */
  subtotal?: number;
  /** Buyer service fee (e.g. 1%). Present when platform fees applied. */
  buyerFee?: number;
  /** Seller fee (e.g. 1.5%) – deducted at payout. Present when platform fees applied. */
  sellerFee?: number;
  /** Stripe payment intent id from Checkout Session (if card payment). */
  paymentIntentId?: string;
  /** Set when Stripe reports a failed card payment. No card data is stored. */
  paymentFailureReason?: string;
  /** Stripe transfer group used for seller payouts for this order. */
  transferGroup?: string;
  /** Seller payout transfers created after delivery confirmation. */
  payoutTransfers?: Array<{
    sellerId: string;
    transferId: string;
    amount: number;
    currency: string;
    releasedAt: string;
    /** stripe = transfer created, manual = admin must pay externally */
    mode?: "stripe" | "manual";
    note?: string;
  }>;
};

export type Job = {
  id: string;
  title: string;
  company: string;
  location: string;
  type: "full-time" | "part-time" | "contract" | "internship";
  /** Work category for tabs (e.g. Sales, IT & Tech). Defaults to "Other" if missing. */
  category?: string;
  description: string;
  createdAt: string;
};

export type Service = {
  id: string;
  trade: string;
  businessName: string;
  description: string;
  phone: string;
  email: string;
  location: string;
  createdAt: string;
};

/** One visitor connection log (from IP geo) */
export type Visit = {
  id: string;
  createdAt: string;
  country?: string;
  countryRegion?: string;
  city?: string;
  postalCode?: string;
  latitude?: string;
  longitude?: string;
  timezone?: string;
};

export type PayoutReleaseRun = {
  id: string;
  createdAt: string;
  checked: number;
  releasedCount: number;
  failedCount: number;
  failed?: Array<{ payoutId: string; error: string }>;
};
