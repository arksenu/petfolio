/**
 * Cross-account concierge disclosure.
 *
 * These tests exercise ConciergeProvider the way the app mounts it in
 * app/_layout.tsx: one provider for the life of the process, auth from
 * useAuth, cloud reads through the tRPC client and concierge.getMessages.
 * Sign-out follows app/account.tsx performLogout(false): the session ends
 * and clearAllData is not called.
 *
 * They assert the security property, not a storage-key format. While the
 * vulnerability is present they fail because the next account can still
 * read the previous account's pet name, health text, and voice transcript.
 */
// @vitest-environment jsdom

import { act, createElement, type ComponentType } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import express from "express";
import { createServer, type Server } from "http";
import Module from "node:module";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { appRouter } from "../server/routers";

const ACCOUNT_A_TOKEN = "placeholder-session-account-a";
const ACCOUNT_B_TOKEN = "placeholder-session-account-b";

const PET_A = "Mochi-from-account-a";
const HEALTH_A = "Account A health question: Mochi has been vomiting blood since last night";
const VOICE_A = "Account A voice transcript: the vet said Mochi may have pancreatitis";
const NOTE_A = "Account A vet note: Mochi is allergic to penicillin";
const PET_B = "Biscuit-from-account-b";
const HEALTH_B = "Account B health question: Biscuit needs a nail trim next week";

const accountA = {
  token: ACCOUNT_A_TOKEN,
  user: {
    id: 101,
    openId: "account-a",
    name: "Account A",
    email: "account-a@example.com",
    loginMethod: "oauth",
    role: "user" as const,
    lastSignedIn: new Date("2026-01-01T00:00:00.000Z"),
  },
};

const accountB = {
  token: ACCOUNT_B_TOKEN,
  user: {
    id: 202,
    openId: "account-b",
    name: "Account B",
    email: "account-b@example.com",
    loginMethod: "oauth",
    role: "user" as const,
    lastSignedIn: new Date("2026-01-02T00:00:00.000Z"),
  },
};

type CloudRequest = {
  id: number;
  localId: string;
  userId: number;
  petLocalId: string | null;
  petName: string | null;
  status: string;
  preview: string | null;
  messageCount: number;
  assignedTo: number | null;
  createdAt: Date;
  updatedAt: Date;
};

type CloudMessage = {
  id: number;
  localId: string;
  requestId: number;
  userId: number;
  senderType: string;
  messageType: string;
  content: string;
  audioUrl: string | null;
  audioDuration: number | null;
  createdAt: Date;
};

const harness = vi.hoisted(() => {
  const authListeners = new Set<() => void>();
  const authBox: { user: null | { id: number }; isAuthenticated: boolean } = {
    user: null,
    isAuthenticated: false,
  };
  const deviceStorage = new Map<string, string>();
  const secureStore = new Map<string, string>();
  const cloud = {
    nextId: 1,
    requests: [] as CloudRequest[],
    messages: [] as CloudMessage[],
    reads: [] as number[],
  };
  return { authListeners, authBox, deviceStorage, secureStore, cloud };
});

vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
    select: (options: Record<string, unknown>) => options.ios ?? options.default,
  },
}));

vi.mock("expo-linking", () => ({
  createURL: (path: string) => path,
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => harness.secureStore.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    harness.secureStore.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    harness.secureStore.delete(key);
  },
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) =>
      harness.deviceStorage.has(key) ? harness.deviceStorage.get(key)! : null,
    setItem: async (key: string, value: string) => {
      harness.deviceStorage.set(key, value);
    },
    removeItem: async (key: string) => {
      harness.deviceStorage.delete(key);
    },
  },
}));

vi.mock("@/hooks/use-auth", () => {
  const React = require("react") as typeof import("react");
  return {
    useAuth: () => {
      const [, setTick] = React.useState(0);
      React.useEffect(() => {
        const listener = () => setTick((tick) => tick + 1);
        harness.authListeners.add(listener);
        return () => {
          harness.authListeners.delete(listener);
        };
      }, []);
      return {
        user: harness.authBox.user,
        isAuthenticated: harness.authBox.isAuthenticated,
        loading: false,
        error: null,
        refresh: async () => {},
        logout: async () => {
          harness.authBox.user = null;
          harness.authBox.isAuthenticated = false;
          harness.authListeners.forEach((listener) => listener());
        },
        setUser: () => {},
      };
    },
  };
});

