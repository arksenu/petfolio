/**
 * Security property: an ordinary signed-in account must not be able to make
 * account sync materialize multi-megabyte attacker-controlled free text.
 *
 * These tests call the HTTP API the product serves (express JSON body,
 * session auth, tRPC procedures, MySQL, then sync.getData). They fail while
 * oversized values are stored and returned in one sync response.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import { SignJWT } from "jose";
import mysql from "mysql2/promise";
import superjson from "superjson";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { AppRouter } from "../server/routers";

const databaseUrl =
  process.env.DATABASE_URL ??
  "mysql://ubuntu@localhost/petfolio?socketPath=/run/mysqld/mysqld.sock";

const OPEN_ID = "ordinary-account";
const APP_ID = "petfolio-test";
const DISPLAY_NAME = "Ordinary User";

/** Larger than a clinical note or photo URL, and within a MySQL TEXT column. */
const TEXT_COLUMN_PAYLOAD = "A".repeat(60_000);
/** Enough copies that one sync response is multi-megabyte if every copy is returned. */
const TEXT_REPEATS = 48;
/** One medication note bigger than a single sync response may hold. */
const DOSE_NOTE = "D".repeat(2_500_000);
const SYNC_TEXT_LIMIT = 2 * 1024 * 1024;

let server: ChildProcess | undefined;
let client: ReturnType<typeof createTRPCClient<AppRouter>>;
let db: mysql.Connection;

function sumStrings(values: Array<string | null | undefined>): number {
  return values.reduce((total, value) => total + (value ? value.length : 0), 0);
}

function doseNoteText(doseLog: unknown): string[] {
  let value = doseLog;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return [value];
    }
  }
  if (!Array.isArray(value)) return [];
  return value.map((entry) =>
    entry && typeof entry === "object" && "notes" in entry && typeof entry.notes === "string"
      ? entry.notes
      : "",
  );
}

async function startApi(): Promise<number> {
  const sessionSecret = randomBytes(24).toString("hex");
  const child = spawn("pnpm", ["exec", "tsx", "server/_core/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL: databaseUrl,
      JWT_SECRET: sessionSecret,
      VITE_APP_ID: APP_ID,
      PORT: "32123",
      NODE_ENV: "development",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server = child;

  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("API process did not listen"));
    }, 20_000);
    const onData = (chunk: Buffer) => {
      const text = chunk.toString();
      const match = text.match(/server listening on port (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`API process exited before listening (${code})`));
    });
  });

  const token = await new SignJWT({
    openId: OPEN_ID,
    appId: APP_ID,
    name: DISPLAY_NAME,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setExpirationTime("2h")
    .sign(new TextEncoder().encode(sessionSecret));

  client = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `http://127.0.0.1:${port}/api/trpc`,
        transformer: superjson,
        headers: { Authorization: `Bearer ${token}` },
      }),
    ],
  });

  const health = await fetch(`http://127.0.0.1:${port}/api/health`);
  if (!health.ok) {
    throw new Error(`API health check failed: ${health.status}`);
  }
  return port;
}

async function saveRepeated(
  save: (index: number, payload: string) => Promise<unknown>,
): Promise<void> {
  for (let index = 0; index < TEXT_REPEATS; index += 1) {
    try {
      await save(index, TEXT_COLUMN_PAYLOAD);
    } catch {
      // A fix may reject the write. Sync must still not echo a multi-megabyte pile.
    }
  }
}

beforeAll(async () => {
  db = await mysql.createConnection(databaseUrl);
  await db.query(
    "INSERT INTO users (openId, name, email, loginMethod, role) VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE role = 'user'",
    [OPEN_ID, DISPLAY_NAME, "ordinary@example.com", "google", "user"],
  );
  await startApi();
}, 30_000);

beforeEach(async () => {
  await db.query("DELETE FROM medications");
  await db.query("DELETE FROM weightHistory");
  await db.query("DELETE FROM vaccinations");
  await db.query("DELETE FROM petDocuments");
  await db.query("DELETE FROM vetProviders");
  await db.query("DELETE FROM reminders");
  await db.query("DELETE FROM pets");
});

afterAll(async () => {
  await db?.end();
});

