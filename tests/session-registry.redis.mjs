import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import { accountKey, createRedisSessionStore } from "../lib/session-registry.ts";

const require = createRequire(import.meta.url);
const Redis = require("ioredis");
const redis = new Redis("redis://127.0.0.1:6398/2", {
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  commandTimeout: 2000,
  retryStrategy(times) {
    return times > 2 ? null : 100;
  },
});
redis.on("error", () => undefined);

const prefix = `phase5-${randomUUID()}`;
const seller = accountKey("seller", `${prefix}-seller`);
const admin = accountKey("admin", `${prefix}-admin`);
const now = Math.floor(Date.now() / 1000);
const store = createRedisSessionStore({
  eval(script, keys, args) {
    return redis.eval(script, keys.length, ...keys, ...args);
  },
}, () => now);

function session(sid, accountId, role, expiresAt) {
  return {
    sid,
    accountId,
    role,
    loginAt: now,
    expiresAt,
    revokedAt: 0,
    credentialVersion: role === "admin" ? "version-a" : null,
  };
}

const keys = [];
function remember(accountId, sid) {
  keys.push(`miaha:account-gen:${accountId}`, `miaha:session:${sid}`);
}

const sid = `${prefix}-same`;
remember(seller, sid);
const raced = await Promise.all(Array.from({ length: 8 }, () => store.register(session(sid, seller, "seller", now + 40)).then(
  (record) => record,
  () => null,
)));
assert.equal(raced.filter(Boolean).length, 1);
const ttlAfterRegister = await redis.ttl(`miaha:session:${sid}`);
assert.ok(ttlAfterRegister <= 40 && ttlAfterRegister >= 30);

const other = `${prefix}-other`;
remember(seller, other);
await store.register(session(other, seller, "seller", now + 40));
await Promise.all([store.revokeSid(sid), store.confirmActive(sid), store.confirmActive(other)]);
assert.deepEqual(await store.confirmActive(sid), { ok: false });
assert.equal((await store.confirmActive(other)).ok, true);
const ttlAfterRevoke = await redis.ttl(`miaha:session:${sid}`);
assert.ok(ttlAfterRevoke <= ttlAfterRegister);

const boundary = `${prefix}-boundary`;
remember(seller, boundary);
await store.register(session(boundary, seller, "seller", now + 40));
const boundaryKey = `miaha:session:${boundary}`;
let remaining = await redis.pttl(boundaryKey);
const boundaryWait = Date.now();
while (remaining % 1000 < 500 && Date.now() - boundaryWait < 1500) {
  await new Promise((resolve) => setTimeout(resolve, 20));
  remaining = await redis.pttl(boundaryKey);
}
const beforeBoundary = await redis.pttl(boundaryKey);
await store.revokeSid(boundary);
const afterBoundary = await redis.pttl(boundaryKey);
assert.ok(afterBoundary >= 0 && afterBoundary <= beforeBoundary);
assert.notEqual(JSON.parse(await redis.get(boundaryKey)).revokedAt, 0);
assert.equal((await store.confirmActive(boundary)).ok, false);

const replacement = await store.bumpGeneration(admin);
remember(admin, `${prefix}-admin-session`);
const adminSession = `${prefix}-admin-session`;
await store.register(session(adminSession, admin, "admin", now + 50));
const beforeBump = await redis.ttl(`miaha:session:${adminSession}`);
const nextGeneration = await store.bumpGeneration(admin);
assert.notEqual(nextGeneration, replacement);
assert.equal((await store.confirmActive(adminSession)).ok, false);
assert.ok(await redis.ttl(`miaha:session:${adminSession}`) <= beforeBump);
await assert.rejects(store.register(session(adminSession, admin, "admin", now + 50)));

const corruptAccount = accountKey("seller", `${prefix}-corrupt`);
keys.push(`miaha:account-gen:${corruptAccount}`);
await redis.set(`miaha:account-gen:${corruptAccount}`, "bad");
await assert.rejects(store.register(session(`${prefix}-corrupt`, corruptAccount, "seller", now + 40)));
assert.equal(await redis.get(`miaha:account-gen:${corruptAccount}`), "bad");

await redis.del(...keys);
await redis.quit();
console.log("session registry concurrency checks passed");
