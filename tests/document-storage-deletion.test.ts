/**
 * Medical documents are uploaded through the storage helper and the returned
 * URL is what the document screen shares. These tests run that path against a
 * local stand-in of the storage service described in server/storage.ts and
 * server/README.md ("The S3 bucket is public, so returned URLs work without
 * additional signing").
 *
 * The stand-in keeps each object available at the URL it returned, with no
 * expiry and no authentication, until the app asks it to delete that object.
 * Delete uses the same bearer credential and `path` query as
 * POST /v1/storage/upload (DELETE /v1/storage/upload?path=<key>, or
 * POST /v1/storage/delete?path=<key>). An unrelated document's object is left
 * in place.
 */
import { createServer, type IncomingMessage, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import mysql from "mysql2/promise";
import type { AppRouter } from "../server/routers";
import type { TrpcContext } from "../server/_core/context";
import type { User } from "../drizzle/schema";

const STORAGE_API_KEY = "placeholder-storage-key";
const DATABASE_URL =
  process.env.DOCUMENT_DELETION_DATABASE_URL ??
  "mysql://petfolio:placeholder@127.0.0.1:3306/petfolio_test";

type StoredObject = { body: Buffer; contentType: string };

const objects = new Map<string, StoredObject>();

let storageServer: Server;
let storageOrigin: string;
let appRouter: AppRouter;
let sql: mysql.Pool;

function readRawBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function authorized(req: IncomingMessage): boolean {
  return req.headers.authorization === `Bearer ${STORAGE_API_KEY}`;
}

function publicUrlFor(key: string): string {
  const encoded = key.split("/").map(encodeURIComponent).join("/");
  return `${storageOrigin}/objects/${encoded}`;
}

function keyFromPublicPath(pathname: string): string | null {
  const prefix = "/objects/";
  if (!pathname.startsWith(prefix)) return null;
  return pathname
    .slice(prefix.length)
    .split("/")
    .map((part) => decodeURIComponent(part))
    .join("/");
}

function send(res: import("node:http").ServerResponse, status: number, body: string, type = "text/plain") {
  res.statusCode = status;
  res.setHeader("content-type", type);
  res.end(body);
}

async function handleStorageRequest(req: IncomingMessage, res: import("node:http").ServerResponse) {
  const url = new URL(req.url ?? "/", storageOrigin);
  const method = req.method ?? "GET";

  if (method === "GET" && url.pathname.startsWith("/objects/")) {
    const key = keyFromPublicPath(url.pathname);
    const stored = key ? objects.get(key) : undefined;
    if (!stored) {
      send(res, 404, "missing");
      return;
    }
    res.statusCode = 200;
    res.setHeader("content-type", stored.contentType);
    res.end(stored.body);
    return;
  }

  if (!authorized(req)) {
    send(res, 401, "unauthorized");
    return;
  }

  const objectPath = url.searchParams.get("path")?.replace(/^\/+/, "") ?? "";

  if (method === "POST" && url.pathname === "/v1/storage/upload") {
    const raw = await readRawBody(req);
    const webRequest = new Request(url, {
      method: "POST",
      headers: req.headers as HeadersInit,
      body: raw,
    });
    const form = await webRequest.formData();
    const file = form.get("file");
    if (!(file instanceof Blob)) {
      send(res, 400, "file missing");
      return;
    }
    const body = Buffer.from(await file.arrayBuffer());
    objects.set(objectPath, {
      body,
      contentType: file.type || "application/octet-stream",
    });
    send(res, 200, JSON.stringify({ url: publicUrlFor(objectPath) }), "application/json");
    return;
  }

  if (method === "GET" && url.pathname === "/v1/storage/downloadUrl") {
    if (!objects.has(objectPath)) {
      send(res, 404, "missing");
      return;
    }
    send(res, 200, JSON.stringify({ url: publicUrlFor(objectPath) }), "application/json");
    return;
  }

  const isDelete =
    objectPath.length > 0 &&
    ((method === "DELETE" &&
      (url.pathname === "/v1/storage/upload" || url.pathname === "/v1/storage/object")) ||
      ((method === "POST" || method === "DELETE") && url.pathname === "/v1/storage/delete"));

  if (isDelete) {
    objects.delete(objectPath);
    send(res, 200, JSON.stringify({ deleted: true }), "application/json");
    return;
  }

  send(res, 404, "not found");
}

function ownerContext(id: number): TrpcContext {
  const user = {
    id,
    openId: `owner-${id}`,
    name: `Owner ${id}`,
    email: `owner-${id}@example.com`,
    loginMethod: "manus",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  } as User;

  return {
    user,
    req: { protocol: "https", hostname: "localhost", headers: {} } as TrpcContext["req"],
    res: { clearCookie: () => undefined } as TrpcContext["res"],
  };
}

async function uploadMedicalFile(caller: ReturnType<AppRouter["createCaller"]>, fileName: string, contents: string) {
  return caller.files.upload({
    fileName,
    fileType: "application/pdf",
    base64Data: Buffer.from(contents, "utf8").toString("base64"),
  });
}

async function recipientCanRead(url: string, contents: string): Promise<boolean> {
  const response = await fetch(url);
  if (!response.ok) return false;
  const body = Buffer.from(await response.arrayBuffer());
  return body.equals(Buffer.from(contents, "utf8"));
}

async function resetRows() {
  await sql.query("DELETE FROM petDocuments");
  await sql.query("DELETE FROM vaccinations");
  await sql.query("DELETE FROM reminders");
  await sql.query("DELETE FROM weightHistory");
  await sql.query("DELETE FROM pets");
  objects.clear();
}

beforeAll(async () => {
  storageServer = createServer((req, res) => {
    handleStorageRequest(req, res).catch((error) => {
      send(res, 500, error instanceof Error ? error.message : "storage error");
    });
  });
  await new Promise<void>((resolve) => storageServer.listen(0, "127.0.0.1", resolve));
  const address = storageServer.address();
  if (!address || typeof address === "string") throw new Error("storage stand-in failed to bind");
  storageOrigin = `http://127.0.0.1:${address.port}`;

  process.env.DATABASE_URL = DATABASE_URL;
  process.env.BUILT_IN_FORGE_API_URL = storageOrigin;
  process.env.BUILT_IN_FORGE_API_KEY = STORAGE_API_KEY;

  const routers = await import("../server/routers");
  appRouter = routers.appRouter;
  sql = mysql.createPool(DATABASE_URL);
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    storageServer.close((error) => (error ? reject(error) : resolve()));
  });
  const dbModule = await import("../server/db");
  const db = await dbModule.getDb();
  const client = db && "$client" in db ? (db.$client as { end?: () => Promise<void> }) : null;
  if (client?.end) await client.end();
  await sql.end();
});

