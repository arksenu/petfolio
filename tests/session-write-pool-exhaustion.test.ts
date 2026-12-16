import { afterAll, beforeAll, expect, test } from "vitest";
import mysql from "mysql2/promise";
import type { RowDataPacket } from "mysql2";

/**
 * Security property: one ordinary signed-in account cannot occupy every
 * connection in the shared pool by repeating authenticated API calls, so
 * another account's call still completes.
 *
 * The trigger only stretches an in-flight update of the attacker's row so
 * the pool checkout is observable. It is not part of the product.
 */

const databaseUrl = "mysql://petfolio@127.0.0.1:3306/petfolio_dos";
const port = "18765";
const base = `http://127.0.0.1:${port}`;
const attackerOpenId = "ordinary-attacker";
const victimOpenId = "ordinary-victim";
const holdSeconds = 5;
const victimBudgetMs = 1000;

process.env.DATABASE_URL = databaseUrl;
process.env.JWT_SECRET = "placeholder-not-a-secret";
process.env.VITE_APP_ID = "petfolio-test";
process.env.PORT = port;
process.env.OWNER_OPEN_ID = "";
process.env.OAUTH_SERVER_URL = "";

type CallResult = {
  ok: boolean;
  status: number;
  body: string;
};

type Entry = {
  name: string;
  call: (token: string, timeoutMs: number, transport: "bearer" | "cookie") => Promise<CallResult>;
};

let monitor: mysql.Connection;
let attackerToken = "";
let victimToken = "";
let poolLimit = 0;

