/**
 * HTTP authorization checks for job, service, and visit mutations.
 * Uses fictional records in a temporary data directory. Does not use ports 3108 or 3109.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode } from "next-auth/jwt";
import { stopProcessTree } from "./stop-process-tree.mjs";

const PORT = 3111;
const SECRET = "api-auth-test-secret-not-for-production-use";
const BASE = `http://127.0.0.1:${PORT}`;
const now = Math.floor(Date.now() / 1000);

const results = [];
function record(name, pass, observed) {
  results.push({ name, pass: pass ? "PASS" : "FAIL", observed });
  console.log(`${pass ? "PASS" : "FAIL"} ${name} — ${observed}`);
}

function cookie(token) {
  return `next-auth.session-token=${token}`;
}

async function tokenFor(claims) {
  return encode({ token: claims, secret: SECRET, maxAge: 3600 });
}

async function call(path, token, options = {}) {
  const headers = { ...(options.headers ?? {}) };
  if (token) headers.cookie = cookie(token);
  const res = await fetch(`${BASE}${path}`, { ...options, headers, redirect: "manual" });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: res.status, json, text };
}

const dataDir = mkdtempSync(join(tmpdir(), "miaha-api-auth-"));
mkdirSync(dataDir, { recursive: true });

const jobs = [
  {
    id: "job-fictional-a",
    title: "Fictional Listing A",
    company: "Fictional Market",
    location: "Testville",
    type: "full-time",
    category: "Other",
    description: "Fixture A",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "job-fictional-b",
    title: "Fictional Listing B",
    company: "Fictional Market",
    location: "Testville",
    type: "contract",
    category: "Other",
    description: "Fixture B",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
];
const services = [
  {
    id: "service-fictional-a",
    trade: "Guide",
    businessName: "Fictional Service A",
    description: "Fixture A",
    phone: "+1 555-0191",
    email: "service-a@example.test",
    location: "Testville",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  {
    id: "service-fictional-b",
    trade: "Guide",
    businessName: "Fictional Service B",
    description: "Fixture B",
    phone: "+1 555-0192",
    email: "service-b@example.test",
    location: "Testville",
    createdAt: "2026-01-01T00:00:00.000Z",
  },
];
writeFileSync(join(dataDir, "jobs.json"), JSON.stringify(jobs, null, 2));
writeFileSync(join(dataDir, "services.json"), JSON.stringify(services, null, 2));
writeFileSync(join(dataDir, "products.json"), "[]");
writeFileSync(join(dataDir, "orders.json"), "[]");
writeFileSync(
  join(dataDir, "sellers.json"),
  JSON.stringify(
    [
      {
        id: "seller-a",
        name: "Ada Example",
        email: "ada.seller@example.test",
        passwordHash: "not-used",
        businessName: "Ada Fictional Shop",
        phone: "",
        status: "approved",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
      {
        id: "seller-b",
        name: "Ben Example",
        email: "ben.seller@example.test",
        passwordHash: "not-used",
        businessName: "Ben Fictional Shop",
        phone: "",
        status: "approved",
        createdAt: "2026-01-01T00:00:00.000Z",
      },
    ],
    null,
    2
  )
);
writeFileSync(
  join(dataDir, "visits.json"),
  JSON.stringify(
    [
      {
        id: "visit-fictional",
        createdAt: "2026-01-01T00:00:00.000Z",
        city: "Testville",
        country: "Testland",
      },
    ],
    null,
    2
  )
);
writeFileSync(join(dataDir, "admin-credential-version"), "isolated-v1");

const adminGen = randomUUID();
const sellerAGen = randomUUID();
const sellerBGen = randomUUID();
const adminSid = randomUUID();
const sellerASid = randomUUID();
const sellerBSid = randomUUID();
const revokedSid = randomUUID();
const sessions = {
  accounts: {
    "admin:1": adminGen,
    "seller:seller-a": sellerAGen,
    "seller:seller-b": sellerBGen,
  },
  retiredAdminVersions: [],
  sessions: [
    {
      sid: adminSid,
      accountId: "admin:1",
      role: "admin",
      loginAt: now,
      expiresAt: now + 3600,
      revokedAt: 0,
      generation: adminGen,
      credentialVersion: "isolated-v1",
    },
    {
      sid: sellerASid,
      accountId: "seller:seller-a",
      role: "seller",
      loginAt: now,
      expiresAt: now + 3600,
      revokedAt: 0,
      generation: sellerAGen,
      credentialVersion: null,
    },
    {
      sid: sellerBSid,
      accountId: "seller:seller-b",
      role: "seller",
      loginAt: now,
      expiresAt: now + 3600,
      revokedAt: 0,
      generation: sellerBGen,
      credentialVersion: null,
    },
    {
      sid: revokedSid,
      accountId: "admin:1",
      role: "admin",
      loginAt: now,
      expiresAt: now + 3600,
      revokedAt: now,
      generation: adminGen,
      credentialVersion: "isolated-v1",
    },
  ],
};
writeFileSync(join(dataDir, "sessions.json"), JSON.stringify(sessions));

const env = { ...process.env };
for (const key of [
  "KV_REST_API_URL",
  "KV_REST_API_TOKEN",
  "UPSTASH_REDIS_REST_URL",
  "UPSTASH_REDIS_REST_TOKEN",
  "kv_REST_API_URL",
  "kv_REST_API_TOKEN",
  "STORAGE_REST_API_URL",
  "STORAGE_REST_API_TOKEN",
  "REDIS_REST_API_URL",
  "REDIS_REST_API_TOKEN",
  "REDIS_URL",
  "REDIS_TOKEN",
  "KV_REDIS_URL",
  "kv_REDIS_URL",
  "kv_REDIS_TOKEN",
  "STRIPE_SECRET_KEY",
  "STRIPE_WEBHOOK_SECRET",
  "ALLOW_LIVE_PAYMENTS",
  "ALLOW_DEV_SELLER",
  "RESEND_API_KEY",
]) {
  env[key] = "";
}
env.MIAHA_DATA_DIR = dataDir;
env.MIAHA_DIST_DIR = ".next-integration";
env.MIAHA_SESSION_TEST = "1";
env.MIAHA_SESSION_ABSOLUTE_SECONDS = "3600";
env.MIAHA_SESSION_IDLE_SECONDS = "300";
env.NEXTAUTH_SECRET = SECRET;
env.NEXTAUTH_URL = BASE;
env.ADMIN_EMAIL = "admin.fictional@example.test";
env.ADMIN_PASSWORD = "fictional-admin-password";

const nextBin = join(process.cwd(), "node_modules", "next", "dist", "bin", "next");
const server = spawn(process.execPath, [nextBin, "dev", "-p", String(PORT), "-H", "127.0.0.1"], {
  cwd: process.cwd(),
  env,
  windowsHide: true,
  stdio: ["ignore", "pipe", "pipe"],
});
let serverLog = "";
server.stdout.on("data", (chunk) => {
  serverLog += chunk.toString();
});
server.stderr.on("data", (chunk) => {
  serverLog += chunk.toString();
});

function readJobs() {
  return JSON.parse(readFileSync(join(dataDir, "jobs.json"), "utf8"));
}
function readServices() {
  return JSON.parse(readFileSync(join(dataDir, "services.json"), "utf8"));
}

try {
  let ready = false;
  for (let i = 0; i < 180; i++) {
    try {
      const res = await fetch(`${BASE}/api/jobs`, { redirect: "manual" });
      if (res.status === 200) {
        ready = true;
        await res.text();
        break;
      }
    } catch {
      /* still starting */
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  if (!ready) throw new Error(`Local server did not start.\n${serverLog.slice(-2000)}`);

  const admin = await tokenFor({
    id: "1",
    role: "admin",
    sub: "1",
    sid: adminSid,
    loginAt: now,
    lastActive: now,
    email: "admin.fictional@example.test",
    name: "Admin",
  });
  const sellerA = await tokenFor({
    id: "seller-a",
    role: "seller",
    sub: "seller-a",
    sid: sellerASid,
    loginAt: now,
    lastActive: now,
    email: "ada.seller@example.test",
    name: "Ada Example",
  });
  const sellerB = await tokenFor({
    id: "seller-b",
    role: "seller",
    sub: "seller-b",
    sid: sellerBSid,
    loginAt: now,
    lastActive: now,
    email: "ben.seller@example.test",
    name: "Ben Example",
  });
  const revoked = await tokenFor({
    id: "1",
    role: "admin",
    sub: "1",
    sid: revokedSid,
    loginAt: now,
    lastActive: now,
  });
  const unregistered = await tokenFor({
    id: "1",
    role: "admin",
    sub: "1",
    sid: randomUUID(),
    loginAt: now,
    lastActive: now,
  });

  const publicJobs = await call("/api/jobs");
  record(
    "Public job list stays available",
    publicJobs.status === 200 && Array.isArray(publicJobs.json) && publicJobs.json.some((job) => job.id === "job-fictional-a"),
    `status ${publicJobs.status}`
  );

  const anonJob = await call("/api/jobs/job-fictional-a", null, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Anonymous rewrite" }),
  });
  const anonDelete = await call("/api/jobs/job-fictional-a", null, { method: "DELETE" });
  const anonService = await call("/api/services/service-fictional-a", null, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ businessName: "Anonymous rewrite" }),
  });
  const anonServiceDelete = await call("/api/services/service-fictional-a", null, { method: "DELETE" });
  const anonVisits = await call("/api/visits");
  record(
    "Anonymous mutations and visits",
    [anonJob, anonDelete, anonService, anonServiceDelete, anonVisits].every((item) => item.status === 401) &&
      !anonVisits.text.includes("Testville"),
    `job ${anonJob.status} delete ${anonDelete.status} service ${anonService.status} service-delete ${anonServiceDelete.status} visits ${anonVisits.status}`
  );

  const sellerAJob = await call("/api/jobs/job-fictional-b", sellerA, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Seller A rewrite" }),
  });
  const sellerBJob = await call("/api/jobs/job-fictional-a", sellerB, {
    method: "DELETE",
  });
  const sellerAService = await call("/api/services/service-fictional-b", sellerA, {
    method: "DELETE",
  });
  const sellerBService = await call("/api/services/service-fictional-a", sellerB, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ businessName: "Seller B rewrite" }),
  });
  const sellerAVisits = await call("/api/visits", sellerA);
  const sellerBVisits = await call("/api/visits", sellerB);
  const jobsAfterSellers = readJobs();
  const servicesAfterSellers = readServices();
  record(
    "Seller A and Seller B cannot modify either record",
    [sellerAJob, sellerBJob, sellerAService, sellerBService, sellerAVisits, sellerBVisits].every((item) => item.status === 403) &&
      jobsAfterSellers.find((job) => job.id === "job-fictional-a").title === "Fictional Listing A" &&
      jobsAfterSellers.find((job) => job.id === "job-fictional-b").title === "Fictional Listing B" &&
      servicesAfterSellers.find((service) => service.id === "service-fictional-a").businessName === "Fictional Service A" &&
      servicesAfterSellers.find((service) => service.id === "service-fictional-b").businessName === "Fictional Service B" &&
      !sellerAVisits.text.includes("Testville") &&
      !sellerBVisits.text.includes("Testville"),
    `A job ${sellerAJob.status} B job-delete ${sellerBJob.status} A service-delete ${sellerAService.status} B service ${sellerBService.status} visits ${sellerAVisits.status}/${sellerBVisits.status}`
  );

  const missingSeller = await call("/api/jobs/missing-fictional", sellerA, { method: "DELETE" });
  record("Seller receives 403 even when the id is absent", missingSeller.status === 403, `status ${missingSeller.status}`);

  const adminJob = await call("/api/jobs/job-fictional-a", admin, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Administrator revision", id: "stolen-id" }),
  });
  const adminService = await call("/api/services/service-fictional-a", admin, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ businessName: "Administrator Service Revision" }),
  });
  const afterAdmin = readJobs();
  const revised = afterAdmin.find((job) => job.id === "job-fictional-a");
  record(
    "Administrator can revise a fictional job without changing its id",
    adminJob.status === 200 && adminService.status === 200 && revised.title === "Administrator revision" && revised.id === "job-fictional-a" && afterAdmin.some((job) => job.id === "job-fictional-b"),
    `job ${adminJob.status} service ${adminService.status} title ${revised?.title ?? "missing"}`
  );

  const sellerAfter = await call("/api/jobs/job-fictional-a", sellerB, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Seller overwrite" }),
  });
  const stillRevised = readJobs().find((job) => job.id === "job-fictional-a");
  record(
    "Seller B cannot overwrite the administrator revision",
    sellerAfter.status === 403 && stillRevised.title === "Administrator revision",
    `status ${sellerAfter.status} title ${stillRevised.title}`
  );

  const adminDelete = await call("/api/jobs/job-fictional-b", admin, { method: "DELETE" });
  const serviceDelete = await call("/api/services/service-fictional-b", admin, { method: "DELETE" });
  const remainingJobs = readJobs();
  const remainingServices = readServices();
  record(
    "Administrator delete removes only the selected fictional record",
    adminDelete.status === 200 &&
      serviceDelete.status === 200 &&
      !remainingJobs.some((job) => job.id === "job-fictional-b") &&
      remainingJobs.some((job) => job.id === "job-fictional-a") &&
      !remainingServices.some((service) => service.id === "service-fictional-b") &&
      remainingServices.some((service) => service.id === "service-fictional-a"),
    `job ${adminDelete.status} service ${serviceDelete.status}`
  );

  const missingAdmin = await call("/api/jobs/missing-fictional", admin, { method: "DELETE" });
  record("Administrator receives 404 for an absent job", missingAdmin.status === 404, `status ${missingAdmin.status}`);

  const visits = await call("/api/visits", admin);
  record(
    "Administrator can read fictional visits",
    visits.status === 200 && visits.text.includes("Testville"),
    `status ${visits.status}`
  );

  const revokedCall = await call("/api/jobs/job-fictional-a", revoked, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: "Revoked rewrite" }),
  });
  const unregisteredCall = await call("/api/visits", unregistered);
  const titleAfterInvalid = readJobs().find((job) => job.id === "job-fictional-a").title;
  record(
    "Revoked and unregistered administrator tokens are rejected",
    revokedCall.status === 401 && unregisteredCall.status === 401 && titleAfterInvalid === "Administrator revision",
    `revoked ${revokedCall.status} unregistered ${unregisteredCall.status}`
  );

  const failed = results.filter((item) => item.pass === "FAIL");
  console.log(`RESULTS ${results.length - failed.length}/${results.length}`);
  if (failed.length) process.exitCode = 1;
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await stopProcessTree(server);
  rmSync(dataDir, { recursive: true, force: true });
}
