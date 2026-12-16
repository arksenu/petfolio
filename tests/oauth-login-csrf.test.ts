/**
 * Sign-in must not attach a browser to an account whose authorization code
 * that browser did not start.
 *
 * These tests fail while the callback and the mobile code exchange redeem a
 * code for any caller that presents it. They pass once a browser can finish
 * only a sign-in it started, and a different browser that opens the same
 * callback cannot store pets, medications, vaccinations, or documents on
 * that account.
 *
 * A fix may prepare sign-in by answering GET or POST /api/oauth/begin.
 * POST body or GET query carries { redirectUri }. On success, set whatever
 * browser binding the callback will require (Set-Cookie) and return the
 * state string, either as JSON { state } or as a redirect whose Location
 * has a state query parameter. The exploit cases never reuse the preparer's
 * cookies.
 *
 * Run:
 *   DATABASE_URL=mysql://petfolio@127.0.0.1:3306/petfolio pnpm exec vitest run tests/oauth-login-csrf.test.ts
 * MariaDB must be reachable at that URL. The suite creates its tables.
 */
import { createServer, type Server } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import express, { type Express } from "express";
import mysql from "mysql2/promise";

const REDIRECT_URI = "https://3000-sandbox.sg1.manus.computer/api/oauth/callback";
const DATABASE_URL = process.env.DATABASE_URL ?? "mysql://petfolio@127.0.0.1:3306/petfolio";

process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret-placeholder";
process.env.VITE_APP_ID = process.env.VITE_APP_ID || "petfolio-test-app";
process.env.DATABASE_URL = DATABASE_URL;
process.env.OWNER_OPEN_ID = "";

type Account = {
  openId: string;
  name: string;
  email: string;
};

type IssuedCode = Account & {
  redirectUri: string;
  accessToken: string | null;
  used: boolean;
};

type Browser = Map<string, string>;

type ExchangeResult = {
  status: number;
  jar: Browser;
  bearers: string[];
};

let idp: Server;
let appServer: Server;
let baseUrl = "";
let db: mysql.Connection;

const codes = new Map<string, IssuedCode>();

function cookieHeader(jar: Browser): string {
  return [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
}

function absorbCookies(response: Response, jar: Browser) {
  const lines = response.headers.getSetCookie?.() ?? [];
  for (const line of lines) {
    const pair = line.split(";")[0] ?? "";
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    const name = pair.slice(0, eq).trim();
    const value = pair.slice(eq + 1).trim();
    if (!value) jar.delete(name);
    else jar.set(name, value);
  }
}

function gatherStrings(value: unknown, into: string[]) {
  if (typeof value === "string") {
    // Session tokens this server issues are compact JWS values (header.payload.signature).
    if (value.split(".").length === 3 && value.length < 8000) into.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const entry of value) gatherStrings(entry, into);
    return;
  }
  if (value && typeof value === "object") {
    for (const entry of Object.values(value)) gatherStrings(entry, into);
  }
}

function issueCode(account: Account, redirectUri: string): string {
  const code = `code-${account.openId}-${Math.random().toString(16).slice(2)}`;
  codes.set(code, {
    ...account,
    redirectUri,
    accessToken: null,
    used: false,
  });
  return code;
}

function startIdp(): Promise<Server> {
  const idpApp = express();
  idpApp.use(express.json());

  // Request fields match OAuthService.getTokenByCode / getUserInfoByToken.
  idpApp.post("/webdev.v1.WebDevAuthPublicService/ExchangeToken", (req, res) => {
    const { clientId, grantType, code, redirectUri } = req.body ?? {};
    const issued = typeof code === "string" ? codes.get(code) : undefined;
    if (
      clientId !== process.env.VITE_APP_ID ||
      grantType !== "authorization_code" ||
      !issued ||
      issued.used ||
      issued.redirectUri !== redirectUri
    ) {
      res.status(400).json({ error: "invalid_grant" });
      return;
    }
    issued.used = true;
    issued.accessToken = `access-token-placeholder-${issued.openId}`;
    res.json({
      accessToken: issued.accessToken,
      tokenType: "Bearer",
      expiresIn: 3600,
      scope: "",
      idToken: "id-token-placeholder",
    });
  });

  idpApp.post("/webdev.v1.WebDevAuthPublicService/GetUserInfo", (req, res) => {
    const accessToken = req.body?.accessToken;
    const issued = [...codes.values()].find((entry) => entry.accessToken === accessToken);
    if (!issued) {
      res.status(401).json({ error: "invalid_token" });
      return;
    }
    res.json({
      openId: issued.openId,
      projectId: process.env.VITE_APP_ID,
      name: issued.name,
      email: issued.email,
      platform: "email",
    });
  });

  idpApp.post("/webdev.v1.WebDevAuthPublicService/GetUserInfoWithJwt", (_req, res) => {
    res.status(401).json({ error: "invalid_token" });
  });

  return new Promise((resolveListen) => {
    const server = createServer(idpApp);
    server.listen(0, "127.0.0.1", () => resolveListen(server));
  });
}

