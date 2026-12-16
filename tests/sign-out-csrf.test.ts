/**
 * Cross-site session termination through the unauthenticated sign-out routes.
 *
 * These tests exercise the running API. They fail while a cross-site POST can
 * expire the session cookie, and they pass once that request leaves the
 * browser session in place.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import http from "node:http";
import { parseSetCookie, type SetCookie } from "cookie";
import { SignJWT } from "jose";
import mysql from "mysql2/promise";
import { COOKIE_NAME } from "../shared/const";

const API_HOST = "3000-preview.sg1.manus.computer";
const GENERIC_HOST = "api.petfolio.example";
const ATTACKER_ORIGIN = "https://attacker.example";
const PLACEHOLDER_JWT_SECRET = "placeholder-jwt-secret";
const PLACEHOLDER_APP_ID = "placeholder-app-id";
const VICTIM_OPEN_ID = "victim-open-id";
const VICTIM_NAME = "Victim User";
const DATABASE_URL =
  process.env.LOGOUT_TEST_DATABASE_URL ??
  "mysql://petfolio:placeholder-db-password@127.0.0.1:3306/petfolio";

type RawResponse = {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
};

let server: ChildProcessWithoutNullStreams;
let port = 0;
let sessionToken = "";

function request(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        method,
        path,
        headers,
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function setCookieList(headers: http.IncomingHttpHeaders): string[] {
  const value = headers["set-cookie"];
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

/** A Set-Cookie a browser would apply by deleting or emptying the session cookie. */
function sessionCookiesDropped(headers: http.IncomingHttpHeaders): SetCookie[] {
  return setCookieList(headers)
    .map((header) => parseSetCookie(header))
    .filter((cookie) => cookie.name === COOKIE_NAME)
    .filter((cookie) => {
      const expiredByAge = typeof cookie.maxAge === "number" && cookie.maxAge <= 0;
      const expiredByDate =
        cookie.expires instanceof Date && cookie.expires.getTime() <= Date.now();
      const emptied = cookie.value.length === 0;
      return expiredByAge || expiredByDate || emptied;
    });
}

function browserHeaders(extra: Record<string, string>): Record<string, string> {
  return {
    Host: API_HOST,
    "X-Forwarded-Proto": "https",
    ...extra,
  };
}

function crossSiteFormHeaders(host: string, token?: string): Record<string, string> {
  return browserHeaders({
    Host: host,
    Origin: ATTACKER_ORIGIN,
    Referer: `${ATTACKER_ORIGIN}/logout-trap`,
    "Sec-Fetch-Site": "cross-site",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Dest": "document",
    "Content-Type": "application/x-www-form-urlencoded",
    ...(token ? { Cookie: `${COOKIE_NAME}=${token}` } : {}),
  });
}

async function currentUser(token: string): Promise<RawResponse> {
  return request(
    "GET",
    "/api/auth/me",
    browserHeaders({
      Host: API_HOST,
      Origin: `https://${API_HOST}`,
      "Sec-Fetch-Site": "same-origin",
      Cookie: `${COOKIE_NAME}=${token}`,
    }),
  );
}

function expectSignedIn(response: RawResponse) {
  expect(response.status).toBe(200);
  const body = JSON.parse(response.body) as { user?: { openId?: string } };
  expect(body.user?.openId).toBe(VICTIM_OPEN_ID);
}

function expectSessionSurvives(response: RawResponse) {
  expect(sessionCookiesDropped(response.headers)).toEqual([]);
}

async function waitForServer(child: ChildProcessWithoutNullStreams): Promise<number> {
  return new Promise((resolve, reject) => {
    let output = "";
    const timer = setTimeout(() => {
      reject(new Error(`API server did not start.\n${output}`));
    }, 20_000);
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      const match = output.match(/server listening on port (\d+)/);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    };
    child.stdout.on("data", onData);
    child.stderr.on("data", onData);
    child.on("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`API server exited with ${code} before listening.\n${output}`));
    });
  });
}

