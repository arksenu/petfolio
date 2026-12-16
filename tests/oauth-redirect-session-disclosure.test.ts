/**
 * Security properties for the OAuth callback session:
 * - A browser redirect must not carry a credential that can be replayed as a
 *   bearer token to read the signed-in user's synced pet health records.
 * - Logging out must leave no credential that was visible on that redirect
 *   able to read those records.
 *
 * These assertions fail while the mobile callback puts a reusable session
 * bearer in the redirect URL and logout only clears cookies.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import http from "node:http";
import express from "express";
import superjson from "superjson";

process.env.JWT_SECRET = "test-jwt-secret-placeholder";
process.env.VITE_APP_ID = "test-app";
process.env.OAUTH_SERVER_URL = "http://127.0.0.1:8765";
process.env.DATABASE_URL =
  process.env.DATABASE_URL ??
  "mysql://petfolio:petfolio-test-placeholder@127.0.0.1:3306/petfolio";
process.env.EXPO_WEB_PREVIEW_URL = "http://127.0.0.1:8081";

const OPEN_ID = "victim-oauth-openid";
const RECORD_MARKER = "clinic-record-marker-harbor";
const PET_LOCAL_ID = "pet-local-1";
const OAUTH_PORT = 8765;

const MOBILE_USER_AGENTS = [
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
  "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
];

const DESKTOP_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36";

type AppServer = {
  baseUrl: string;
  close: () => Promise<void>;
};

let appServer: AppServer;
let oauthStub: http.Server;
let cookieName: string;
let getUserByOpenId: (openId: string) => Promise<{ id: number } | undefined>;
let upsertPet: (userId: number, data: Record<string, unknown>) => Promise<unknown>;
let upsertVaccination: (
  userId: number,
  petLocalId: string,
  data: Record<string, unknown>,
) => Promise<unknown>;
let closeDatabase: () => Promise<void>;

function redact(text: string): string {
  return text.replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "[redacted]");
}

function listen(server: http.Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
}

function startOAuthStub(): Promise<http.Server> {
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const path = req.url ?? "";
    res.setHeader("content-type", "application/json");
    if (path.includes("ExchangeToken")) {
      res.end(
        JSON.stringify({
          accessToken: "oauth-access-placeholder",
          tokenType: "Bearer",
          expiresIn: 3600,
          scope: "openid",
          idToken: "oauth-id-placeholder",
        }),
      );
      return;
    }
    if (path.includes("GetUserInfo")) {
      res.end(
        JSON.stringify({
          openId: OPEN_ID,
          projectId: "test-app",
          name: "Victim User",
          email: "victim@example.com",
          platform: "REGISTERED_PLATFORM_EMAIL",
        }),
      );
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: "unexpected oauth path", path }));
  });
  return listen(server, OAUTH_PORT, "127.0.0.1").then(() => server);
}

function exposedRedirectValues(location: string): string[] {
  const url = location.startsWith("http://") || location.startsWith("https://")
    ? new URL(location)
    : new URL(location, "http://redirect.invalid");
  const values: string[] = [];
  const push = (value: string | null | undefined) => {
    if (!value) return;
    const trimmed = value.trim();
    if (!trimmed || values.includes(trimmed)) return;
    values.push(trimmed);
  };
  url.searchParams.forEach((value) => push(value));
  for (const part of url.pathname.split("/")) push(decodeURIComponent(part));
  if (url.hash.length > 1) {
    const fragment = decodeURIComponent(url.hash.slice(1));
    push(fragment);
    const fragParams = new URLSearchParams(fragment.replace(/^\?/, ""));
    fragParams.forEach((value) => push(value));
  }
  const embedded = location.match(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g) ?? [];
  for (const match of embedded) push(decodeURIComponent(match));
  return values;
}

function sessionCookieHeader(response: Response): string | null {
  const lines = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
  for (const line of lines) {
    const pair = line.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq === -1) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (name === cookieName && value) return `${cookieName}=${value}`;
  }
  return null;
}

function trpcUrl(path: string, input?: unknown): string {
  const url = new URL(`${appServer.baseUrl}/api/trpc/${path}`);
  if (input !== undefined) {
    url.searchParams.set("input", JSON.stringify(superjson.serialize(input)));
  }
  return url.toString();
}

async function bodyHasRecord(response: Response): Promise<boolean> {
  const text = await response.text();
  return text.includes(RECORD_MARKER);
}

/** True when this caller can read the victim's synced vaccination record. */
async function canReadHealthRecord(headers: Record<string, string>): Promise<boolean> {
  const sync = await fetch(trpcUrl("sync.getData"), { headers });
  if (await bodyHasRecord(sync)) return true;
  const vaccinations = await fetch(trpcUrl("vaccinations.list", { petLocalId: PET_LOCAL_ID }), { headers });
  if (await bodyHasRecord(vaccinations)) return true;
  const pets = await fetch(trpcUrl("pets.list"), { headers });
  return bodyHasRecord(pets);
}