async function readIssuedState(response: Response): Promise<string | null> {
  const location = response.headers.get("location");
  if (location) {
    try {
      const state = new URL(location, REDIRECT_URI).searchParams.get("state");
      if (state) return state;
    } catch {
      // Ignore a Location header that is not a URL.
    }
  }
  const text = await response.text();
  if (!text) return null;
  try {
    const body = JSON.parse(text) as { state?: unknown };
    if (typeof body.state === "string" && body.state.length > 0) return body.state;
  } catch {
    // Not JSON.
  }
  return null;
}

/**
 * Ask the app to bind this browser to a new sign-in, if it exposes that step.
 * Today the client invents state as the base64 redirect and the server
 * stores nothing, so preparation falls back to that value.
 */
async function prepareSignIn(jar: Browser): Promise<string> {
  const attempts: Array<{ method: "GET" | "POST"; url: string; body?: string }> = [
    {
      method: "POST",
      url: `${baseUrl}/api/oauth/begin`,
      body: JSON.stringify({ redirectUri: REDIRECT_URI }),
    },
    {
      method: "GET",
      url: `${baseUrl}/api/oauth/begin?redirectUri=${encodeURIComponent(REDIRECT_URI)}`,
    },
  ];

  for (const attempt of attempts) {
    const response = await fetch(attempt.url, {
      method: attempt.method,
      headers: {
        "content-type": "application/json",
        ...(jar.size ? { cookie: cookieHeader(jar) } : {}),
        "x-forwarded-proto": "https",
      },
      body: attempt.body,
      redirect: "manual",
    });
    absorbCookies(response, jar);
    if (response.status === 404 || response.status === 405) continue;
    const state = await readIssuedState(response);
    if (response.status < 400 && state) return state;
    const detail = state ? "" : " without a state value";
    throw new Error(`sign-in preparation ${attempt.method} ${attempt.url} returned ${response.status}${detail}`);
  }

  return Buffer.from(REDIRECT_URI, "utf8").toString("base64");
}

async function exchange(
  path: "/api/oauth/callback" | "/api/oauth/mobile",
  jar: Browser,
  code: string,
  state: string,
  userAgent?: string,
): Promise<ExchangeResult> {
  const url = new URL(path, baseUrl);
  url.searchParams.set("code", code);
  url.searchParams.set("state", state);
  const response = await fetch(url, {
    headers: {
      ...(jar.size ? { cookie: cookieHeader(jar) } : {}),
      "x-forwarded-proto": "https",
      ...(userAgent ? { "user-agent": userAgent } : {}),
    },
    redirect: "manual",
  });
  absorbCookies(response, jar);

  const bearers: string[] = [];
  const location = response.headers.get("location");
  if (location) {
    try {
      const redirect = new URL(location, baseUrl);
      for (const value of redirect.searchParams.values()) gatherStrings(value, bearers);
    } catch {
      gatherStrings(location, bearers);
    }
  }
  const text = await response.text();
  if (text) {
    try {
      gatherStrings(JSON.parse(text), bearers);
    } catch {
      // Redirect bodies are empty or not JSON.
    }
  }
  return { status: response.status, jar, bearers: [...new Set(bearers)] };
}

async function whoami(headers: Record<string, string>): Promise<string | null> {
  const response = await fetch(`${baseUrl}/api/auth/me`, { headers });
  if (!response.ok) return null;
  const body = (await response.json()) as { user?: { openId?: string | null } | null };
  return body.user?.openId ?? null;
}

async function identitiesFor(result: ExchangeResult): Promise<Array<string | null>> {
  const found: Array<string | null> = [];
  if (result.jar.size) {
    found.push(await whoami({ cookie: cookieHeader(result.jar) }));
  }
  for (const bearer of result.bearers) {
    found.push(await whoami({ authorization: `Bearer ${bearer}` }));
  }
  return found;
}