const schemaStatements = [
  `DROP TRIGGER IF EXISTS session_write_holds_connection`,
  `DROP TABLE IF EXISTS session_write_hold`,
  `DROP TABLE IF EXISTS messageAttachments`,
  `DROP TABLE IF EXISTS conciergeMessages`,
  `DROP TABLE IF EXISTS conciergeRequests`,
  `DROP TABLE IF EXISTS medications`,
  `DROP TABLE IF EXISTS vetProviders`,
  `DROP TABLE IF EXISTS weightHistory`,
  `DROP TABLE IF EXISTS reminders`,
  `DROP TABLE IF EXISTS vaccinations`,
  `DROP TABLE IF EXISTS petDocuments`,
  `DROP TABLE IF EXISTS pets`,
  `DROP TABLE IF EXISTS users`,
  `CREATE TABLE session_write_hold (
    id INT PRIMARY KEY,
    enabled TINYINT NOT NULL
  )`,
  `INSERT INTO session_write_hold (id, enabled) VALUES (1, 0)`,
  `CREATE TABLE users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    openId VARCHAR(64) NOT NULL UNIQUE,
    name TEXT,
    email VARCHAR(320),
    loginMethod VARCHAR(64),
    role ENUM('user','admin') NOT NULL DEFAULT 'user',
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    lastSignedIn TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE pets (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    userId INT NOT NULL,
    name VARCHAR(255) NOT NULL,
    species VARCHAR(64) NOT NULL,
    breed VARCHAR(255),
    dateOfBirth TIMESTAMP NULL,
    weight DECIMAL(10,2),
    weightUnit VARCHAR(10) DEFAULT 'lb',
    photoUri TEXT,
    microchipNumber VARCHAR(64),
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE petDocuments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    petId INT NOT NULL,
    userId INT NOT NULL,
    title VARCHAR(255) NOT NULL,
    category VARCHAR(64) NOT NULL,
    date TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    fileUri TEXT,
    fileType VARCHAR(32) DEFAULT 'image',
    fileName VARCHAR(255),
    notes TEXT,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE vaccinations (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    petId INT NOT NULL,
    userId INT NOT NULL,
    name VARCHAR(255) NOT NULL,
    dateAdministered TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    expirationDate TIMESTAMP NULL,
    veterinarian VARCHAR(255),
    notes TEXT,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE reminders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    petId INT NOT NULL,
    userId INT NOT NULL,
    title VARCHAR(255) NOT NULL,
    date TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    time VARCHAR(10),
    isEnabled TINYINT(1) NOT NULL DEFAULT 1,
    notificationId VARCHAR(64),
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE weightHistory (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    petId INT NOT NULL,
    userId INT NOT NULL,
    weight DECIMAL(10,2) NOT NULL,
    weightUnit VARCHAR(10) NOT NULL DEFAULT 'lb',
    date TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    notes TEXT,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE conciergeRequests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    userId INT NOT NULL,
    petLocalId VARCHAR(64),
    petName VARCHAR(255),
    status VARCHAR(32) NOT NULL DEFAULT 'active',
    preview TEXT,
    messageCount INT NOT NULL DEFAULT 1,
    assignedTo INT,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE conciergeMessages (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    requestId INT NOT NULL,
    userId INT NOT NULL,
    senderType VARCHAR(32) NOT NULL DEFAULT 'user',
    messageType VARCHAR(32) NOT NULL DEFAULT 'text',
    content TEXT NOT NULL,
    audioUrl TEXT,
    audioDuration INT,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE messageAttachments (
    id INT AUTO_INCREMENT PRIMARY KEY,
    messageId INT NOT NULL,
    requestId INT NOT NULL,
    fileKey VARCHAR(512) NOT NULL,
    url TEXT NOT NULL,
    filename VARCHAR(255) NOT NULL,
    mimeType VARCHAR(128) NOT NULL,
    size INT NOT NULL,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE vetProviders (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    userId INT NOT NULL,
    petLocalId VARCHAR(64) NOT NULL,
    clinicName VARCHAR(255) NOT NULL,
    phone VARCHAR(32),
    address TEXT,
    providerType VARCHAR(32) NOT NULL DEFAULT 'primary_vet',
    notes TEXT,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `CREATE TABLE medications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    localId VARCHAR(64) NOT NULL,
    petId INT NOT NULL,
    userId INT NOT NULL,
    petLocalId VARCHAR(64) NOT NULL,
    name VARCHAR(255) NOT NULL,
    dosage VARCHAR(255) NOT NULL,
    frequency VARCHAR(64) NOT NULL,
    instructions TEXT,
    startDate TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    endDate TIMESTAMP NULL,
    isOngoing TINYINT(1) NOT NULL DEFAULT 1,
    pillsRemaining INT,
    pillsPerRefill INT,
    refillReminderAt INT,
    doseLog JSON,
    createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`,
  `INSERT INTO users (openId, name, email, loginMethod, role, lastSignedIn) VALUES
    ('${attackerOpenId}', 'Ordinary Attacker', 'attacker@example.com', 'email', 'user', NOW()),
    ('${victimOpenId}', 'Ordinary Victim', 'victim@example.com', 'email', 'user', NOW())`,
];

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function authHeaders(token: string, transport: "bearer" | "cookie"): Record<string, string> {
  if (transport === "cookie") {
    return { cookie: `app_session_id=${token}` };
  }
  return { authorization: `Bearer ${token}` };
}

async function call(
  url: string,
  token: string,
  timeoutMs: number,
  transport: "bearer" | "cookie",
  init: RequestInit = {},
): Promise<CallResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      ...init,
      headers: {
        ...authHeaders(token, transport),
        ...(init.headers as Record<string, string> | undefined),
      },
      signal: controller.signal,
    });
    const body = await response.text();
    const failed = response.status !== 200 || body.includes('"error"');
    return { ok: !failed, status: response.status, body };
  } catch (error) {
    return { ok: false, status: 0, body: error instanceof Error ? error.name : "error" };
  } finally {
    clearTimeout(timer);
  }
}

function trpcGet(path: string, query = ""): Entry["call"] {
  return (token, timeoutMs, transport) =>
    call(`${base}/api/trpc/${path}${query}`, token, timeoutMs, transport);
}

function trpcPost(path: string, jsonBody: unknown): Entry["call"] {
  return (token, timeoutMs, transport) =>
    call(`${base}/api/trpc/${path}`, token, timeoutMs, transport, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: jsonBody }),
    });
}

const attacks: Entry[] = [
  {
    name: "GET /api/auth/me",
    call: (token, timeoutMs, transport) => call(`${base}/api/auth/me`, token, timeoutMs, transport),
  },
  {
    name: "POST /api/auth/session",
    call: (token, timeoutMs, transport) =>
      call(`${base}/api/auth/session`, token, timeoutMs, transport, { method: "POST" }),
  },
  { name: "trpc auth.me", call: trpcGet("auth.me") },
  { name: "trpc auth.logout", call: trpcPost("auth.logout", null) },
  { name: "trpc sync.getData", call: trpcGet("sync.getData") },
  { name: "trpc pets.list", call: trpcGet("pets.list") },
  { name: "trpc pets.delete", call: trpcPost("pets.delete", { localId: "missing-pet" }) },
  { name: "trpc documents.list", call: trpcGet("documents.list") },
  { name: "trpc concierge.listRequests", call: trpcGet("concierge.listRequests") },
  {
    name: "trpc system.health",
    call: trpcGet("system.health", `?input=${encodeURIComponent(JSON.stringify({ json: { timestamp: 1 } }))}`),
  },
];

const victimEntry: Entry = {
  name: "GET /api/auth/me",
  call: (token, timeoutMs, transport) => call(`${base}/api/auth/me`, token, timeoutMs, transport),
};

async function setHold(enabled: boolean) {
  await monitor.query("UPDATE session_write_hold SET enabled = ? WHERE id = 1", [enabled ? 1 : 0]);
}

async function sleepCount(): Promise<number> {
  const [rows] = await monitor.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM information_schema.processlist
     WHERE db = 'petfolio_dos' AND state = 'User sleep'`,
  );
  return Number(rows[0]?.n ?? 0);
}

