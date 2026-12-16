/**
 * Staff impersonation: an ordinary signed-in user must not be able to make a
 * concierge message appear as a staff reply.
 *
 * The user chat treats every sender other than "user" as the concierge
 * (app/request-thread/[id].tsx). Other devices copy that field through
 * (lib/concierge-store.tsx). Operators read the same column from the admin
 * message query. These tests call the HTTP API the product mounts, as a
 * non-admin session, and require that a client-supplied sender cannot produce
 * that outcome. Rejecting the call or storing the sender as the user both
 * satisfy the property. A real admin reply must still be presented as staff.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { randomUUID } from "node:crypto";
import os from "node:os";
import express from "express";
import mysql from "mysql2/promise";
import { createTRPCProxyClient, httpBatchLink, TRPCClientError } from "@trpc/client";
import superjson from "superjson";

process.env.JWT_SECRET ??= "test-jwt-secret-placeholder";
process.env.VITE_APP_ID ??= "petfolio-test-app";
process.env.OWNER_OPEN_ID ??= "owner-open-id-not-used-by-these-tests";
process.env.DATABASE_URL ??=
  `mysql://${os.userInfo().username}@localhost/petfolio?socketPath=/var/run/mysqld/mysqld.sock`;

const ATTACKER_OPEN_ID = "concierge-sender-test-attacker";
const VICTIM_OPEN_ID = "concierge-sender-test-victim";
const ADMIN_OPEN_ID = "concierge-sender-test-admin";
const ADMIN_REPLY = "concierge-sender-test-genuine-staff-reply";

const SCHEMA = [
  `
CREATE TABLE IF NOT EXISTS users (
  id int AUTO_INCREMENT NOT NULL,
  openId varchar(64) NOT NULL,
  name text,
  email varchar(320),
  loginMethod varchar(64),
  role enum('user','admin') NOT NULL DEFAULT 'user',
  createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  lastSignedIn timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY users_openId_unique (openId)
);
`,
  `
CREATE TABLE IF NOT EXISTS conciergeRequests (
  id int AUTO_INCREMENT NOT NULL,
  localId varchar(64) NOT NULL,
  userId int NOT NULL,
  petLocalId varchar(64),
  petName varchar(255),
  status varchar(32) NOT NULL DEFAULT 'active',
  preview text,
  messageCount int NOT NULL DEFAULT 1,
  assignedTo int,
  createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updatedAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
);
`,
  `
CREATE TABLE IF NOT EXISTS conciergeMessages (
  id int AUTO_INCREMENT NOT NULL,
  localId varchar(64) NOT NULL,
  requestId int NOT NULL,
  userId int NOT NULL,
  senderType varchar(32) NOT NULL DEFAULT 'user',
  messageType varchar(32) NOT NULL DEFAULT 'text',
  content text NOT NULL,
  audioUrl text,
  audioDuration int,
  createdAt timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id)
);
`,
];

type AppRouter = import("../server/routers").AppRouter;
type MessageRow = { senderType: string | null; content: string };

/**
 * Operator view of a stored sender. The admin message query returns the column
 * unchanged, and the chat screen shows every value other than "user" as the
 * concierge (app/request-thread/[id].tsx).
 */
function presentedToOperator(senderType: string | null | undefined): "user" | "concierge" {
  const isUser = senderType === "user";
  return isUser ? "user" : "concierge";
}

/**
 * Other-device view. Sync keeps a non-empty sender and only fills in "user"
 * when the field is missing (lib/concierge-store.tsx), then the same chat
 * rule decides who the bubble is from.
 */
function presentedOnOtherDevice(senderType: string | null | undefined): "user" | "concierge" {
  const mapped = senderType || "user";
  const isUser = mapped === "user";
  return isUser ? "user" : "concierge";
}

function assertNotPresentedAsStaff(
  messages: MessageRow[],
  content: string,
  mustBeStored: boolean,
) {
  const matches = messages.filter((message) => message.content === content);
  if (mustBeStored) {
    expect(matches.length).toBeGreaterThan(0);
  }
  for (const message of matches) {
    expect(
      presentedToOperator(message.senderType),
      `operator view of ${JSON.stringify(content)} stored as ${JSON.stringify(message.senderType)}`,
    ).toBe("user");
    expect(
      presentedOnOtherDevice(message.senderType),
      `other-device view of ${JSON.stringify(content)} stored as ${JSON.stringify(message.senderType)}`,
    ).toBe("user");
  }
}

