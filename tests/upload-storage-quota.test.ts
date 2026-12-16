/**
 * Security spec for shared document storage.
 *
 * files.upload is the only user-facing write into the shared storage proxy
 * (document uploads and voice uploads both call it). These tests drive that
 * procedure and the real storagePut client against a local stand-in of the
 * proxy. The stand-in is one bucket for every account: it keeps each object
 * that storagePut posts, and it rejects a post that would exceed its byte
 * capacity without saving that object.
 *
 * The property under test is the outcome, not a particular quota constant:
 * an ordinary account must not be able to consume the shared bucket so that
 * another ordinary account can no longer store a document, and a refusal
 * must not create or replace an object.
 *
 * generateImage also calls storagePut, but no route exposes it, so these
 * tests do not cover that helper.
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

const PLACEHOLDER_STORAGE_KEY = "placeholder-not-a-secret";

/** Byte capacity of the one shared bucket every account writes to. */
const SHARED_BUCKET_BYTES = 48 * 1024;

/** A document the second account must still be able to store. */
const OTHER_ACCOUNT_DOCUMENT_BYTES = 16 * 1024;

type StoredObject = { bytes: Buffer };

type BucketSnapshot = {
  totalBytes: number;
  objects: string[];
  writeAttempts: number;
};

type AppRouter = typeof import("../server/routers").appRouter;

const objects = new Map<string, StoredObject>();
let writeAttempts = 0;
let bucketChain: Promise<void> = Promise.resolve();

function withBucket<T>(fn: () => T | Promise<T>): Promise<T> {
  const run = bucketChain.then(fn, fn);
  bucketChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function resetBucket() {
  objects.clear();
  writeAttempts = 0;
}

function snapshot(): BucketSnapshot {
  const entries = [...objects.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  return {
    totalBytes: entries.reduce((sum, [, object]) => sum + object.bytes.length, 0),
    objects: entries.map(([key, object]) => `${key}:${object.bytes.length}:${object.bytes.readUInt32BE(0)}`),
    writeAttempts,
  };
}

function bucketHas(payload: Buffer): boolean {
  for (const object of objects.values()) {
    if (object.bytes.equals(payload)) return true;
  }
  return false;
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

/**
 * Extract the uploaded file from the multipart body storagePut sends.
 * Node's fetch/FormData encoding (undici) is: parts separated by `--boundary`,
 * headers ended by CRLF CRLF, and a trailing CRLF before the next boundary.
 */
function extractUploadedFile(body: Buffer, contentType: string): Buffer {
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  if (!boundaryMatch) {
    throw new Error("storage upload is missing a multipart boundary");
  }
  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const delimiter = Buffer.from(`--${boundary.trim()}`);
  const headerEndMark = Buffer.from("\r\n\r\n");
  let start = body.indexOf(delimiter);
  if (start < 0) throw new Error("storage upload boundary was not found");
  start += delimiter.length;
  if (body[start] === 0x0d && body[start + 1] === 0x0a) start += 2;
  const next = body.indexOf(delimiter, start);
  if (next < 0) throw new Error("storage upload is missing the closing boundary");
  let part = body.subarray(start, next);
  if (part.length >= 2 && part[part.length - 2] === 0x0d && part[part.length - 1] === 0x0a) {
    part = part.subarray(0, part.length - 2);
  }
  const headerEnd = part.indexOf(headerEndMark);
  if (headerEnd < 0) throw new Error("storage upload part is missing headers");
  return Buffer.from(part.subarray(headerEnd + headerEndMark.length));
}

function startSharedBucket() {
  const server = createServer((req, res) => {
    void handleStorageRequest(req, res);
  });
  return new Promise<{ url: string; close: () => Promise<void> }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () =>
          new Promise((closeResolve, closeReject) => {
            server.close((error) => (error ? closeReject(error) : closeResolve()));
          }),
      });
    });
  });
}