beforeAll(async () => {
  const connection = await mysql.createConnection(DATABASE_URL);
  await connection.query(`
    CREATE TABLE IF NOT EXISTS users (
      id INT AUTO_INCREMENT PRIMARY KEY,
      openId VARCHAR(64) NOT NULL UNIQUE,
      name TEXT,
      email VARCHAR(320),
      loginMethod VARCHAR(64),
      role ENUM('user', 'admin') NOT NULL DEFAULT 'user',
      createdAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updatedAt TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
      lastSignedIn TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `);
  await connection.query(
    `INSERT INTO users (openId, name, email, loginMethod, role)
     VALUES (?, ?, ?, ?, 'user')
     ON DUPLICATE KEY UPDATE name = VALUES(name), email = VALUES(email)`,
    [VICTIM_OPEN_ID, VICTIM_NAME, "victim@example.com", "manus"],
  );
  await connection.end();

  sessionToken = await new SignJWT({
    openId: VICTIM_OPEN_ID,
    appId: PLACEHOLDER_APP_ID,
    name: VICTIM_NAME,
  })
    .setProtectedHeader({ alg: "HS256", typ: "JWT" })
    .setExpirationTime(Math.floor((Date.now() + 60 * 60 * 1000) / 1000))
    .sign(new TextEncoder().encode(PLACEHOLDER_JWT_SECRET));

  server = spawn("pnpm", ["exec", "tsx", "server/_core/index.ts"], {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      PORT: "3817",
      JWT_SECRET: PLACEHOLDER_JWT_SECRET,
      VITE_APP_ID: PLACEHOLDER_APP_ID,
      DATABASE_URL,
      OAUTH_SERVER_URL: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  port = await waitForServer(server);
}, 30_000);

afterAll(async () => {
  if (server && !server.killed) {
    server.kill("SIGTERM");
  }
});

describe("cross-site sign-out", () => {
  it("accepts the victim session before the cross-site request", async () => {
    expectSignedIn(await currentUser(sessionToken));
  });

  it("does not sign the victim out when another site submits the sign-out form", async () => {
    const before = await currentUser(sessionToken);
    expectSignedIn(before);

    const response = await request(
      "POST",
      "/api/auth/logout",
      crossSiteFormHeaders(API_HOST, sessionToken),
      "",
    );

    expectSessionSurvives(response);
    expectSignedIn(await currentUser(sessionToken));
  });

  it("does not expire the session cookie when the cross-site form omits it", async () => {
    const response = await request(
      "POST",
      "/api/auth/logout",
      crossSiteFormHeaders(API_HOST),
      "",
    );

    expectSessionSurvives(response);
    expectSignedIn(await currentUser(sessionToken));
  });

  it("does not expire the parent-domain session cookie for a non-portal host", async () => {
    const response = await request(
      "POST",
      "/api/auth/logout",
      crossSiteFormHeaders(GENERIC_HOST, sessionToken),
      "",
    );

    expectSessionSurvives(response);
    expectSignedIn(await currentUser(sessionToken));
  });

  it("does not sign the victim out when another site calls the tRPC logout mutation", async () => {
    const before = await currentUser(sessionToken);
    expectSignedIn(before);

    const preflight = await request(
      "OPTIONS",
      "/api/trpc/auth.logout",
      browserHeaders({
        Host: API_HOST,
        Origin: ATTACKER_ORIGIN,
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "content-type",
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
      }),
    );
    expectSessionSurvives(preflight);

    const response = await request(
      "POST",
      "/api/trpc/auth.logout",
      browserHeaders({
        Host: API_HOST,
        Origin: ATTACKER_ORIGIN,
        "Sec-Fetch-Site": "cross-site",
        "Sec-Fetch-Mode": "cors",
        "Sec-Fetch-Dest": "empty",
        "Content-Type": "application/json",
        Cookie: `${COOKIE_NAME}=${sessionToken}`,
      }),
      JSON.stringify({ json: null }),
    );

    expectSessionSurvives(response);
    expectSignedIn(await currentUser(sessionToken));
  });
});