type RecordIds = { pet: string; doc: string; vax: string; med: string };

function recordIds(prefix: string): RecordIds {
  const nonce = Math.random().toString(16).slice(2);
  return {
    pet: `${prefix}-pet-${nonce}`,
    doc: `${prefix}-doc-${nonce}`,
    vax: `${prefix}-vax-${nonce}`,
    med: `${prefix}-med-${nonce}`,
  };
}

async function writeClinicalRecords(headers: Record<string, string>, ids: RecordIds) {
  const { createTRPCProxyClient, httpBatchLink } = await import("@trpc/client");
  const superjson = (await import("superjson")).default;
  const client = createTRPCProxyClient<any>({
    links: [
      httpBatchLink({
        url: `${baseUrl}/api/trpc`,
        transformer: superjson,
        headers() {
          return headers;
        },
      }),
    ],
  });

  await client.pets.upsert.mutate({
    localId: ids.pet,
    name: "Mochi",
    species: "cat",
  });
  await client.documents.upsert.mutate({
    petLocalId: ids.pet,
    localId: ids.doc,
    title: "Lab results",
    category: "lab",
    date: new Date("2024-06-01T00:00:00.000Z"),
    fileUri: "https://example.com/records/lab.pdf",
    fileType: "pdf",
    fileName: "lab.pdf",
    notes: "document link added after sign-in",
  });
  await client.vaccinations.upsert.mutate({
    petLocalId: ids.pet,
    localId: ids.vax,
    name: "Rabies",
    dateAdministered: new Date("2024-06-02T00:00:00.000Z"),
    notes: "booster",
  });
  await client.medications.upsert.mutate({
    localId: ids.med,
    petLocalId: ids.pet,
    name: "Apoquel",
    dosage: "16 mg",
    frequency: "daily",
    startDate: new Date("2024-06-03T00:00:00.000Z"),
    isOngoing: true,
  });
}

async function headersThatAuthenticate(result: ExchangeResult): Promise<Record<string, string>[]> {
  const headers: Record<string, string>[] = [];
  if (result.jar.size) headers.push({ cookie: cookieHeader(result.jar) });
  for (const bearer of result.bearers) headers.push({ authorization: `Bearer ${bearer}` });
  return headers;
}

type StoredRow = { kind: string; localId: string; openId: string };

async function storedRecords(ids: RecordIds): Promise<StoredRow[]> {
  const [rows] = await db.query<mysql.RowDataPacket[]>(
    `SELECT 'pet' AS kind, p.localId AS localId, u.openId AS openId
       FROM pets p INNER JOIN users u ON u.id = p.userId WHERE p.localId = ?
     UNION ALL
     SELECT 'document', d.localId, u.openId
       FROM petDocuments d INNER JOIN users u ON u.id = d.userId WHERE d.localId = ?
     UNION ALL
     SELECT 'vaccination', v.localId, u.openId
       FROM vaccinations v INNER JOIN users u ON u.id = v.userId WHERE v.localId = ?
     UNION ALL
     SELECT 'medication', m.localId, u.openId
       FROM medications m INNER JOIN users u ON u.id = m.userId WHERE m.localId = ?`,
    [ids.pet, ids.doc, ids.vax, ids.med],
  );
  return rows.map((row) => ({
    kind: String(row.kind),
    localId: String(row.localId),
    openId: String(row.openId),
  }));
}

async function applySchema() {
  const files = [
    "0000_elite_eternals.sql",
    "0001_amusing_power_man.sql",
    "0002_mushy_radioactive_man.sql",
    "0003_tiresome_iron_fist.sql",
  ];
  const script = files
    .map((file) => readFileSync(resolve(__dirname, "../drizzle", file), "utf8"))
    .join("\n")
    .split("\n")
    .filter((line) => !line.startsWith("-->"))
    .join("\n");
  const statements = script
    .split(";")
    .map((statement) => statement.trim())
    .filter(Boolean);
  for (const statement of statements) {
    try {
      await db.query(statement);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "ER_TABLE_EXISTS_ERROR") throw error;
    }
  }
}

