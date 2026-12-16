/**
 * Sign-out must end the session credential that was presented.
 * A bearer token or session cookie captured at sign-in must not be able to
 * read or change that account's synced pet medical data afterwards.
 * A newly issued session for the same account must still work.
 *
 * These assertions fail while a captured credential stays valid after sign-out.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import express from "express";
import mysql from "mysql2/promise";
import superjson from "superjson";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COOKIE_NAME } from "../shared/const";

const DB_NAME = "petfolio_session_test";
const DB_USER = "petfolio_test";
const DB_PASSWORD = "test-only-db-password-placeholder";
const DATABASE_URL = `mysql://${DB_USER}:${DB_PASSWORD}@127.0.0.1:3306/${DB_NAME}`;
const APP_ID = "petfolio-test-app";
const MEDICAL_NOTE = "private-rabies-titer-result";
const MOBILE_USER_AGENT =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

process.env.JWT_SECRET = "test-only-jwt-secret-placeholder";
process.env.VITE_APP_ID = APP_ID;
process.env.DATABASE_URL = DATABASE_URL;
process.env.OWNER_OPEN_ID = "";
process.env.NODE_ENV = "test";

type IdentityProfile = {
  openId: string;
  name: string;
  email: string;
};

type CapturedSession = {
  bearer: string;
  cookie: string;
};

type AppRouter = import("../server/routers").AppRouter;

let apiBase = "";
let apiServer: Server;
let identityServer: Server;
let sdk: typeof import("../server/_core/sdk").sdk;
let db: typeof import("../server/db");
const profilesByCode = new Map<string, IdentityProfile>();

function rejectionCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object" || !("data" in error)) return undefined;
  const data = (error as { data?: { code?: string } | null }).data;
  return data?.code;
}

function sessionClient(headers: Record<string, string>) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${apiBase}/api/trpc`,
        transformer: superjson,
        headers,
      }),
    ],
  });
}

function startIdentityStub(): Promise<Server> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () => {
      const bodyText = Buffer.concat(chunks).toString("utf8");
      let body: { code?: string } = {};
      try {
        body = bodyText ? (JSON.parse(bodyText) as { code?: string }) : {};
      } catch {
        body = {};
      }
      const url = req.url ?? "";
      res.setHeader("content-type", "application/json");
      if (url.includes("ExchangeToken")) {
        // Shape consumed by SDKServer.exchangeCodeForToken / OAuthService.getTokenByCode.
        res.end(
          JSON.stringify({
            accessToken: "oauth-access-placeholder",
            tokenType: "Bearer",
            expiresIn: 3600,
            scope: "",
            idToken: "oauth-id-placeholder",
          }),
        );
        if (body.code) profilesByCode.set("__last_code", profilesByCode.get(body.code)!);
        return;
      }
      if (url.includes("GetUserInfo") && !url.includes("GetUserInfoWithJwt")) {
        const profile = profilesByCode.get("__last_code");
        if (!profile) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: "unknown code" }));
          return;
        }
        res.end(
          JSON.stringify({
            openId: profile.openId,
            projectId: APP_ID,
            name: profile.name,
            email: profile.email,
            platform: "google",
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: "not found" }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

async function applyMigrations() {
  const connection = await mysql.createConnection({
    host: "127.0.0.1",
    port: 3306,
    user: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME,
    multipleStatements: false,
  });
  try {
    await connection.query(
      "CREATE TABLE IF NOT EXISTS test_schema_migrations (filename varchar(255) NOT NULL PRIMARY KEY)",
    );
    const drizzleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../drizzle");
    const files = fs
      .readdirSync(drizzleDir)
      .filter((name) => name.endsWith(".sql"))
      .sort();
    for (const filename of files) {
      const [applied] = await connection.query(
        "SELECT filename FROM test_schema_migrations WHERE filename = ?",
        [filename],
      );
      if (Array.isArray(applied) && applied.length > 0) continue;
      const sql = fs.readFileSync(path.join(drizzleDir, filename), "utf8");
      const statements = sql
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0);
      for (const statement of statements) {
        await connection.query(statement);
      }
      await connection.query("INSERT INTO test_schema_migrations (filename) VALUES (?)", [filename]);
    }
  } finally {
    await connection.end();
  }
}

function readCookieValue(response: Response): string {
  const pairs = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  const pair = pairs.map((line) => line.split(";")[0] ?? "").find((entry) => entry.startsWith(`${COOKIE_NAME}=`));
  expect(pair, "sign-in response did not set a session cookie").toBeTruthy();
  return decodeURIComponent(pair!.slice(COOKIE_NAME.length + 1));
}

async function signInThroughMobileRedirect(profile: IdentityProfile): Promise<CapturedSession> {
  const code = `redirect-${profile.openId}`;
  profilesByCode.set(code, profile);
  const state = Buffer.from("http://127.0.0.1:8081/oauth/callback").toString("base64");
  const url = new URL("/api/oauth/callback", apiBase);
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  const response = await fetch(url, {
    redirect: "manual",
    headers: { "user-agent": MOBILE_USER_AGENT },
  });
  expect(response.status, "mobile sign-in did not redirect").toBe(302);
  const location = response.headers.get("location");
  expect(location, "mobile sign-in redirect was missing").toBeTruthy();
  const bearer = new URL(location!).searchParams.get("sessionToken");
  expect(bearer, "mobile sign-in redirect did not carry a session credential").toBeTruthy();
  return { bearer: bearer!, cookie: readCookieValue(response) };
}

async function signInThroughMobileJson(profile: IdentityProfile): Promise<CapturedSession> {
  const code = `json-${profile.openId}`;
  profilesByCode.set(code, profile);
  const state = Buffer.from("http://127.0.0.1:8081/oauth/callback").toString("base64");
  const url = new URL("/api/oauth/mobile", apiBase);
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  const response = await fetch(url);
  expect(response.status, "mobile token exchange failed").toBe(200);
  const body = (await response.json()) as { app_session_id?: string };
  expect(body.app_session_id, "mobile token exchange did not return a session credential").toBeTruthy();
  return { bearer: body.app_session_id!, cookie: readCookieValue(response) };
}

async function expectCapturedSessionEnds(
  openId: string,
  captured: CapturedSession,
  signOut: (bearerClient: ReturnType<typeof sessionClient>) => Promise<void>,
) {
  const petLocalId = `pet-${openId}`;
  const docLocalId = `doc-${openId}`;
  const medLocalId = `med-${openId}`;
  const bearerClient = sessionClient({ Authorization: `Bearer ${captured.bearer}` });

  await bearerClient.pets.upsert.mutate({
    localId: petLocalId,
    name: "Maple",
    species: "dog",
  });
  await bearerClient.documents.upsert.mutate({
    petLocalId,
    localId: docLocalId,
    title: "Lab results",
    category: "lab",
    date: new Date("2024-06-01T00:00:00.000Z"),
    notes: MEDICAL_NOTE,
  });
  const before = await bearerClient.sync.getData.query();
  expect(
    JSON.stringify(before).includes(MEDICAL_NOTE),
    "precondition failed: signed-in session could not read pet medical records",
  ).toBe(true);

  await signOut(bearerClient);

  const failures: string[] = [];
  const expectRejected = async (label: string, run: () => Promise<unknown>) => {
    try {
      await run();
      failures.push(`${label} was still authorized`);
    } catch (error) {
      const code = rejectionCode(error);
      if (code !== "UNAUTHORIZED" && code !== "FORBIDDEN") {
        failures.push(`${label} failed without rejecting the credential (${code ?? "unknown"})`);
      }
    }
  };

  await expectRejected("reading synced pet records with the bearer token", () =>
    bearerClient.sync.getData.query(),
  );
  await expectRejected("writing a medication with the bearer token", () =>
    bearerClient.medications.upsert.mutate({
      localId: medLocalId,
      petLocalId,
      name: "Apoquel",
      dosage: "16mg",
      frequency: "daily",
      startDate: new Date("2024-07-01T00:00:00.000Z"),
      isOngoing: true,
    }),
  );
  await expectRejected("deleting the pet with the bearer token", () =>
    bearerClient.pets.delete.mutate({ localId: petLocalId }),
  );

  const cookieClient = sessionClient({ Cookie: `${COOKIE_NAME}=${captured.cookie}` });
  await expectRejected("reading synced pet records with the session cookie", () =>
    cookieClient.sync.getData.query(),
  );

  const me = await fetch(`${apiBase}/api/auth/me`, {
    headers: { Authorization: `Bearer ${captured.bearer}` },
  });
  if (me.status !== 401 && me.status !== 403) {
    failures.push(`reading the account via /api/auth/me was still authorized (${me.status})`);
  }
  const meBody = await me.text();
  if (meBody.includes(openId) || meBody.includes(MEDICAL_NOTE)) {
    failures.push("account or medical data was returned by /api/auth/me after sign-out");
  }

  const session = await fetch(`${apiBase}/api/auth/session`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${captured.bearer}`,
      "Content-Type": "application/json",
    },
  });
  if (session.status !== 401 && session.status !== 403) {
    failures.push(`replaying the bearer token at /api/auth/session was still authorized (${session.status})`);
  }

  const user = await db.getUserByOpenId(openId);
  expect(user, "signed-in user was not stored").toBeTruthy();
  const pets = await db.getUserPets(user!.id);
  const medications = await db.getUserMedications(user!.id);
  const documents = await db.getPetDocuments(user!.id);
  if (!pets.some((pet) => pet.localId === petLocalId)) {
    failures.push("the pet record was deleted after sign-out");
  }
  if (medications.some((medication) => medication.localId === medLocalId)) {
    failures.push("a medication was stored after sign-out");
  }
  if (!documents.some((document) => document.notes === MEDICAL_NOTE)) {
    failures.push("the medical record was removed after sign-out");
  }

  expect(failures).toEqual([]);

  const fresh = await sdk.createSessionToken(openId, { name: "Victim Owner" });
  const freshClient = sessionClient({ Authorization: `Bearer ${fresh}` });
  const after = await freshClient.sync.getData.query();
  expect(JSON.stringify(after).includes(MEDICAL_NOTE)).toBe(true);
}

describe("session revocation on sign-out", () => {
  beforeAll(async () => {
    identityServer = await startIdentityStub();
    const identityAddress = identityServer.address() as AddressInfo;
    process.env.OAUTH_SERVER_URL = `http://127.0.0.1:${identityAddress.port}`;

    await applyMigrations();
    const serverModule = await import("../server/_core/sdk");
    const oauthModule = await import("../server/_core/oauth");
    const routersModule = await import("../server/routers");
    const contextModule = await import("../server/_core/context");
    const trpcExpress = await import("@trpc/server/adapters/express");
    sdk = serverModule.sdk;
    db = await import("../server/db");

    const app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use(express.urlencoded({ limit: "50mb", extended: true }));
    oauthModule.registerOAuthRoutes(app);
    app.use(
      "/api/trpc",
      trpcExpress.createExpressMiddleware({
        router: routersModule.appRouter,
        createContext: contextModule.createContext,
      }),
    );
    apiServer = createServer(app);
    await new Promise<void>((resolve) => {
      apiServer.listen(0, "127.0.0.1", () => resolve());
    });
    const apiAddress = apiServer.address() as AddressInfo;
    apiBase = `http://127.0.0.1:${apiAddress.port}`;
  }, 30000);

  afterAll(async () => {
    apiServer?.closeAllConnections();
    identityServer?.closeAllConnections();
    await new Promise<void>((resolve) => apiServer.close(() => resolve()));
    await new Promise<void>((resolve) => identityServer.close(() => resolve()));
    const database = await db.getDb();
    const client = database && "$client" in database ? (database.$client as { end: () => Promise<void> }) : null;
    if (client) await client.end();
  });

  it("rejects a bearer token and session cookie captured from the mobile sign-in redirect after HTTP sign-out", async () => {
    const profile: IdentityProfile = {
      openId: "victim-mobile-redirect",
      name: "Victim Owner",
      email: "redirect-victim@example.com",
    };
    const captured = await signInThroughMobileRedirect(profile);
    await expectCapturedSessionEnds(profile.openId, captured, async () => {
      const response = await fetch(`${apiBase}/api/auth/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${captured.bearer}`,
          Cookie: `${COOKIE_NAME}=${captured.cookie}`,
        },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { success?: boolean };
      expect(body.success).toBe(true);
    });
  }, 30000);

  it("rejects a session returned by the mobile token exchange after HTTP sign-out", async () => {
    const profile: IdentityProfile = {
      openId: "victim-mobile-json",
      name: "Victim Owner",
      email: "json-victim@example.com",
    };
    const captured = await signInThroughMobileJson(profile);
    await expectCapturedSessionEnds(profile.openId, captured, async () => {
      const response = await fetch(`${apiBase}/api/auth/logout`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${captured.bearer}`,
          Cookie: `${COOKIE_NAME}=${captured.cookie}`,
        },
      });
      expect(response.status).toBe(200);
    });
  }, 30000);

  it("rejects a session credential after the tRPC sign-out mutation", async () => {
    const openId = "victim-trpc-logout";
    await db.upsertUser({
      openId,
      name: "Victim Owner",
      email: "trpc-victim@example.com",
      loginMethod: "google",
      lastSignedIn: new Date(),
    });
    const bearer = await sdk.createSessionToken(openId, { name: "Victim Owner" });
    await expectCapturedSessionEnds(openId, { bearer, cookie: bearer }, async (bearerClient) => {
      const result = await bearerClient.auth.logout.mutate();
      expect(result.success).toBe(true);
    });
  }, 30000);
});
