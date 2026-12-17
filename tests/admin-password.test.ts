import assert from "node:assert/strict";
import { hash } from "bcryptjs";
import { describe, it } from "node:test";
import {
  MIN_ADMIN_BCRYPT_COST,
  adminPasswordHashMode,
  isAcceptableAdminPasswordHash,
  verifyAdminPassword,
} from "../lib/admin-password.ts";

const correct = "correct-fictional-password";
const spaced = " correct-fictional-password ";

describe("administrator password hashing", () => {
  it("accepts only bcrypt hashes with cost 12 or higher", async () => {
    const started = Date.now();
    const stored = await hash(correct, MIN_ADMIN_BCRYPT_COST);
    const hashMs = Date.now() - started;
    assert.equal(isAcceptableAdminPasswordHash(stored), true);
    assert.equal(adminPasswordHashMode({ ADMIN_PASSWORD_HASH: stored }), "hash");
    assert.equal(adminPasswordHashMode({ NODE_ENV: "production" }), "hash");
    assert.equal(adminPasswordHashMode({ NODE_ENV: "development" }), "legacy");
    const compareStarted = Date.now();
    assert.equal(await verifyAdminPassword(correct, { ADMIN_PASSWORD_HASH: stored, ADMIN_PASSWORD: "different-plaintext" }), true);
    const compareMs = Date.now() - compareStarted;
    console.log(`bcrypt cost ${MIN_ADMIN_BCRYPT_COST} hashMs=${hashMs} compareMs=${compareMs}`);
    assert.ok(hashMs >= 50 && compareMs >= 50);
  });

  it("rejects an incorrect password and does not trim the submitted password", async () => {
    const stored = await hash(spaced, MIN_ADMIN_BCRYPT_COST);
    const env = { ADMIN_PASSWORD_HASH: stored, ADMIN_PASSWORD: correct };
    assert.equal(await verifyAdminPassword(spaced, env), true);
    assert.equal(await verifyAdminPassword(correct, env), false);
    assert.equal(await verifyAdminPassword("wrong-fictional-password", env), false);
  });

  it("rejects missing, malformed, and weak hashes without using the plaintext password", async () => {
    const weak = await hash(correct, 4);
    assert.equal(isAcceptableAdminPasswordHash(weak), false);
    const plaintext = { ADMIN_PASSWORD: correct };
    assert.equal(await verifyAdminPassword(correct, { NODE_ENV: "production", ...plaintext }), false);
    assert.equal(await verifyAdminPassword(correct, { ADMIN_PASSWORD_HASH: "", ...plaintext }), false);
    assert.equal(await verifyAdminPassword(correct, { ADMIN_PASSWORD_HASH: "$2b$12$not-a-real-hash", ...plaintext }), false);
    assert.equal(await verifyAdminPassword(correct, { ADMIN_PASSWORD_HASH: weak, ...plaintext }), false);
    assert.equal(await verifyAdminPassword("x".repeat(73), { ADMIN_PASSWORD_HASH: await hash("x".repeat(72), MIN_ADMIN_BCRYPT_COST) }), false);
  });

  it("keeps the unmigrated local password check exact", async () => {
    const env = { NODE_ENV: "development", ADMIN_PASSWORD: correct };
    assert.equal(await verifyAdminPassword(correct, env), true);
    assert.equal(await verifyAdminPassword(spaced, env), false);
    assert.equal(await verifyAdminPassword("wrong-fictional-password", env), false);
  });
});
