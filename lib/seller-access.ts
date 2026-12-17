import type { Order, Seller } from "./types";

/** Fulfilment view for one seller. Identity must come from the session, never from the request. */
export function ordersForSeller(orders: Order[], sellerId: string) {
  const id = sellerId.trim();
  if (!id) return [];
  const visible = [];
  for (const order of orders) {
    const own = order.items.filter((item) => item.sellerId === id);
    if (own.length === 0) continue;
    const needsDelivery = own.some((item) => item.fulfillment !== "digital");
    const items = own.map((item) => ({
      productId: item.productId,
      sellerId: item.sellerId,
      name: item.name,
      price: item.price,
      quantity: item.quantity,
      image: item.image,
      ...(item.fulfillment ? { fulfillment: item.fulfillment } : {}),
    }));
    const sellerTotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const customer: { name: string; address?: string } = { name: order.customer.name };
    if (needsDelivery) customer.address = order.customer.address;
    visible.push({
      id: order.id,
      status: order.status,
      createdAt: order.createdAt,
      items,
      sellerTotal,
      customer,
    });
  }
  return visible;
}

/** API view. Existing bank fields stay in storage but are not returned. */
export function sellerProfileForClient(seller: Seller) {
  const {
    passwordHash: _password,
    iban: _iban,
    swift: _swift,
    bankName: _bankName,
    accountHolder: _accountHolder,
    ...rest
  } = seller;
  return rest;
}

/**
 * Sellers cannot submit bank details or choose a Stripe account id.
 * They may only clear a connected account. Stripe onboarding sets the id.
 */
export function sellerProfileUpdates(body: { connectedAccountId?: unknown }) {
  const updates: { connectedAccountId?: undefined; payoutProvider?: "manual" } = {};
  if (body.connectedAccountId !== undefined && String(body.connectedAccountId).trim() === "") {
    updates.connectedAccountId = undefined;
    updates.payoutProvider = "manual";
  }
  return updates;
}