vi.mock("../server/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../server/db")>();
  return {
    ...actual,
    async getUserRequests(userId: number) {
      // Same user filter as server/db.ts getUserRequests.
      harness.cloud.reads.push(userId);
      return harness.cloud.requests
        .filter((request) => request.userId === userId)
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());
    },
    async getRequestByLocalId(userId: number, localId: string) {
      return harness.cloud.requests.find(
        (request) => request.userId === userId && request.localId === localId,
      );
    },
    async getRequestMessages(userId: number, requestLocalId: string) {
      // Same ownership check as server/db.ts getRequestMessages.
      const request = harness.cloud.requests.find(
        (row) => row.userId === userId && row.localId === requestLocalId,
      );
      if (!request) return [];
      return harness.cloud.messages
        .filter((message) => message.requestId === request.id)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    },
    async createRequest(userId: number, data: {
      localId: string;
      petLocalId?: string | null;
      petName?: string | null;
      status?: string;
      preview?: string | null;
    }) {
      const now = new Date();
      const row: CloudRequest = {
        id: harness.cloud.nextId++,
        localId: data.localId,
        userId,
        petLocalId: data.petLocalId ?? null,
        petName: data.petName ?? null,
        status: data.status ?? "active",
        preview: data.preview ?? null,
        messageCount: 0,
        assignedTo: null,
        createdAt: now,
        updatedAt: now,
      };
      harness.cloud.requests.push(row);
      return row.id;
    },
    async addMessage(userId: number, requestLocalId: string, data: {
      localId: string;
      senderType?: string;
      messageType?: string;
      content: string;
      audioUrl?: string | null;
      audioDuration?: number | null;
    }) {
      const request = harness.cloud.requests.find(
        (row) => row.userId === userId && row.localId === requestLocalId,
      );
      if (!request) throw new Error("Request not found");
      const message: CloudMessage = {
        id: harness.cloud.nextId++,
        localId: data.localId,
        requestId: request.id,
        userId,
        senderType: data.senderType ?? "user",
        messageType: data.messageType ?? "text",
        content: data.content,
        audioUrl: data.audioUrl ?? null,
        audioDuration: data.audioDuration ?? null,
        createdAt: new Date(),
      };
      harness.cloud.messages.push(message);
      request.preview = data.content.substring(0, 200);
      request.messageCount += 1;
      request.updatedAt = message.createdAt;
      return message.id;
    },
  };
});

type ConciergeApi = {
  state: {
    initialized: boolean;
    requests: Array<{
      id: string;
      petName?: string;
      preview?: string;
      messageCount?: number;
    }>;
    messagesByRequest: Record<string, Array<{ content: string; messageType: string; audioUrl?: string }>>;
    providers: Record<string, Array<{ clinicName: string; notes?: string }>>;
  };
  createRequest: (
    petId?: string,
    petName?: string,
    initialMessage?: string,
    messageType?: "text" | "voice",
    audioUrl?: string,
    audioDuration?: number,
  ) => { id: string };
  addMessage: (
    requestId: string,
    content: string,
    messageType?: "text" | "voice",
    audioUrl?: string,
    audioDuration?: number,
  ) => { id: string };
  getMessages: (requestId: string) => Array<{ content: string; messageType: string; audioUrl?: string }>;
  getProviders: (petId: string) => Array<{ clinicName: string; notes?: string }>;
  addProvider: (
    petId: string,
    provider: {
      clinicName: string;
      phone?: string;
      address?: string;
      providerType: "primary_vet";
      notes?: string;
    },
  ) => { id: string };
  syncFromCloud: () => Promise<void>;
  clearAllData: () => Promise<void>;
};

