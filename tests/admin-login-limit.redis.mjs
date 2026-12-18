import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  adminLoginReleaseScript,
  adminLoginReserveScript,
  adminLoginScopes,
} from "../lib/admin-login-limit.ts";

const require = createRequire(import.meta.url);
const Redis = require("ioredis");
const redisUrl = "redis://127.0.0.1:6398";
const email = "admin.hash-check@example.test";
const password = "Hash-Admin-3114";
const workerPath = fileURLToPath(new URL("./admin-login-limit.redis-worker.mjs", import.meta.url));
const root = fileURLToPath(new URL("..", import.meta.url));

function baseEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of [
    "KV_REST_API_URL", "KV_REST_API_TOKEN", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN",
    "kv_REST_API_URL", "kv_REST_API_TOKEN", "STORAGE_REST_API_URL", "STORAGE_REST_API_TOKEN",
    "REDIS_REST_API_URL", "REDIS_REST_API_TOKEN", "REDIS_TOKEN", "KV_REDIS_URL", "kv_REDIS_URL",
    "kv_REDIS_TOKEN", "DATABASE_URL", "STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET",
    "ALLOW_LIVE_PAYMENTS", "ALLOW_DEV_SELLER", "MIAHA_ADMIN_RATE_STORE",
  ]) delete env[key];
  env.REDIS_URL = redisUrl;
  env.NODE_ENV = "development";
  env.MIAHA_RATE_LIMIT_TEST = "1";
  env.MIAHA_ADMIN_RATE_WINDOW_MS = extra.MIAHA_ADMIN_RATE_WINDOW_MS || "15000";
  env.ADMIN_EMAIL = email;
  return env;
}

function scopesFor(headers, env) {
  return adminLoginScopes(email, headers, env).map((scope) => scope.key);
}

function startWorker(env) {
  const child = fork(workerPath, [], {
    cwd: root,
    env,
    execArgv: ["--experimental-strip-types", "--import", "./tests/register-ts.mjs"],
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  const pending = new Map();
  let sequence = 0;
  const reservedWaiters = new Map();
  const reservedSeen = new Set();
  child.on("message", (message) => {
    if (message.reserved) {
      reservedSeen.add(message.id);
      const notify = reservedWaiters.get(message.id);
      if (notify) notify();
      return;
    }
    const resolver = pending.get(message.id);
    if (resolver) {
      pending.delete(message.id);
      resolver(message);
    }
  });
  return {
    child,
    whenReserved(id) {
      if (reservedSeen.has(id)) return Promise.resolve();
      return new Promise((resolve) => {
        reservedWaiters.set(id, resolve);
      });
    },
    run(attempts) {
      const id = ++sequence;
      const result = new Promise((resolve, reject) => {
        pending.set(id, resolve);
        child.once("exit", (code) => {
          if (pending.has(id)) reject(new Error("worker exited " + code));
        });
      });
      result.id = id;
      child.send({ id, attempts, password });
      return result;
    },
    close() {
      child.kill();
    },
  };
}

async function clearCounters(redis) {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, "MATCH", "miaha:admin-auth:v1:*", "COUNT", 200);
    cursor = next;
    if (keys.length > 0) await redis.del(...keys);
  } while (cursor !== "0");
}

const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1, connectTimeout: 2000, lazyConnect: true });
await redis.connect();
const info = await redis.info("server");
const version = info.match(/redis_version:(.+)/)?.[1]?.trim();
console.log("redis=" + version + " eval=yes");

const report = {};
const env = baseEnv();
const keys = scopesFor(undefined, env);

await clearCounters(redis);
const reserved = await redis.eval(adminLoginReserveScript, keys.length, ...keys, "5000", "5", "15", "15");
assert.equal(Number(reserved[0]), 1);
const windows = reserved.slice(1).map(String);
await Promise.all([
  redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...windows),
  redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...windows),
]);
assert.equal(await redis.hget(keys[0], "count"), null);
const reopened = await redis.eval(adminLoginReserveScript, keys.length, ...keys, "5000", "5", "15", "15");
assert.equal(await redis.hget(keys[0], "count"), "1");
await redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...windows);
assert.equal(await redis.hget(keys[0], "count"), "1");
await redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...reopened.slice(1).map(String));
assert.equal(await redis.hget(keys[0], "count"), null);
report.sameReservation = "two releases left no counter; an old release left the new window at 1";

