import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const bin = "C:/Program Files/PostgreSQL/16/bin";
const dataDir = "C:/Users/attaf/AppData/Local/Temp/miaha-phase7-pg";
const secretFile = "C:/Users/attaf/AppData/Local/Temp/miaha-phase7-db.json";
const sqlFile = fileURLToPath(new URL("../sql/phase7-ledger.sql", import.meta.url));
const adapterFile = fileURLToPath(new URL("../sql/phase7-adapter.sql", import.meta.url));
const port = "5437";

if (dataDir.toLowerCase().includes("program files")) {
  console.error("Refusing to use the existing PostgreSQL data directory");
  process.exit(1);
}

function command(name) {
  return `${bin}/${name}.exe`;
}

function run(file, args, env = {}) {
  appendFileSync("C:/Users/attaf/AppData/Local/Temp/miaha-phase7-setup.log", `run ${file} ${args[0] ?? ""}\n`);
  const result = spawnSync(file, args, {
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 20000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) {
    appendFileSync("C:/Users/attaf/AppData/Local/Temp/miaha-phase7-setup.log", `fail ${(result.stderr || result.stdout || "no output").slice(0, 500)}\n`);
    console.error(result.stderr || result.stdout || `${file} failed`);
    process.exit(result.status || 1);
  }
  return result.stdout ?? "";
}

function secrets() {
  if (existsSync(secretFile)) return JSON.parse(readFileSync(secretFile, "utf8"));
  const migratorPassword = randomBytes(18).toString("hex");
  const appPassword = randomBytes(18).toString("hex");
  const readerPassword = randomBytes(18).toString("hex");
  const created = {
    migratorPassword,
    appPassword,
    readerPassword,
    inspectToken: randomBytes(18).toString("hex"),
    appUrl: `postgresql://miaha_phase7_app:${appPassword}@127.0.0.1:${port}/miaha_phase7`,
    readerUrl: `postgresql://miaha_phase7_reader:${readerPassword}@127.0.0.1:${port}/miaha_phase7`,
    migratorUrl: `postgresql://miaha_phase7_migrator:${migratorPassword}@127.0.0.1:${port}/miaha_phase7`,
    adapterAppUrl: `postgresql://miaha_phase7_app:${appPassword}@127.0.0.1:${port}/miaha_phase7_adapter`,
    adapterReaderUrl: `postgresql://miaha_phase7_reader:${readerPassword}@127.0.0.1:${port}/miaha_phase7_adapter`,
  };
  writeFileSync(secretFile, JSON.stringify(created));
  return created;
}

const local = secrets();
if (!local.adapterAppUrl) {
  local.adapterAppUrl = `postgresql://miaha_phase7_app:${local.appPassword}@127.0.0.1:${port}/miaha_phase7_adapter`;
  local.adapterReaderUrl = `postgresql://miaha_phase7_reader:${local.readerPassword}@127.0.0.1:${port}/miaha_phase7_adapter`;
  writeFileSync(secretFile, JSON.stringify(local));
}
const env = { PGPASSWORD: local.migratorPassword, PGHOST: "127.0.0.1", PGPORT: port };

if (!existsSync(`${dataDir}/PG_VERSION`)) {
  const passwordFile = `${dataDir}-migrator.txt`;
  writeFileSync(passwordFile, `${local.migratorPassword}\n`);
  run(command("initdb"), ["-D", dataDir, "-U", "miaha_phase7_migrator", "-A", "scram-sha-256", "--pwfile", passwordFile, "-E", "UTF8", "--locale=C"]);
  writeFileSync(`${dataDir}/postgresql.conf`, `listen_addresses = '127.0.0.1'\nport = ${port}\n`, { flag: "a" });
  writeFileSync(`${dataDir}/pg_hba.conf`, [
    "host miaha_phase7,postgres miaha_phase7_migrator 127.0.0.1/32 scram-sha-256",
    "host miaha_phase7 miaha_phase7_app 127.0.0.1/32 scram-sha-256",
    "host miaha_phase7 miaha_phase7_reader 127.0.0.1/32 scram-sha-256",
    "host miaha_phase7_adapter miaha_phase7_migrator 127.0.0.1/32 scram-sha-256",
    "host miaha_phase7_adapter miaha_phase7_app 127.0.0.1/32 scram-sha-256",
    "host miaha_phase7_adapter miaha_phase7_reader 127.0.0.1/32 scram-sha-256",
    "",
  ].join("\n"));
}

const ready = spawnSync(command("pg_isready"), ["-h", "127.0.0.1", "-p", port], { encoding: "utf8" });
if (ready.status !== 0) {
  run(command("pg_ctl"), ["-D", dataDir, "-l", `${dataDir}.log`, "-o", `-p ${port}`, "start"]);
}

const roleSql = `
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'miaha_phase7_app') THEN
    CREATE ROLE miaha_phase7_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${local.appPassword}';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'miaha_phase7_reader') THEN
    CREATE ROLE miaha_phase7_reader LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT PASSWORD '${local.readerPassword}';
  END IF;
END $$;
`;
const psql = ["-h", "127.0.0.1", "-p", port, "-U", "miaha_phase7_migrator"];
const databases = run(command("psql"), [...psql, "-d", "postgres", "-tAc", "SELECT datname FROM pg_database WHERE datname = 'miaha_phase7'"], env);
if (!databases.includes("miaha_phase7")) {
  run(command("psql"), [...psql, "-d", "postgres", "-c", "CREATE DATABASE miaha_phase7"], env);
}
run(command("psql"), [...psql, "-d", "postgres", "-c", roleSql], env);
const present = run(command("psql"), [...psql, "-d", "miaha_phase7", "-tAc", "SELECT to_regclass('ledger.\"order\"')"], env);
if (!present.includes("ledger.")) {
  run(command("psql"), [...psql, "-d", "miaha_phase7", "-v", "ON_ERROR_STOP=1", "-f", sqlFile], env);
}
run(command("psql"), [...psql, "-d", "miaha_phase7", "-v", "ON_ERROR_STOP=1", "-c", `
CREATE OR REPLACE FUNCTION ledger.reject_audit_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit records are append-only';
END $$;
DROP TRIGGER IF EXISTS audit_append_only ON ledger.audit;
CREATE TRIGGER audit_append_only
  BEFORE UPDATE OR DELETE ON ledger.audit
  FOR EACH ROW EXECUTE FUNCTION ledger.reject_audit_change();
`], env);
const hbaPath = `${dataDir}/pg_hba.conf`;
const hba = readFileSync(hbaPath, "utf8");
if (!hba.includes("miaha_phase7_adapter")) {
  writeFileSync(hbaPath, `${hba.trim()}\nhost miaha_phase7_adapter miaha_phase7_migrator 127.0.0.1/32 scram-sha-256\nhost miaha_phase7_adapter miaha_phase7_app 127.0.0.1/32 scram-sha-256\nhost miaha_phase7_adapter miaha_phase7_reader 127.0.0.1/32 scram-sha-256\n`);
  run(command("psql"), [...psql, "-d", "postgres", "-c", "SELECT pg_reload_conf()"], env);
}
const adapterDatabases = run(command("psql"), [...psql, "-d", "postgres", "-tAc", "SELECT datname FROM pg_database WHERE datname = 'miaha_phase7_adapter'"], env);
if (!adapterDatabases.includes("miaha_phase7_adapter")) {
  run(command("psql"), [...psql, "-d", "postgres", "-c", "CREATE DATABASE miaha_phase7_adapter"], env);
}
run(command("psql"), [...psql, "-d", "miaha_phase7_adapter", "-v", "ON_ERROR_STOP=1", "-f", adapterFile], env);
const fixture = {
  baseUrl: "http://localhost:3121",
  inspectHeader: "x-ledger-inspect",
  inspectToken: local.inspectToken,
  readerUrl: local.readerUrl,
  adapterReaderUrl: local.adapterReaderUrl,
  webhookSecretFile: "C:/Users/attaf/AppData/Local/Temp/miaha-3121-local.json",
  webhookSecretField: "webhook",
  cronSecretField: "cron",
};
writeFileSync("C:/Users/attaf/AppData/Local/Temp/miaha-phase7-monitor.json", JSON.stringify(fixture));
console.log("phase7 database ready on 127.0.0.1:5437/miaha_phase7");
