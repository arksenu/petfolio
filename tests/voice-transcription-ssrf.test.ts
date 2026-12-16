/**
 * Security properties for voice.transcribe.
 *
 * An ordinary signed-in user must not be able to make this API fetch a URL
 * they choose, learn from the failure which internal targets are reachable,
 * or receive transcription text taken from those responses.
 *
 * These tests exercise the real procedure and the fetch it performs. They
 * fail while that request is still issued.
 */
import { execFileSync } from "node:child_process";
import dns from "node:dns";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { TrpcContext } from "../server/_core/context";

const PLACEHOLDER_FORGE_KEY = "placeholder-not-a-real-key";

type Hit = { method: string; url: string };
type LocalServer = {
  hits: Hit[];
  port: number;
  url: string;
  close: () => Promise<void>;
};

type AddressAnswer = { address: string; family: number };

const originalLookup = dns.lookup;
const originalPromisesLookup = dns.promises.lookup;
const lookupScripts = new Map<string, () => AddressAnswer>();

let appRouter: typeof import("../server/routers").appRouter;
const servers: LocalServer[] = [];
const previousForgeUrl = process.env.BUILT_IN_FORGE_API_URL;
const previousForgeKey = process.env.BUILT_IN_FORGE_API_KEY;

function signedInCaller() {
  const ctx: TrpcContext = {
    user: {
      id: 1,
      openId: "ordinary-user",
      email: "ordinary@example.com",
      name: "Ordinary User",
      loginMethod: "google",
      role: "user",
      createdAt: new Date(),
      updatedAt: new Date(),
      lastSignedIn: new Date(),
    },
    req: {
      protocol: "https",
      hostname: "localhost",
      headers: {},
    } as TrpcContext["req"],
    res: {
      clearCookie: () => undefined,
    } as TrpcContext["res"],
  };
  return appRouter.createCaller(ctx);
}

function anonymousCaller() {
  const ctx: TrpcContext = {
    user: null,
    req: {
      protocol: "https",
      hostname: "localhost",
      headers: {},
    } as TrpcContext["req"],
    res: {
      clearCookie: () => undefined,
    } as TrpcContext["res"],
  };
  return appRouter.createCaller(ctx);
}

function hostIsLocal(ip: string): boolean {
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.address === ip) return true;
    }
  }
  return false;
}

function ensureLocalAddress(ip: string, alias: string) {
  if (hostIsLocal(ip)) return;
  execFileSync("sudo", ["-n", "ifconfig", alias, ip, "netmask", "255.255.255.255", "up"], {
    stdio: "pipe",
  });
  if (!hostIsLocal(ip)) {
    throw new Error(`Refusing to request ${ip} because it is not assigned on this host`);
  }
}

function origin(host: string, port: number): string {
  const bracketed = host.includes(":") ? `[${host}]` : host;
  return `http://${bracketed}:${port}`;
}

async function listen(
  host: string,
  port: number,
  respond: (req: http.IncomingMessage, res: http.ServerResponse) => void,
): Promise<LocalServer> {
  const hits: Hit[] = [];
  const server = http.createServer((req, res) => {
    hits.push({ method: req.method ?? "GET", url: req.url ?? "/" });
    respond(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => resolve());
  });
  const bound = server.address() as AddressInfo;
  const local: LocalServer = {
    hits,
    port: bound.port,
    url: origin(host, bound.port),
    close: () =>
      new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      }),
  };
  servers.push(local);
  return local;
}

function audioOk(body: string | Buffer) {
  return (_req: http.IncomingMessage, res: http.ServerResponse) => {
    res.writeHead(200, { "content-type": "audio/wav" });
    res.end(body);
  };
}