describe("medical file access after document removal", () => {
  it("stops serving a shared document URL after that document is deleted, and leaves other documents", async () => {
    await resetRows();
    const owner = appRouter.createCaller(ownerContext(1));
    const record = "PATIENT: Moose. Diagnosis: renal panel, confidential.";
    const otherRecord = "PATIENT: Nori. Diagnosis: dental chart, confidential.";

    await owner.pets.upsert({ localId: "pet-moose", name: "Moose", species: "dog" });
    const uploaded = await uploadMedicalFile(owner, "renal-panel.pdf", record);
    const otherUpload = await uploadMedicalFile(owner, "dental-chart.pdf", otherRecord);

    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-renal",
      title: "Renal panel",
      category: "lab",
      date: new Date("2026-01-15T00:00:00.000Z"),
      fileUri: uploaded.url,
      fileType: "pdf",
      fileName: "renal-panel.pdf",
    });
    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-dental",
      title: "Dental chart",
      category: "lab",
      date: new Date("2026-02-01T00:00:00.000Z"),
      fileUri: otherUpload.url,
      fileType: "pdf",
      fileName: "dental-chart.pdf",
    });

    const sharedUrl = uploaded.url;
    expect(await recipientCanRead(sharedUrl, record)).toBe(true);
    expect(await recipientCanRead(otherUpload.url, otherRecord)).toBe(true);

    await owner.documents.delete({ localId: "doc-renal" });

    const remaining = await owner.documents.list({ petLocalId: "pet-moose" });
    expect(remaining.map((doc) => doc.localId)).toEqual(["doc-dental"]);
    expect(await recipientCanRead(sharedUrl, record)).toBe(false);
    expect(await recipientCanRead(otherUpload.url, otherRecord)).toBe(true);
  });

  it("stops serving every document URL for a pet after that pet is deleted, and leaves another pet's file", async () => {
    await resetRows();
    const owner = appRouter.createCaller(ownerContext(1));
    const mooseRecord = "PATIENT: Moose. Vaccine certificate.";
    const mooseLocal = "file:///local/moose-note.txt";
    const noriRecord = "PATIENT: Nori. Surgery report.";

    await owner.pets.upsert({ localId: "pet-moose", name: "Moose", species: "dog" });
    await owner.pets.upsert({ localId: "pet-nori", name: "Nori", species: "cat" });

    const mooseUpload = await uploadMedicalFile(owner, "vaccine.pdf", mooseRecord);
    const noriUpload = await uploadMedicalFile(owner, "surgery.pdf", noriRecord);

    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-vaccine",
      title: "Vaccine certificate",
      category: "vaccination",
      date: new Date("2026-03-01T00:00:00.000Z"),
      fileUri: mooseUpload.url,
      fileType: "pdf",
      fileName: "vaccine.pdf",
    });
    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-local-note",
      title: "Local note",
      category: "other",
      date: new Date("2026-03-02T00:00:00.000Z"),
      fileUri: mooseLocal,
      fileType: "document",
      fileName: "note.txt",
    });
    await owner.documents.upsert({
      petLocalId: "pet-nori",
      localId: "doc-surgery",
      title: "Surgery report",
      category: "surgery",
      date: new Date("2026-03-03T00:00:00.000Z"),
      fileUri: noriUpload.url,
      fileType: "pdf",
      fileName: "surgery.pdf",
    });

    expect(await recipientCanRead(mooseUpload.url, mooseRecord)).toBe(true);

    await owner.pets.delete({ localId: "pet-moose" });

    expect(await owner.pets.list()).toEqual(
      expect.arrayContaining([expect.objectContaining({ localId: "pet-nori" })]),
    );
    expect((await owner.documents.list()).map((doc) => doc.localId)).toEqual(["doc-surgery"]);
    expect(await recipientCanRead(mooseUpload.url, mooseRecord)).toBe(false);
    expect(await recipientCanRead(noriUpload.url, noriRecord)).toBe(true);
  });

  it("stops serving the previous file URL when a document's file is replaced or cleared", async () => {
    await resetRows();
    const owner = appRouter.createCaller(ownerContext(1));
    const original = "PATIENT: Moose. Original lab result.";
    const replacement = "PATIENT: Moose. Corrected lab result.";

    await owner.pets.upsert({ localId: "pet-moose", name: "Moose", species: "dog" });
    const first = await uploadMedicalFile(owner, "lab-v1.pdf", original);
    const second = await uploadMedicalFile(owner, "lab-v2.pdf", replacement);

    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-lab",
      title: "Lab result",
      category: "lab",
      date: new Date("2026-04-01T00:00:00.000Z"),
      fileUri: first.url,
      fileType: "pdf",
      fileName: "lab-v1.pdf",
    });

    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-lab",
      title: "Lab result revised",
      category: "lab",
      date: new Date("2026-04-02T00:00:00.000Z"),
      fileUri: first.url,
      fileType: "pdf",
      fileName: "lab-v1.pdf",
      notes: "title change only",
    });
    expect(await recipientCanRead(first.url, original)).toBe(true);

    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-lab",
      title: "Lab result revised",
      category: "lab",
      date: new Date("2026-04-02T00:00:00.000Z"),
      fileUri: second.url,
      fileType: "pdf",
      fileName: "lab-v2.pdf",
    });

    expect(await recipientCanRead(first.url, original)).toBe(false);
    expect(await recipientCanRead(second.url, replacement)).toBe(true);

    await owner.documents.upsert({
      petLocalId: "pet-moose",
      localId: "doc-lab",
      title: "Lab result revised",
      category: "lab",
      date: new Date("2026-04-02T00:00:00.000Z"),
      fileUri: null,
      fileType: "pdf",
      fileName: null,
    });

    expect(await recipientCanRead(second.url, replacement)).toBe(false);
  });

  it("does not remove another owner's file when local ids collide", async () => {
    await resetRows();
    const ownerA = appRouter.createCaller(ownerContext(1));
    const ownerB = appRouter.createCaller(ownerContext(2));
    const recordA = "PATIENT: Moose. Owner A record.";
    const recordB = "PATIENT: Nori. Owner B record.";

    await ownerA.pets.upsert({ localId: "pet-shared-name", name: "Moose", species: "dog" });
    await ownerB.pets.upsert({ localId: "pet-shared-name", name: "Nori", species: "cat" });

    const uploadA = await uploadMedicalFile(ownerA, "record-a.pdf", recordA);
    const uploadB = await uploadMedicalFile(ownerB, "record-b.pdf", recordB);

    await ownerA.documents.upsert({
      petLocalId: "pet-shared-name",
      localId: "doc-shared",
      title: "Record A",
      category: "lab",
      date: new Date("2026-05-01T00:00:00.000Z"),
      fileUri: uploadA.url,
      fileType: "pdf",
    });
    await ownerB.documents.upsert({
      petLocalId: "pet-shared-name",
      localId: "doc-shared",
      title: "Record B",
      category: "lab",
      date: new Date("2026-05-01T00:00:00.000Z"),
      fileUri: uploadB.url,
      fileType: "pdf",
    });

    await ownerA.documents.delete({ localId: "doc-shared" });

    expect(await recipientCanRead(uploadA.url, recordA)).toBe(false);
    expect(await recipientCanRead(uploadB.url, recordB)).toBe(true);

    await ownerA.pets.delete({ localId: "pet-shared-name" });
    expect(await recipientCanRead(uploadB.url, recordB)).toBe(true);
  });
});
