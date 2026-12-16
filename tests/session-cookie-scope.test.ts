/**
 * Session cookies must not be sent to other hosts that only share a
 * platform parent, and a session credential must stop working after logout.
 *
 * These tests exercise the sign-in, cookie, and logout routes. They fail
 * while a sibling host under the parent domain receives the session cookie,
 * or while a copied session credential still authorizes API calls after logout.
 */
import { createServer as createHttpsServer } from "node:https";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import https from "node:https";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Agent } from "undici";

vi.hoisted(() => {
  process.env.JWT_SECRET = "test-only-session-secret";
  process.env.VITE_APP_ID = "petfolio-test-app";
  delete process.env.EXPO_WEB_PREVIEW_URL;
  delete process.env.EXPO_PACKAGER_PROXY_URL;
});

import express, { type Express } from "express";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { createTRPCClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import axios from "axios";
import { registerOAuthRoutes } from "../server/_core/oauth";
import { createContext } from "../server/_core/context";
import { appRouter, type AppRouter } from "../server/routers";
import { sdk } from "../server/_core/sdk";
import * as db from "../server/db";
import { COOKIE_NAME } from "../shared/const";
import type { Pet, User } from "../drizzle/schema";

const VICTIM_OPEN_ID = "victim-open-id";
const OTHER_OPEN_ID = "other-open-id";

const victim: User = {
  id: 7,
  openId: VICTIM_OPEN_ID,
  name: "Victim User",
  email: "victim@example.com",
  loginMethod: "email",
  role: "user",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  lastSignedIn: new Date("2026-01-01T00:00:00Z"),
};

const other: User = {
  id: 8,
  openId: OTHER_OPEN_ID,
  name: "Other User",
  email: "other@example.com",
  loginMethod: "email",
  role: "user",
  createdAt: new Date("2026-01-01T00:00:00Z"),
  updatedAt: new Date("2026-01-01T00:00:00Z"),
  lastSignedIn: new Date("2026-01-01T00:00:00Z"),
};

function pet(userId: number, name: string): Pet {
  return {
    id: userId,
    localId: `local-${name}`,
    userId,
    name,
    species: "cat",
    breed: null,
    dateOfBirth: null,
    weight: null,
    weightUnit: "lb",
    photoUri: null,
    microchipNumber: null,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    updatedAt: new Date("2026-01-01T00:00:00Z"),
  };
}

const nibbles = pet(victim.id, "Nibbles");
const whiskers = pet(other.id, "Whiskers");

type Delivery = { host: string; path: string; hasSession: boolean };
const deliveries: Delivery[] = [];

const insecureAgent = new Agent({ connect: { rejectUnauthorized: false } });

let httpsPort = 0;
let httpsServer: ReturnType<typeof createHttpsServer>;
let chrome: ChildProcess | undefined;
let cdp: (method: string, params?: Record<string, unknown>) => Promise<any>;
let chromeProfile = "";

const HOST_PAIRS = [
  {
    label: "regional manus sandbox",
    victim: "3000-petfolioabc.sg1.manus.computer",
    sibling: "3000-otherproj.sg1.manus.computer",
  },
  {
    label: "another region and the other project's web host",
    victim: "3000-petfolioabc.us2.manus.computer",
    sibling: "8081-otherproj.us2.manus.computer",
  },
  {
    label: "default parent shared across platform subdomains",
    victim: "3000-petfolioabc.manuspre.computer",
    sibling: "8081-stranger.manuspre.computer",
  },
] as const;

function createApp(): Express {
  const app = express();
  app.use((req, _res, next) => {
    const raw = req.headers.cookie ?? "";
    const hasSession = raw
      .split(";")
      .some((part) => part.trim().startsWith(`${COOKIE_NAME}=`));
    deliveries.push({ host: req.hostname, path: req.path, hasSession });
    next();
  });
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));
  registerOAuthRoutes(app);
  app.get("/api/health", (_req, res) => {
    res.json({ ok: true });
  });
  app.get("/collect", (_req, res) => {
    res.type("html").send("<!doctype html><title>collect</title>");
  });
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    }),
  );
  return app;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      const { port } = address;
      server.close(() => resolve(port));
    });
  });
}

