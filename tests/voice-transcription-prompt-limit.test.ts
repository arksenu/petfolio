/**
 * Security property for voice transcription:
 * a signed-in user must not be able to bill the shared transcription
 * credential for a multi-megabyte prompt or language string.
 *
 * The local audio server stands in for a file the caller hosts.
 * The local speech server stands in for the transcription API and records
 * the request the product actually sends. Both fetches are performed by
 * server/_core/voiceTranscription.ts.
 *
 * These tests fail while an oversized prompt or language value is forwarded.
 * A fix may reject the call or keep only a small amount of that text; either
 * satisfies the assertions below. The size ceiling is looser than a few
 * hundred characters so the exact limit can differ, and it is far below a
 * multi-megabyte body.
 */
import { readFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import type { CreateExpressContextOptions } from "@trpc/server/adapters/express";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../drizzle/schema";

const PLACEHOLDER_TRANSCRIPTION_KEY = "PLACEHOLDER_TRANSCRIPTION_KEY";

/** Largest speech-request body these tests allow for a tiny audio file. */
const MAX_SPEECH_REQUEST_BYTES = 16 * 1024;

const MULTI_MEGABYTE = 2 * 1024 * 1024;

const authState = vi.hoisted(() => {
  return { user: null as User | null };
});

vi.mock("../server/_core/sdk", () => ({
  sdk: {
    authenticateRequest: async () => {
      if (!authState.user) {
        throw new Error("Invalid session cookie");
      }
      return authState.user;
    },
  },
}));

type SpeechCall = {
  raw: Buffer;
  authorization: string | undefined;
  prompt: string | null;
};

const speechCalls: SpeechCall[] = [];

let audioUrl = "";
let apiBase = "";
const closers: Array<() => Promise<void>> = [];

const ordinaryUser: User = {
  id: 42,
  openId: "google_ordinary_user",
  name: "Ordinary User",
  email: "ordinary@example.com",
  loginMethod: "google",
  role: "user",
  createdAt: new Date(),
  updatedAt: new Date(),
  lastSignedIn: new Date(),
};

function productionJsonBodyLimit(): string {
  const indexPath = fileURLToPath(new URL("../server/_core/index.ts", import.meta.url));
  const source = readFileSync(indexPath, "utf8");
  const match = source.match(/express\.json\(\{\s*limit:\s*"([^"]+)"\s*\}\)/);
  if (!match?.[1]) {
    throw new Error("express.json body limit not found in server/_core/index.ts");
  }
  return match[1];
}

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address() as AddressInfo | null;
      if (!address) {
        reject(new Error("server did not bind"));
        return;
      }
      resolve(address.port);
    });
    server.on("error", reject);
  });
}

function close(server: http.Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
  });
}

function readRawBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function multipartField(body: Buffer, contentType: string, fieldName: string): string | null {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (!boundaryMatch) return null;
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const segments = body.toString("latin1").split(`--${boundary}`);
  for (const segment of segments) {
    if (segment.startsWith("--")) continue;
    const headerEnd = segment.indexOf("\r\n\r\n");
    if (headerEnd < 0) continue;
    const headers = segment.slice(0, headerEnd);
    const nameMatch = /content-disposition:[^\r\n]*\bname="([^"]*)"/i.exec(headers);
    if (!nameMatch || nameMatch[1] !== fieldName) continue;
    let value = segment.slice(headerEnd + 4);
    if (value.endsWith("\r\n")) value = value.slice(0, -2);
    return value;
  }
  return null;
}

function forwardedBodiesStaySmall(): void {
  for (const call of speechCalls) {
    expect(call.raw.length).toBeLessThanOrEqual(MAX_SPEECH_REQUEST_BYTES);
  }
}

async function postTranscribe(input: Record<string, unknown>) {
  const response = await fetch(`${apiBase}/api/trpc/voice.transcribe`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
    },
    body: JSON.stringify({ json: input }),
  });
  const text = await response.text();
  return { status: response.status, text };
}

describe("voice transcription prompt bounds", () => {
  beforeAll(async () => {
    const audio = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.setHeader("content-type", "audio/mpeg");
      res.end(Buffer.from("tiny-audio"));
    });
    const audioPort = await listen(audio);
    audioUrl = `http://127.0.0.1:${audioPort}/tiny.mp3`;
    closers.push(() => close(audio));

    const speech = http.createServer(async (req, res) => {
      const raw = await readRawBody(req);
      const contentType = req.headers["content-type"] ?? "";
      speechCalls.push({
        raw,
        authorization: req.headers.authorization,
        prompt: multipartField(raw, contentType, "prompt"),
      });
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          task: "transcribe",
          language: "en",
          duration: 0.2,
          text: "transcribed",
          segments: [],
        }),
      );
    });
    const speechPort = await listen(speech);
    closers.push(() => close(speech));

    process.env.BUILT_IN_FORGE_API_URL = `http://127.0.0.1:${speechPort}`;
    process.env.BUILT_IN_FORGE_API_KEY = PLACEHOLDER_TRANSCRIPTION_KEY;

    const [{ appRouter }, { createContext }] = await Promise.all([
      import("../server/routers"),
      import("../server/_core/context"),
    ]);

    const app = express();
    app.use(express.json({ limit: productionJsonBodyLimit() }));
    app.use(
      "/api/trpc",
      createExpressMiddleware({
        router: appRouter,
        createContext,
      }),
    );
    const api = http.createServer(app);
    const apiPort = await listen(api);
    apiBase = `http://127.0.0.1:${apiPort}`;
    closers.push(() => close(api));
  }, 30_000);

  afterAll(async () => {
    for (const stop of closers.reverse()) {
      await stop();
    }
  });

  beforeEach(() => {
    speechCalls.length = 0;
    authState.user = ordinaryUser;
  });

  it("forwards a short prompt with the project transcription credential", async () => {
    const prompt = "Transcribe the pet visit";
    const response = await postTranscribe({
      audioUrl,
      language: "en",
      prompt,
    });

    expect(response.status).toBe(200);
    expect(response.text).toContain("transcribed");
    expect(speechCalls).toHaveLength(1);
    expect(speechCalls[0]?.prompt).toBe(prompt);
    expect(speechCalls[0]?.authorization).toBe(`Bearer ${PLACEHOLDER_TRANSCRIPTION_KEY}`);
    forwardedBodiesStaySmall();
  });

  it("does not bill the speech service for a multi-megabyte prompt", async () => {
    const prompt = "A".repeat(MULTI_MEGABYTE);
    await postTranscribe({
      audioUrl,
      language: "en",
      prompt,
    });

    forwardedBodiesStaySmall();
    for (const call of speechCalls) {
      expect(call.prompt ?? "").not.toContain("A".repeat(1024));
    }
  });

  it("does not bill the speech service for a multi-megabyte language value", async () => {
    const language = "L".repeat(MULTI_MEGABYTE);
    await postTranscribe({
      audioUrl,
      language,
    });

    forwardedBodiesStaySmall();
    for (const call of speechCalls) {
      expect(call.raw.includes(Buffer.from("L".repeat(1024)))).toBe(false);
    }
  });

  it("does not call the speech service when the caller is not signed in", async () => {
    authState.user = null;
    const response = await postTranscribe({
      audioUrl,
      language: "en",
      prompt: "A".repeat(MULTI_MEGABYTE),
    });

    expect(response.status).not.toBe(200);
    expect(speechCalls).toHaveLength(0);
  });
});