await clearCounters(redis);
for (let i = 0; i < 3; i += 1) {
  const failure = await redis.eval(adminLoginReserveScript, keys.length, ...keys, "5000", "5", "15", "15");
  assert.equal(Number(failure[0]), 1);
}
const success = await redis.eval(adminLoginReserveScript, keys.length, ...keys, "5000", "5", "15", "15");
const successArgs = success.slice(1).map(String);
await redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...successArgs);
await redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...successArgs);
assert.equal(await redis.hget(keys[0], "count"), "3");
const other = await redis.eval(adminLoginReserveScript, keys.length, ...keys, "5000", "5", "15", "15");
await redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...successArgs);
assert.equal(await redis.hget(keys[0], "count"), "4");
await redis.eval(adminLoginReleaseScript, keys.length, ...keys, ...other.slice(1).map(String));
assert.equal(await redis.hget(keys[0], "count"), "3");
report.idempotentCount = await redis.hget(keys[0], "count");

await clearCounters(redis);
const pairWorkers = [startWorker(env), startWorker(env)];
const pairBurst = await Promise.all(pairWorkers.map((worker) => worker.run(Array.from({ length: 8 }, () => ({
  email,
  password: "wrong-password",
})))));
report.pairChecks = pairBurst.reduce((sum, item) => sum + item.checks, 0);
report.pairDenied = pairBurst.every((item) => item.results.every((accepted) => accepted === false));
const pairCorrect = await Promise.all(pairWorkers.map((worker) => worker.run([{ email, password }])));
report.pairCorrectDenied = pairCorrect.every((item) => item.results[0] === false && item.checks === 0);
report.pairCount = await redis.hget(keys[0], "count");
pairWorkers.forEach((worker) => worker.close());

await clearCounters(redis);
const accountEnv = baseEnv({ VERCEL: "1" });
const accountWorkers = [1, 2, 3].map(() => startWorker(accountEnv));
const accountBurst = await Promise.all(accountWorkers.map((worker, index) => worker.run(Array.from({ length: 10 }, () => ({
  email,
  password: "wrong-password",
  headers: { "x-vercel-forwarded-for": `198.51.100.${index + 1}` },
})))));
report.accountChecks = accountBurst.reduce((sum, item) => sum + item.checks, 0);
const third = startWorker(accountEnv);
const thirdResult = await third.run([{
  email,
  password,
  headers: { "x-forwarded-for": "203.0.113.8", "x-vercel-forwarded-for": "198.51.100.30" },
}]);
report.thirdAddressDenied = thirdResult.results[0] === false && thirdResult.checks === 0;
accountWorkers.forEach((worker) => worker.close());
third.close();

await clearCounters(redis);
const holdEnv = baseEnv({ MIAHA_ADMIN_RATE_WINDOW_MS: "1000" });
const holdKeys = scopesFor(undefined, holdEnv);
const holding = startWorker(holdEnv);
const held = holding.run([{ email, password, holdMs: 1600 }]);
await holding.whenReserved(held.id);
await new Promise((resolve) => setTimeout(resolve, 1200));
const follower = startWorker(holdEnv);
const followed = await follower.run([{ email, password: "wrong-password" }]);
const heldResult = await held;
report.heldSuccess = heldResult.results[0] === true;
report.followedChecked = followed.checks === 1;
report.countAfterLateRelease = await redis.hget(holdKeys[0], "count");
const ttlBefore = await redis.pttl(holdKeys[0]);
await follower.run(Array.from({ length: 6 }, () => ({ email, password })));
const ttlAfter = await redis.pttl(holdKeys[0]);
report.ttlBeforeBlocked = ttlBefore;
report.ttlAfterBlocked = ttlAfter;
holding.close();
follower.close();

console.log(JSON.stringify(report));
assert.equal(report.pairChecks, 5);
assert.equal(report.pairDenied, true);
assert.equal(report.pairCorrectDenied, true);
assert.equal(report.pairCount, "5");
assert.equal(report.accountChecks, 15);
assert.equal(report.thirdAddressDenied, true);
assert.equal(report.heldSuccess, true);
assert.equal(report.followedChecked, true);
assert.equal(report.countAfterLateRelease, "1");
assert.ok(report.ttlAfterBlocked > 0 && report.ttlAfterBlocked < report.ttlBeforeBlocked);

await clearCounters(redis);
await redis.quit();
console.log(JSON.stringify(report));
