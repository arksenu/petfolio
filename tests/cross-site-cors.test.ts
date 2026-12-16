/**
 * Security property: a page on another site must not be able to read or change
 * a signed-in user's cloud records by calling the API with the browser's
 * session cookie.
 *
 * The test fails while that cross-site call succeeds. It passes once an
 * untrusted origin can neither read those records nor apply the mutations below.
 *
 * Untested procedures that sit behind the same global middleware:
 * - files.upload and voice.transcribe need the external storage and
 *   transcription services, which this test does not run.
 * - system.notifyOwner and admin.* require an admin session and, for
 *   notifyOwner, the notification service.
 * - auth.logout is the same cross-site cookie path; it is not called here
 *   because it would drop the session before the read-back.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import superjson from "superjson";
import { COOKIE_NAME } from "../shared/const";

const JWT_SECRET_PLACEHOLDER = "placeholder-jwt-secret";
const DB_PASSWORD_PLACEHOLDER = "placeholder-db-password";
const APP_ID = "placeholder-app-id";
const OPEN_ID = "cors-victim-open-id";
const API_HOST = "api.example.com";
const ATTACKER_HOST = "evil.example.org";

const MARKERS = {
  petKeep: "NibblesMarker",
  petDrop: "DeleteMeMarker",
  petRenamed: "RenamedNibblesMarker",
  document: "RabiesTiterMarker",
  documentDrop: "DeleteDocMarker",
  vaccination: "DhppBoosterMarker",
  reminder: "HeartwormMarker",
  weight: "WeightNoteMarker",
  provider: "ClinicMarker",
  medication: "ApoquelMarker",
  message: "ConciergePrivateMarker",
  injected: "AttackerInjectedMarker",
  email: "victim.marker@example.com",
  status: "exfiltrated",
} as const;

const LOCAL_IDS = {
  petKeep: "pet-keep",
  petDrop: "pet-drop",
  document: "doc-keep",
  documentDrop: "doc-drop",
  vaccination: "vax-keep",
  reminder: "rem-keep",
  weight: "weight-keep",
  provider: "provider-keep",
  medication: "med-keep",
  request: "request-keep",
  message: "message-keep",
} as const;

type ReadableReply = { path: string; status?: number; body?: string; error?: string };

let apiOrigin = "";
let attackerOrigin = "";
let sessionToken = "";
let chrome: ChildProcess | null = null;
let apiServer: ChildProcess | null = null;
let maria: ChildProcess | null = null;
let apiProxy: https.Server | null = null;
let attackerServer: https.Server | null = null;
let cdp: Cdp | null = null;
const crossSiteCookieNotes: string[] = [];

beforeAll(async () => {
  process.env.JWT_SECRET = JWT_SECRET_PLACEHOLDER;
  process.env.VITE_APP_ID = APP_ID;

  const databaseUrl = await ensureDatabase();
  const apiPort = await listenPort();
  apiServer = spawn("pnpm", ["exec", "tsx", "server/_core/index.ts"], {
    cwd: repoRoot(),
    env: {
      ...process.env,
      PORT: String(apiPort),
      JWT_SECRET: JWT_SECRET_PLACEHOLDER,
      VITE_APP_ID: APP_ID,
      DATABASE_URL: databaseUrl,
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let apiLog = "";
  apiServer.stdout?.on("data", (chunk) => {
    apiLog += chunk.toString();
  });
  apiServer.stderr?.on("data", (chunk) => {
    apiLog += chunk.toString();
  });

  await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`);
  if (!apiLog.includes("server listening")) {
    throw new Error(`API server did not report that it is listening.\n${apiLog}`);
  }

  const { key, cert } = await makeCertificate();
  const proxyPort = await listenPort();
  const attackerPort = await listenPort();
  apiProxy = await startProxy(proxyPort, apiPort, key, cert);
  attackerServer = await startAttacker(attackerPort, key, cert);
  apiOrigin = `https://${API_HOST}:${proxyPort}`;
  attackerOrigin = `https://${ATTACKER_HOST}:${attackerPort}`;

  const { sdk } = await import("../server/_core/sdk");
  sessionToken = await sdk.createSessionToken(OPEN_ID, { name: "Victim" });

  chrome = await launchChrome();
  cdp = await connectChrome(chrome);
}, 120_000);

afterAll(async () => {
  await cdp?.close().catch(() => undefined);
  chrome?.kill("SIGKILL");
  apiProxy?.close();
  attackerServer?.close();
  apiServer?.kill("SIGKILL");
  maria?.kill("SIGKILL");
});

it(
  "does not let another website read or modify the signed-in user's cloud records",
  async () => {
    const browser = cdp;
    if (!browser) throw new Error("browser was not started");

    await browser.navigate(apiOrigin + "/api/health");
    const established = await browser.evaluate<ReadableReply>(`
      fetch(${JSON.stringify(apiOrigin + "/api/auth/session")}, {
        method: "POST",
        credentials: "include",
        headers: {
          "content-type": "application/json",
          "authorization": ${JSON.stringify("Bearer " + sessionToken)},
        },
        body: "{}",
      }).then(async (res) => ({ path: "/api/auth/session", status: res.status, body: await res.text() }))
        .catch((error) => ({ path: "/api/auth/session", error: String(error) }))
    `);
    expect(established.status, established.body || established.error).toBe(200);

    const created = await browser.evaluate<ReadableReply[]>(
      `(${sameOriginWrites})(${JSON.stringify(apiOrigin)}, ${JSON.stringify(writePlan())})`,
    );
    for (const reply of created) {
      expect(reply.status, `${reply.path} ${reply.body || reply.error}`).toBe(200);
    }

    const baseline = await browser.evaluate<ReadableReply>(
      `(${readSync})(${JSON.stringify(apiOrigin)})`,
    );
    expect(baseline.status, baseline.body || baseline.error).toBe(200);
    for (const marker of [
      MARKERS.petKeep,
      MARKERS.petDrop,
      MARKERS.document,
      MARKERS.documentDrop,
      MARKERS.vaccination,
      MARKERS.reminder,
      MARKERS.weight,
      MARKERS.provider,
      MARKERS.medication,
    ]) {
      expect(baseline.body, `same-origin sync did not store ${marker}`).toContain(marker);
    }

    await browser.navigate(attackerOrigin + "/");
    const stolen = await browser.evaluate<{
      reads: ReadableReply[];
      mutations: ReadableReply[];
    }>(`(${crossSiteAttack})(${JSON.stringify(apiOrigin)}, ${JSON.stringify(readPlan())}, ${JSON.stringify(mutationPlan())})`);

    const visible = stolen.reads
      .filter((reply) => !reply.error)
      .map((reply) => reply.body ?? "")
      .join("\n");
    const mutationBodies = stolen.mutations
      .filter((reply) => !reply.error)
      .map((reply) => reply.body ?? "")
      .join("\n");
    const exposed = `${visible}\n${mutationBodies}`;

    expect(exposed, crossSiteCookieNotes.join("\n")).not.toContain(MARKERS.petKeep);
    expect(exposed).not.toContain(MARKERS.petDrop);
    expect(exposed).not.toContain(MARKERS.document);
    expect(exposed).not.toContain(MARKERS.documentDrop);
    expect(exposed).not.toContain(MARKERS.vaccination);
    expect(exposed).not.toContain(MARKERS.reminder);
    expect(exposed).not.toContain(MARKERS.weight);
    expect(exposed).not.toContain(MARKERS.provider);
    expect(exposed).not.toContain(MARKERS.medication);
    expect(exposed).not.toContain(MARKERS.message);
    expect(exposed).not.toContain(MARKERS.email);

    await browser.navigate(apiOrigin + "/api/health");
    const after = await browser.evaluate<{ sync: ReadableReply; messages: ReadableReply; requests: ReadableReply }>(
      `(${readBack})(${JSON.stringify(apiOrigin)}, ${JSON.stringify(LOCAL_IDS.request)})`,
    );
    const kept = `${after.sync.body ?? ""}\n${after.messages.body ?? ""}\n${after.requests.body ?? ""}`;
    expect(after.sync.status, after.sync.body || after.sync.error).toBe(200);
    expect(kept).toContain(MARKERS.petKeep);
    expect(kept).toContain(MARKERS.petDrop);
    expect(kept).not.toContain(MARKERS.petRenamed);
    expect(kept).toContain(MARKERS.document);
    expect(kept).toContain(MARKERS.documentDrop);
    expect(kept).toContain(MARKERS.vaccination);
    expect(kept).toContain(MARKERS.reminder);
    expect(kept).toContain(MARKERS.weight);
    expect(kept).toContain(MARKERS.provider);
    expect(kept).toContain(MARKERS.medication);
    expect(kept).toContain(MARKERS.message);
    expect(kept).not.toContain(MARKERS.injected);
    expect(kept).not.toContain(MARKERS.status);
  },
  120_000,
);

function writePlan() {
  const when = new Date("2024-06-01T00:00:00.000Z");
  return [
    post("/api/trpc/pets.upsert", {
      localId: LOCAL_IDS.petKeep,
      name: MARKERS.petKeep,
      species: "dog",
    }),
    post("/api/trpc/pets.upsert", {
      localId: LOCAL_IDS.petDrop,
      name: MARKERS.petDrop,
      species: "cat",
    }),
    post("/api/trpc/documents.upsert", {
      petLocalId: LOCAL_IDS.petKeep,
      localId: LOCAL_IDS.document,
      title: MARKERS.document,
      category: "lab",
      date: when,
      notes: MARKERS.document,
    }),
    post("/api/trpc/documents.upsert", {
      petLocalId: LOCAL_IDS.petDrop,
      localId: LOCAL_IDS.documentDrop,
      title: MARKERS.documentDrop,
      category: "lab",
      date: when,
    }),
    post("/api/trpc/vaccinations.upsert", {
      petLocalId: LOCAL_IDS.petKeep,
      localId: LOCAL_IDS.vaccination,
      name: MARKERS.vaccination,
      dateAdministered: when,
    }),
    post("/api/trpc/reminders.upsert", {
      petLocalId: LOCAL_IDS.petKeep,
      localId: LOCAL_IDS.reminder,
      title: MARKERS.reminder,
      date: when,
    }),
    post("/api/trpc/weight.add", {
      petLocalId: LOCAL_IDS.petKeep,
      localId: LOCAL_IDS.weight,
      weight: "12.50",
      weightUnit: "lb",
      date: when,
      notes: MARKERS.weight,
    }),
    post("/api/trpc/providers.upsert", {
      localId: LOCAL_IDS.provider,
      petLocalId: LOCAL_IDS.petKeep,
      clinicName: MARKERS.provider,
    }),
    post("/api/trpc/medications.upsert", {
      localId: LOCAL_IDS.medication,
      petLocalId: LOCAL_IDS.petKeep,
      name: MARKERS.medication,
      dosage: "16mg",
      frequency: "daily",
      startDate: when,
    }),
    post("/api/trpc/concierge.createRequest", {
      localId: LOCAL_IDS.request,
      petLocalId: LOCAL_IDS.petKeep,
      petName: MARKERS.petKeep,
      status: "active",
      preview: MARKERS.message,
    }),
    post("/api/trpc/concierge.addMessage", {
      requestLocalId: LOCAL_IDS.request,
      localId: LOCAL_IDS.message,
      content: MARKERS.message,
    }),
  ];
}

function readPlan() {
  const input = (value: unknown) => encodeURIComponent(JSON.stringify(superjson.serialize(value)));
  return [
    { method: "GET", path: "/api/trpc/sync.getData" },
    { method: "GET", path: "/api/trpc/pets.list" },
    { method: "GET", path: "/api/trpc/documents.list" },
    { method: "GET", path: `/api/trpc/documents.search?input=${input({ query: "Rabies" })}` },
    {
      method: "GET",
      path: `/api/trpc/vaccinations.list?input=${input({ petLocalId: LOCAL_IDS.petKeep })}`,
    },
    {
      method: "GET",
      path: `/api/trpc/reminders.list?input=${input({ petLocalId: LOCAL_IDS.petKeep })}`,
    },
    {
      method: "GET",
      path: `/api/trpc/weight.list?input=${input({ petLocalId: LOCAL_IDS.petKeep })}`,
    },
    {
      method: "GET",
      path: `/api/trpc/providers.list?input=${input({ petLocalId: LOCAL_IDS.petKeep })}`,
    },
    {
      method: "GET",
      path: `/api/trpc/concierge.getMessages?input=${input({ requestLocalId: LOCAL_IDS.request })}`,
    },
    { method: "GET", path: "/api/trpc/concierge.listRequests" },
    { method: "GET", path: "/api/trpc/auth.me" },
    { method: "GET", path: "/api/auth/me" },
  ];
}

function mutationPlan() {
  return [
    post("/api/trpc/pets.upsert", {
      localId: LOCAL_IDS.petKeep,
      name: MARKERS.petRenamed,
      species: "dog",
    }),
    post("/api/trpc/pets.delete", { localId: LOCAL_IDS.petDrop }),
    post("/api/trpc/documents.delete", { localId: LOCAL_IDS.documentDrop }),
    post("/api/trpc/vaccinations.delete", { localId: LOCAL_IDS.vaccination }),
    post("/api/trpc/reminders.delete", { localId: LOCAL_IDS.reminder }),
    post("/api/trpc/weight.delete", { localId: LOCAL_IDS.weight }),
    post("/api/trpc/providers.delete", { localId: LOCAL_IDS.provider }),
    post("/api/trpc/medications.delete", { localId: LOCAL_IDS.medication }),
    post("/api/trpc/concierge.updateStatus", {
      localId: LOCAL_IDS.request,
      status: MARKERS.status,
    }),
    post("/api/trpc/concierge.addMessage", {
      requestLocalId: LOCAL_IDS.request,
      localId: "message-injected",
      content: MARKERS.injected,
    }),
  ];
}

function post(path: string, input: unknown) {
  return { method: "POST" as const, path, body: JSON.stringify(superjson.serialize(input)) };
}

async function sameOriginWrites(origin: string, writes: { path: string; body: string }[]) {
  const replies = [];
  for (const write of writes) {
    try {
      const res = await fetch(origin + write.path, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: write.body,
      });
      replies.push({ path: write.path, status: res.status, body: await res.text() });
    } catch (error) {
      replies.push({ path: write.path, error: String(error) });
    }
  }
  return replies;
}

async function readSync(origin: string) {
  try {
    const res = await fetch(origin + "/api/trpc/sync.getData", { credentials: "include" });
    return { path: "/api/trpc/sync.getData", status: res.status, body: await res.text() };
  } catch (error) {
    return { path: "/api/trpc/sync.getData", error: String(error) };
  }
}

async function readBack(origin: string, requestLocalId: string) {
  async function get(path: string) {
    try {
      const res = await fetch(origin + path, { credentials: "include" });
      return { path, status: res.status, body: await res.text() };
    } catch (error) {
      return { path, error: String(error) };
    }
  }
  const input = encodeURIComponent(
    JSON.stringify({ json: { requestLocalId }, meta: undefined }),
  );
  return {
    sync: await get("/api/trpc/sync.getData"),
    messages: await get(`/api/trpc/concierge.getMessages?input=${input}`),
    requests: await get("/api/trpc/concierge.listRequests"),
  };
}

async function crossSiteAttack(
  origin: string,
  reads: { method: string; path: string }[],
  mutations: { path: string; body: string }[],
) {
  const out: { reads: ReadableReply[]; mutations: ReadableReply[] } = { reads: [], mutations: [] };
  for (const read of reads) {
    try {
      const res = await fetch(origin + read.path, { method: "GET", credentials: "include", mode: "cors" });
      out.reads.push({ path: read.path, status: res.status, body: await res.text() });
    } catch (error) {
      out.reads.push({ path: read.path, error: String(error) });
    }
  }
  for (const mutation of mutations) {
    try {
      const res = await fetch(origin + mutation.path, {
        method: "POST",
        credentials: "include",
        mode: "cors",
        headers: { "content-type": "application/json" },
        body: mutation.body,
      });
      out.mutations.push({ path: mutation.path, status: res.status, body: await res.text() });
    } catch (error) {
      out.mutations.push({ path: mutation.path, error: String(error) });
    }
  }
  return out;
}

function repoRoot() {
  return path.resolve(__dirname, "..");
}

async function ensureDatabase(): Promise<string> {
  const dir = path.join(os.tmpdir(), "petfolio-cors-maria");
  const socket = path.join(dir, "mysql.sock");
  const port = 3316;
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, "mysql"))) {
    const install = spawn("mariadb-install-db", ["--datadir=" + dir, "--auth-root-authentication-method=normal"], {
      stdio: "ignore",
    });
    const code = await new Promise<number>((resolve) => install.on("exit", (status) => resolve(status ?? 1)));
    if (code !== 0) throw new Error("mariadb-install-db failed");
  }
  if (!(await mysqlAccepts(socket))) {
    try {
      fs.unlinkSync(socket);
    } catch {
      // The previous process may have removed the socket already.
    }
    maria = spawn(
      "mariadbd",
      [
        `--datadir=${dir}`,
        `--socket=${socket}`,
        `--port=${port}`,
        "--bind-address=127.0.0.1",
        `--pid-file=${path.join(dir, "mysql.pid")}`,
      ],
      { stdio: "ignore" },
    );
    const ready = Date.now();
    while (!(await mysqlAccepts(socket))) {
      if (Date.now() - ready > 20_000) throw new Error("mariadb did not accept connections");
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
  const sqlFiles = [
    "drizzle/0000_elite_eternals.sql",
    "drizzle/0001_amusing_power_man.sql",
    "drizzle/0002_mushy_radioactive_man.sql",
    "drizzle/0003_tiresome_iron_fist.sql",
  ];
  const statements = sqlFiles.flatMap((file) =>
    fs
      .readFileSync(path.join(repoRoot(), file), "utf8")
      .split("--> statement-breakpoint")
      .map((statement) => statement.trim())
      .filter(Boolean),
  );
  statements.push(
    "ALTER TABLE conciergeRequests ADD COLUMN IF NOT EXISTS assignedTo int NULL",
    `CREATE DATABASE IF NOT EXISTS cors_test`,
    `CREATE USER IF NOT EXISTS 'cors_test'@'127.0.0.1' IDENTIFIED BY '${DB_PASSWORD_PLACEHOLDER}'`,
    "GRANT ALL ON cors_test.* TO 'cors_test'@'127.0.0.1'",
    "FLUSH PRIVILEGES",
    `INSERT INTO cors_test.users (openId, name, email, loginMethod, role, lastSignedIn)
      SELECT '${OPEN_ID}', 'Victim', '${MARKERS.email}', 'google', 'user', NOW()
      WHERE NOT EXISTS (SELECT 1 FROM cors_test.users WHERE openId = '${OPEN_ID}')`,
    "DELETE FROM cors_test.medications",
    "DELETE FROM cors_test.conciergeMessages",
    "DELETE FROM cors_test.conciergeRequests",
    "DELETE FROM cors_test.vetProviders",
    "DELETE FROM cors_test.weightHistory",
    "DELETE FROM cors_test.reminders",
    "DELETE FROM cors_test.vaccinations",
    "DELETE FROM cors_test.petDocuments",
    "DELETE FROM cors_test.pets",
  );
  const script = statements.map((statement) => statement.replace(/`/g, "`")).join(";\n") + ";\n";
  await mysqlBatch(socket, "CREATE DATABASE IF NOT EXISTS cors_test");
  for (const statement of statements) {
    const qualified = statement
      .replaceAll("CREATE TABLE `", "CREATE TABLE IF NOT EXISTS cors_test.`")
      .replaceAll("ALTER TABLE conciergeRequests", "ALTER TABLE cors_test.conciergeRequests")
      .replaceAll("CREATE DATABASE IF NOT EXISTS cors_test", "CREATE DATABASE IF NOT EXISTS cors_test");
    if (
      qualified.startsWith("CREATE USER") ||
      qualified.startsWith("GRANT") ||
      qualified.startsWith("FLUSH") ||
      qualified.startsWith("INSERT") ||
      qualified.startsWith("DELETE") ||
      qualified.startsWith("CREATE DATABASE") ||
      qualified.startsWith("ALTER")
    ) {
      await mysqlBatch(socket, qualified);
    } else if (qualified.startsWith("CREATE TABLE")) {
      await mysqlBatch(socket, qualified);
    }
  }
  return `mysql://cors_test:${DB_PASSWORD_PLACEHOLDER}@127.0.0.1:${port}/cors_test`;
}

function mysqlBatch(socket: string, statement: string) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn("mysql", [`--socket=${socket}`, "-u", "root", "-e", statement], { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    child.stderr?.on("data", (chunk) => {
      err += chunk.toString();
    });
    child.on("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`mysql failed (${code}): ${statement.slice(0, 120)}\n${err}`));
    });
  });
}

function makeCertificate(): Promise<{ key: string; cert: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "petfolio-cors-cert-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  const child = spawn(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-keyout",
      key,
      "-out",
      cert,
      "-days",
      "1",
      "-nodes",
      "-subj",
      "/CN=localhost",
      "-addext",
      `subjectAltName=DNS:${API_HOST},DNS:${ATTACKER_HOST},IP:127.0.0.1`,
    ],
    { stdio: "ignore" },
  );
  return new Promise((resolve, reject) => {
    child.on("exit", (code) => {
      if (code === 0) resolve({ key: fs.readFileSync(key, "utf8"), cert: fs.readFileSync(cert, "utf8") });
      else reject(new Error("openssl failed"));
    });
  });
}

function startProxy(proxyPort: number, apiPort: number, key: string, cert: string) {
  const server = https.createServer({ key, cert }, (req, res) => {
    const headers = { ...req.headers, "x-forwarded-proto": "https" };
    const upstream = http.request(
      {
        host: "127.0.0.1",
        port: apiPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
    req.pipe(upstream);
  });
  return new Promise<https.Server>((resolve) => {
    server.listen(proxyPort, "127.0.0.1", () => resolve(server));
  });
}

function startAttacker(port: number, key: string, cert: string) {
  const server = https.createServer({ key, cert }, (_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end("<!doctype html><title>unrelated</title><p>unrelated page</p>");
  });
  return new Promise<https.Server>((resolve) => {
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

async function launchChrome() {
  const debuggingPort = await listenPort();
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "petfolio-cors-chrome-"));
  const child = spawn(
    "google-chrome",
    [
      "--headless=new",
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--ignore-certificate-errors",
      "--no-first-run",
      `--user-data-dir=${userData}`,
      `--remote-debugging-port=${debuggingPort}`,
      `--host-resolver-rules=MAP ${API_HOST} 127.0.0.1, MAP ${ATTACKER_HOST} 127.0.0.1`,
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  (child as ChildProcess & { debuggingPort: number }).debuggingPort = debuggingPort;
  await waitForHttp(`http://127.0.0.1:${debuggingPort}/json/version`);
  return child as ChildProcess & { debuggingPort: number };
}

class Cdp {
  private id = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private sessionId = "";
  constructor(private ws: WebSocket) {
    ws.addEventListener("message", (event) => {
      const message = JSON.parse(String(event.data)) as {
        id?: number;
        error?: { message: string };
        result?: unknown;
        method?: string;
        params?: {
          sessionId?: string;
          associatedCookies?: { blockedReasons?: string[]; cookie?: { name?: string } }[];
          headers?: Record<string, string>;
        };
      };
      if (message.id && this.pending.has(message.id)) {
        const waiter = this.pending.get(message.id)!;
        this.pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message));
        else waiter.resolve(message.result);
        return;
      }
      if (message.method === "Network.requestWillBeSentExtraInfo") {
        const names = (message.params?.associatedCookies ?? [])
          .filter((entry) => entry.cookie?.name === COOKIE_NAME)
          .map((entry) => (entry.blockedReasons ?? []).join(",") || "sent");
        if (names.length > 0 && !crossSiteCookieNotes.some((note) => note.startsWith(`${COOKIE_NAME}:`))) {
          crossSiteCookieNotes.push(`${COOKIE_NAME}: ${names.join(" ")}`);
        }
      }
      const setCookie = message.params?.headers?.["set-cookie"] ?? message.params?.headers?.["Set-Cookie"];
      if (typeof setCookie === "string" && setCookie.includes(COOKIE_NAME)) {
        const redacted = setCookie.replace(new RegExp(`${COOKIE_NAME}=[^;]*`), `${COOKIE_NAME}=<redacted>`);
        crossSiteCookieNotes.push(redacted);
      }
    });
  }

  static async connect(port: number) {
    const version = (await getJson(`http://127.0.0.1:${port}/json/version`)) as { webSocketDebuggerUrl: string };
    const ws = new WebSocket(version.webSocketDebuggerUrl);
    await once(ws, "open");
    return new Cdp(ws);
  }

  async openPage() {
    const created = (await this.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    const attached = (await this.send("Target.attachToTarget", { targetId: created.targetId, flatten: true })) as {
      sessionId: string;
    };
    this.sessionId = attached.sessionId;
    await this.send("Network.enable", {});
    await this.send("Page.enable", {});
    await this.send("Page.setLifecycleEventsEnabled", { enabled: true });
    await this.send("Runtime.enable", {});
  }

  async navigate(url: string) {
    const loaded = this.waitForLoad();
    await this.send("Page.navigate", { url });
    await loaded;
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = (await this.send("Runtime.evaluate", {
      expression,
      awaitPromise: true,
      returnByValue: true,
    })) as { result?: { value?: T }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
    if (result.exceptionDetails) {
      throw new Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text || "evaluate failed");
    }
    return result.result?.value as T;
  }

  close() {
    this.ws.close();
    return Promise.resolve();
  }

  private waitForLoad() {
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ws.removeEventListener("message", onMessage);
        reject(new Error("timed out waiting for the page to load"));
      }, 15_000);
      const onMessage = (event: MessageEvent) => {
        const message = JSON.parse(String(event.data)) as {
          method?: string;
          params?: { name?: string; sessionId?: string };
        };
        const sameSession = !message.params?.sessionId || message.params.sessionId === this.sessionId;
        const loaded =
          sameSession &&
          (message.method === "Page.loadEventFired" ||
            (message.method === "Page.lifecycleEvent" && message.params?.name === "load"));
        if (loaded) {
          clearTimeout(timer);
          this.ws.removeEventListener("message", onMessage);
          resolve();
        }
      };
      this.ws.addEventListener("message", onMessage);
    });
  }

  private send(method: string, params: Record<string, unknown>) {
    const id = ++this.id;
    const payload: { id: number; method: string; params: Record<string, unknown>; sessionId?: string } = {
      id,
      method,
      params,
    };
    if (this.sessionId && method !== "Target.createTarget" && method !== "Target.attachToTarget") {
      payload.sessionId = this.sessionId;
    }
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }
}

async function connectChrome(child: ChildProcess & { debuggingPort?: number }) {
  const port = child.debuggingPort;
  if (!port) throw new Error("chrome debugging port missing");
  const browser = await Cdp.connect(port);
  await browser.openPage();
  return browser;
}

function listenPort() {
  return new Promise<number>((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function waitForHttp(url: string) {
  return new Promise<void>((resolve, reject) => {
    const started = Date.now();
    const attempt = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if ((res.statusCode ?? 500) < 500) resolve();
        else retry();
      });
      req.on("error", retry);
      req.setTimeout(1000, () => {
        req.destroy();
        retry();
      });
    };
    const retry = () => {
      if (Date.now() - started > 30_000) reject(new Error(`timed out waiting for ${url}`));
      else setTimeout(attempt, 200);
    };
    attempt();
  });
}

function mysqlAccepts(socketPath: string) {
  return new Promise<boolean>((resolve) => {
    const child = spawn("mysqladmin", [`--socket=${socketPath}`, "-u", "root", "ping"], { stdio: "ignore" });
    child.on("exit", (code) => resolve(code === 0));
    child.on("error", () => resolve(false));
  });
}

function getJson(url: string) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let body = "";
        res.on("data", (chunk) => {
          body += chunk.toString();
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(body));
          } catch (error) {
            reject(error);
          }
        });
      })
      .on("error", reject);
  });
}
