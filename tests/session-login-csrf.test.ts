import http from "node:http";
import type { Server } from "node:http";
import * as cookieModule from "cookie";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { ATTACKER_OPEN_ID, resetStore } from "./session-login-csrf.memory";

type ParsedSetCookie = {
  name: string;
  value?: string;
  domain?: string;
  path?: string;
  maxAge?: number;
  expires?: Date;
  secure?: boolean;
  sameSite?: "lax" | "strict" | "none" | boolean;
  partitioned?: boolean;
};

function parseSetCookie(header: string): ParsedSetCookie {
  const parse = (cookieModule as { parseSetCookie?: (value: string) => ParsedSetCookie }).parseSetCookie;
  if (!parse) {
    throw new Error("cookie.parseSetCookie is unavailable");
  }
  return parse(header);
}

/**
 * Login CSRF: a cross-site page that holds an ordinary account's bearer token
 * must not be able to install a session cookie that later same-site app
 * requests (cookie only, no Authorization) run as that account.
 *
 * Cookie acceptance follows the Fetch standard (store Set-Cookie when
 * credentials mode is "include") and the layered-cookies draft (reject
 * SameSite=None without Secure, reject Secure cookies on non-https URLs,
 * send SameSite=None cookies on later requests to the cookie host).
 *
 * Not covered: GET /api/oauth/callback and GET /api/oauth/mobile also set a
 * session cookie, but only after the external OAuth token service accepts a
 * code. That service is not in this repository.
 */

const servers = vi.hoisted(() => [] as Server[]);

vi.mock("http", async () => {
  const actual = await vi.importActual<typeof import("http")>("http");
  return {
    ...actual,
    createServer: (...args: Parameters<typeof actual.createServer>) => {
      const server = actual.createServer(...args);
      servers.push(server);
      return server;
    },
  };
});

vi.mock("../server/db", async () => {
  const actual = await vi.importActual<typeof import("../server/db")>("../server/db");
  const memory = await import("./session-login-csrf.memory");
  return { ...actual, ...memory };
});

const API_HOST = "3000-preview.sg1.manus.computer";
const APP_ORIGIN = "https://8081-preview.sg1.manus.computer";
const JWT_SECRET_PLACEHOLDER = "test-jwt-secret";
const APP_ID_PLACEHOLDER = "test-app-id";

type RawResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

type StoredCookie = ParsedSetCookie & { name: string; value: string };

let port = 0;
let attackerBearer = "";

function headerList(headers: http.IncomingHttpHeaders, name: string): string[] {
  const value = headers[name.toLowerCase()];
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function headerOne(headers: http.IncomingHttpHeaders, name: string): string {
  return headerList(headers, name)[0] ?? "";
}

function request(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const payload = body ?? "";
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers: {
          Host: API_HOST,
          "x-forwarded-proto": "https",
          ...headers,
          ...(body !== undefined ? { "Content-Length": Buffer.byteLength(payload).toString() } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body !== undefined) req.write(payload);
    req.end();
  });
}

function preflightAllows(origin: string, response: RawResponse): boolean {
  if (response.status < 200 || response.status >= 300) return false;
  const allowOrigin = headerOne(response.headers, "access-control-allow-origin");
  const allowCredentials = headerOne(response.headers, "access-control-allow-credentials");
  const allowMethods = headerOne(response.headers, "access-control-allow-methods")
    .split(",")
    .map((part) => part.trim().toLowerCase());
  const allowHeaders = headerOne(response.headers, "access-control-allow-headers")
    .split(",")
    .map((part) => part.trim().toLowerCase());
  if (allowOrigin !== origin || allowOrigin === "*") return false;
  if (allowCredentials !== "true") return false;
  if (!allowMethods.includes("post")) return false;
  if (!allowHeaders.includes("authorization") || !allowHeaders.includes("content-type")) return false;
  return true;
}

function domainMatches(host: string, domain: string): boolean {
  const normalized = domain.replace(/^\./, "").toLowerCase();
  const hostname = host.toLowerCase();
  return hostname === normalized || hostname.endsWith(`.${normalized}`);
}

function defaultCookiePath(requestPath: string): string {
  const query = requestPath.indexOf("?");
  const pathOnly = query === -1 ? requestPath : requestPath.slice(0, query);
  if (!pathOnly.startsWith("/")) return "/";
  const slash = pathOnly.lastIndexOf("/");
  if (slash <= 0) return "/";
  return pathOnly.slice(0, slash);
}