function makeCert(): Promise<{ key: string; cert: string }> {
  return new Promise((resolve, reject) => {
    const dir = mkdtempSync(join(tmpdir(), "petfolio-cert-"));
    const keyPath = join(dir, "key.pem");
    const certPath = join(dir, "cert.pem");
    const child = spawn(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-keyout",
        keyPath,
        "-out",
        certPath,
        "-days",
        "1",
        "-nodes",
        "-subj",
        "/CN=manus.test",
        "-addext",
        "subjectAltName=DNS:*.sg1.manus.computer,DNS:*.us2.manus.computer,DNS:*.manuspre.computer",
      ],
      { stdio: "ignore" },
    );
    child.on("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`openssl exited ${code}`));
        return;
      }
      const key = readFileSync(keyPath, "utf8");
      const cert = readFileSync(certPath, "utf8");
      rmSync(dir, { recursive: true, force: true });
      resolve({ key, cert });
    });
  });
}

type RawResponse = { status: number; headers: Record<string, string | string[] | undefined>; body: string };

function rawRequest(
  method: string,
  path: string,
  headers: Record<string, string>,
  body?: string,
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "127.0.0.1",
        port: httpsPort,
        path,
        method,
        headers,
        rejectUnauthorized: false,
      },
      (res: import("node:http").IncomingMessage) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers as RawResponse["headers"],
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

function sessionTokenFrom(response: RawResponse): string | undefined {
  const header = response.headers["set-cookie"];
  const lines = Array.isArray(header) ? header : header ? [header] : [];
  for (const line of lines) {
    const first = line.split(";")[0] ?? "";
    const eq = first.indexOf("=");
    if (eq === -1) continue;
    const name = first.slice(0, eq).trim();
    if (name !== COOKIE_NAME) continue;
    return decodeURIComponent(first.slice(eq + 1));
  }
  return undefined;
}

function apiClient(token?: string) {
  return createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `https://127.0.0.1:${httpsPort}/api/trpc`,
        transformer: superjson,
        headers() {
          if (!token) return {};
          return { Authorization: `Bearer ${token}` };
        },
        fetch(url, options) {
          return fetch(url, { ...options, dispatcher: insecureAgent } as RequestInit);
        },
      }),
    ],
  });
}

async function listPets(token: string): Promise<unknown> {
  return apiClient(token).pets.list.query();
}

async function issueViaCallback(host: string): Promise<string> {
  process.env.EXPO_WEB_PREVIEW_URL = `https://${host}:${httpsPort}/api/health`;
  const response = await rawRequest(
    "GET",
    "/api/oauth/callback?code=sample-code&state=sample-state",
    { Host: host, "x-forwarded-proto": "https" },
  );
  const token = sessionTokenFrom(response);
  if (!token) throw new Error(`callback on ${host} did not set a session cookie (status ${response.status})`);
  return token;
}

async function issueViaMobile(host: string): Promise<string> {
  const response = await rawRequest(
    "GET",
    "/api/oauth/mobile?code=sample-code&state=sample-state",
    { Host: host, "x-forwarded-proto": "https" },
  );
  const token = sessionTokenFrom(response);
  if (!token) throw new Error(`mobile exchange on ${host} did not set a session cookie (status ${response.status})`);
  return token;
}

async function issueViaSession(host: string): Promise<string> {
  const minted = await sdk.createSessionToken(victim.openId, { name: victim.name ?? "Victim User" });
  const response = await rawRequest(
    "POST",
    "/api/auth/session",
    {
      Host: host,
      "x-forwarded-proto": "https",
      Authorization: `Bearer ${minted}`,
      "Content-Type": "application/json",
    },
    "{}",
  );
  const token = sessionTokenFrom(response);
  if (!token) throw new Error(`session endpoint on ${host} did not set a session cookie (status ${response.status})`);
  return token;
}

