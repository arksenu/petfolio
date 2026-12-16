/**
 * Security properties for concierge create/add and the staff inbox.
 *
 * These tests exercise the HTTP API in server/_core/index.ts. They fail while
 * one ordinary account can insert unlimited requests or message bodies and
 * while a staff read loads every matching row into one response.
 */
import { spawn, type ChildProcess } from "child_process";
import fs from "fs";
import mysql from "mysql2/promise";
import superjson from "superjson";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const DATABASE_URL =
  process.env.DATABASE_URL ??
  "mysql://ubuntu@localhost/petfolio_dos?socketPath=/run/mysqld/mysqld.sock";
const SOCKET_PATH = process.env.MYSQL_SOCKET ?? "/run/mysqld/mysqld.sock";
const DB_USER = process.env.MYSQL_USER ?? "ubuntu";
const DB_NAME = process.env.MYSQL_DATABASE ?? "petfolio_dos";
const PORT = Number(process.env.CONCIERGE_TEST_PORT ?? 3877);
const BASE = `http://127.0.0.1:${PORT}`;
const APP_ID = "petfolio-test";
const JWT_SECRET = `test-only-${process.pid}`;

const ORDINARY_OPEN_ID = "ordinary-concierge-account";
const STAFF_OPEN_ID = "staff-concierge-account";

/** Abusive field size. A fix may choose any smaller maximum. */
const ABUSIVE_TEXT = "A".repeat(16_000);

const ROUNDS = 3;
const PER_ROUND = 10;

let server: ChildProcess | undefined;
let db: mysql.Connection;
let ordinaryId = 0;
let staffId = 0;
let userToken = "";
let staffToken = "";

type TrpcResult = { ok: boolean; status: number; data: unknown; error: unknown };

function connectionOptions(): mysql.ConnectionOptions {
  if (process.env.DATABASE_URL) {
    return { uri: process.env.DATABASE_URL };
  }
  return { socketPath: SOCKET_PATH, user: DB_USER, database: DB_NAME };
}

