import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ordersForSeller, sellerProfileForClient, sellerProfileUpdates } from "../lib/seller-access.ts";
import type { Order, Seller } from "../lib/types.ts";

function order(): Order {
  return {
    id: "ord-1",
    status: "paid",
    createdAt: "2026-01-01T00:00:00.000Z",
    total: 30,
    paymentIntentId: "pi_secret",
    customer: { name: "Buyer", email: "buyer@example.com", address: "1 Test Street" },
    items: [
      { productId: "p1", sellerId: "seller-a", name: "A item", price: 10, quantity: 1, image: "" },
      { productId: "p2", sellerId: "seller-b", name: "B item", price: 20, quantity: 1, image: "" },
    ],
  };
}

describe("seller order isolation", () => {
  it("returns only seller A items and hides the other seller and payment id", () => {
    const visible = ordersForSeller([order()], "seller-a");
    assert.equal(visible.length, 1);
    assert.deepEqual(visible[0].items.map((item) => item.sellerId), ["seller-a"]);
    assert.equal(visible[0].sellerTotal, 10);
    assert.equal(visible[0].customer.name, "Buyer");
    assert.equal(visible[0].customer.address, "1 Test Street");
    assert.equal("email" in visible[0].customer, false);
    assert.equal("paymentIntentId" in visible[0], false);
  });

  it("returns only seller B items from the same order", () => {
    const visible = ordersForSeller([order()], "seller-b");
    assert.equal(visible.length, 1);
    assert.deepEqual(visible[0].items.map((item) => item.productId), ["p2"]);
    assert.equal(visible[0].sellerTotal, 20);
  });

  it("ignores a requested seller id that does not match the session seller", () => {
    const requestedByAttacker = "seller-b";
    const sessionSeller = "seller-a";
    const visible = ordersForSeller([order()], sessionSeller);
    assert.notEqual(sessionSeller, requestedByAttacker);
    assert.equal(visible[0].items.some((item) => item.sellerId === requestedByAttacker), false);
  });

  it("returns nothing when the seller has no items", () => {
    assert.deepEqual(ordersForSeller([order()], "seller-c"), []);
  });

  it("keeps two fictional sellers on separate sample orders", () => {
    const orders: Order[] = [
      order(),
      {
        ...order(),
        id: "ord-2",
        paymentIntentId: "pi_other",
        customer: { name: "Other buyer", email: "other@example.com", address: "9 Other Road" },
        items: [
          { productId: "p3", sellerId: "seller-b", name: "B only", price: 4, quantity: 3, image: "" },
        ],
        payoutTransfers: [
          {
            sellerId: "seller-b",
            transferId: "tr_secret",
            amount: 12,
            currency: "aud",
            releasedAt: "2026-01-02T00:00:00.000Z",
          },
        ],
      },
    ];
    const visible = ordersForSeller(orders, "seller-a");
    assert.deepEqual(visible.map((entry) => entry.id), ["ord-1"]);
    assert.equal(visible[0].sellerTotal, 10);
    const forB = ordersForSeller(orders, "seller-b");
    assert.deepEqual(forB.map((entry) => entry.id), ["ord-1", "ord-2"]);
    assert.equal(forB[1].sellerTotal, 12);
    assert.equal(forB[1].customer.name, "Other buyer");
    assert.equal("email" in forB[1].customer, false);
    assert.equal("payoutTransfers" in forB[1], false);
    assert.equal("paymentIntentId" in forB[1], false);
  });

  it("withholds the delivery address when every item for that seller is digital", () => {
    const stored = order();
    stored.id = "ord-digital";
    stored.customer.address = "99 Hidden Digital Road";
    stored.items = [
      { productId: "guide", sellerId: "seller-a", name: "Design guide", price: 15, quantity: 1, image: "", fulfillment: "digital" },
      { productId: "book", sellerId: "seller-b", name: "Printed book", price: 8, quantity: 1, image: "", fulfillment: "physical" },
    ];
    const digital = ordersForSeller([stored], "seller-a")[0];
    const physical = ordersForSeller([stored], "seller-b")[0];
    assert.equal("address" in digital.customer, false);
    assert.equal(physical.customer.address, "99 Hidden Digital Road");
    assert.equal(digital.sellerTotal, 15);
    assert.equal(physical.sellerTotal, 8);
  });

  it("drops a blank seller id and extra fields stored on an item", () => {
    const stored = order();
    stored.items[0] = { ...stored.items[0], note: "internal" } as Order["items"][number];
    assert.deepEqual(ordersForSeller([stored], "   "), []);
    const visible = ordersForSeller([stored], "seller-a");
    assert.equal("note" in visible[0].items[0], false);
  });
});

describe("seller bank details", () => {
  it("removes bank fields and the password from API output without deleting the stored object", () => {
    const stored: Seller = {
      id: "seller-a",
      name: "A",
      email: "a@example.com",
      passwordHash: "hash",
      businessName: "Shop A",
      phone: "",
      status: "approved",
      createdAt: "2026-01-01T00:00:00.000Z",
      iban: "TESTIBAN",
      swift: "TESTSWIFT",
      bankName: "Test Bank",
      accountHolder: "A",
      connectedAccountId: "acct_test",
    };
    const view = sellerProfileForClient(stored);
    assert.equal("iban" in view, false);
    assert.equal("swift" in view, false);
    assert.equal("bankName" in view, false);
    assert.equal("accountHolder" in view, false);
    assert.equal("passwordHash" in view, false);
    assert.equal(view.connectedAccountId, "acct_test");
    assert.equal(stored.iban, "TESTIBAN");
  });

  it("rejects a submitted IBAN and a chosen Stripe account id", () => {
    const updates = sellerProfileUpdates({
      connectedAccountId: "acct_attacker",
      iban: "TESTIBAN",
    } as { connectedAccountId?: unknown });
    assert.deepEqual(updates, {});
  });

  it("allows a seller to clear their own Stripe connection", () => {
    const updates = sellerProfileUpdates({ connectedAccountId: "  " });
    assert.equal(updates.payoutProvider, "manual");
    assert.equal(updates.connectedAccountId, undefined);
  });
});