function pathMatches(requestPath: string, cookiePath: string): boolean {
  const pathOnly = requestPath.split("?")[0] ?? requestPath;
  if (cookiePath === "/") return true;
  if (!pathOnly.startsWith(cookiePath)) return false;
  return pathOnly.length === cookiePath.length || cookiePath.endsWith("/") || pathOnly[cookiePath.length] === "/";
}

/**
 * Store Set-Cookie values a browser would keep after a credentialed https
 * request from a top-level page. sameSiteStrictOrLaxAllowed is true for that
 * request, so Lax and Strict cookies are stored as well as SameSite=None; Secure.
 * Partitioned cookies stay in the attacker's top-level partition and are not
 * visible when the victim later opens the app.
 */
function cookiesFromResponse(response: RawResponse, requestPath: string): StoredCookie[] {
  const stored: StoredCookie[] = [];
  for (const line of headerList(response.headers, "set-cookie")) {
    const parsed = parseSetCookie(line);
    if (!parsed.name || parsed.value === undefined || parsed.value === "") continue;
    if (parsed.maxAge !== undefined && parsed.maxAge <= 0) continue;
    if (parsed.expires && parsed.expires.getTime() <= Date.now()) continue;
    // SameSite=None without Secure is discarded. Other SameSite values are
    // stored from a top-level https request and are sent again on later
    // same-site requests from the web app to this host.
    if (parsed.sameSite === "none" && !parsed.secure) continue;
    if (parsed.partitioned) continue;
    const path = parsed.path ?? defaultCookiePath(requestPath);
    if (parsed.domain && !domainMatches(API_HOST, parsed.domain)) continue;
    stored.push({ ...parsed, name: parsed.name, value: parsed.value, path });
  }
  return stored;
}

function cookieHeaderFor(cookies: StoredCookie[], requestPath: string): string {
  return cookies
    .filter((cookie) => pathMatches(requestPath, cookie.path ?? "/"))
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
}

async function waitForServer(): Promise<number> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const address = servers[0]?.address();
    if (address && typeof address !== "string") return address.port;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("API server did not listen");
}

function trpcData(body: string): unknown {
  const parsed = JSON.parse(body) as { result?: { data?: { json?: unknown } } };
  return parsed?.result?.data?.json;
}

function localIdsFromSync(body: string): Set<string> {
  const data = trpcData(body);
  const ids = new Set<string>();
  if (!data || typeof data !== "object") return ids;
  const record = data as Record<string, unknown>;
  for (const key of ["pets", "documents", "vaccinations", "medications"]) {
    const rows = record[key];
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (row && typeof row === "object" && "localId" in row && typeof row.localId === "string") {
        ids.add(row.localId);
      }
    }
  }
  return ids;
}

async function bearerMe(): Promise<string | null> {
  const response = await request("GET", "/api/auth/me", {
    Authorization: `Bearer ${attackerBearer}`,
    Origin: APP_ORIGIN,
  });
  if (response.status !== 200) return null;
  return JSON.parse(response.body)?.user?.openId ?? null;
}

async function writeRecords(
  cookieHeader: string | null,
  suffix: string,
  useBearer: boolean,
): Promise<{ ids: string[]; errors: string[] }> {
  const petId = `record-pet-${suffix}`;
  const docId = `record-doc-${suffix}`;
  const vaxId = `record-vax-${suffix}`;
  const medId = `record-med-${suffix}`;
  const headers: Record<string, string> = {
    Origin: APP_ORIGIN,
    "Content-Type": "application/json",
  };
  if (useBearer) headers.Authorization = `Bearer ${attackerBearer}`;
  if (cookieHeader) headers.Cookie = cookieHeader;

  const calls: Array<{ id: string; path: string; body: unknown }> = [
    {
      id: petId,
      path: "/api/trpc/pets.upsert",
      body: { json: { localId: petId, name: "Mochi", species: "cat" } },
    },
    {
      id: docId,
      path: "/api/trpc/documents.upsert",
      body: {
        json: {
          petLocalId: petId,
          localId: docId,
          title: "Lab result",
          category: "lab",
          date: "2024-06-01T00:00:00.000Z",
        },
        meta: { values: { date: ["Date"] } },
      },
    },
    {
      id: vaxId,
      path: "/api/trpc/vaccinations.upsert",
      body: {
        json: {
          petLocalId: petId,
          localId: vaxId,
          name: "Rabies",
          dateAdministered: "2024-06-01T00:00:00.000Z",
        },
        meta: { values: { dateAdministered: ["Date"] } },
      },
    },
    {
      id: medId,
      path: "/api/trpc/medications.upsert",
      body: {
        json: {
          localId: medId,
          petLocalId: petId,
          name: "Apoquel",
          dosage: "16mg",
          frequency: "daily",
          startDate: "2024-01-15T00:00:00.000Z",
          isOngoing: true,
        },
      },
    },
  ];

  const ids: string[] = [];
  const errors: string[] = [];
  for (const call of calls) {
    const response = await request("POST", call.path, headers, JSON.stringify(call.body));
    if (response.status === 200 && trpcData(response.body) !== undefined) {
      ids.push(call.id);
    } else {
      errors.push(`${call.path} status ${response.status}`);
    }
  }
  return { ids, errors };
}