async function attackerWritesInFlight(): Promise<number> {
  const [rows] = await monitor.query<RowDataPacket[]>(
    `SELECT COUNT(*) AS n FROM information_schema.processlist
     WHERE db = 'petfolio_dos'
       AND id <> CONNECTION_ID()
       AND (
         state IN ('User sleep', 'Update', 'Updating', 'Locked')
         OR info LIKE '%insert into \`users\`%'
         OR info LIKE '%DO SLEEP%'
       )`,
  );
  return Number(rows[0]?.n ?? 0);
}

async function processSnapshot(): Promise<string> {
  const [rows] = await monitor.query<RowDataPacket[]>(
    `SELECT id, state, LEFT(info, 120) AS info FROM information_schema.processlist
     WHERE db = 'petfolio_dos' AND command <> 'Sleep'`,
  );
  return JSON.stringify(rows);
}

async function releaseHeldWrites() {
  const [rows] = await monitor.query<RowDataPacket[]>(
    `SELECT id FROM information_schema.processlist
     WHERE db = 'petfolio_dos'
       AND id <> CONNECTION_ID()
       AND (
         state IN ('User sleep', 'Update', 'Updating', 'Locked')
         OR info LIKE '%insert into \`users\`%'
         OR info LIKE '%DO SLEEP%'
       )`,
  );
  for (const row of rows) {
    await monitor.query("KILL QUERY ?", [row.id]);
  }
}

beforeAll(async () => {
  const admin = await mysql.createConnection(databaseUrl);
  for (const statement of schemaStatements) {
    await admin.query(statement);
  }
  await admin.query(`
    CREATE TRIGGER session_write_holds_connection
    BEFORE UPDATE ON users
    FOR EACH ROW
    BEGIN
      IF NEW.openId = '${attackerOpenId}' AND (SELECT enabled FROM session_write_hold WHERE id = 1) = 1 THEN
        DO SLEEP(${holdSeconds});
      END IF;
    END
  `);
  await admin.end();

  monitor = await mysql.createConnection(databaseUrl);
  await import("../server/_core/index");

  let healthy = false;
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const response = await fetch(`${base}/api/health`);
      if (response.ok) {
        healthy = true;
        break;
      }
    } catch {
      // The listener is still starting.
    }
    await delay(100);
  }
  if (!healthy) {
    throw new Error("API server did not accept connections");
  }

  const { sdk } = await import("../server/_core/sdk");
  attackerToken = await sdk.createSessionToken(attackerOpenId, { name: "Ordinary Attacker" });
  victimToken = await sdk.createSessionToken(victimOpenId, { name: "Ordinary Victim" });

  const { getDb } = await import("../server/db");
  const db = await getDb();
  const client = (db as unknown as { $client?: { config?: { connectionLimit?: number } } } | null)?.$client;
  poolLimit = Number(client?.config?.connectionLimit ?? 0);
  if (!Number.isFinite(poolLimit) || poolLimit < 2) {
    throw new Error(`shared pool has no finite connection limit (saw ${poolLimit})`);
  }

  await setHold(false);
  for (const entry of attacks) {
    const transport = entry.name.includes("cookie") ? "cookie" : "bearer";
    const result = await entry.call(attackerToken, 3000, transport);
    if (!result.ok) {
      throw new Error(`${entry.name} did not succeed before the burst: ${result.status} ${result.body.slice(0, 240)}`);
    }
  }
  const victimReady = await victimEntry.call(victimToken, 3000, "bearer");
  if (!victimReady.ok || !victimReady.body.includes(victimOpenId)) {
    throw new Error(`victim sign-in check failed: ${victimReady.status} ${victimReady.body.slice(0, 240)}`);
  }

  await setHold(true);
  const probeConnection = await mysql.createConnection(databaseUrl);
  const probe = probeConnection.query(
    "INSERT INTO users (openId, lastSignedIn) VALUES (?, NOW()) ON DUPLICATE KEY UPDATE lastSignedIn = NOW()",
    [attackerOpenId],
  );
  let sawHold = false;
  for (let attempt = 0; attempt < 40; attempt++) {
    if ((await sleepCount()) >= 1) {
      sawHold = true;
      break;
    }
    await delay(50);
  }
  await releaseHeldWrites();
  await probe.catch(() => undefined);
  await probeConnection.end();
  if (!sawHold) {
    throw new Error("database did not keep the attacker row update in flight");
  }
}, 30000);

