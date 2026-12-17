import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { contentSecurityPolicy, createNonce, developmentContentSecurityPolicy } from "../lib/csp.ts";

function directive(policy: string, name: string) {
  return policy.split(";").map((part) => part.trim()).find((part) => part.startsWith(`${name} `) || part === name) ?? "";
}

describe("enforced content security policy", () => {
  it("draws a 128-bit nonce from crypto.getRandomValues", () => {
    const original = crypto.getRandomValues.bind(crypto);
    let length = 0;
    crypto.getRandomValues = ((bytes: Uint8Array) => {
      length = bytes.length;
      return original(bytes);
    }) as typeof crypto.getRandomValues;
    try {
      const first = createNonce();
      const second = createNonce();
      assert.equal(length, 16);
      assert.equal(Buffer.from(first, "base64").length, 16);
      assert.notEqual(first, second);
      assert.match(first, /^[A-Za-z0-9+/]+=*$/);
    } finally {
      crypto.getRandomValues = original;
    }
  });

  it("enforces nonce and strict-dynamic without unsafe script exceptions", () => {
    const nonce = createNonce();
    const policy = contentSecurityPolicy(nonce);
    const script = directive(policy, "script-src");
    assert.equal(script.includes("'unsafe-inline'"), false);
    assert.equal(script.includes("'unsafe-eval'"), false);
    assert.equal(script.includes(`'nonce-${nonce}'`), true);
    assert.equal(script.includes("'strict-dynamic'"), true);
    assert.equal(directive(policy, "object-src"), "object-src 'none'");
    assert.equal(directive(policy, "frame-ancestors"), "frame-ancestors 'none'");
    assert.equal(directive(policy, "style-src"), "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com");
    assert.equal(directive(policy, "connect-src"), "connect-src 'self' https://api.stripe.com https://*.stripe.com");
    assert.equal(directive(policy, "frame-src"), "frame-src https://js.stripe.com https://hooks.stripe.com");
    assert.equal(policy.includes(","), false);
  });

  it("keeps unsafe-eval only on the development policy", () => {
    const policy = developmentContentSecurityPolicy();
    const script = directive(policy, "script-src");
    assert.equal(script.includes("'unsafe-eval'"), true);
    assert.equal(script.includes("'nonce-"), false);
    assert.equal(directive(policy, "object-src"), "object-src 'none'");
    assert.equal(directive(policy, "frame-ancestors"), "frame-ancestors 'none'");
  });
});