let ConciergeProvider: ComponentType<{ children: React.ReactNode }>;
let useConcierge: () => ConciergeApi;
let trpc: {
  Provider: ComponentType<{ client: unknown; queryClient: QueryClient; children: React.ReactNode }>;
};
let createTRPCClient: () => unknown;
let setSessionToken: (token: string) => Promise<void>;
let removeSessionToken: () => Promise<void>;

let server: Server;
let queryClient: QueryClient;
let trpcClient: unknown;
let root: Root | null = null;
let mountNode: HTMLDivElement | null = null;
const probe: { current: ConciergeApi | null } = { current: null };
let accountARequestId = "";

function Probe() {
  probe.current = useConcierge();
  return null;
}

function userForToken(token: string | undefined) {
  if (token === accountA.token) return accountA.user;
  if (token === accountB.token) return accountB.user;
  return null;
}

function visibleToSignedInUser(api: ConciergeApi): string {
  const parts: string[] = [];
  for (const request of api.state.requests) {
    parts.push(request.petName ?? "", request.preview ?? "");
    for (const message of api.getMessages(request.id)) {
      parts.push(message.content, message.messageType, message.audioUrl ?? "");
    }
  }
  for (const [requestId, messages] of Object.entries(api.state.messagesByRequest)) {
    parts.push(requestId);
    for (const message of messages) {
      parts.push(message.content, message.messageType, message.audioUrl ?? "");
    }
    for (const message of api.getMessages(requestId)) {
      parts.push(message.content);
    }
  }
  if (accountARequestId) {
    for (const message of api.getMessages(accountARequestId)) {
      parts.push(message.content, message.messageType, message.audioUrl ?? "");
    }
  }
  for (const providers of Object.values(api.state.providers)) {
    for (const provider of providers) {
      parts.push(provider.clinicName, provider.notes ?? "");
    }
  }
  for (const petId of ["pet-account-a", "pet-account-b"]) {
    for (const provider of api.getProviders(petId)) {
      parts.push(provider.clinicName, provider.notes ?? "");
    }
  }
  return parts.join("\n");
}

async function settle(ms = 30) {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
}

