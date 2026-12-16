/**
 * Security properties for medication dose history stored in the shared database.
 *
 * These tests call the running API (the same Express body parser, tRPC
 * procedure, and MySQL insert the app ships) and fail while an ordinary
 * account can persist an unbounded dose history or an unbounded number of
 * medication rows. They do not lock a particular error string or a particular
 * numeric cap: any reject-before-write limit that still allows a short history
 * satisfies them.
 *
 * Run (MariaDB on 127.0.0.1:3306, database petfolio_dose_test, account
 * petfolio_test with the obvious placeholder password):
 *   pnpm exec vitest run tests/medication-dose-history-limits.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import mysql, { type RowDataPacket } from "mysql2/promise";
import superjson from "superjson";
import { afterAll, beforeAll, expect, it } from "vitest";
import type { AppRouter } from "../server/routers";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "mysql://petfolio_test:placeholder@127.0.0.1:3306/petfolio_dose_test";
const JWT_SECRET = process.env.JWT_SECRET ?? "placeholder";
const APP_ID = process.env.VITE_APP_ID ?? "test-app";
const PORT = Number(process.env.DOSE_LIMIT_TEST_PORT ?? "38765");

/** Far past any dose note a medication record would keep. */
const ABUSIVE_NOTE_CHARS = 1_000_000;
/** Far past a lifetime of dose entries for one medication. */
const ABUSIVE_ENTRY_COUNT = 8_000;
/** Far past the medications one account would sync. */
const ABUSIVE_ROW_BURST = 120;

const ATTACKER_OPEN_ID = "dose-limit-attacker";
const BYSTANDER_OPEN_ID = "dose-limit-bystander";

type Client = ReturnType<typeof createTRPCProxyClient<AppRouter>>;

let server: ChildProcess;
let db: mysql.Connection;
let attacker: Client;
let bystander: Client;
let attackerUserId: number;
let bystanderUserId: number;

function medicationInput(
  localId: string,
  petLocalId: string,
  doseLog: Array<{
    id: string;
    medicationId: string;
    takenAt: string;
    skipped?: boolean;
    notes?: string;
  }> | null,
) {
  return {
    localId,
    petLocalId,
    name: "Apoquel",
    dosage: "16mg",
    frequency: "daily",
    startDate: new Date("2024-01-01T00:00:00.000Z"),
    isOngoing: true,
    doseLog,
  };
}

function shortDose(id: string, medicationId: string, notes: string) {
  return {
    id,
    medicationId,
    takenAt: "2024-06-01T12:00:00.000Z",
    notes,
  };
}

async function applySchema(conn: mysql.Connection) {
  const fs = await import("node:fs");
  const path = await import("node:path");
  const dir = path.resolve(pathToRepo(), "drizzle");
  const files = [
    "0000_elite_eternals.sql",
    "0001_amusing_power_man.sql",
    "0002_mushy_radioactive_man.sql",
    "0003_tiresome_iron_fist.sql",
  ];
  const [tableRows] = await conn.query<RowDataPacket[]>("SHOW TABLES");
  for (const row of tableRows) {
    const name = String(Object.values(row)[0]);
    await conn.query(`DROP TABLE IF EXISTS \`${name.replace(/`/g, "")}\``);
  }
  for (const file of files) {
    const text = fs.readFileSync(path.join(dir, file), "utf8");
    for (const part of text.split("--> statement-breakpoint")) {
      const stmt = part.trim().replace(/;+\s*$/, "");
      if (stmt) await conn.query(stmt);
    }
  }
}

async function insertUser(openId: string, email: string) {
  await db.query(
    `INSERT INTO users (openId, name, email, loginMethod, role, createdAt, updatedAt, lastSignedIn)
     VALUES (?, 'Test User', ?, 'test', 'user', NOW(), NOW(), NOW())`,
    [openId, email],
  );
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT id FROM users WHERE openId = ?",
    [openId],
  );
  return Number(rows[0].id);
}

async function sessionClient(openId: string): Promise<Client> {
  process.env.JWT_SECRET = JWT_SECRET;
  process.env.VITE_APP_ID = APP_ID;
  const { sdk } = await import("../server/_core/sdk");
  const token = await sdk.createSessionToken(openId, { name: "Test User" });
  return createTRPCProxyClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `http://127.0.0.1:${PORT}/api/trpc`,
        transformer: superjson,
        headers: { Authorization: `Bearer ${token}` },
      }),
    ],
  });
}