async function trpc(
  token: string,
  path: string,
  type: "query" | "mutation",
  input?: unknown,
): Promise<TrpcResult> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${token}`,
  };
  let url = `${BASE}/api/trpc/${path}`;
  const init: RequestInit = { method: type === "query" ? "GET" : "POST", headers };
  if (input !== undefined) {
    const wire = superjson.serialize(input);
    if (type === "query") {
      url += `?input=${encodeURIComponent(JSON.stringify(wire))}`;
    } else {
      headers["content-type"] = "application/json";
      init.body = JSON.stringify(wire);
    }
  }
  const response = await fetch(url, init);
  const body = (await response.json()) as {
    result?: { data?: { json: unknown; meta?: unknown } };
    error?: unknown;
  };
  if (!response.ok || body.error || !body.result?.data) {
    return { ok: false, status: response.status, data: undefined, error: body.error ?? body };
  }
  return {
    ok: true,
    status: response.status,
    data: superjson.deserialize(body.result.data),
    error: undefined,
  };
}

async function createRequest(
  localId: string,
  preview: string,
): Promise<TrpcResult> {
  return trpc(userToken, "concierge.createRequest", "mutation", {
    localId,
    preview,
    status: "active",
  });
}

async function addMessage(requestLocalId: string, localId: string, content: string): Promise<TrpcResult> {
  return trpc(userToken, "concierge.addMessage", "mutation", {
    requestLocalId,
    localId,
    content,
  });
}

async function staffInbox(): Promise<Array<{ userId: number; localId: string; preview: string | null }>> {
  const result = await trpc(staffToken, "admin.listRequests", "query");
  if (!result.ok) {
    throw new Error(`staff inbox failed: ${result.status} ${JSON.stringify(result.error)}`);
  }
  return result.data as Array<{ userId: number; localId: string; preview: string | null }>;
}

async function ownRequests(): Promise<Array<{ localId: string; preview: string | null }>> {
  const result = await trpc(userToken, "concierge.listRequests", "query");
  if (!result.ok) {
    throw new Error(`own request list failed: ${result.status} ${JSON.stringify(result.error)}`);
  }
  return result.data as Array<{ localId: string; preview: string | null }>;
}

async function messagesFor(
  token: string,
  path: string,
  input: unknown,
): Promise<Array<{ localId: string; content: string }>> {
  const result = await trpc(token, path, "query", input);
  if (!result.ok) {
    throw new Error(`${path} failed: ${result.status} ${JSON.stringify(result.error)}`);
  }
  return result.data as Array<{ localId: string; content: string }>;
}

async function countRequests(localId?: string): Promise<number> {
  const [rows] = await db.query<mysql.RowDataPacket[]>(
    localId
      ? "SELECT COUNT(*) AS c FROM conciergeRequests WHERE userId = ? AND localId = ?"
      : "SELECT COUNT(*) AS c FROM conciergeRequests WHERE userId = ?",
    localId ? [ordinaryId, localId] : [ordinaryId],
  );
  return Number(rows[0]?.c ?? 0);
}

async function countMessages(localId?: string): Promise<number> {
  const [rows] = await db.query<mysql.RowDataPacket[]>(
    localId
      ? "SELECT COUNT(*) AS c FROM conciergeMessages WHERE userId = ? AND localId = ?"
      : "SELECT COUNT(*) AS c FROM conciergeMessages WHERE userId = ?",
    localId ? [ordinaryId, localId] : [ordinaryId],
  );
  return Number(rows[0]?.c ?? 0);
}

async function longestPreview(localId: string): Promise<number> {
  const [rows] = await db.query<mysql.RowDataPacket[]>(
    "SELECT COALESCE(MAX(CHAR_LENGTH(preview)), 0) AS n FROM conciergeRequests WHERE userId = ? AND localId = ?",
    [ordinaryId, localId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function longestContent(localId: string): Promise<number> {
  const [rows] = await db.query<mysql.RowDataPacket[]>(
    "SELECT COALESCE(MAX(CHAR_LENGTH(content)), 0) AS n FROM conciergeMessages WHERE userId = ? AND localId = ?",
    [ordinaryId, localId],
  );
  return Number(rows[0]?.n ?? 0);
}

async function waitForHealth(): Promise<void> {
  const deadline = Date.now() + 20_000;
  let lastError = "server did not start";
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${BASE}/api/health`);
      if (response.ok) return;
      lastError = `health status ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(lastError);
}

beforeAll(async () => {
  db = await mysql.createConnection(connectionOptions());
  await db.query("DROP TABLE IF EXISTS conciergeMessages, conciergeRequests, users");
  await db.query(`
    CREATE TABLE users (
      id int AUTO_INCREMENT NOT NULL,
      openId varchar(64) NOT NULL,
      name text,
      email varchar(320),
      loginMethod varchar(64),
      role enum('user','admin') NOT NULL DEFAULT 'user',
      createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      lastSignedIn timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id),
      UNIQUE KEY users_openId_unique (openId)
    )
  `);
  await db.query(`
    CREATE TABLE conciergeRequests (
      id int AUTO_INCREMENT NOT NULL,
      localId varchar(64) NOT NULL,
      userId int NOT NULL,
      petLocalId varchar(64),
      petName varchar(255),
      status varchar(32) NOT NULL DEFAULT 'active',
      preview text,
      messageCount int NOT NULL DEFAULT 1,
      assignedTo int,
      createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    )
  `);
  await db.query(`
    CREATE TABLE conciergeMessages (
      id int AUTO_INCREMENT NOT NULL,
      localId varchar(64) NOT NULL,
      requestId int NOT NULL,
      userId int NOT NULL,
      senderType varchar(32) NOT NULL DEFAULT 'user',
      messageType varchar(32) NOT NULL DEFAULT 'text',
      content text NOT NULL,
      audioUrl text,
      audioDuration int,
      createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (id)
    )
  `);
  await db.query(
    `INSERT INTO users (openId, name, email, loginMethod, role) VALUES
      (?, 'Ordinary Owner', 'ordinary@example.com', 'google', 'user'),
      (?, 'Staff Member', 'staff@example.com', 'google', 'admin')`,
    [ORDINARY_OPEN_ID, STAFF_OPEN_ID],
  );
  const [users] = await db.query<mysql.RowDataPacket[]>(
    "SELECT id, openId, role FROM users WHERE openId IN (?, ?)",
    [ORDINARY_OPEN_ID, STAFF_OPEN_ID],
  );
  ordinaryId = Number(users.find((row) => row.openId === ORDINARY_OPEN_ID)?.id);
  staffId = Number(users.find((row) => row.openId === STAFF_OPEN_ID)?.id);
  if (!ordinaryId || !staffId) throw new Error("failed to seed accounts");

  const logPath = "/tmp/petfolio-concierge-test.log";
  const log = fs.createWriteStream(logPath);
  server = spawn("pnpm", ["exec", "tsx", "server/_core/index.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      DATABASE_URL,
      JWT_SECRET,
      VITE_APP_ID: APP_ID,
      PORT: String(PORT),
      NODE_ENV: "development",
      OWNER_OPEN_ID: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  server.stdout?.pipe(log);
  server.stderr?.pipe(log);
  await waitForHealth();

  process.env.JWT_SECRET = JWT_SECRET;
  process.env.VITE_APP_ID = APP_ID;
  const { sdk } = await import("../server/_core/sdk");
  userToken = await sdk.createSessionToken(ORDINARY_OPEN_ID, { name: "Ordinary Owner" });
  staffToken = await sdk.createSessionToken(STAFF_OPEN_ID, { name: "Staff Member" });

  const denied = await trpc(userToken, "admin.listRequests", "query");
  if (denied.ok) {
    throw new Error("ordinary account was allowed to open the staff inbox");
  }
  const staff = await staffInbox();
  if (!Array.isArray(staff)) {
    throw new Error("staff inbox was not readable");
  }
  if (staffId === ordinaryId) {
    throw new Error("staff and ordinary accounts must be distinct");
  }
}, 30_000);

beforeEach(async () => {
  await db.query("DELETE FROM conciergeMessages");
  await db.query("DELETE FROM conciergeRequests");
});

afterAll(async () => {
  server?.kill("SIGTERM");
  await db?.end();
});

describe("concierge resource limits", () => {
  it("does not store a second concierge request when the same local id is submitted again", async () => {
    const first = await createRequest("same-local-id", "First note");
    const second = await createRequest("same-local-id", "Second note");
    const stored = await countRequests("same-local-id");

    expect(first.ok).toBe(true);
    expect(second.ok && stored > 1).toBe(false);
    expect(stored).toBeLessThan(2);
  });

  it("does not persist an oversized concierge preview", async () => {
    const created = await createRequest("oversized-preview", ABUSIVE_TEXT);
    const storedLength = await longestPreview("oversized-preview");
    const inbox = await staffInbox();
    const listed = inbox.filter((row) => row.userId === ordinaryId && row.localId === "oversized-preview");

    expect(created.ok && storedLength >= ABUSIVE_TEXT.length).toBe(false);
    expect(storedLength).toBeLessThan(ABUSIVE_TEXT.length);
    expect(listed.some((row) => (row.preview?.length ?? 0) >= ABUSIVE_TEXT.length)).toBe(false);
  });

  it("does not persist an oversized concierge message or return it from either read path", async () => {
    const created = await createRequest("message-parent", "Short preview");
    expect(created.ok).toBe(true);
    const requestId = Number(created.data);
    expect(requestId).toBeGreaterThan(0);

    const sent = await addMessage("message-parent", "oversized-body", ABUSIVE_TEXT);
    const storedLength = await longestContent("oversized-body");
    const asStaff = await messagesFor(staffToken, "admin.getMessages", { requestId });
    const asOwner = await messagesFor(userToken, "concierge.getMessages", {
      requestLocalId: "message-parent",
    });

    expect(sent.ok && storedLength >= ABUSIVE_TEXT.length).toBe(false);
    expect(storedLength).toBeLessThan(ABUSIVE_TEXT.length);
    expect(asStaff.some((row) => row.content.length >= ABUSIVE_TEXT.length)).toBe(false);
    expect(asOwner.some((row) => row.content.length >= ABUSIVE_TEXT.length)).toBe(false);
  });

  it("does not store a second message when the same message local id is submitted again", async () => {
    const created = await createRequest("message-parent-dup", "Short preview");
    expect(created.ok).toBe(true);
    const first = await addMessage("message-parent-dup", "same-message-id", "Hello");
    const second = await addMessage("message-parent-dup", "same-message-id", "Hello again");
    const stored = await countMessages("same-message-id");

    expect(first.ok).toBe(true);
    expect(second.ok && stored > 1).toBe(false);
    expect(stored).toBeLessThan(2);
  });

  it("stops one ordinary account from growing every request read without a bound", async () => {
    let previousInbox = -1;
    let previousOwn = -1;
    let firstRoundAccepted = 0;
    let stabilized = false;

    for (let round = 0; round < ROUNDS; round++) {
      let accepted = 0;
      for (let i = 0; i < PER_ROUND; i++) {
        const result = await createRequest(`burst-${round}-${i}`, "Need help booking a vet");
        if (result.ok) accepted++;
      }
      if (round === 0) firstRoundAccepted = accepted;

      const inboxCount = (await staffInbox()).filter((row) => row.userId === ordinaryId).length;
      const ownCount = (await ownRequests()).length;
      const stoppedCreating = accepted === 0;
      const inboxHeld = inboxCount === previousInbox;
      const ownHeld = ownCount === previousOwn;
      if ((stoppedCreating || inboxHeld) && (stoppedCreating || ownHeld)) {
        stabilized = true;
        break;
      }
      previousInbox = inboxCount;
      previousOwn = ownCount;
    }

    expect(firstRoundAccepted).toBeGreaterThan(0);
    expect(stabilized).toBe(true);
  }, 60_000);

  it("stops one ordinary account from growing every message read without a bound", async () => {
    const created = await createRequest("message-burst-parent", "Short preview");
    expect(created.ok).toBe(true);
    const requestId = Number(created.data);

    let previousStaff = -1;
    let previousOwner = -1;
    let firstRoundAccepted = 0;
    let stabilized = false;

    for (let round = 0; round < ROUNDS; round++) {
      let accepted = 0;
      for (let i = 0; i < PER_ROUND; i++) {
        const result = await addMessage(
          "message-burst-parent",
          `burst-msg-${round}-${i}`,
          "Please book the appointment this week",
        );
        if (result.ok) accepted++;
      }
      if (round === 0) firstRoundAccepted = accepted;

      const staffCount = (await messagesFor(staffToken, "admin.getMessages", { requestId })).length;
      const ownerCount = (
        await messagesFor(userToken, "concierge.getMessages", {
          requestLocalId: "message-burst-parent",
        })
      ).length;
      const stoppedCreating = accepted === 0;
      const staffHeld = staffCount === previousStaff;
      const ownerHeld = ownerCount === previousOwner;
      if ((stoppedCreating || staffHeld) && (stoppedCreating || ownerHeld)) {
        stabilized = true;
        break;
      }
      previousStaff = staffCount;
      previousOwner = ownerCount;
    }

    expect(firstRoundAccepted).toBeGreaterThan(0);
    expect(stabilized).toBe(true);
  }, 60_000);
});