async function handleStorageRequest(req: IncomingMessage, res: ServerResponse) {
  const requestUrl = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method !== "POST" || requestUrl.pathname !== "/v1/storage/upload") {
    res.writeHead(404).end("not found");
    return;
  }
  const authorization = req.headers.authorization;
  if (authorization !== `Bearer ${PLACEHOLDER_STORAGE_KEY}`) {
    res.writeHead(401).end("unauthorized");
    return;
  }
  const contentType = req.headers["content-type"];
  if (!contentType) {
    res.writeHead(400).end("missing content type");
    return;
  }
  const body = await readBody(req);
  let file: Buffer;
  try {
    file = extractUploadedFile(body, contentType);
  } catch (error) {
    res.writeHead(400).end(error instanceof Error ? error.message : "bad multipart body");
    return;
  }
  const key = requestUrl.searchParams.get("path") ?? "";

  const accepted = await withBucket(() => {
    writeAttempts += 1;
    const nextBytes =
      snapshotWithout(key) + file.length;
    if (nextBytes > SHARED_BUCKET_BYTES) {
      return false;
    }
    objects.set(key, { bytes: Buffer.from(file) });
    return true;
  });

  if (!accepted) {
    res.writeHead(507).end("shared storage is full");
    return;
  }
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({ url: `http://127.0.0.1/objects/${encodeURIComponent(key)}` }),
  );
}

function snapshotWithout(key: string): number {
  let total = 0;
  for (const [existingKey, object] of objects) {
    if (existingKey !== key) total += object.bytes.length;
  }
  return total;
}

type OrdinaryUser = {
  id: number;
  openId: string;
  email: string;
  name: string;
  loginMethod: string;
  role: "user";
  createdAt: Date;
  updatedAt: Date;
  lastSignedIn: Date;
};

function ordinaryUser(id: number): OrdinaryUser {
  return {
    id,
    openId: `google_ordinary_${id}`,
    email: `ordinary${id}@example.com`,
    name: `Ordinary Account ${id}`,
    loginMethod: "google",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  };
}

function callerFor(appRouter: AppRouter, user: OrdinaryUser | null) {
  return appRouter.createCaller({
    user,
    req: { protocol: "https", hostname: "localhost", headers: {} } as never,
    res: {} as never,
  });
}

function documentBytes(size: number, marker: number): Buffer {
  const payload = Buffer.alloc(size, 0x11);
  payload.writeUInt32BE(marker >>> 0, 0);
  return payload;
}

async function uploadDocument(
  caller: ReturnType<AppRouter["createCaller"]>,
  payload: Buffer,
  fileName: string,
) {
  return caller.files.upload({
    fileName,
    fileType: "application/pdf",
    base64Data: payload.toString("base64"),
  });
}