it("does not return a multi-megabyte medication dose note from account sync", async () => {
    await client.pets.upsert.mutate({
      localId: "pet-base",
      name: "Milo",
      species: "dog",
    });

    try {
      await client.medications.upsert.mutate({
      localId: "med-dose",
      petLocalId: "pet-base",
      name: "Pill",
      dosage: "1 tab",
      frequency: "daily",
      instructions: "with food",
      startDate: new Date(),
      isOngoing: true,
      doseLog: [
        {
          id: "dose-1",
          medicationId: "med-dose",
          takenAt: new Date().toISOString(),
          notes: DOSE_NOTE,
        },
      ],
    });
  } catch {
    // Rejection is the required outcome when the note is too large to sync safely.
  }

  const sync = await client.sync.getData.query();
  const echoed = (sync.medications ?? []).reduce(
    (total, medication) => total + sumStrings(doseNoteText(medication.doseLog)),
    0,
  );
  expect(echoed).toBeLessThan(SYNC_TEXT_LIMIT);
}, 60_000);

it("does not load multi-megabyte pet photo text in one account sync", async () => {
  await saveRepeated((index, photoUri) =>
    client.pets.upsert.mutate({
      localId: `pet-${index}`,
      name: "Milo",
      species: "dog",
      photoUri,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.pets.map((pet) => pet.photoUri))).toBeLessThan(SYNC_TEXT_LIMIT);
}, 120_000);

it("does not load multi-megabyte document links in one account sync", async () => {
  await client.pets.upsert.mutate({ localId: "pet-base", name: "Milo", species: "dog" });
  await saveRepeated((index, fileUri) =>
    client.documents.upsert.mutate({
      petLocalId: "pet-base",
      localId: `doc-link-${index}`,
      title: "Record",
      category: "lab",
      date: new Date(),
      fileUri,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.documents.map((document) => document.fileUri))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);

it("does not load multi-megabyte document notes in one account sync", async () => {
  await client.pets.upsert.mutate({ localId: "pet-base", name: "Milo", species: "dog" });
  await saveRepeated((index, notes) =>
    client.documents.upsert.mutate({
      petLocalId: "pet-base",
      localId: `doc-note-${index}`,
      title: "Record",
      category: "lab",
      date: new Date(),
      notes,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.documents.map((document) => document.notes))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);

it("does not load multi-megabyte vaccination notes in one account sync", async () => {
  await client.pets.upsert.mutate({ localId: "pet-base", name: "Milo", species: "dog" });
  await saveRepeated((index, notes) =>
    client.vaccinations.upsert.mutate({
      petLocalId: "pet-base",
      localId: `vax-${index}`,
      name: "Rabies",
      dateAdministered: new Date(),
      notes,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.vaccinations.map((vaccination) => vaccination.notes))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);

it("does not load multi-megabyte weight notes in one account sync", async () => {
  await client.pets.upsert.mutate({ localId: "pet-base", name: "Milo", species: "dog" });
  await saveRepeated((index, notes) =>
    client.weight.add.mutate({
      petLocalId: "pet-base",
      localId: `wt-${index}`,
      weight: "12.50",
      weightUnit: "lb",
      date: new Date(),
      notes,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.weightHistory.map((entry) => entry.notes))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);

it("does not load multi-megabyte clinic addresses in one account sync", async () => {
  await saveRepeated((index, address) =>
    client.providers.upsert.mutate({
      localId: `clinic-${index}`,
      petLocalId: "pet-base",
      clinicName: "Clinic",
      address,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.providers.map((provider) => provider.address))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);

it("does not load multi-megabyte clinic notes in one account sync", async () => {
  await saveRepeated((index, notes) =>
    client.providers.upsert.mutate({
      localId: `clinic-note-${index}`,
      petLocalId: "pet-base",
      clinicName: "Clinic",
      notes,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.providers.map((provider) => provider.notes))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);

it("does not load multi-megabyte medication instructions in one account sync", async () => {
  await client.pets.upsert.mutate({ localId: "pet-base", name: "Milo", species: "dog" });
  await saveRepeated((index, instructions) =>
    client.medications.upsert.mutate({
      localId: `med-${index}`,
      petLocalId: "pet-base",
      name: "Pill",
      dosage: "1 tab",
      frequency: "daily",
      instructions,
      startDate: new Date(),
      isOngoing: true,
    }),
  );

  const sync = await client.sync.getData.query();
  expect(sumStrings(sync.medications.map((medication) => medication.instructions))).toBeLessThan(
    SYNC_TEXT_LIMIT,
  );
}, 120_000);