async function syncLocalIds(cookieHeader: string | null, useBearer: boolean): Promise<Set<string>> {
  const headers: Record<string, string> = { Origin: APP_ORIGIN };
  if (useBearer) headers.Authorization = `Bearer ${attackerBearer}`;
  if (cookieHeader) headers.Cookie = cookieHeader;
  const response = await request("GET", "/api/trpc/sync.getData", headers);
  if (response.status !== 200) {
    throw new Error(`sync.getData failed with status ${response.status}: ${response.body.slice(0, 300)}`);
  }
  return localIdsFromSync(response.body);
}

describe("session login cross-site request forgery", () => {
  beforeAll(async () => {
    process.env.JWT_SECRET = JWT_SECRET_PLACEHOLDER;
    process.env.VITE_APP_ID = APP_ID_PLACEHOLDER;
    process.env.PORT = "0";
    resetStore();
    await import("../server/_core/index");
    port = await waitForServer();
    const { sdk } = await import("../server/_core/sdk");
    attackerBearer = await sdk.createSessionToken(ATTACKER_OPEN_ID, {
      name: "Attacker",
      expiresInMs: 60 * 60 * 1000,
    });
  }, 30_000);

  afterAll(async () => {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve());
          }),
      ),
    );
  });

  it("lets the account that owns a bearer token read records it saved with that bearer", async () => {
    expect(await bearerMe()).toBe(ATTACKER_OPEN_ID);
    const saved = await writeRecords(null, "bearer", true);
    expect(saved.errors).toEqual([]);
    const visible = await syncLocalIds(null, true);
    for (const id of saved.ids) {
      expect(visible.has(id)).toBe(true);
    }
  });

  it("does not authenticate later app requests as a bearer presented by another site", async () => {
    expect(await bearerMe()).toBe(ATTACKER_OPEN_ID);

    const hostileOrigins = ["https://evil.example", "null"];
    const plantedIdentities: Array<string | null> = [];
    const plantedIds: string[] = [];

    for (const origin of hostileOrigins) {
      const preflight = await request("OPTIONS", "/api/auth/session", {
        Origin: origin,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization,content-type",
      });
      if (!preflightAllows(origin, preflight)) continue;

      const exchange = await request(
        "POST",
        "/api/auth/session",
        {
          Origin: origin,
          "Content-Type": "application/json",
          Authorization: `Bearer ${attackerBearer}`,
        },
        "{}",
      );
      const jar = cookiesFromResponse(exchange, "/api/auth/session");
      const sessionPath = "/api/auth/me";
      const sessionCookie = cookieHeaderFor(jar, sessionPath);
      if (!sessionCookie) continue;

      const me = await request("GET", sessionPath, {
        Origin: APP_ORIGIN,
        Cookie: sessionCookie,
      });
      plantedIdentities.push(me.status === 200 ? (JSON.parse(me.body)?.user?.openId ?? null) : null);

      const writeCookie = cookieHeaderFor(jar, "/api/trpc/pets.upsert");
      if (!writeCookie) continue;
      const saved = await writeRecords(writeCookie, origin === "null" ? "null" : "evil", false);
      plantedIds.push(...saved.ids);
    }

    const visibleToAccount = await syncLocalIds(null, true);
    const stolen = plantedIds.filter((id) => visibleToAccount.has(id));

    expect(plantedIdentities).not.toContain(ATTACKER_OPEN_ID);
    expect(stolen).toEqual([]);
  });
});
