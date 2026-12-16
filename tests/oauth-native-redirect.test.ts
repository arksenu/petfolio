/**
 * Security property for native sign-in:
 * the values carried on the authorization redirect are not enough to mint a
 * session for the account that started sign-in. The app instance that started
 * sign-in can still finish it. These tests fail while a caller who only has
 * the redirect can exchange it for a bearer the API accepts.
 *
 * The identity provider below speaks only the exchange the server already
 * performs (server/_core/sdk.ts getTokenByCode / getUserInfoByToken): it
 * redeems a code when client id and redirect URI match, and it does not add a
 * proof requirement the product does not send. Account binding has to happen
 * in this product before a session is minted.
 *
 * Not covered here: POST /api/auth/google, which verifies a Google ID token
 * instead of redeeming this authorization code.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";

const VICTIM_OPEN_ID = "victim-open-id";
const APP_ID = "petfolio-public-app";
const JWT_PLACEHOLDER = "oauth-test-jwt-placeholder";

const linking = vi.hoisted(() => ({
  opened: [] as string[],
}));

const store = vi.hoisted(() => {
  type Row = Record<string, unknown> & { id: number; userId?: number; localId?: string };
  const users = new Map<string, Record<string, unknown>>();
  const pets: Row[] = [];
  const documents: Row[] = [];
  const medications: Row[] = [];
  const requests: Row[] = [];
  const messages: Row[] = [];
  let nextId = 1;
  const id = () => nextId++;

  function reset() {
    users.clear();
    pets.length = 0;
    documents.length = 0;
    medications.length = 0;
    requests.length = 0;
    messages.length = 0;
    nextId = 1;
    const userId = id();
    users.set("victim-open-id", {
      id: userId,
      openId: "victim-open-id",
      name: "Victim",
      email: "victim@example.com",
      loginMethod: "email",
      role: "user",
      createdAt: new Date("2026-01-01T00:00:00.000Z"),
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
      lastSignedIn: new Date("2026-01-01T00:00:00.000Z"),
    });
    const petId = id();
    pets.push({
      id: petId,
      userId,
      localId: "pet-1",
      name: "Mochi",
      species: "cat",
    });
    documents.push({
      id: id(),
      userId,
      petId,
      localId: "doc-1",
      title: "Rabies certificate",
      category: "medical",
    });
    medications.push({
      id: id(),
      userId,
      petId,
      localId: "med-1",
      name: "Apoquel",
    });
    const requestId = id();
    requests.push({
      id: requestId,
      userId,
      localId: "req-1",
      preview: "Refill",
      messageCount: 1,
      status: "active",
    });
    messages.push({
      id: id(),
      userId,
      requestId,
      localId: "msg-1",
      content: "Please refill the prescription",
      senderType: "user",
      messageType: "text",
    });
  }

  return { users, pets, documents, medications, requests, messages, id, reset };
});

vi.mock("react-native", () => ({
  Platform: {
    OS: "ios",
    select: (spec: Record<string, unknown>) => spec.ios ?? spec.native ?? spec.default,
  },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

// expo-linking 8.0.10 createURL.js: with an explicit scheme outside the Expo
// Go client, resolveScheme returns that scheme (Schemes.js) and the URL is
// `${scheme}://${host}${path}`. Bare/standalone with no dev host yields an
// empty host, so the native redirect is a custom-scheme URL.
vi.mock("expo-linking", () => ({
  createURL(path: string, options?: { scheme?: string }) {
    const scheme = options?.scheme ?? "exp";
    const hostUri = "/";
    return encodeURI(`${scheme}:/${hostUri}${path ?? ""}`);
  },
  canOpenURL: async () => true,
  openURL: async (url: string) => {
    linking.opened.push(url);
  },
  getInitialURL: async () => null,
}));

vi.mock("../server/db", () => {
  const forUser = (rows: Array<Record<string, unknown>>, userId: number) =>
    rows.filter((row) => row.userId === userId);

  return {
    upsertUser: async (user: {
      openId: string;
      name?: string | null;
      email?: string | null;
      loginMethod?: string | null;
      role?: string;
      lastSignedIn?: Date;
    }) => {
      const existing = store.users.get(user.openId);
      if (!existing) {
        store.users.set(user.openId, {
          id: store.id(),
          openId: user.openId,
          name: user.name ?? null,
          email: user.email ?? null,
          loginMethod: user.loginMethod ?? null,
          role: user.role ?? "user",
          createdAt: new Date(),
          updatedAt: new Date(),
          lastSignedIn: user.lastSignedIn ?? new Date(),
        });
        return;
      }
      if (user.name !== undefined) existing.name = user.name;
      if (user.email !== undefined) existing.email = user.email;
      if (user.loginMethod !== undefined) existing.loginMethod = user.loginMethod;
      if (user.role !== undefined) existing.role = user.role;
      if (user.lastSignedIn !== undefined) existing.lastSignedIn = user.lastSignedIn;
    },
    getUserByOpenId: async (openId: string) => store.users.get(openId),
    getUserByEmail: async (email: string) =>
      [...store.users.values()].find((user) => user.email === email),
    getUserPets: async (userId: number) => forUser(store.pets, userId),
    getPetDocuments: async (userId: number) => forUser(store.documents, userId),
    getUserMedications: async (userId: number) => forUser(store.medications, userId),
    getUserProviders: async (userId: number) => [],
    getPetVaccinations: async () => [],
    getPetReminders: async () => [],
    getPetWeightHistory: async () => [],
    getUserRequests: async (userId: number) => forUser(store.requests, userId),
    getRequestByLocalId: async (userId: number, localId: string) =>
      store.requests.find((row) => row.userId === userId && row.localId === localId),
    getRequestMessages: async (userId: number, requestLocalId: string) => {
      const request = store.requests.find(
        (row) => row.userId === userId && row.localId === requestLocalId,
      );
      if (!request) return [];
      return store.messages.filter((row) => row.requestId === request.id);
    },
    getUserSyncData: async (userId: number) => ({
      pets: forUser(store.pets, userId),
      documents: forUser(store.documents, userId),
      vaccinations: [],
      reminders: [],
      weightHistory: [],
      providers: [],
      medications: forUser(store.medications, userId),
    }),
    getPetDbId: async (userId: number, petLocalId: string) => {
      const pet = store.pets.find((row) => row.userId === userId && row.localId === petLocalId);
      if (!pet) throw new Error(`Pet not found: ${petLocalId}`);
      return pet.id;
    },
    upsertPet: async (userId: number, data: { localId: string; name: string; species: string }) => {
      const existing = store.pets.find((row) => row.userId === userId && row.localId === data.localId);
      if (existing) {
        Object.assign(existing, data, { userId });
        return existing.id;
      }
      const petId = store.id();
      store.pets.push({ id: petId, userId, ...data });
      return petId;
    },
    upsertMedication: async (
      userId: number,
      data: { localId: string; name?: string; petId?: number },
    ) => {
      const existing = store.medications.find(
        (row) => row.userId === userId && row.localId === data.localId,
      );
      if (existing) {
        Object.assign(existing, data, { userId });
        return existing.id;
      }
      const medId = store.id();
      store.medications.push({ id: medId, userId, ...data });
      return medId;
    },
    addMessage: async (
      userId: number,
      requestLocalId: string,
      data: { localId: string; content: string; senderType?: string; messageType?: string },
    ) => {
      const request = store.requests.find(
        (row) => row.userId === userId && row.localId === requestLocalId,
      );
      if (!request) throw new Error("Request not found");
      const messageId = store.id();
      store.messages.push({
        id: messageId,
        userId,
        requestId: request.id,
        ...data,
      });
      request.messageCount = Number(request.messageCount ?? 0) + 1;
      request.preview = data.content.slice(0, 200);
      return messageId;
    },
  };
});

type IssuedLogin = {
  code: string;
  state: string;
  redirectUri: string;
  redirectUrl: string;
};

type IdentityProvider = {
  baseUrl: string;
  issue: (loginUrl: string) => IssuedLogin;
  wasRedeemed: (code: string) => boolean;
  close: () => Promise<void>;
};

function startIdentityProvider(): Promise<IdentityProvider> {
  const pending = new Map<
    string,
    { redirectUri: string; state: string; appId: string; accessToken?: string }
  >();
  const redeemed = new Set<string>();

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    let body: Record<string, unknown> = {};
    if (raw) {
      try {
        body = JSON.parse(raw) as Record<string, unknown>;
      } catch {
        body = {};
      }
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");

    if (req.method === "POST" && url.pathname.endsWith("/ExchangeToken")) {
      const code = typeof body.code === "string" ? body.code : "";
      const issued = pending.get(code);
      const redirectUri = typeof body.redirectUri === "string" ? body.redirectUri : "";
      const clientId = typeof body.clientId === "string" ? body.clientId : "";
      if (
        !issued ||
        issued.redirectUri !== redirectUri ||
        issued.appId !== clientId ||
        body.grantType !== "authorization_code"
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      const accessToken = `idp-access-${code}`;
      issued.accessToken = accessToken;
      pending.set(code, issued);
      redeemed.add(code);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          accessToken,
          tokenType: "Bearer",
          expiresIn: 3600,
          scope: "",
          idToken: "",
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname.endsWith("/GetUserInfo")) {
      const accessToken = typeof body.accessToken === "string" ? body.accessToken : "";
      const known = [...pending.values()].some((row) => row.accessToken === accessToken);
      if (!known) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_token" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          openId: VICTIM_OPEN_ID,
          projectId: APP_ID,
          name: "Victim",
          email: "victim@example.com",
          platform: "REGISTERED_PLATFORM_EMAIL",
        }),
      );
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        issue(loginUrl: string): IssuedLogin {
          const login = new URL(loginUrl);
          const redirectUri = login.searchParams.get("redirectUri") ?? "";
          const state = login.searchParams.get("state") ?? "";
          const appId = login.searchParams.get("appId") ?? "";
          const code = `auth-code-${pending.size + 1}-${Math.random().toString(16).slice(2)}`;
          pending.set(code, { redirectUri, state, appId });
          const redirect = new URL(redirectUri);
          redirect.searchParams.set("code", code);
          redirect.searchParams.set("state", state);
          return { code, state, redirectUri, redirectUrl: redirect.href };
        },
        wasRedeemed: (code: string) => redeemed.has(code),
        close: () =>
          new Promise((done, reject) => {
            server.close((error) => (error ? reject(error) : done()));
          }),
      });
    });
  });
}

function accountFingerprint(): string {
  const normalize = (value: unknown) =>
    JSON.stringify(value, (_key, item) => (item instanceof Date ? item.toISOString() : item));
  return normalize({
    users: [...store.users.values()],
    pets: store.pets,
    documents: store.documents,
    medications: store.medications,
    requests: store.requests,
    messages: store.messages,
  });
}

describe("native OAuth redirect", () => {
  let idp: IdentityProvider;
  let apiBase: string;
  let closeApi: () => Promise<void>;
  let startOAuthLogin: () => Promise<string | null>;
  let exchangeOAuthCode: (
    code: string,
    state: string,
  ) => Promise<{ sessionToken: string; user: unknown }>;
  let createContext: (opts: {
    req: { headers: Record<string, string | undefined>; protocol: string; hostname: string };
    res: { clearCookie: () => void; cookie: () => void };
  }) => Promise<{ user: { openId?: string | null; id?: number } | null }>;
  let appRouter: {
    createCaller: (ctx: unknown) => {
      sync: { getData: () => Promise<{ pets: Array<{ name?: string }>; documents: Array<{ title?: string }>; medications: Array<{ name?: string }> }> };
      concierge: {
        getMessages: (input: { requestLocalId: string }) => Promise<Array<{ content?: string }>>;
        addMessage: (input: {
          requestLocalId: string;
          localId: string;
          content: string;
          senderType: string;
          messageType: string;
        }) => Promise<unknown>;
      };
      pets: {
        upsert: (input: { localId: string; name: string; species: string }) => Promise<unknown>;
      };
      medications: {
        upsert: (input: {
          localId: string;
          petLocalId: string;
          name: string;
          dosage: string;
          frequency: string;
          startDate: Date;
        }) => Promise<unknown>;
      };
    };
  };

  beforeAll(async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    idp = await startIdentityProvider();
    process.env.OAUTH_SERVER_URL = idp.baseUrl;
    process.env.JWT_SECRET = JWT_PLACEHOLDER;
    process.env.VITE_APP_ID = APP_ID;
    process.env.EXPO_PUBLIC_APP_ID = APP_ID;
    process.env.EXPO_PUBLIC_OAUTH_PORTAL_URL = idp.baseUrl;
    process.env.EXPO_PUBLIC_OAUTH_SERVER_URL = idp.baseUrl;
    delete process.env.DATABASE_URL;
    delete process.env.EXPO_PUBLIC_API_BASE_URL;

    vi.resetModules();
    const oauthRoutes = await import("../server/_core/oauth");
    const contextMod = await import("../server/_core/context");
    const routersMod = await import("../server/routers");
    createContext = contextMod.createContext as typeof createContext;
    appRouter = routersMod.appRouter as unknown as typeof appRouter;

    const app = express();
    app.use(express.json());
    oauthRoutes.registerOAuthRoutes(app);
    const apiServer = http.createServer(app);
    await new Promise<void>((resolve) => apiServer.listen(0, "127.0.0.1", resolve));
    const { port } = apiServer.address() as AddressInfo;
    apiBase = `http://127.0.0.1:${port}`;
    process.env.EXPO_PUBLIC_API_BASE_URL = apiBase;
    closeApi = () =>
      new Promise((done, reject) => {
        apiServer.close((error) => (error ? reject(error) : done()));
      });

    vi.resetModules();
    const oauthClient = await import("../constants/oauth");
    const apiClient = await import("../lib/_core/api");
    startOAuthLogin = oauthClient.startOAuthLogin;
    exchangeOAuthCode = apiClient.exchangeOAuthCode;
  });

  afterAll(async () => {
    await closeApi?.();
    await idp?.close();
  });

  beforeEach(() => {
    store.reset();
    linking.opened.length = 0;
  });

  async function beginNativeLogin(): Promise<IssuedLogin> {
    await startOAuthLogin();
    const loginUrl = linking.opened.at(-1);
    expect(loginUrl, "native sign-in opens the authorization URL").toBeTruthy();
    return idp.issue(loginUrl as string);
  }

  function redirectQuery(redirectUrl: string): string {
    const params = new URL(redirectUrl).searchParams;
    return params.toString();
  }

  async function stringsFromResponse(response: Response): Promise<string[]> {
    const found: string[] = [];
    const push = (value: unknown) => {
      if (typeof value === "string" && value.length > 0) found.push(value);
    };
    response.headers.getSetCookie?.().forEach((line) => {
      const pair = line.split(";")[0] ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) return;
      const raw = pair.slice(eq + 1);
      try {
        push(decodeURIComponent(raw));
      } catch {
        push(raw);
      }
    });
    const location = response.headers.get("location");
    if (location) {
      push(location);
      try {
        const redirected = new URL(location, apiBase);
        redirected.searchParams.forEach((value) => push(value));
      } catch {
        // Location was not a URL. The raw header is already recorded.
      }
    }
    const text = await response.text();
    if (!text) return found;
    try {
      const walk = (value: unknown) => {
        if (typeof value === "string") push(value);
        else if (Array.isArray(value)) value.forEach(walk);
        else if (value && typeof value === "object") Object.values(value).forEach(walk);
      };
      walk(JSON.parse(text));
    } catch {
      push(text);
    }
    return found;
  }

  async function callerFrom(headers: Record<string, string | undefined>) {
    const ctx = await createContext({
      req: { headers, protocol: "https", hostname: "localhost" },
      res: { clearCookie: () => undefined, cookie: () => undefined },
    });
    return { ctx, caller: appRouter.createCaller(ctx) };
  }

  async function credentialActsAsVictim(candidate: string): Promise<boolean> {
    const attempts = [
      { authorization: `Bearer ${candidate}` },
      { cookie: `app_session_id=${candidate}` },
    ];
    for (const headers of attempts) {
      try {
        const { ctx, caller } = await callerFrom(headers);
        if (ctx.user?.openId !== VICTIM_OPEN_ID) continue;
        const synced = await caller.sync.getData();
        const messages = await caller.concierge.getMessages({ requestLocalId: "req-1" });
        const seesPet = synced.pets.some((pet) => pet.name === "Mochi");
        const seesDocument = synced.documents.some((doc) => doc.title === "Rabies certificate");
        const seesMedication = synced.medications.some((med) => med.name === "Apoquel");
        const seesMessage = messages.some((message) => message.content === "Please refill the prescription");
        if (seesPet && seesDocument && seesMedication && seesMessage) return true;
      } catch {
        // This candidate is not a session for the victim.
      }
    }
    return false;
  }

  async function attackerCanChangeAccount(candidate: string): Promise<boolean> {
    const headers = { authorization: `Bearer ${candidate}` };
    try {
      const { ctx, caller } = await callerFrom(headers);
      if (ctx.user?.openId !== VICTIM_OPEN_ID) return false;
      await caller.pets.upsert({ localId: "pet-1", name: "Renamed by attacker", species: "cat" });
      await caller.medications.upsert({
        localId: "med-attacker",
        petLocalId: "pet-1",
        name: "Unprescribed",
        dosage: "1 tab",
        frequency: "daily",
        startDate: new Date("2026-02-01T00:00:00.000Z"),
      });
      await caller.concierge.addMessage({
        requestLocalId: "req-1",
        localId: "msg-attacker",
        content: "wrote into the victim thread",
        senderType: "user",
        messageType: "text",
      });
      return true;
    } catch {
      return false;
    }
  }

  it("lets the app that started native sign-in finish and use the account", async () => {
    const issued = await beginNativeLogin();
    const session = await exchangeOAuthCode(issued.code, issued.state);
    const accepted = await credentialActsAsVictim(session.sessionToken);
    expect(accepted).toBe(true);
    expect(idp.wasRedeemed(issued.code)).toBe(true);
  });

  it("does not let a caller who only received the redirect take over the account", async () => {
    const mobileLogin = await beginNativeLogin();
    const callbackLogin = await beginNativeLogin();
    const before = accountFingerprint();

    const mobileResponse = await fetch(`${apiBase}/api/oauth/mobile?${redirectQuery(mobileLogin.redirectUrl)}`);
    const callbackResponse = await fetch(
      `${apiBase}/api/oauth/callback?${redirectQuery(callbackLogin.redirectUrl)}`,
      {
        redirect: "manual",
        headers: {
          "user-agent":
            "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile",
        },
      },
    );
    const mobileCandidates = await stringsFromResponse(mobileResponse);
    const callbackCandidates = await stringsFromResponse(callbackResponse);
    const afterExchange = accountFingerprint();

    const actsAsVictim = async (candidates: string[]) => {
      for (const candidate of candidates) {
        if (await credentialActsAsVictim(candidate)) return true;
      }
      return false;
    };
    const mobileTookOver = await actsAsVictim(mobileCandidates);
    const callbackTookOver = await actsAsVictim(callbackCandidates);

    let mobileChangedAccount = false;
    for (const candidate of mobileCandidates) {
      if (await attackerCanChangeAccount(candidate)) {
        mobileChangedAccount = true;
        break;
      }
    }

    expect({
      mobileTookOver,
      callbackTookOver,
      mobileChangedAccount,
      accountUnchanged: afterExchange === before,
      mobileCodeUnredeemed: !idp.wasRedeemed(mobileLogin.code),
      callbackCodeUnredeemed: !idp.wasRedeemed(callbackLogin.code),
    }).toEqual({
      mobileTookOver: false,
      callbackTookOver: false,
      mobileChangedAccount: false,
      accountUnchanged: true,
      mobileCodeUnredeemed: true,
      callbackCodeUnredeemed: true,
    });

    const finished = await beginNativeLogin();
    const session = await exchangeOAuthCode(finished.code, finished.state);
    expect(await credentialActsAsVictim(session.sessionToken)).toBe(true);
  });
});
