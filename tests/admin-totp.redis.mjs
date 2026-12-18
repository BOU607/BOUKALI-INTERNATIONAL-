import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { adminMfaAllows } from "../lib/admin-mfa-decision.ts";
import {
  ADMIN_MFA_POLICY_KEY,
  ADMIN_TOTP_ACCEPT_SCRIPT,
  ADMIN_TOTP_ACTIVATE_SCRIPT,
  ADMIN_TOTP_KEY_NAME,
  ADMIN_TOTP_RECOVERY_SCRIPT,
  ADMIN_TOTP_REPLACE_SCRIPT,
  activateAdminTotp,
  authenticatorSecret,
  consumeAdminSecondFactor,
  createRecoveryCodes,
  readAdminMfaSnapshot,
  replaceAdminTotp,
  resetAdminTotpForTests,
  setAdminTotpKeysForTests,
  setAdminTotpNowForTests,
  setAdminTotpRedisForTests,
  totpFor,
} from "../lib/admin-totp.ts";

const require = createRequire(import.meta.url);
const Redis = require("ioredis");
const redis = new Redis("redis://127.0.0.1:6398", {
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  retryStrategy(times) {
    return times > 2 ? null : 100;
  },
});
redis.on("error", () => undefined);

const epochA = "4503599627370496";
const epochB = "4503599627370512";
const epochC = "4503599627370528";
const epochD = "4503599627370544";
const recordKey = `${ADMIN_TOTP_KEY_NAME}:concurrency`;
const policyKey = `${ADMIN_MFA_POLICY_KEY}:concurrency`;
const durableRecord = `${ADMIN_TOTP_KEY_NAME}:durability`;
const durablePolicy = `${ADMIN_MFA_POLICY_KEY}:durability`;

function run(script, args) {
  return redis.eval(script, 2, recordKey, policyKey, ...args);
}

await redis.del(recordKey, policyKey, durableRecord, durablePolicy);
const enrollments = await Promise.all(Array.from({ length: 8 }, () => run(
  ADMIN_TOTP_ACTIVATE_SCRIPT,
  ["cipher", "iv", "tag", "keyid", "100", epochA, "hash-a", "hash-b"],
)));
assert.equal(enrollments.filter((value) => Number(value) === Number(epochA)).length, 1);
assert.equal(await redis.hget(policyKey, "enforced"), "1");
assert.equal(await redis.hget(policyKey, "generation"), epochA);

const sameStep = await Promise.all(Array.from({ length: 12 }, () => run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochA, "104"])));
assert.equal(sameStep.filter((value) => Number(value) === 1).length, 1);
const repeated = await Promise.all(Array.from({ length: 12 }, () => run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochA, "104"])));
assert.equal(repeated.filter((value) => Number(value) === 1).length, 0);

const recovery = await Promise.all(Array.from({ length: 12 }, () => run(ADMIN_TOTP_RECOVERY_SCRIPT, [epochA, "hash-a"])));
assert.equal(recovery.filter((value) => Number(value) === 1).length, 1);
assert.equal(await redis.hget(recordKey, "recovery:hash-a"), null);
assert.equal(Number(await run(ADMIN_TOTP_RECOVERY_SCRIPT, [epochA, "hash-b"])), 1);
assert.equal(Number(await run(ADMIN_TOTP_RECOVERY_SCRIPT, [epochA, "hash-b"])), 0);

const raced = await Promise.all([
  ...Array.from({ length: 12 }, () => run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochA, "130"])),
  run(ADMIN_TOTP_REPLACE_SCRIPT, [epochA, "cipher-new", "iv-new", "tag-new", "keyid", "140", epochB, "hash-new"]),
]);
const replacedGeneration = epochB;
assert.equal(await redis.hget(recordKey, "generation"), replacedGeneration);
assert.equal(await redis.hget(policyKey, "generation"), replacedGeneration);
assert.equal(await redis.hget(recordKey, "secret"), "cipher-new");
assert.equal(await redis.hget(recordKey, "recovery:hash-new"), "1");
assert.equal(await redis.hget(recordKey, "recovery:hash-a"), null);
const stale = await Promise.all(Array.from({ length: 12 }, () => run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochA, "180"])));
assert.equal(stale.filter((value) => Number(value) === 1).length, 0);
const current = await Promise.all(Array.from({ length: 12 }, () => run(ADMIN_TOTP_ACCEPT_SCRIPT, [replacedGeneration, "180"])));
assert.equal(current.filter((value) => Number(value) === 1).length, 1);
assert.equal(raced.filter((value) => Number(value) === 1 || Number(value) === Number(replacedGeneration)).length >= 1, true);

await redis.del(recordKey);
const recovered = await Promise.all(Array.from({ length: 12 }, () => run(
  ADMIN_TOTP_ACTIVATE_SCRIPT,
  ["cipher-2", "iv-2", "tag-2", "keyid", "200", epochC, "hash-c"],
)));
const recoveredGeneration = epochC;
assert.equal(recovered.filter((value) => Number(value) === Number(recoveredGeneration)).length, 1);
assert.equal(await redis.hget(policyKey, "generation"), recoveredGeneration);
const staleAfterLoss = await Promise.all(Array.from({ length: 12 }, () => run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochA, "300"])));
assert.equal(staleAfterLoss.filter((value) => Number(value) === 1).length, 0);
await redis.del(recordKey, policyKey);
const afterWipe = await Promise.all(Array.from({ length: 12 }, () => run(
  ADMIN_TOTP_ACTIVATE_SCRIPT,
  ["cipher-3", "iv-3", "tag-3", "keyid", "210", epochD, "hash-d"],
)));
assert.equal(afterWipe.filter((value) => Number(value) === Number(epochD)).length, 1);
assert.equal(Number(await run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochA, "400"])), 0);
assert.equal(Number(await run(ADMIN_TOTP_ACCEPT_SCRIPT, [recoveredGeneration, "400"])), 0);
await redis.del(policyKey);
assert.equal(Number(await run(ADMIN_TOTP_ACCEPT_SCRIPT, [epochD, "410"])), 0);
assert.equal(Number(await run(ADMIN_TOTP_REPLACE_SCRIPT, [epochD, "c", "i", "t", "k", "500", epochC, "h"])), 0);