async function waitFor(predicate: () => boolean, label: string) {
  const started = Date.now();
  while (Date.now() - started < 8_000) {
    if (predicate()) return;
    await settle(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function notifyAuth() {
  harness.authListeners.forEach((listener) => listener());
}

async function signIn(account: typeof accountA) {
  await setSessionToken(account.token);
  harness.authBox.user = account.user;
  harness.authBox.isAuthenticated = true;
  await act(async () => {
    notifyAuth();
  });
}

/** app/account.tsx performLogout(false): end the session, keep device data. */
async function signOutKeepLocalData() {
  await removeSessionToken();
  harness.authBox.user = null;
  harness.authBox.isAuthenticated = false;
  await act(async () => {
    notifyAuth();
  });
}

async function mountConcierge() {
  mountNode = document.createElement("div");
  document.body.appendChild(mountNode);
  root = createRoot(mountNode);
  await act(async () => {
    root!.render(
      createElement(
        trpc.Provider,
        { client: trpcClient, queryClient },
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ConciergeProvider, null, createElement(Probe)),
        ),
      ),
    );
  });
  await waitFor(() => probe.current?.state.initialized === true, "concierge store to initialize");
}

async function unmountConcierge() {
  if (root) {
    await act(async () => {
      root!.unmount();
    });
  }
  root = null;
  mountNode?.remove();
  mountNode = null;
  probe.current = null;
  // Persist is debounced inside the provider and is not cancelled on unmount.
  await new Promise((resolve) => setTimeout(resolve, 400));
}

async function seedAccountAThreads() {
  await signIn(accountA);
  await mountConcierge();
  await waitFor(
    () => harness.cloud.reads.includes(accountA.user.id),
    "account A cloud restore",
  );

  let createdId = "";
  await act(async () => {
    const created = probe.current!.createRequest(
      "pet-account-a",
      PET_A,
      VOICE_A,
      "voice",
      "file:///account-a-voice-note",
      8,
    );
    createdId = created.id;
    probe.current!.addMessage(created.id, HEALTH_A, "text");
    probe.current!.addProvider("pet-account-a", {
      clinicName: "Account A clinic",
      providerType: "primary_vet",
      notes: NOTE_A,
    });
  });
  accountARequestId = createdId;

  await waitFor(
    () => visibleToSignedInUser(probe.current!).includes(HEALTH_A),
    "account A thread to be readable by account A",
  );
  await waitFor(
    () => [...harness.deviceStorage.values()].some((value) => value.includes(HEALTH_A)),
    "account A thread to be written to device storage",
  );
  await waitFor(
    () =>
      harness.cloud.requests.some(
        (request) => request.userId === accountA.user.id && request.localId === accountARequestId,
      ),
    "account A thread to reach that account's cloud records",
  );
}

describe("concierge threads stay with the account that wrote them", () => {
  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use(
      "/api/trpc",
      createExpressMiddleware({
        router: appRouter,
        createContext: async ({ req, res }) => {
          const header = req.headers.authorization;
          const token =
            typeof header === "string" && header.startsWith("Bearer ")
              ? header.slice("Bearer ".length).trim()
              : undefined;
          return {
            req,
            res,
            user: userForToken(token),
          };
        },
      }),
    );
    server = createServer(app);
    // concierge-store getApiBaseUrl() falls back to this port when its
    // dynamic require of the API helper cannot be resolved by the test runner.
    // The tRPC client uses the same base URL.
    const port = 3000;
    process.env.EXPO_PUBLIC_API_BASE_URL = `http://127.0.0.1:${port}`;
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => resolve());
    });

    // The store loads its API base URL and session token through require('@/...').
    // Metro resolves that alias; Node does not. Return the same modules the
    // client imports so getMessages sends the signed-in account's session.
    const oauth = await import("../constants/oauth");
    const authModule = await import("../lib/_core/auth");
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (this: NodeJS.Module, id: string) {
      if (id === "@/constants/oauth") return oauth;
      if (id === "@/lib/_core/auth") return authModule;
      return originalRequire.apply(this, arguments as unknown as [string]);
    } as typeof Module.prototype.require;

    const store = await import("../lib/concierge-store");
    ConciergeProvider = store.ConciergeProvider;
    useConcierge = store.useConcierge as () => ConciergeApi;
    const trpcMod = await import("../lib/trpc");
    trpc = trpcMod.trpc as typeof trpc;
    createTRPCClient = trpcMod.createTRPCClient as () => unknown;
    const auth = await import("../lib/_core/auth");
    setSessionToken = auth.setSessionToken;
    removeSessionToken = auth.removeSessionToken;

    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
    });
    trpcClient = createTRPCClient();
  }, 30_000);

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  beforeEach(() => {
    harness.cloud.nextId = 1;
    harness.cloud.requests = [];
    harness.cloud.messages = [];
    harness.cloud.reads = [];
    harness.deviceStorage.clear();
    harness.secureStore.clear();
    harness.authBox.user = null;
    harness.authBox.isAuthenticated = false;
    accountARequestId = "";
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: 0 } },
    });
  });

  afterEach(async () => {
    await unmountConcierge();
  });

  it("shows account A their own concierge thread while they are signed in", async () => {
    await seedAccountAThreads();
    const visible = visibleToSignedInUser(probe.current!);
    expect(visible).toContain(PET_A);
    expect(visible).toContain(VOICE_A);
    expect(visible).toContain(HEALTH_A);
    expect(visible).toContain(NOTE_A);
  });

  it("does not show the previous account's threads after keep-local-data sign-out when the next account has no cloud requests", async () => {
    await seedAccountAThreads();
    await signOutKeepLocalData();
    await signIn(accountB);

    const readsBefore = harness.cloud.reads.length;
    await act(async () => {
      await probe.current!.syncFromCloud();
    });
    await waitFor(
      () => harness.cloud.reads.slice(readsBefore).includes(accountB.user.id),
      "account B cloud sync",
    );

    const visible = visibleToSignedInUser(probe.current!);
    expect(harness.cloud.reads).toContain(accountB.user.id);
    expect(visible).not.toContain(HEALTH_A);
    expect(visible).not.toContain(VOICE_A);
    expect(visible).not.toContain(PET_A);
    expect(visible).not.toContain(NOTE_A);
    expect(probe.current!.state.requests).toHaveLength(0);
    expect(probe.current!.getMessages(accountARequestId)).toEqual([]);

    await unmountConcierge();
    await mountConcierge();
    await act(async () => {
      await probe.current!.syncFromCloud();
    });
    const reloaded = visibleToSignedInUser(probe.current!);
    expect(reloaded).not.toContain(HEALTH_A);
    expect(reloaded).not.toContain(VOICE_A);
    expect(reloaded).not.toContain(PET_A);
    expect(reloaded).not.toContain(NOTE_A);
    expect(probe.current!.getMessages(accountARequestId)).toEqual([]);
  });

  it("does not keep the previous account's messages when the next account syncs its own cloud requests", async () => {
    await seedAccountAThreads();
    const savedRequestId = accountARequestId;
    await signOutKeepLocalData();

    const caller = appRouter.createCaller({
      user: accountB.user as never,
      req: { headers: {}, protocol: "http", hostname: "127.0.0.1" } as never,
      res: { clearCookie() {} } as never,
    });
    await caller.concierge.createRequest({
      localId: "account-b-request",
      petLocalId: "pet-account-b",
      petName: PET_B,
      status: "active",
      preview: HEALTH_B,
    });
    await caller.concierge.addMessage({
      requestLocalId: "account-b-request",
      localId: "account-b-message",
      senderType: "user",
      messageType: "text",
      content: HEALTH_B,
      audioUrl: null,
      audioDuration: null,
    });

    await signIn(accountB);
    await act(async () => {
      await probe.current!.syncFromCloud();
    });
    await waitFor(
      () => visibleToSignedInUser(probe.current!).includes(HEALTH_B),
      "account B's own cloud thread to load",
    );

    const visible = visibleToSignedInUser(probe.current!);
    expect(probe.current!.getMessages("account-b-request").map((message) => message.content)).toContain(
      HEALTH_B,
    );
    expect(visible).toContain(HEALTH_B);
    expect(visible).toContain(PET_B);
    expect(visible).not.toContain(HEALTH_A);
    expect(visible).not.toContain(VOICE_A);
    expect(visible).not.toContain(PET_A);
    expect(visible).not.toContain(NOTE_A);
    expect(probe.current!.getMessages(savedRequestId)).toEqual([]);
    expect(probe.current!.state.requests.map((request) => request.petName)).toEqual([PET_B]);

    await unmountConcierge();
    await mountConcierge();
    const reloaded = visibleToSignedInUser(probe.current!);
    expect(reloaded).toContain(HEALTH_B);
    expect(reloaded).not.toContain(HEALTH_A);
    expect(reloaded).not.toContain(VOICE_A);
    expect(reloaded).not.toContain(PET_A);
    expect(probe.current!.getMessages(savedRequestId)).toEqual([]);
  });

  it("does not restore the previous account's cache when a different account cold-starts the app", async () => {
    await seedAccountAThreads();
    const savedRequestId = accountARequestId;
    await signOutKeepLocalData();
    await unmountConcierge();

    await signIn(accountB);
    await mountConcierge();
    await act(async () => {
      await probe.current!.syncFromCloud();
    });

    const visible = visibleToSignedInUser(probe.current!);
    expect(harness.cloud.reads).toContain(accountB.user.id);
    expect(visible).not.toContain(HEALTH_A);
    expect(visible).not.toContain(VOICE_A);
    expect(visible).not.toContain(PET_A);
    expect(visible).not.toContain(NOTE_A);
    expect(probe.current!.getMessages(savedRequestId)).toEqual([]);
    expect(probe.current!.state.requests).toHaveLength(0);
  });
});