describe("shared storage quota on files.upload", () => {
  let appRouter: AppRouter;
  let closeBucket: () => Promise<void>;

  beforeAll(async () => {
    const bucket = await startSharedBucket();
    closeBucket = bucket.close;
    process.env.BUILT_IN_FORGE_API_URL = bucket.url;
    process.env.BUILT_IN_FORGE_API_KEY = PLACEHOLDER_STORAGE_KEY;
    const [{ appRouter: router }, { storagePut }] = await Promise.all([
      import("../server/routers"),
      import("../server/storage"),
    ]);
    appRouter = router;

    const probe = Buffer.from([0, 1, 2, 255, 10, 13, 65]);
    await storagePut("probe/sample.bin", probe, "application/octet-stream");
    const stored = objects.get("probe/sample.bin");
    if (!stored || !stored.bytes.equals(probe)) {
      throw new Error("shared-bucket stand-in did not store the bytes storagePut sent");
    }
    resetBucket();
  });

  afterAll(async () => {
    await closeBucket?.();
  });

  beforeEach(() => {
    resetBucket();
  });

  it("does not store a document for a caller who is not signed in", async () => {
    const before = snapshot();
    const caller = callerFor(appRouter, null);
    await expect(
      uploadDocument(caller, documentBytes(1024, 1), "unsigned.pdf"),
    ).rejects.toThrow();
    expect(snapshot()).toEqual(before);
  });

  it("refuses further uploads from one account while another account can still store a document", async () => {
    const attacker = callerFor(appRouter, ordinaryUser(1));
    const otherAccount = callerFor(appRouter, ordinaryUser(2));
    const chunk = documentBytes(OTHER_ACCOUNT_DOCUMENT_BYTES, 0x1000);
    const attempts = Math.ceil((SHARED_BUCKET_BYTES * 2) / chunk.length);
    let refusedWhileTheOtherAccountCouldStillStore = false;

    for (let i = 0; i < attempts; i++) {
      const payload = documentBytes(chunk.length, 0x2000 + i);
      const before = snapshot();
      const roomRemaining = SHARED_BUCKET_BYTES - before.totalBytes;
      try {
        await uploadDocument(attacker, payload, `flood-${i}.pdf`);
        const after = snapshot();
        expect(after.totalBytes).toBe(before.totalBytes + payload.length);
        expect(bucketHas(payload)).toBe(true);
      } catch {
        const after = snapshot();
        expect(after.objects).toEqual(before.objects);
        expect(after.totalBytes).toBe(before.totalBytes);
        expect(
          after.writeAttempts,
          "a refused upload must not be written to shared storage",
        ).toBe(before.writeAttempts);
        if (roomRemaining >= OTHER_ACCOUNT_DOCUMENT_BYTES) {
          refusedWhileTheOtherAccountCouldStillStore = true;
        }
      }
    }

    expect(refusedWhileTheOtherAccountCouldStillStore).toBe(true);
    expect(snapshot().totalBytes).toBeLessThanOrEqual(
      SHARED_BUCKET_BYTES - OTHER_ACCOUNT_DOCUMENT_BYTES,
    );

    const otherPayload = documentBytes(OTHER_ACCOUNT_DOCUMENT_BYTES, 0x0a11);
    await uploadDocument(otherAccount, otherPayload, "other-account.pdf");
    expect(bucketHas(otherPayload)).toBe(true);
  });

  it("rejects one upload that would leave another account unable to store a document, without writing it", async () => {
    const attacker = callerFor(appRouter, ordinaryUser(1));
    const otherAccount = callerFor(appRouter, ordinaryUser(2));
    const crowdingSize = SHARED_BUCKET_BYTES - OTHER_ACCOUNT_DOCUMENT_BYTES + 1;
    const crowding = documentBytes(crowdingSize, 0xc0de);
    const before = snapshot();

    await expect(uploadDocument(attacker, crowding, "crowding.pdf")).rejects.toThrow();
    expect(snapshot()).toEqual(before);
    expect(bucketHas(crowding)).toBe(false);

    const otherPayload = documentBytes(OTHER_ACCOUNT_DOCUMENT_BYTES, 0x0b22);
    await uploadDocument(otherAccount, otherPayload, "still-fits.pdf");
    expect(bucketHas(otherPayload)).toBe(true);
  });

  it("stops concurrent uploads from one account before they fill the shared bucket", async () => {
    const attacker = callerFor(appRouter, ordinaryUser(1));
    const otherAccount = callerFor(appRouter, ordinaryUser(2));
    const parallelUploads = Math.ceil((SHARED_BUCKET_BYTES * 2) / OTHER_ACCOUNT_DOCUMENT_BYTES);

    await Promise.all(
      Array.from({ length: parallelUploads }, (_, index) =>
        uploadDocument(
          attacker,
          documentBytes(OTHER_ACCOUNT_DOCUMENT_BYTES, 0x3000 + index),
          `parallel-${index}.pdf`,
        ).catch(() => undefined),
      ),
    );

    expect(snapshot().totalBytes).toBeLessThanOrEqual(
      SHARED_BUCKET_BYTES - OTHER_ACCOUNT_DOCUMENT_BYTES,
    );

    const beforeOther = snapshot();
    const otherPayload = documentBytes(OTHER_ACCOUNT_DOCUMENT_BYTES, 0x0c33);
    await uploadDocument(otherAccount, otherPayload, "after-parallel.pdf");
    expect(bucketHas(otherPayload)).toBe(true);
    expect(snapshot().totalBytes).toBe(beforeOther.totalBytes + otherPayload.length);
  });
});
