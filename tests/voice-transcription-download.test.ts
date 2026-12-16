/**
 * Security properties for voice.transcribe's remote audio download:
 * - A signed-in user must not be able to make the API read an entire
 *   attacker-controlled body that is far larger than audio this endpoint accepts.
 * - A body that trickles and never ends must be released while the attacker is
 *   still sending, and the attacker's connection must not stay open.
 * - A normal-sized audio URL must still be transcribed.
 *
 * These assertions describe the outcome. They do not require a particular
 * helper, error string, or status code.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { TrpcContext } from "../server/_core/context";

const OVERSIZED_BYTES = 64 * 1024 * 1024;
/**
 * Above the endpoint's 16 MiB audio ceiling and the usual ~25 MiB transcription
 * upload ceiling, plus the host TCP window (tcp_wmem max 4 MiB, tcp_rmem max
 * 6 MiB). A full read of OVERSIZED_BYTES does not fit under this.
 */
const MAX_BYTES_ACCEPTED = 36 * 1024 * 1024;
const DRIP_INTERVAL_MS = 200;
const RELEASE_DEADLINE_MS = 20_000;
const FORGE_API_KEY_PLACEHOLDER = "placeholder";

type AppRouter = typeof import("../server/routers").appRouter;

type TrackedDownload = {
  bytesQueued: number;
  requestClosed: boolean;
  stop: () => void;
};

let server: http.Server;
let baseUrl: string;
let appRouter: AppRouter;
const openDownloads: TrackedDownload[] = [];

function ordinaryUser(): NonNullable<TrpcContext["user"]> {
  return {
    id: 42,
    openId: "ordinary-user",
    email: "ordinary-user@example.com",
    name: "Ordinary User",
    loginMethod: "google",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  };
}

function track(res: http.ServerResponse): TrackedDownload {
  const download: TrackedDownload = {
    bytesQueued: 0,
    requestClosed: false,
    stop: () => {
      if (!res.destroyed) res.destroy();
    },
  };
  res.on("error", () => {});
  res.req.on("error", () => {});
  res.req.on("close", () => {
    download.requestClosed = true;
  });
  openDownloads.push(download);
  return download;
}

function serveOversized(res: http.ServerResponse, download: TrackedDownload) {
  res.writeHead(200, { "Content-Type": "audio/mpeg" });
  const chunk = Buffer.alloc(64 * 1024, 1);
  const writeMore = () => {
    if (res.destroyed || res.writableEnded) return;
    while (download.bytesQueued < OVERSIZED_BYTES) {
      let accepted = false;
      try {
        accepted = res.write(chunk);
      } catch {
        return;
      }
      download.bytesQueued += chunk.length;
      if (!accepted) {
        res.once("drain", writeMore);
        return;
      }
    }
    if (!res.writableEnded) res.end();
  };
  download.stop = () => {
    if (!res.destroyed) res.destroy();
  };
  writeMore();
}

function serveDrip(res: http.ServerResponse, download: TrackedDownload) {
  res.writeHead(200, { "Content-Type": "audio/mpeg" });
  const timer = setInterval(() => {
    if (res.destroyed || res.writableEnded) {
      clearInterval(timer);
      return;
    }
    try {
      res.write(Buffer.from([0x11]));
      download.bytesQueued += 1;
    } catch {
      clearInterval(timer);
    }
  }, DRIP_INTERVAL_MS);
  download.stop = () => {
    clearInterval(timer);
    if (!res.destroyed) res.destroy();
  };
  res.on("close", () => clearInterval(timer));
}

function serveSmall(res: http.ServerResponse) {
  const body = Buffer.from("tiny-audio");
  res.writeHead(200, {
    "Content-Type": "audio/mpeg",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

function serveTranscription(req: http.IncomingMessage, res: http.ServerResponse) {
  req.on("data", () => {});
  req.on("end", () => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        task: "transcribe",
        language: "en",
        duration: 1,
        text: "hello pet",
        segments: [],
      }),
    );
  });
}