async function signIn(userAgent: string): Promise<{ location: string; cookieHeader: string }> {
  const state = Buffer.from("http://127.0.0.1:8081/oauth/callback").toString("base64");
  const callback = new URL(`${appServer.baseUrl}/api/oauth/callback`);
  callback.searchParams.set("code", "oauth-code-placeholder");
  callback.searchParams.set("state", state);
  const response = await fetch(callback, {
    redirect: "manual",
    headers: { "user-agent": userAgent },
  });
  const location = response.headers.get("location");
  if (response.status !== 302 || !location) {
    const body = redact(await response.text());
    throw new Error(`OAuth callback did not redirect (${response.status}): ${body}`);
  }
  const cookieHeader = sessionCookieHeader(response);
  if (!cookieHeader) {
    throw new Error("OAuth callback did not set a session cookie");
  }
  const user = await getUserByOpenId(OPEN_ID);
  if (!user) throw new Error("signed-in user was not stored");
  await upsertPet(user.id, {
    localId: PET_LOCAL_ID,
    name: "Mochi",
    species: "cat",
  });
  await upsertVaccination(user.id, PET_LOCAL_ID, {
    localId: "vax-local-1",
    name: "Rabies",
    dateAdministered: new Date("2024-06-01T00:00:00.000Z"),
    notes: RECORD_MARKER,
  });
  const cookieReads = await canReadHealthRecord({ cookie: cookieHeader });
  if (!cookieReads) {
    throw new Error("session cookie could not read synced pet health records; setup failed");
  }
  const anonymous = await canReadHealthRecord({});
  if (anonymous) {
    throw new Error("pet health records are readable without a session; setup failed");
  }
  return { location, cookieHeader };
}

async function redirectDisclosesHealthRecord(location: string): Promise<boolean> {
  for (const value of exposedRedirectValues(location)) {
    if (await canReadHealthRecord({ authorization: `Bearer ${value}` })) return true;
  }
  return false;
}

beforeAll(async () => {
  oauthStub = await startOAuthStub();

  const [{ registerOAuthRoutes }, { appRouter }, { createContext }, db, constants, { createExpressMiddleware }] =
    await Promise.all([
      import("../server/_core/oauth"),
      import("../server/routers"),
      import("../server/_core/context"),
      import("../server/db"),
      import("../shared/const"),
      import("@trpc/server/adapters/express"),
    ]);

  cookieName = constants.COOKIE_NAME;
  getUserByOpenId = db.getUserByOpenId;
  upsertPet = db.upsertPet as typeof upsertPet;
  upsertVaccination = db.upsertVaccination as typeof upsertVaccination;
  closeDatabase = async () => {
    const conn = await db.getDb();
    const client = conn && (conn as { $client?: { end: () => Promise<void> } }).$client;
    if (client) await client.end();
  };

  const app = express();
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  registerOAuthRoutes(app);
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    }),
  );

  const server = http.createServer(app);
  await listen(server, 0, "127.0.0.1");
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  appServer = {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
});

afterAll(async () => {
  await appServer?.close();
  if (oauthStub) {
    await new Promise<void>((resolve, reject) => {
      oauthStub.close((err) => (err ? reject(err) : resolve()));
    });
  }
  await closeDatabase?.();
});

describe("OAuth redirect session disclosure", () => {
  it.each(MOBILE_USER_AGENTS)(
    "mobile sign-in redirect does not yield a bearer that reads pet health records (%s)",
    async (userAgent) => {
      const { location } = await signIn(userAgent);
      const disclosed = await redirectDisclosesHealthRecord(location);
      expect(disclosed).toBe(false);
    },
  );

  it("desktop sign-in redirect does not yield a bearer that reads pet health records", async () => {
    const { location } = await signIn(DESKTOP_USER_AGENT);
    const disclosed = await redirectDisclosesHealthRecord(location);
    expect(disclosed).toBe(false);
  });

  it("POST /api/auth/logout leaves a redirect-disclosed bearer unable to read pet health records", async () => {
    const { location } = await signIn(MOBILE_USER_AGENTS[0]);
    const logout = await fetch(`${appServer.baseUrl}/api/auth/logout`, { method: "POST" });
    expect(logout.ok).toBe(true);
    const disclosed = await redirectDisclosesHealthRecord(location);
    expect(disclosed).toBe(false);
  });

  it("auth.logout leaves a redirect-disclosed bearer unable to read pet health records", async () => {
    const { location } = await signIn(MOBILE_USER_AGENTS[0]);
    const logout = await fetch(`${appServer.baseUrl}/api/trpc/auth.logout?batch=1`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ 0: superjson.serialize(undefined) }),
    });
    expect(logout.ok).toBe(true);
    const disclosed = await redirectDisclosesHealthRecord(location);
    expect(disclosed).toBe(false);
  });
});