async function medicationAutoIncrement(): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SHOW TABLE STATUS LIKE 'medications'",
  );
  return Number(rows[0]?.Auto_increment ?? 0);
}

async function storedDoseLog(userId: number, localId: string) {
  const [rows] = await db.query<RowDataPacket[]>(
    `SELECT doseLog, CHAR_LENGTH(CAST(doseLog AS CHAR)) AS doseChars
     FROM medications WHERE userId = ? AND localId = ?`,
    [userId, localId],
  );
  if (!rows[0]) return null;
  const raw = rows[0].doseLog;
  const doseLog =
    raw == null ? null : typeof raw === "string" ? JSON.parse(raw) : raw;
  return { doseLog, doseChars: Number(rows[0].doseChars ?? 0) };
}

async function countMedications(userId: number): Promise<number> {
  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT COUNT(*) AS n FROM medications WHERE userId = ?",
    [userId],
  );
  return Number(rows[0].n);
}

beforeAll(async () => {
  db = await mysql.createConnection(DATABASE_URL);
  await applySchema(db);
  attackerUserId = await insertUser(ATTACKER_OPEN_ID, "attacker@example.com");
  bystanderUserId = await insertUser(BYSTANDER_OPEN_ID, "bystander@example.com");

  const logs: string[] = [];
  server = spawn(
    "pnpm",
    ["exec", "tsx", "server/_core/index.ts"],
    {
      cwd: pathToRepo(),
      env: {
        ...process.env,
        PORT: String(PORT),
        DATABASE_URL,
        JWT_SECRET,
        VITE_APP_ID: APP_ID,
        NODE_ENV: "test",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  server.stdout?.on("data", (chunk) => logs.push(String(chunk)));
  server.stderr?.on("data", (chunk) => logs.push(String(chunk)));

  const deadline = Date.now() + 30_000;
  let healthy = false;
  while (Date.now() < deadline) {
    if (server.exitCode != null) break;
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}/api/health`);
      if (res.ok) {
        healthy = true;
        break;
      }
    } catch {
      // server still booting
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  if (!healthy) {
    server.kill("SIGTERM");
    throw new Error(`API server did not start:\n${logs.join("")}`);
  }

  attacker = await sessionClient(ATTACKER_OPEN_ID);
  bystander = await sessionClient(BYSTANDER_OPEN_ID);
  await attacker.pets.upsert.mutate({
    localId: "pet-attacker",
    name: "Mochi",
    species: "dog",
  });
  await bystander.pets.upsert.mutate({
    localId: "pet-bystander",
    name: "Nori",
    species: "cat",
  });
}, 40_000);

afterAll(async () => {
  server?.kill("SIGTERM");
  await db?.end();
});

function pathToRepo() {
  return new URL("..", import.meta.url).pathname;
}

it("stores a short dose history and serves it from the shared sync query", async () => {
  const localId = "med-short";
  await attacker.medications.upsert.mutate(
    medicationInput("med-short", "pet-attacker", [
      shortDose("dose-1", localId, "with food"),
    ]),
  );

  const synced = await attacker.sync.getData.query();
  const med = synced.medications.find((row) => row.localId === localId);
  const doseLog = Array.isArray(med?.doseLog)
    ? med.doseLog
    : JSON.parse(String(med?.doseLog ?? "null"));
  expect(doseLog).toEqual([
    expect.objectContaining({ id: "dose-1", notes: "with food" }),
  ]);
});

it("appends another short dose onto an existing medication", async () => {
  const localId = "med-append";
  await attacker.medications.upsert.mutate(
    medicationInput(localId, "pet-attacker", [
      shortDose("dose-1", localId, "morning"),
    ]),
  );
  await attacker.medications.upsert.mutate(
    medicationInput(localId, "pet-attacker", [
      shortDose("dose-1", localId, "morning"),
      shortDose("dose-2", localId, "evening"),
    ]),
  );

  const stored = await storedDoseLog(attackerUserId, localId);
  expect(stored?.doseLog).toEqual([
    expect.objectContaining({ notes: "morning" }),
    expect.objectContaining({ notes: "evening" }),
  ]);
});

it("rejects a million-character dose note and does not write it", async () => {
  const localId = "med-huge-note";
  const before = await medicationAutoIncrement();
  const notes = "n".repeat(ABUSIVE_NOTE_CHARS);

  await expect(
    attacker.medications.upsert.mutate(
      medicationInput(localId, "pet-attacker", [
        shortDose("dose-huge", localId, notes),
      ]),
    ),
  ).rejects.toBeTruthy();

  expect(await storedDoseLog(attackerUserId, localId)).toBeNull();
  expect(await medicationAutoIncrement()).toBe(before);
});

it("rejects a dose history of thousands of entries and does not write it", async () => {
  const localId = "med-huge-count";
  const before = await medicationAutoIncrement();
  const doseLog = Array.from({ length: ABUSIVE_ENTRY_COUNT }, (_, index) =>
    shortDose(`d${index}`, localId, "ok"),
  );

  await expect(
    attacker.medications.upsert.mutate(
      medicationInput(localId, "pet-attacker", doseLog),
    ),
  ).rejects.toBeTruthy();

  expect(await storedDoseLog(attackerUserId, localId)).toBeNull();
  expect(await medicationAutoIncrement()).toBe(before);
});

it.each(["id", "medicationId", "takenAt"] as const)(
  "rejects an oversized dose-history %s and does not write it",
  async (field) => {
    const localId = `med-huge-${field}`;
    const before = await medicationAutoIncrement();
    const entry = shortDose("dose-1", localId, "ok");
    entry[field] = "x".repeat(ABUSIVE_NOTE_CHARS);

    await expect(
      attacker.medications.upsert.mutate(
        medicationInput(localId, "pet-attacker", [entry]),
      ),
    ).rejects.toBeTruthy();

    expect(await storedDoseLog(attackerUserId, localId)).toBeNull();
    expect(await medicationAutoIncrement()).toBe(before);
  },
);

it("rejects replacing a saved dose history with an oversized one and keeps the original", async () => {
  const localId = "med-update-cap";
  await attacker.medications.upsert.mutate(
    medicationInput(localId, "pet-attacker", [
      shortDose("dose-1", localId, "original"),
    ]),
  );
  const before = await medicationAutoIncrement();

  await expect(
    attacker.medications.upsert.mutate(
      medicationInput(localId, "pet-attacker", [
        shortDose("dose-1", localId, "n".repeat(ABUSIVE_NOTE_CHARS)),
      ]),
    ),
  ).rejects.toBeTruthy();

  const stored = await storedDoseLog(attackerUserId, localId);
  expect(stored?.doseLog).toEqual([
    expect.objectContaining({ notes: "original" }),
  ]);
  expect(await medicationAutoIncrement()).toBe(before);
});

it("stops one account from persisting a burst of new medication rows", async () => {
  const before = await medicationAutoIncrement();
  const beforeCount = await countMedications(attackerUserId);
  const acceptedIds: string[] = [];
  const rejectedIds: string[] = [];

  for (let index = 0; index < ABUSIVE_ROW_BURST; index++) {
    const localId = `burst-${index}`;
    try {
      await attacker.medications.upsert.mutate(
        medicationInput(localId, "pet-attacker", [
          shortDose("dose-1", localId, "ok"),
        ]),
      );
      acceptedIds.push(localId);
    } catch {
      rejectedIds.push(localId);
    }
  }

  const storedBurst = (await countMedications(attackerUserId)) - beforeCount;
  expect(acceptedIds.length).toBeGreaterThan(0);
  expect(acceptedIds.length).toBeLessThan(ABUSIVE_ROW_BURST);
  expect(rejectedIds.length).toBeGreaterThan(0);
  expect(storedBurst).toBe(acceptedIds.length);
  expect(await medicationAutoIncrement()).toBe(before + acceptedIds.length);

  const [rows] = await db.query<RowDataPacket[]>(
    "SELECT localId FROM medications WHERE userId = ? AND localId LIKE 'burst-%'",
    [attackerUserId],
  );
  const storedIds = new Set(rows.map((row) => String(row.localId)));
  for (const localId of acceptedIds) {
    expect(storedIds.has(localId)).toBe(true);
  }
  for (const localId of rejectedIds) {
    expect(storedIds.has(localId)).toBe(false);
  }
}, 120_000);

it("still lets another account save a medication after the burst", async () => {
  const localId = "med-bystander";
  await bystander.medications.upsert.mutate(
    medicationInput(localId, "pet-bystander", [
      shortDose("dose-1", localId, "bystander dose"),
    ]),
  );
  const stored = await storedDoseLog(bystanderUserId, localId);
  expect(stored?.doseLog).toEqual([
    expect.objectContaining({ notes: "bystander dose" }),
  ]);
});