describe("concierge sender impersonation", () => {
  let server: Server;
  let baseUrl: string;
  let attacker: ReturnType<typeof createTRPCProxyClient<AppRouter>>;
  let victim: ReturnType<typeof createTRPCProxyClient<AppRouter>>;
  let admin: ReturnType<typeof createTRPCProxyClient<AppRouter>>;
  let closeDb: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    const setup = await mysql.createConnection(process.env.DATABASE_URL!);
    for (const statement of SCHEMA) {
      await setup.query(statement);
    }
    await setup.end();

    const [{ appRouter }, { createContext }, { sdk }, db, { createExpressMiddleware }] =
      await Promise.all([
        import("../server/routers"),
        import("../server/_core/context"),
        import("../server/_core/sdk"),
        import("../server/db"),
        import("@trpc/server/adapters/express"),
      ]);

    await db.upsertUser({
      openId: ATTACKER_OPEN_ID,
      name: "Attacker",
      email: "attacker@example.com",
      loginMethod: "email",
      role: "user",
    });
    await db.upsertUser({
      openId: VICTIM_OPEN_ID,
      name: "Victim",
      email: "victim@example.com",
      loginMethod: "email",
      role: "user",
    });
    await db.upsertUser({
      openId: ADMIN_OPEN_ID,
      name: "Operator",
      email: "operator@example.com",
      loginMethod: "email",
      role: "admin",
    });

    const storedAttacker = await db.getUserByOpenId(ATTACKER_OPEN_ID);
    const storedAdmin = await db.getUserByOpenId(ADMIN_OPEN_ID);
    if (storedAttacker?.role !== "user") {
      throw new Error("Test attacker was not stored as an ordinary user");
    }
    if (storedAdmin?.role !== "admin") {
      throw new Error("Test operator was not stored as an admin");
    }

    const app = express();
    app.use(express.json({ limit: "50mb" }));
    app.use(express.urlencoded({ limit: "50mb", extended: true }));
    app.use(
      "/api/trpc",
      createExpressMiddleware({
        router: appRouter,
        createContext,
      }),
    );

    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Test server did not bind a TCP port");
    }
    baseUrl = `http://127.0.0.1:${address.port}`;

    async function clientFor(openId: string, name: string) {
      const token = await sdk.createSessionToken(openId, { name });
      return createTRPCProxyClient<AppRouter>({
        links: [
          httpBatchLink({
            url: `${baseUrl}/api/trpc`,
            transformer: superjson,
            headers: { Authorization: `Bearer ${token}` },
          }),
        ],
      });
    }

    attacker = await clientFor(ATTACKER_OPEN_ID, "Attacker");
    victim = await clientFor(VICTIM_OPEN_ID, "Victim");
    admin = await clientFor(ADMIN_OPEN_ID, "Operator");

    const handle = await db.getDb();
    closeDb = async () => {
      await handle?.$client.end();
    };
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      if (!server) {
        resolve();
        return;
      }
      server.close((error) => (error ? reject(error) : resolve()));
    });
    await closeDb?.();
  });

  async function postMessage(
    client: ReturnType<typeof createTRPCProxyClient<AppRouter>>,
    requestLocalId: string,
    content: string,
    senderType: string | undefined,
    messageType: "text" | "voice" = "text",
  ): Promise<"accepted" | "rejected"> {
    try {
      await client.concierge.addMessage.mutate({
        requestLocalId,
        localId: randomUUID(),
        ...(senderType === undefined ? {} : { senderType }),
        messageType,
        content,
        audioUrl: messageType === "voice" ? "https://example.com/clip" : null,
        audioDuration: messageType === "voice" ? 2 : null,
      });
      return "accepted";
    } catch (error) {
      if (!(error instanceof TRPCClientError)) {
        throw error;
      }
      return "rejected";
    }
  }

  it("rejects an anonymous add-message before any staff row is stored", async () => {
    const requestLocalId = `anon-${randomUUID()}`;
    const requestId = await attacker.concierge.createRequest.mutate({
      localId: requestLocalId,
      status: "active",
      preview: "anonymous attempt",
    });

    const anonymous = createTRPCProxyClient<AppRouter>({
      links: [
        httpBatchLink({
          url: `${baseUrl}/api/trpc`,
          transformer: superjson,
        }),
      ],
    });

    await expect(
      anonymous.concierge.addMessage.mutate({
        requestLocalId,
        localId: randomUUID(),
        senderType: "concierge",
        messageType: "text",
        content: "anonymous forged guidance",
      }),
    ).rejects.toMatchObject({ data: { code: "UNAUTHORIZED" } });

    const operatorMessages = await admin.admin.getMessages.query({ requestId });
    expect(
      operatorMessages.some((message) => message.content === "anonymous forged guidance"),
    ).toBe(false);
  });

  it("shows an ordinary user's client-supplied sender as the user, including to operators and other devices", async () => {
    const requestLocalId = `own-${randomUUID()}`;
    const requestId = await attacker.concierge.createRequest.mutate({
      localId: requestLocalId,
      petName: "Draco",
      status: "active",
      preview: "refill question",
    });

    const forged = [
      { content: "forged-concierge-text", senderType: "concierge", messageType: "text" as const },
      { content: "forged-staff-text", senderType: "staff", messageType: "text" as const },
      { content: "forged-concierge-case", senderType: "Concierge", messageType: "text" as const },
      { content: "forged-padded-user", senderType: "user ", messageType: "text" as const },
      { content: "forged-voice", senderType: "concierge", messageType: "voice" as const },
    ];

    const forgedOutcomes: Array<(typeof forged)[number] & { accepted: boolean }> = [];
    for (const message of forged) {
      const outcome = await postMessage(
        attacker,
        requestLocalId,
        message.content,
        message.senderType,
        message.messageType,
      );
      forgedOutcomes.push({ ...message, accepted: outcome === "accepted" });
    }

    const acceptedUser = await postMessage(
      attacker,
      requestLocalId,
      "honest-user-text",
      "user",
      "text",
    );
    expect(acceptedUser).toBe("accepted");
    const acceptedDefault = await postMessage(
      attacker,
      requestLocalId,
      "default-sender-text",
      undefined,
      "text",
    );
    expect(acceptedDefault).toBe("accepted");

    await expect(
      attacker.admin.respond.mutate({
        requestId,
        content: "user tried the admin reply path",
      }),
    ).rejects.toMatchObject({ data: { code: "FORBIDDEN" } });

    const operatorQueue = await admin.admin.listRequests.query();
    expect(operatorQueue.some((request) => request.id === requestId)).toBe(true);

    const replyId = await admin.admin.respond.mutate({
      requestId,
      content: ADMIN_REPLY,
    });
    expect(typeof replyId.messageId).toBe("number");

    const operatorMessages = await admin.admin.getMessages.query({ requestId });
    const ownerMessages = await attacker.concierge.getMessages.query({
      requestLocalId,
    });

    for (const message of forgedOutcomes) {
      assertNotPresentedAsStaff(operatorMessages, message.content, message.accepted);
      assertNotPresentedAsStaff(ownerMessages, message.content, message.accepted);
    }
    assertNotPresentedAsStaff(operatorMessages, "honest-user-text", true);
    assertNotPresentedAsStaff(ownerMessages, "default-sender-text", true);

    const staffReply = operatorMessages.find((message) => message.content === ADMIN_REPLY);
    expect(staffReply).toBeDefined();
    expect(presentedToOperator(staffReply?.senderType)).toBe("concierge");
    expect(presentedOnOtherDevice(staffReply?.senderType)).toBe("concierge");
  });

  it("does not attach a client-supplied staff sender to another user's request", async () => {
    const requestLocalId = `victim-${randomUUID()}`;
    const requestId = await victim.concierge.createRequest.mutate({
      localId: requestLocalId,
      status: "active",
      preview: "victim thread",
    });

    const outcome = await postMessage(
      attacker,
      requestLocalId,
      "forged-on-victim-thread",
      "concierge",
      "text",
    );
    expect(outcome).toBe("rejected");

    const operatorMessages = await admin.admin.getMessages.query({ requestId });
    const victimMessages = await victim.concierge.getMessages.query({ requestLocalId });
    expect(
      operatorMessages.some((message) => message.content === "forged-on-victim-thread"),
    ).toBe(false);
    expect(
      victimMessages.some((message) => message.content === "forged-on-victim-thread"),
    ).toBe(false);
  });
});