afterAll(async () => {
  await setHold(false).catch(() => undefined);
  await releaseHeldWrites().catch(() => undefined);
  await monitor?.end().catch(() => undefined);

  const handles = (process as unknown as {
    _getActiveHandles?: () => Array<{ close?: (callback: () => void) => void; listening?: boolean }>;
  })._getActiveHandles?.() ?? [];
  await Promise.all(
    handles
      .filter((handle) => handle.listening && typeof handle.close === "function")
      .map((handle) => new Promise<void>((resolve) => handle.close!(() => resolve()))),
  );

  const { getDb } = await import("../server/db");
  const db = await getDb();
  const pool = (db as unknown as { $client?: { end: (callback: (error?: Error) => void) => void } } | null)?.$client;
  if (pool) {
    await new Promise<void>((resolve, reject) => {
      pool.end((error) => (error ? reject(error) : resolve()));
    });
  }
}, 15000);

async function otherAccountSurvives(entry: Entry, transport: "bearer" | "cookie") {
  let settled = 0;
  const inflight = Array.from({ length: poolLimit }, () =>
    entry.call(attackerToken, holdSeconds * 1000 + 2000, transport).finally(() => {
      settled += 1;
    }),
  );

  const started = Date.now();
  let held = 0;
  while (Date.now() - started < 3000) {
    held = await attackerWritesInFlight();
    if (held >= poolLimit) break;
    if (settled >= poolLimit) break;
    if (settled >= poolLimit - 1 && held < poolLimit && Date.now() - started > 250) break;
    await delay(40);
  }

  const victim = await victimEntry.call(victimToken, victimBudgetMs, "bearer");
  const snapshot = victim.ok ? "" : await processSnapshot();

  try {
    expect(
      victim.ok,
      `${entry.name} via ${transport}: ${settled} of ${poolLimit} attacker calls finished and ${held} connections were still inside the attacker row update. The other account's ${victimEntry.name} did not finish (status ${victim.status}, ${victim.body.slice(0, 180)}). Database activity: ${snapshot}`,
    ).toBe(true);
    expect(victim.body).toContain(victimOpenId);
  } finally {
    await releaseHeldWrites();
    await Promise.allSettled(inflight);
    await delay(50);
  }
}

test("bearer calls to GET /api/auth/me cannot stall another account", async () => {
  await otherAccountSurvives(attacks[0], "bearer");
}, 20000);

test("bearer calls to POST /api/auth/session cannot stall another account", async () => {
  await otherAccountSurvives(attacks[1], "bearer");
}, 20000);

test("bearer calls to auth.me cannot stall another account", async () => {
  await otherAccountSurvives(attacks[2], "bearer");
}, 20000);

test("cookie calls to auth.me cannot stall another account", async () => {
  await otherAccountSurvives(attacks[2], "cookie");
}, 20000);

test("bearer calls to auth.logout cannot stall another account", async () => {
  await otherAccountSurvives(attacks[3], "bearer");
}, 20000);

test("bearer calls to sync.getData cannot stall another account", async () => {
  await otherAccountSurvives(attacks[4], "bearer");
}, 20000);

test("bearer calls to pets.list cannot stall another account", async () => {
  await otherAccountSurvives(attacks[5], "bearer");
}, 20000);

test("bearer calls to pets.delete cannot stall another account", async () => {
  await otherAccountSurvives(attacks[6], "bearer");
}, 20000);

test("bearer calls to documents.list cannot stall another account", async () => {
  await otherAccountSurvives(attacks[7], "bearer");
}, 20000);

test("bearer calls to concierge.listRequests cannot stall another account", async () => {
  await otherAccountSurvives(attacks[8], "bearer");
}, 20000);

test("bearer calls to system.health cannot stall another account", async () => {
  await otherAccountSurvives(attacks[9], "bearer");
}, 20000);