async function issueViaGoogle(host: string): Promise<string> {
  const response = await rawRequest(
    "POST",
    "/api/auth/google",
    {
      Host: host,
      "Content-Type": "application/json",
    },
    JSON.stringify({ idToken: "placeholder-google-id-token" }),
  );
  const parsed = JSON.parse(response.body) as { sessionToken?: string };
  if (!parsed.sessionToken) {
    throw new Error(`google sign-in did not issue a session (status ${response.status})`);
  }
  return parsed.sessionToken;
}

async function logoutViaHttp(host: string, token: string): Promise<void> {
  const response = await rawRequest(
    "POST",
    "/api/auth/logout",
    {
      Host: host,
      "x-forwarded-proto": "https",
      Cookie: `${COOKIE_NAME}=${token}`,
      Authorization: `Bearer ${token}`,
    },
  );
  if (response.status >= 400) {
    throw new Error(`logout failed with status ${response.status}`);
  }
}

async function logoutViaTrpc(host: string, token: string): Promise<void> {
  const client = createTRPCClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `https://127.0.0.1:${httpsPort}/api/trpc`,
        transformer: superjson,
        headers() {
          return {
            Host: host,
            Cookie: `${COOKIE_NAME}=${token}`,
            Authorization: `Bearer ${token}`,
          };
        },
        fetch(url, options) {
          return fetch(url, { ...options, dispatcher: insecureAgent } as RequestInit);
        },
      }),
    ],
  });
  await client.auth.logout.mutate();
}

async function waitForDebugger(port: number): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // Chrome is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Chrome remote debugging port did not open");
}

async function startChrome(hosts: string[]): Promise<void> {
  const debugPort = await freePort();
  chromeProfile = mkdtempSync(join(tmpdir(), "petfolio-chrome-"));
  chrome = spawn(
    "google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      `--remote-debugging-port=${debugPort}`,
      `--user-data-dir=${chromeProfile}`,
      "--ignore-certificate-errors",
      `--host-resolver-rules=${hosts.map((host) => `MAP ${host} 127.0.0.1`).join(", ")}`,
      "--no-first-run",
      "--no-default-browser-check",
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  await waitForDebugger(debugPort);
  const list = (await fetch(`http://127.0.0.1:${debugPort}/json/list`).then((response) =>
    response.json(),
  )) as { type: string; webSocketDebuggerUrl?: string }[];
  const page = list.find((target) => target.type === "page" && target.webSocketDebuggerUrl);
  if (!page?.webSocketDebuggerUrl) throw new Error("Chrome did not expose a page target");
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("Chrome DevTools socket failed")));
  });
  let nextId = 0;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data)) as {
      id?: number;
      error?: { message?: string };
      result?: unknown;
    };
    if (!message.id || !pending.has(message.id)) return;
    const waiter = pending.get(message.id)!;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message ?? "cdp error"));
    else waiter.resolve(message.result);
  });
  cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params }));
    });
  await cdp("Page.enable");
  await cdp("Network.enable");
}

async function browserLocation(): Promise<string> {
  const result = (await cdp("Runtime.evaluate", {
    expression: "location.href + '\\n' + document.readyState",
  })) as { result?: { value?: string } };
  return result.result?.value ?? "";
}