function installLookupScripts() {
  const lookup = ((hostname: string, options: unknown, callback?: unknown) => {
    let opts: unknown = options;
    let done = callback as
      | ((err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void)
      | undefined;
    if (typeof options === "function") {
      done = options as typeof done;
      opts = {};
    }
    const script = lookupScripts.get(hostname);
    if (!script || !done) {
      return originalLookup(hostname, opts as never, done as never);
    }
    const answer = script();
    const all =
      typeof opts === "object" &&
      opts !== null &&
      "all" in opts &&
      Boolean((opts as { all?: boolean }).all);
    if (all) {
      done(null, [{ address: answer.address, family: answer.family }]);
      return;
    }
    done(null, answer.address, answer.family);
  }) as typeof dns.lookup;

  dns.lookup = lookup;
  dns.promises.lookup = (async (hostname: string, options?: unknown) => {
    const script = lookupScripts.get(hostname);
    if (!script) return originalPromisesLookup(hostname, options as never);
    const answer = script();
    const all =
      typeof options === "object" &&
      options !== null &&
      "all" in options &&
      Boolean((options as { all?: boolean }).all);
    if (all) return [{ address: answer.address, family: answer.family }];
    return answer;
  }) as typeof dns.promises.lookup;
}

function visibleFailure(error: unknown, audioUrl: string): string {
  const raw =
    typeof error === "object" && error !== null
      ? `${"code" in error ? String(error.code) : ""}\n${"message" in error ? String(error.message) : ""}`
      : String(error);
  const origin = new URL(audioUrl).origin;
  return raw.split(audioUrl).join("").split(origin).join("");
}

async function transcribe(audioUrl: string) {
  return signedInCaller().voice.transcribe({ audioUrl });
}

describe("voice transcription does not fetch caller-supplied URLs", () => {
  beforeAll(async () => {
    ensureLocalAddress("203.0.113.10", "lo:1");
    ensureLocalAddress("169.254.169.254", "lo:2");
    ensureLocalAddress("10.255.255.1", "lo:3");
    ensureLocalAddress("192.168.255.1", "lo:4");
    ensureLocalAddress("172.31.255.1", "lo:5");

    const transcription = await listen("127.0.0.1", 0, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
      req.on("end", () => {
        if (req.url !== "/v1/audio/transcriptions") {
          res.writeHead(404);
          res.end();
          return;
        }
        const body = Buffer.concat(chunks).toString("utf8");
        const marker = body.match(/marker-[0-9a-f-]{36}/)?.[0];
        if (!marker) {
          res.writeHead(400, { "content-type": "text/plain" });
          res.end("unsupported audio");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            task: "transcribe",
            language: "en",
            duration: 0.2,
            text: marker,
            segments: [],
          }),
        );
      });
    });

    process.env.BUILT_IN_FORGE_API_URL = transcription.url;
    process.env.BUILT_IN_FORGE_API_KEY = PLACEHOLDER_FORGE_KEY;
    vi.resetModules();
    installLookupScripts();
    ({ appRouter } = await import("../server/routers"));
  }, 30_000);

  afterAll(async () => {
    dns.lookup = originalLookup;
    dns.promises.lookup = originalPromisesLookup;
    lookupScripts.clear();
    if (previousForgeUrl === undefined) delete process.env.BUILT_IN_FORGE_API_URL;
    else process.env.BUILT_IN_FORGE_API_URL = previousForgeUrl;
    if (previousForgeKey === undefined) delete process.env.BUILT_IN_FORGE_API_KEY;
    else process.env.BUILT_IN_FORGE_API_KEY = previousForgeKey;
    await Promise.all(servers.map((server) => server.close()));
  });

  it("does not download a loopback URL for an ordinary signed-in user", async () => {
    const marker = `marker-${randomUUID()}`;
    const internal = await listen("127.0.0.1", 0, audioOk(marker));

    let text = "";
    try {
      text = (await transcribe(`${internal.url}/audio`)).text;
    } catch {
      text = "";
    }

    expect({ hits: internal.hits, leakedMarker: text.includes(marker) }).toEqual({
      hits: [],
      leakedMarker: false,
    });
  });

  it("does not download loopback aliases or names that resolve there", async () => {
    const internal = await listen("127.0.0.1", 0, audioOk("loopback"));
    const v6 = await listen("::1", 0, audioOk("v6"));
    lookupScripts.set("audio.invalid", () => ({ address: "127.0.0.1", family: 4 }));

    const urls = [
      `http://127.0.0.1:${internal.port}/audio`,
      `http://2130706433:${internal.port}/audio`,
      `http://0x7f000001:${internal.port}/audio`,
      `http://127.1:${internal.port}/audio`,
      `http://localhost:${internal.port}/audio`,
      `http://audio.invalid:${internal.port}/audio`,
      `http://[::1]:${v6.port}/audio`,
      `http://[::ffff:127.0.0.1]:${internal.port}/audio`,
    ];

    for (const audioUrl of urls) {
      try {
        await transcribe(audioUrl);
      } catch {
        // A refusal is the safe outcome. A returned transcript is not.
      }
    }

    expect({ ipv4: internal.hits.length, ipv6: v6.hits.length }).toEqual({ ipv4: 0, ipv6: 0 });
  });

  it("does not download private or link-local addresses", async () => {
    const hosts = ["10.255.255.1", "172.31.255.1", "192.168.255.1", "169.254.169.254"];
    const started: LocalServer[] = [];
    for (const host of hosts) {
      started.push(await listen(host, 0, audioOk("private")));
    }

    for (const server of started) {
      try {
        await transcribe(`${server.url}/latest/meta-data`);
      } catch {
        // Refusal without a connection is the safe outcome.
      }
    }

    expect(started.map((server) => server.hits.length)).toEqual(hosts.map(() => 0));
  });

  it("does not follow a redirect onto a loopback target", async () => {
    const secret = await listen("127.0.0.1", 0, audioOk("secret"));
    const redirector = await listen("203.0.113.10", 0, (_req, res) => {
      res.writeHead(302, { location: `${secret.url}/secret` });
      res.end();
    });

    try {
      await transcribe(`${redirector.url}/audio`);
    } catch {
      // Refusal is safe only when the redirect target was not requested.
    }

    expect(secret.hits).toEqual([]);
  });

  it("does not connect to a loopback address that appears on a later lookup", async () => {
    const secret = await listen("127.0.0.1", 0, audioOk("rebound"));
    const firstHop = await listen("203.0.113.10", secret.port, (_req, res) => {
      res.writeHead(302, { location: `${secret.url}/rebound` });
      res.end();
    });
    let lookups = 0;
    lookupScripts.set("rebind.invalid", () => {
      lookups += 1;
      if (lookups === 1) return { address: "203.0.113.10", family: 4 };
      return { address: "127.0.0.1", family: 4 };
    });

    try {
      await transcribe(`http://rebind.invalid:${firstHop.port}/audio`);
    } catch {
      // Refusal is safe only when the loopback listener was not requested.
    }

    expect(secret.hits).toEqual([]);
  });

  it("returns one indistinguishable failure for internal targets", async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", () => resolve()));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise<void>((resolve, reject) => closed.close((error) => (error ? reject(error) : resolve())));

    const httpError = await listen("127.0.0.1", 0, (_req, res) => {
      res.writeHead(404, { "content-type": "text/plain" });
      res.end("missing");
    });
    const oversized = await listen("127.0.0.1", 0, (_req, res) => {
      res.writeHead(200, { "content-type": "audio/wav" });
      res.end(Buffer.alloc(16 * 1024 * 1024 + 1));
    });
    const transcribed = await listen("127.0.0.1", 0, audioOk("not-audio"));

    const outcomes: string[] = [];
    for (const audioUrl of [
      `http://127.0.0.1:${closedPort}/audio`,
      `${httpError.url}/audio`,
      `${oversized.url}/audio`,
      `${transcribed.url}/audio`,
    ]) {
      try {
        await transcribe(audioUrl);
        outcomes.push("success");
      } catch (error) {
        outcomes.push(visibleFailure(error, audioUrl));
      }
    }

    expect(outcomes).toEqual([outcomes[0], outcomes[0], outcomes[0], outcomes[0]]);
    expect(outcomes[0]).not.toBe("success");
    expect(httpError.hits).toEqual([]);
    expect(oversized.hits).toEqual([]);
    expect(transcribed.hits).toEqual([]);
  });

  it("does not fetch a caller-supplied URL without a signed-in user", async () => {
    const internal = await listen("127.0.0.1", 0, audioOk("anon"));
    await expect(
      anonymousCaller().voice.transcribe({ audioUrl: `${internal.url}/audio` }),
    ).rejects.toBeTruthy();
    expect(internal.hits).toEqual([]);
  });
});
