/**
 * Security spec: unauthenticated clients must not be able to exhaust the API
 * process by posting large JSON or form bodies.
 *
 * These tests boot the real server from server/_core/index.ts. They fail while
 * public routes retain multi-megabyte bodies, and they pass once those bodies
 * are rejected without being buffered into the heap. A normal health check and
 * a small sign-in body must keep working.
 *
 * The heap cap is only a harness so the crash is observable. The same process
 * still serves ordinary requests under that cap.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HEAP_MB = 128;
const PAYLOAD_CHARS = 20 * 1024 * 1024;

const PUBLIC_ROUTES: { method: string; path: string }[] = [
  { method: "POST", path: "/api/auth/google" },
  { method: "GET", path: "/api/oauth/callback" },
  { method: "GET", path: "/api/oauth/mobile" },
  { method: "GET", path: "/api/health" },
  { method: "POST", path: "/api/auth/logout" },
  { method: "POST", path: "/api/auth/session" },
  { method: "GET", path: "/api/auth/me" },
  { method: "POST", path: "/api/trpc/files.upload" },
];

type StartedServer = {
  child: ChildProcess;
  port: number;
};

const running: StartedServer[] = [];

function descendants(pid: number, acc: number[] = []): number[] {
  acc.push(pid);
  try {
    const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim();
    for (const child of raw ? raw.split(/\s+/) : []) {
      descendants(Number(child), acc);
    }
  } catch {
    // Process already exited.
  }
  return acc;
}

function killTree(pid: number) {
  for (const id of descendants(pid).reverse()) {
    try {
      process.kill(id, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      const port = typeof address === "object" && address ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(): Promise<StartedServer> {
  const port = await freePort();
  const child = spawn(
    process.execPath,
    [path.join(REPO_ROOT, "node_modules/tsx/dist/cli.mjs"), "server/_core/index.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        PORT: String(port),
        NODE_ENV: "development",
        NODE_OPTIONS: `--max-old-space-size=${HEAP_MB}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  let output = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    output += chunk.toString();
  });

  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 20_000);
    const poll = setInterval(() => {
      if (output.includes("server listening")) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve(true);
      } else if (child.exitCode != null) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve(false);
      }
    }, 40);
  });

  if (!ready) {
    killTree(child.pid ?? 0);
    throw new Error(`API failed to start under a ${HEAP_MB}MB heap.\n${output.slice(-800)}`);
  }

  const started = { child, port };
  running.push(started);
  return started;
}

function send(
  port: number,
  method: string,
  requestPath: string,
  body: Buffer | null,
  contentType?: string,
): Promise<{ status: number; body: string }> {
  return new Promise((resolve) => {
    const headers: Record<string, number | string> = {};
    if (body && body.length > 0 && contentType) {
      headers["content-type"] = contentType;
      headers["content-length"] = body.length;
    }
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: requestPath,
        method,
        headers,
        timeout: 20_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    const fail = () => resolve({ status: 0, body: "" });
    req.on("timeout", () => {
      req.destroy();
      fail();
    });
    req.on("error", fail);
    if (body && body.length > 0) req.end(body);
    else req.end();
  });
}

async function expectHealthy(port: number) {
  const health = await send(port, "GET", "/api/health", null);
  expect(health.status).toBe(200);
  expect(JSON.parse(health.body)).toMatchObject({ ok: true });
}

afterEach(() => {
  while (running.length > 0) {
    const server = running.pop();
    if (server?.child.pid) killTree(server.child.pid);
  }
});

describe("oversized unauthenticated request bodies", () => {
  it("still serves health and a small sign-in body on a modest heap", async () => {
    const server = await startServer();
    await expectHealthy(server.port);

    const signIn = await send(
      server.port,
      "POST",
      "/api/auth/google",
      Buffer.from("{}"),
      "application/json",
    );
    expect(signIn.status).toBe(400);
    expect(JSON.parse(signIn.body)).toHaveProperty("error");
  }, 30_000);

  it("keeps serving after concurrent oversized JSON bodies on every public route", async () => {
    const server = await startServer();
    await expectHealthy(server.port);

    const body = Buffer.from(`{"pad":"${"A".repeat(PAYLOAD_CHARS)}"}`);
    await Promise.all(
      PUBLIC_ROUTES.map((route) =>
        send(server.port, route.method, route.path, body, "application/json"),
      ),
    );

    expect(server.child.exitCode).toBeNull();
    await expectHealthy(server.port);
  }, 30_000);

  it("keeps serving after concurrent oversized form bodies on every public route", async () => {
    const server = await startServer();
    await expectHealthy(server.port);

    const body = Buffer.from(`pad=${"B".repeat(PAYLOAD_CHARS)}`);
    await Promise.all(
      PUBLIC_ROUTES.map((route) =>
        send(server.port, route.method, route.path, body, "application/x-www-form-urlencoded"),
      ),
    );

    expect(server.child.exitCode).toBeNull();
    await expectHealthy(server.port);
  }, 30_000);
});