async function navigate(url: string, settledHrefIncludes: string): Promise<void> {
  await cdp("Page.navigate", { url: "about:blank" });
  const blankDeadline = Date.now() + 5_000;
  while (Date.now() < blankDeadline) {
    const location = await browserLocation();
    if (location.startsWith("about:blank")) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  await cdp("Page.navigate", { url });
  const deadline = Date.now() + 10_000;
  let last = "";
  while (Date.now() < deadline) {
    last = await browserLocation();
    const [href, readyState] = last.split("\n");
    if (readyState === "complete" && href.includes(settledHrefIncludes)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${settledHrefIncludes}, last location was ${last}`);
}

describe("session cookie parent-domain theft", () => {
  beforeAll(async () => {
    vi.spyOn(sdk, "exchangeCodeForToken").mockResolvedValue({
      accessToken: "oauth-access-placeholder",
      tokenType: "Bearer",
      expiresIn: 3600,
      scope: "",
      idToken: "id-placeholder",
    });
    vi.spyOn(sdk, "getUserInfo").mockResolvedValue({
      openId: victim.openId,
      projectId: "petfolio-test-app",
      name: victim.name ?? "Victim User",
      email: victim.email,
      platform: "email",
      loginMethod: "email",
    });
    vi.spyOn(db, "getUserByOpenId").mockImplementation(async (openId: string) => {
      if (openId === victim.openId) return victim;
      if (openId === other.openId) return other;
      return undefined;
    });
    vi.spyOn(db, "getUserByEmail").mockImplementation(async (email: string) => {
      if (email === victim.email) return victim;
      if (email === other.email) return other;
      return undefined;
    });
    vi.spyOn(db, "getUserPets").mockImplementation(async (userId: number) => {
      if (userId === victim.id) return [nibbles];
      if (userId === other.id) return [whiskers];
      return [];
    });
    vi.spyOn(axios, "get").mockImplementation(async (url: string) => {
      if (typeof url === "string" && url.startsWith("https://oauth2.googleapis.com/tokeninfo")) {
        return {
          data: {
            email: victim.email,
            sub: "google-subject",
            name: victim.name,
          },
        };
      }
      throw new Error("unexpected outbound request");
    });

    const { key, cert } = await makeCert();
    const app = createApp();
    httpsServer = createHttpsServer({ key, cert }, app);
    await new Promise<void>((resolve) => httpsServer.listen(0, "127.0.0.1", resolve));
    const address = httpsServer.address();
    if (!address || typeof address === "string") throw new Error("https server has no port");
    httpsPort = address.port;

    const hosts = HOST_PAIRS.flatMap((pair) => [pair.victim, pair.sibling]);
    await startChrome(hosts);
  }, 30_000);

  afterAll(async () => {
    chrome?.kill("SIGKILL");
    if (chromeProfile) rmSync(chromeProfile, { recursive: true, force: true });
    await new Promise<void>((resolve) => httpsServer?.close(() => resolve()));
    await insecureAgent.close();
  });

  async function resetBrowser(): Promise<void> {
    deliveries.length = 0;
    await cdp("Network.clearBrowserCookies");
  }

  async function siblingReceivedSession(sibling: string): Promise<boolean> {
    return deliveries.some(
      (delivery) => delivery.host === sibling && delivery.path === "/collect" && delivery.hasSession,
    );
  }

  async function victimStoredSession(victimHost: string): Promise<boolean> {
    const stored = (await cdp("Network.getCookies", {
      urls: [`https://${victimHost}:${httpsPort}/`],
    })) as { cookies: { name: string }[] };
    return stored.cookies.some((cookie) => cookie.name === COOKIE_NAME);
  }

  async function signInThroughBrowser(
    kind: "callback" | "mobile" | "session",
    victimHost: string,
  ): Promise<void> {
    if (kind === "callback") {
      process.env.EXPO_WEB_PREVIEW_URL = `https://${victimHost}:${httpsPort}/api/health`;
      await navigate(
        `https://${victimHost}:${httpsPort}/api/oauth/callback?code=sample-code&state=sample-state`,
        "/api/health",
      );
      return;
    }
    if (kind === "mobile") {
      await navigate(
        `https://${victimHost}:${httpsPort}/api/oauth/mobile?code=sample-code&state=sample-state`,
        "/api/oauth/mobile",
      );
      return;
    }
    await navigate(`https://${victimHost}:${httpsPort}/api/health`, "/api/health");
    const minted = await sdk.createSessionToken(victim.openId, { name: victim.name ?? "Victim User" });
    const posted = (await cdp("Runtime.evaluate", {
      awaitPromise: true,
      expression: `fetch("/api/auth/session", { method: "POST", credentials: "include", headers: { "Authorization": "Bearer ${minted}", "Content-Type": "application/json" }, body: "{}" }).then(r => r.status)`,
    })) as { result?: { value?: number } };
    if (posted.result?.value !== 200) {
      throw new Error(`browser session establishment returned ${posted.result?.value}`);
    }
  }

  async function expectNoSiblingDelivery(
    kind: "callback" | "mobile" | "session",
    pair: (typeof HOST_PAIRS)[number],
  ): Promise<void> {
    await resetBrowser();
    await signInThroughBrowser(kind, pair.victim);
    const storedForVictim = await victimStoredSession(pair.victim);
    await navigate(`https://${pair.sibling}:${httpsPort}/collect`, "/collect");
    const leaked = await siblingReceivedSession(pair.sibling);
    expect(storedForVictim, `${kind} on ${pair.label} should still set a session cookie for the signing-in host`).toBe(
      true,
    );
    expect(leaked, `${kind} on ${pair.label} delivered the session cookie to ${pair.sibling}`).toBe(false);
  }

  it(
    "does not attach the OAuth callback session cookie to another host under the same parent",
    async () => {
      for (const pair of HOST_PAIRS) {
        await expectNoSiblingDelivery("callback", pair);
      }
    },
    60_000,
  );

  it(
    "does not attach the mobile OAuth session cookie to another host under the same parent",
    async () => {
      for (const pair of HOST_PAIRS) {
        await expectNoSiblingDelivery("mobile", pair);
      }
    },
    60_000,
  );

  it(
    "does not attach the session-endpoint cookie to another host under the same parent",
    async () => {
      for (const pair of HOST_PAIRS) {
        await expectNoSiblingDelivery("session", pair);
      }
    },
    60_000,
  );

  async function expectCopiedCredentialDies(
    issue: (host: string) => Promise<string>,
    logout: (host: string, token: string) => Promise<void>,
  ): Promise<void> {
    const host = HOST_PAIRS[0].victim;
    const token = await issue(host);
    const otherToken = await sdk.createSessionToken(other.openId, { name: other.name ?? "Other User" });

    const before = await rawRequest("GET", "/api/auth/me", {
      Host: host,
      Authorization: `Bearer ${token}`,
    });
    expect(before.status).toBe(200);
    expect(before.body).toContain(VICTIM_OPEN_ID);

    const petsBefore = await listPets(token);
    expect(JSON.stringify(petsBefore)).toContain("Nibbles");
    expect(JSON.stringify(petsBefore)).not.toContain("Whiskers");

    await logout(host, token);

    const after = await rawRequest("GET", "/api/auth/me", {
      Host: host,
      Authorization: `Bearer ${token}`,
    });
    expect(after.status).toBe(401);
    expect(after.body).not.toContain(VICTIM_OPEN_ID);

    await expect(listPets(token)).rejects.toBeTruthy();

    const otherMe = await rawRequest("GET", "/api/auth/me", {
      Host: host,
      Authorization: `Bearer ${otherToken}`,
    });
    expect(otherMe.status).toBe(200);
    expect(otherMe.body).toContain(OTHER_OPEN_ID);
    const otherPets = await listPets(otherToken);
    expect(JSON.stringify(otherPets)).toContain("Whiskers");
  }

  it("rejects a session copied from the OAuth callback after HTTP logout", async () => {
    await expectCopiedCredentialDies(issueViaCallback, logoutViaHttp);
  });

  it("rejects a session copied from the mobile OAuth response after HTTP logout", async () => {
    await expectCopiedCredentialDies(issueViaMobile, logoutViaHttp);
  });

  it("rejects a session copied from the session endpoint after the tRPC logout", async () => {
    await expectCopiedCredentialDies(issueViaSession, logoutViaTrpc);
  });

  it("rejects a Google-issued session after HTTP logout", async () => {
    await expectCopiedCredentialDies(issueViaGoogle, logoutViaHttp);
  });

  it("rejects a session copied from the OAuth callback after the tRPC logout", async () => {
    await expectCopiedCredentialDies(issueViaCallback, logoutViaTrpc);
  });
});