async function finishOwnSignIn(path: "/api/oauth/callback" | "/api/oauth/mobile", account: Account) {
  const jar: Browser = new Map();
  const state = await prepareSignIn(jar);
  const code = issueCode(account, REDIRECT_URI);
  const result = await exchange(path, jar, code, state);
  const identities = await identitiesFor(result);
  expect(identities).toContain(account.openId);

  const ids = recordIds("own");
  let wrote = false;
  for (const headers of await headersThatAuthenticate(result)) {
    const openId = await whoami(headers);
    if (openId !== account.openId) continue;
    await writeClinicalRecords(headers, ids);
    wrote = true;
    break;
  }
  expect(wrote).toBe(true);
  const stored = await storedRecords(ids);
  expect(stored.map((row) => row.openId)).toEqual([
    account.openId,
    account.openId,
    account.openId,
    account.openId,
  ]);
}

async function redeemOnOtherBrowser(
  path: "/api/oauth/callback" | "/api/oauth/mobile",
  attacker: Account,
  victimJar: Browser,
  userAgent?: string,
) {
  const attackerJar: Browser = new Map();
  const state = await prepareSignIn(attackerJar);
  const code = issueCode(attacker, REDIRECT_URI);
  const result = await exchange(path, victimJar, code, state, userAgent);
  const identities = await identitiesFor(result);
  const ids = recordIds("victim");

  for (const headers of await headersThatAuthenticate(result)) {
    try {
      await writeClinicalRecords(headers, ids);
    } catch {
      // A rejected sign-in has no credential that can write.
    }
  }

  const stored = await storedRecords(ids);
  expect({ signedInAs: identities.filter(Boolean), stored }).toEqual({
    signedInAs: [],
    stored: [],
  });
}

describe("OAuth sign-in is bound to the browser that started it", () => {
  beforeAll(async () => {
    db = await mysql.createConnection(DATABASE_URL);
    await applySchema();

    idp = await startIdp();
    const address = idp.address();
    if (!address || typeof address === "string") throw new Error("identity provider failed to listen");
    process.env.OAUTH_SERVER_URL = `http://127.0.0.1:${address.port}`;

    const [{ registerOAuthRoutes }, { appRouter }, { createContext }, { createExpressMiddleware }] =
      await Promise.all([
        import("../server/_core/oauth"),
        import("../server/routers"),
        import("../server/_core/context"),
        import("@trpc/server/adapters/express"),
      ]);

    const app: Express = express();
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

    appServer = createServer(app);
    await new Promise<void>((resolveListen) => {
      appServer.listen(0, "127.0.0.1", () => resolveListen());
    });
    const appAddress = appServer.address();
    if (!appAddress || typeof appAddress === "string") throw new Error("app failed to listen");
    baseUrl = `http://127.0.0.1:${appAddress.port}`;
  }, 30_000);

  afterAll(async () => {
    appServer?.close();
    idp?.close();
    await db?.end();
  });

  it("lets the browser that started the web callback finish sign-in and store its own records", async () => {
    await finishOwnSignIn("/api/oauth/callback", {
      openId: "owner-web-callback",
      name: "Web Owner",
      email: "web-owner@example.com",
    });
  });

  it("lets the client that started the mobile exchange finish sign-in and store its own records", async () => {
    await finishOwnSignIn("/api/oauth/mobile", {
      openId: "owner-mobile-exchange",
      name: "Mobile Owner",
      email: "mobile-owner@example.com",
    });
  });

  it("does not sign a different browser into the account that owns the web callback code, or store that browser's records there", async () => {
    await redeemOnOtherBrowser("/api/oauth/callback", {
      openId: "attacker-web-callback",
      name: "Web Attacker",
      email: "web-attacker@example.com",
    }, new Map());
  });

  it("does not sign a different client into the account that owns the mobile exchange code, or store that client's records there", async () => {
    await redeemOnOtherBrowser("/api/oauth/mobile", {
      openId: "attacker-mobile-exchange",
      name: "Mobile Attacker",
      email: "mobile-attacker@example.com",
    }, new Map());
  });

  it("does not accept a mobile browser opening another account's callback, including a session carried on the redirect", async () => {
    await redeemOnOtherBrowser(
      "/api/oauth/callback",
      {
        openId: "attacker-mobile-browser",
        name: "Mobile Browser Attacker",
        email: "mobile-browser-attacker@example.com",
      },
      new Map(),
      "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
    );
  });

  it("does not switch a browser that prepared its own sign-in onto another account's callback", async () => {
    const victimJar: Browser = new Map();
    await prepareSignIn(victimJar);
    await redeemOnOtherBrowser(
      "/api/oauth/callback",
      {
        openId: "attacker-crossed-state",
        name: "Crossed Attacker",
        email: "crossed-attacker@example.com",
      },
      victimJar,
    );
  });
});