const now = 1_700_000_030_000;
const env = {
  NODE_ENV: "development",
  MIAHA_TOTP_TEST: "1",
  ADMIN_TOTP_KEY: Buffer.alloc(32, 7).toString("base64"),
  ADMIN_EMAIL: "admin.hash-check@example.test",
};
const wrapper = {
  eval(script, keys, args) {
    return redis.eval(script, keys.length, ...keys, ...args);
  },
};
resetAdminTotpForTests();
setAdminTotpNowForTests(now);
setAdminTotpKeysForTests({ record: durableRecord, policy: durablePolicy });
setAdminTotpRedisForTests(wrapper);
const secret = authenticatorSecret();
const firstCode = totpFor(secret, "admin").generate({ timestamp: now });
const first = await activateAdminTotp({ env, redis: wrapper, secret, code: firstCode, recoveryCodes: createRecoveryCodes(), now });
assert.equal(first.ok, true);
const firstGeneration = first.generation;
assert.equal(firstGeneration >= 4_503_599_627_370_496, true);
const enrolled = await readAdminMfaSnapshot(env);
assert.equal(adminMfaAllows("admin", firstGeneration, enrolled), true);
await redis.del(durableRecord);
const deleted = await readAdminMfaSnapshot(env);
assert.deepEqual(deleted, { required: true, generation: null, unavailable: true });
assert.equal(adminMfaAllows("admin", firstGeneration, deleted), false);
assert.equal((await consumeAdminSecondFactor(firstCode, env)).ok, false);
const secondSecret = authenticatorSecret();
const second = await activateAdminTotp({
  env,
  redis: wrapper,
  secret: secondSecret,
  code: totpFor(secondSecret, "admin").generate({ timestamp: now }),
  recoveryCodes: createRecoveryCodes(),
  now,
});
assert.equal(second.ok, true);
assert.notEqual(second.generation, firstGeneration);
const restored = await readAdminMfaSnapshot(env);
assert.equal(adminMfaAllows("admin", firstGeneration, restored), false);
assert.equal(adminMfaAllows("admin", second.generation, restored), true);
await redis.del(durableRecord, durablePolicy);
assert.equal((await readAdminMfaSnapshot({ ...env, NODE_ENV: "production", MIAHA_TOTP_TEST: "1" })).unavailable, true);
assert.equal((await readAdminMfaSnapshot({ NODE_ENV: "development" })).unavailable, true);
assert.deepEqual(await readAdminMfaSnapshot(env), { required: false, generation: null, unavailable: false });
const thirdSecret = authenticatorSecret();
const third = await activateAdminTotp({
  env,
  redis: wrapper,
  secret: thirdSecret,
  code: totpFor(thirdSecret, "admin").generate({ timestamp: now }),
  recoveryCodes: createRecoveryCodes(),
  now,
});
assert.equal(third.ok, true);
assert.notEqual(third.generation, firstGeneration);
assert.notEqual(third.generation, second.generation);
const afterLoss = await readAdminMfaSnapshot(env);
assert.equal(adminMfaAllows("admin", firstGeneration, afterLoss), false);
assert.equal(adminMfaAllows("admin", second.generation, afterLoss), false);
assert.equal(adminMfaAllows("admin", third.generation, afterLoss), true);
await redis.del(durablePolicy);
const missingPolicy = await readAdminMfaSnapshot(env);
assert.equal(missingPolicy.unavailable, true);
assert.equal((await replaceAdminTotp({
  env,
  redis: wrapper,
  expectedGeneration: third.generation,
  secret: authenticatorSecret(),
  code: "000000",
  recoveryCodes: createRecoveryCodes(),
  now,
})).ok, false);

const down = new Redis("redis://127.0.0.1:6399", {
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  retryStrategy(times) {
    return times > 2 ? null : 100;
  },
});
down.on("error", () => undefined);
setAdminTotpRedisForTests({
  eval(script, keys, args) {
    return down.eval(script, keys.length, ...keys, ...args);
  },
});
const outage = await readAdminMfaSnapshot(env);
assert.equal(outage.unavailable, true);
assert.equal((await consumeAdminSecondFactor(firstCode, env)).ok, false);
down.disconnect();

await redis.del(recordKey, policyKey, durableRecord, durablePolicy);
resetAdminTotpForTests();
await redis.quit();
console.log(JSON.stringify({
  redis: "127.0.0.1:6398",
  activationWinners: 1,
  sameStepWinners: 1,
  repeatedStepWinners: 0,
  recoveryWinners: 1,
  replacementDuringLogin: true,
  staleGenerationWinners: 0,
  currentGenerationWinners: 1,
  recordLossRecoveryGeneration: Number(recoveredGeneration),
  bothKeysDeleted: true,
  previousGenerationRejected: true,
  missingPolicyRejected: true,
  redisOutageRejected: true,
}));