async function listen(): Promise<void> {
  server = http.createServer((req, res) => {
    const path = req.url?.split("?")[0] ?? "/";
    if (req.method === "POST" && path === "/v1/audio/transcriptions") {
      serveTranscription(req, res);
      return;
    }
    if (req.method === "GET" && path === "/audio/small") {
      serveSmall(res);
      return;
    }
    if (req.method === "GET" && path === "/audio/oversize") {
      const download = track(res);
      serveOversized(res, download);
      return;
    }
    if (req.method === "GET" && path === "/audio/drip") {
      const download = track(res);
      serveDrip(res, download);
      return;
    }
    if (req.method === "GET" && path === "/audio/redirect") {
      res.writeHead(302, { Location: "/audio/oversize" });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
}

async function transcribe(audioUrl: string) {
  const caller = appRouter.createCaller({
    user: ordinaryUser(),
    req: {
      protocol: "http",
      hostname: "127.0.0.1",
      headers: {},
    } as TrpcContext["req"],
    res: {} as TrpcContext["res"],
  });
  try {
    const value = await caller.voice.transcribe({ audioUrl, language: "en" });
    return { ok: true as const, value };
  } catch (error) {
    return { ok: false as const, error };
  }
}

describe("voice transcription remote download limits", () => {
  beforeAll(async () => {
    await listen();
    process.env.BUILT_IN_FORGE_API_URL = `${baseUrl}/`;
    process.env.BUILT_IN_FORGE_API_KEY = FORGE_API_KEY_PLACEHOLDER;
    ({ appRouter } = await import("../server/routers"));
  }, 30_000);

  afterAll(async () => {
    for (const download of openDownloads) download.stop();
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  });

  it("rejects an oversized chunked audio body without reading it all", async () => {
    const before = openDownloads.length;
    const result = await transcribe(`${baseUrl}/audio/oversize`);
    const download = openDownloads[before];
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(result.ok, "oversized audio must not be transcribed").toBe(false);
    expect(
      download.bytesQueued,
      `accepted ${download.bytesQueued} bytes of a ${OVERSIZED_BYTES}-byte body`,
    ).toBeLessThan(MAX_BYTES_ACCEPTED);
    expect(download.requestClosed, "oversized download must be aborted").toBe(true);
  }, 30_000);

  it("applies the same limit to the body reached through a redirect", async () => {
    const before = openDownloads.length;
    const result = await transcribe(`${baseUrl}/audio/redirect`);
    const download = openDownloads[before];
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(result.ok, "redirected oversized audio must not be transcribed").toBe(false);
    expect(download, "redirect target was never downloaded").toBeDefined();
    expect(download.bytesQueued).toBeLessThan(MAX_BYTES_ACCEPTED);
    expect(download.requestClosed).toBe(true);
  }, 30_000);

  it("releases a download that dribbles bytes and never ends", async () => {
    const before = openDownloads.length;
    const pending = transcribe(`${baseUrl}/audio/drip`);
    const raced = await Promise.race([
      pending.then((result) => ({ settled: true as const, result })),
      new Promise<{ settled: false }>((resolve) => {
        setTimeout(() => resolve({ settled: false }), RELEASE_DEADLINE_MS);
      }),
    ]);
    const download = openDownloads[before];

    try {
      expect(
        raced.settled,
        "transcription was still waiting on a body the attacker never closes",
      ).toBe(true);
      if (raced.settled) {
        expect(raced.result.ok, "an unfinished audio stream must not be transcribed").toBe(false);
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(download.requestClosed, "the dribbled download must be aborted").toBe(true);
    } finally {
      download.stop();
      await pending.catch(() => {});
    }
  }, RELEASE_DEADLINE_MS + 15_000);

  it("still transcribes a normal-sized audio URL", async () => {
    const result = await transcribe(`${baseUrl}/audio/small`);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.text).toBe("hello pet");
    }
  }, 15_000);
});
