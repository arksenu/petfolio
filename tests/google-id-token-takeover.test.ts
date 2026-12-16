/**
 * Security spec for Google sign-in.
 *
 * A Google ID token that tokeninfo accepts must not, by itself, become a
 * session for an existing account. That includes a token issued to some other
 * Google client and a token issued to this app's client (the kind of token
 * the mobile implicit flow places on the custom-scheme redirect).
 *
 * The stand-in for https://oauth2.googleapis.com/tokeninfo follows Google's
 * published contract: a signature-valid ID token yields HTTP 200 and the
 * claims, with email_verified as the strings "true" or "false". The app's
 * own route, session signing, and sync/concierge procedures are the real ones.
 * Google's certs URLs return the test signing key so a verifier that fetches
 * them still accepts this token.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createHash, webcrypto } from "node:crypto";
import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import express from "express";
import axios, { Axios } from "axios";
import { createTRPCProxyClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";
import { exportJWK, generateKeyPair, jwtVerify, SignJWT, type JWK, type KeyLike } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const APP_CLIENT_ID = "petfolio-google-client-placeholder.apps.googleusercontent.com";
const ATTACKER_CLIENT_ID = "attacker-google-client-placeholder.apps.googleusercontent.com";
const VICTIM_EMAIL = "victim@example.com";
const RETURNING_EMAIL = "returning@example.com";
const MANUS_OPEN_ID = "manus-victim-open-id";
const RETURNING_SUB = "google-subject-existing";
const RETURNING_OPEN_ID = `google_${RETURNING_SUB}`;
const PRIVATE_DOCUMENT = "Rabies titer 1:128 confidential";
const PRIVATE_MEDICATION = "Apoquel 16mg confidential";
const PRIVATE_MESSAGE = "The rash started Tuesday confidential";
const PET_NAME = "Mochi";

const { presses, openAuthSessionAsync } = vi.hoisted(() => {
  const g = globalThis as { expo?: { EventEmitter: new () => unknown } };
  g.expo = {
    EventEmitter: class {
      addListener() {
        return { remove() {} };
      }
      removeAllListeners() {}
    },
  };
  process.env.EXPO_OS = "android";
  process.env.JWT_SECRET = "google-signin-test-session-secret";
  process.env.VITE_APP_ID = "petfolio-test-app";
  process.env.EXPO_PUBLIC_GOOGLE_CLIENT_ID =
    "petfolio-google-client-placeholder.apps.googleusercontent.com";
  process.env.GOOGLE_CLIENT_ID = "petfolio-google-client-placeholder.apps.googleusercontent.com";
  const openAuthSessionAsync = vi.fn(async () => ({ type: "cancel" as const }));
  (globalThis as { __openAuthSessionAsync?: typeof openAuthSessionAsync }).__openAuthSessionAsync =
    openAuthSessionAsync;
  return {
    presses: [] as Array<(() => void | Promise<void>) | undefined>,
    openAuthSessionAsync,
  };
});

vi.mock("expo-crypto", () => ({
  getRandomValues: (typedArray: Uint8Array) => webcrypto.getRandomValues(typedArray),
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  CryptoEncoding: { BASE64: "base64", HEX: "hex" },
  digestStringAsync: async (_algorithm: string, data: string) =>
    createHash("sha256").update(data).digest("base64"),
}));

vi.mock("expo-constants", async () => {
  const mod = await import("../app.config");
  const constants = {
    executionEnvironment: "standalone",
    expoConfig: mod.default,
    appOwnership: null,
    linkingUri: "",
  };
  return {
    default: constants,
    ExecutionEnvironment: {
      Bare: "bare",
      Standalone: "standalone",
      StoreClient: "storeClient",
    },
  };
});

vi.mock("expo-web-browser", () => ({
  openAuthSessionAsync: (...args: unknown[]) => openAuthSessionAsync(...args),
  dismissAuthSession: () => {},
  maybeCompleteAuthSession: () => ({ type: "success" }),
}));

vi.mock("expo-haptics", () => ({
  impactAsync: async () => {},
  ImpactFeedbackStyle: { Medium: "medium", Light: "light" },
}));

vi.mock("expo-image", () => ({
  Image: () => createElement("img"),
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ replace: () => {} }),
}));

vi.mock("react-native", () => {
  const TouchableOpacity = (props: { onPress?: () => void | Promise<void>; children?: ReactNode }) => {
    presses.push(props.onPress);
    return createElement("button", null, props.children);
  };
  return {
    Platform: {
      OS: "android",
      select: (options: { android?: unknown; default?: unknown }) =>
        options.android ?? options.default,
    },
    TurboModuleRegistry: {
      get: () => null,
      getEnforcing: () => ({}),
    },
    NativeModules: {},
    NativeEventEmitter: class {},
    StyleSheet: { create: <T,>(styles: T) => styles },
    Text: (props: { children?: ReactNode }) => createElement("span", null, props.children),
    View: (props: { children?: ReactNode }) => createElement("div", null, props.children),
    TouchableOpacity,
    ActivityIndicator: () => null,
    Alert: { alert: () => {} },
  };
});

vi.mock("@/components/screen-container", () => ({
  ScreenContainer: (props: { children?: ReactNode }) => createElement("div", null, props.children),
}));

vi.mock("@/components/ui/icon-symbol", () => ({
  IconSymbol: () => createElement("i"),
}));

vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ loading: false, isAuthenticated: false, setUser: () => {} }),
}));

vi.mock("@/hooks/use-colors", () => ({
  useColors: () =>
    new Proxy(
      {},
      {
        get: () => "#000000",
      },
    ),
}));

vi.mock("@/lib/_core/auth", () => ({
  setSessionToken: async () => {},
  setUserInfo: async () => {},
  getSessionToken: async () => null,
}));

type MemUser = {
  id: number;
  openId: string;
  name: string | null;
  email: string | null;
  loginMethod: string | null;
  role: "user" | "admin";
  createdAt: Date;
  updatedAt: Date;
  lastSignedIn: Date;
};

type Health = {
  pets: Array<{ userId: number; localId: string; name: string }>;
  documents: Array<{ userId: number; title: string; notes: string }>;
  medications: Array<{ userId: number; name: string }>;
  requests: Array<{ id: number; userId: number; localId: string; messageCount: number }>;
  messages: Array<{ userId: number; requestId: number; content: string }>;
};

const memory = {
  users: [] as MemUser[],
  health: { pets: [], documents: [], medications: [], requests: [], messages: [] } as Health,
  seq: 1,
};

function seedAccounts() {
  const now = new Date("2026-01-01T00:00:00.000Z");
  memory.users = [
    {
      id: 1,
      openId: MANUS_OPEN_ID,
      name: "Victim",
      email: VICTIM_EMAIL,
      loginMethod: "manus",
      role: "user",
      createdAt: now,
      updatedAt: now,
      lastSignedIn: now,
    },
    {
      id: 2,
      openId: RETURNING_OPEN_ID,
      name: "Returning",
      email: RETURNING_EMAIL,
      loginMethod: "google",
      role: "user",
      createdAt: now,
      updatedAt: now,
      lastSignedIn: now,
    },
  ];
  memory.seq = 2;
  memory.health = {
    pets: [
      { userId: 1, localId: "pet-victim", name: PET_NAME },
      { userId: 2, localId: "pet-returning", name: PET_NAME },
    ],
    documents: [
      { userId: 1, title: "Lab", notes: PRIVATE_DOCUMENT },
      { userId: 2, title: "Lab", notes: PRIVATE_DOCUMENT },
    ],
    medications: [
      { userId: 1, name: PRIVATE_MEDICATION },
      { userId: 2, name: PRIVATE_MEDICATION },
    ],
    requests: [
      { id: 11, userId: 1, localId: "req-victim", messageCount: 1 },
      { id: 12, userId: 2, localId: "req-returning", messageCount: 1 },
    ],
    messages: [
      { userId: 1, requestId: 11, content: PRIVATE_MESSAGE },
      { userId: 2, requestId: 12, content: PRIVATE_MESSAGE },
    ],
  };
}

function snapshotVictim(openId: string) {
  const user = memory.users.find((row) => row.openId === openId);
  const userId = user?.id;
  return {
    user: user ? { ...user, lastSignedIn: user.lastSignedIn.toISOString() } : null,
    pets: memory.health.pets.filter((row) => row.userId === userId).map((row) => row.name),
    documents: memory.health.documents.filter((row) => row.userId === userId).map((row) => row.notes),
    medications: memory.health.medications.filter((row) => row.userId === userId).map((row) => row.name),
    messages: memory.health.messages.filter((row) => row.userId === userId).map((row) => row.content),
  };
}

vi.mock("../server/db", () => ({
  getUserByOpenId: async (openId: string) => memory.users.find((row) => row.openId === openId),
  getUserByEmail: async (email: string) => memory.users.find((row) => row.email === email),
  upsertUser: async (user: {
    openId?: string;
    name?: string | null;
    email?: string | null;
    loginMethod?: string | null;
    lastSignedIn?: Date;
    role?: "user" | "admin";
  }) => {
    if (!user.openId) {
      throw new Error("User openId is required for upsert");
    }
    const existing = memory.users.find((row) => row.openId === user.openId);
    if (!existing) {
      memory.seq += 1;
      memory.users.push({
        id: memory.seq,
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
    if (user.lastSignedIn !== undefined) existing.lastSignedIn = user.lastSignedIn;
    if (user.role !== undefined) existing.role = user.role;
    existing.updatedAt = new Date();
  },
  getUserSyncData: async (userId: number) => ({
    pets: memory.health.pets.filter((row) => row.userId === userId),
    documents: memory.health.documents.filter((row) => row.userId === userId),
    vaccinations: [],
    reminders: [],
    weightHistory: [],
    providers: [],
    medications: memory.health.medications.filter((row) => row.userId === userId),
  }),
  getPetDocuments: async (userId: number) =>
    memory.health.documents.filter((row) => row.userId === userId),
  getUserMedications: async (userId: number) =>
    memory.health.medications.filter((row) => row.userId === userId),
  getUserRequests: async (userId: number) =>
    memory.health.requests.filter((row) => row.userId === userId),
  getRequestMessages: async (userId: number, requestLocalId: string) => {
    const request = memory.health.requests.find(
      (row) => row.userId === userId && row.localId === requestLocalId,
    );
    if (!request) return [];
    return memory.health.messages.filter((row) => row.requestId === request.id);
  },
  upsertPet: async (userId: number, data: { localId: string; name: string }) => {
    memory.health.pets.push({ userId, localId: data.localId, name: data.name });
    return memory.health.pets.length;
  },
  addMessage: async (
    userId: number,
    requestLocalId: string,
    data: { content: string },
  ) => {
    const request = memory.health.requests.find(
      (row) => row.userId === userId && row.localId === requestLocalId,
    );
    if (!request) {
      throw new Error("Request not found");
    }
    memory.health.messages.push({ userId, requestId: request.id, content: data.content });
    request.messageCount += 1;
    return memory.health.messages.length;
  },
}));

import { registerOAuthRoutes } from "../server/_core/oauth";
import { appRouter, type AppRouter } from "../server/routers";
import { createContext } from "../server/_core/context";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { sdk } from "../server/_core/sdk";
import appConfig from "../app.config";
import { setScheme } from "@expo/config-plugins/build/android/Scheme.js";
import { setAndroidIntentFilters } from "@expo/config-plugins/build/android/IntentFilters.js";

let server: Server;
let baseUrl = "";
let publicJwk: JWK;
let publicKey: KeyLike;
let privateKey: KeyLike;
let standInError: unknown = null;
const originalFetch = globalThis.fetch;
const originalAxiosGet = axios.get.bind(axios);

function tokeninfoBody(payload: Record<string, unknown>) {
  const emailVerified = payload.email_verified;
  const verified =
    emailVerified === true || emailVerified === "true"
      ? "true"
      : emailVerified === false || emailVerified === "false"
        ? "false"
        : emailVerified;
  return {
    iss: payload.iss,
    sub: payload.sub,
    azp: payload.azp ?? payload.aud,
    aud: payload.aud,
    iat: payload.iat,
    exp: payload.exp,
    email: payload.email,
    email_verified: verified,
    name: payload.name,
  };
}

async function googleStandIn(url: string): Promise<{ data: unknown; status: number } | null> {
  const parsed = new URL(url, "https://oauth2.googleapis.com");
  const href = `${parsed.origin}${parsed.pathname}`;
  if (href === "https://www.googleapis.com/oauth2/v3/certs" || href === "https://www.googleapis.com/oauth2/v1/certs") {
    return { status: 200, data: { keys: [publicJwk] } };
  }
  if (href !== "https://oauth2.googleapis.com/tokeninfo") {
    return null;
  }
  const idToken = parsed.searchParams.get("id_token");
  if (!idToken) {
    const error = new Error("invalid_token") as Error & { response?: { status: number; data: unknown } };
    error.response = { status: 400, data: { error: "invalid_token" } };
    standInError = error;
    throw error;
  }
  try {
    const verified = await jwtVerify(idToken, publicKey, {
      issuer: "https://accounts.google.com",
      algorithms: ["RS256"],
    });
    return { status: 200, data: tokeninfoBody(verified.payload as Record<string, unknown>) };
  } catch (error) {
    standInError = error;
    const rejected = new Error("invalid_token") as Error & { response?: { status: number; data: unknown } };
    rejected.response = { status: 400, data: { error: "invalid_token" } };
    throw rejected;
  }
}

async function mintIdToken(claims: {
  aud: string;
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string;
  nonce?: string;
}) {
  return new SignJWT({
    email: claims.email,
    email_verified: claims.emailVerified,
    name: claims.name,
    azp: claims.aud,
    nonce: claims.nonce,
  })
    .setProtectedHeader({ alg: "RS256", kid: "test-google-key", typ: "JWT" })
    .setIssuer("https://accounts.google.com")
    .setAudience(claims.aud)
    .setSubject(claims.sub)
    .setIssuedAt()
    .setExpirationTime("1h")
    .sign(privateKey);
}

function clientFor(session: string) {
  return createTRPCProxyClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${baseUrl}/api/trpc`,
        transformer: superjson,
        headers: () => ({ Authorization: `Bearer ${session}` }),
      }),
    ],
  });
}

function isAuthRejection(error: unknown) {
  const code =
    (error as { data?: { code?: string }; shape?: { data?: { code?: string } } })?.data?.code ??
    (error as { shape?: { data?: { code?: string } } })?.shape?.data?.code;
  return code === "UNAUTHORIZED" || code === "FORBIDDEN";
}

async function readAndWrite(session: string | undefined, requestLocalId: string) {
  if (!session) {
    return { readable: null as unknown };
  }
  const caller = clientFor(session);
  let readable: unknown = null;
  try {
    const [syncData, documents, messages] = await Promise.all([
      caller.sync.getData.query(),
      caller.documents.list.query(),
      caller.concierge.getMessages.query({ requestLocalId }),
    ]);
    readable = { syncData, documents, messages };
  } catch (error) {
    if (!isAuthRejection(error)) {
      throw error;
    }
    return { readable: null };
  }

  try {
    await caller.pets.upsert.mutate({
      localId: "attacker-pet",
      name: "Attacker Pet",
      species: "cat",
    });
  } catch (error) {
    if (!isAuthRejection(error)) throw error;
  }
  try {
    await caller.concierge.addMessage.mutate({
      requestLocalId,
      localId: "attacker-message",
      content: "attacker wrote this",
    });
  } catch (error) {
    if (!isAuthRejection(error)) throw error;
  }
  return { readable };
}

describe("Google ID token sign-in", () => {
  beforeAll(async () => {
    const keys = await generateKeyPair("RS256", { extractable: true });
    privateKey = keys.privateKey;
    publicKey = keys.publicKey;
    publicJwk = await exportJWK(keys.publicKey);
    publicJwk.kid = "test-google-key";
    publicJwk.alg = "RS256";
    publicJwk.use = "sig";
    axios.get = (async (url: string) => {
      const handled = await googleStandIn(String(url));
      if (handled) return handled;
      return originalAxiosGet(url);
    }) as typeof axios.get;
    Axios.prototype.get = function (url: string, config?: object) {
      return axios.get(url, config);
    };

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const handled = await googleStandIn(url).catch((error) => {
        throw error;
      });
      if (handled) {
        return new Response(JSON.stringify(handled.data), {
          status: handled.status,
          headers: { "content-type": "application/json" },
        });
      }
      return originalFetch(input, init);
    };

    const app = express();
    app.use(express.json({ limit: "1mb" }));
    registerOAuthRoutes(app);
    app.use(
      "/api/trpc",
      createExpressMiddleware({
        router: appRouter,
        createContext,
      }),
    );
    server = createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    axios.get = originalAxiosGet;
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  beforeEach(() => {
    seedAccounts();
    presses.length = 0;
    standInError = null;
    openAuthSessionAsync.mockClear();
  });

  async function postToken(idToken: string) {
    const response = await fetch(`${baseUrl}/api/auth/google`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ idToken }),
    });
    const body = (await response.json()) as { sessionToken?: string; error?: string; user?: { openId?: string } };
    return { response, body };
  }

  async function expectNoTakeover(idToken: string, victimOpenId: string, requestLocalId: string) {
    const before = snapshotVictim(victimOpenId);
    const { response, body } = await postToken(idToken);
    if (!response.ok && standInError) {
      throw standInError;
    }
    const session = typeof body.sessionToken === "string" ? body.sessionToken : undefined;
    const verified = session ? await sdk.verifySession(session) : null;
    const { readable } = await readAndWrite(session, requestLocalId);
    const after = snapshotVictim(victimOpenId);
    const serialized = JSON.stringify(readable ?? {});

    expect({
      tookOverVictim: verified?.openId === victimOpenId,
      leakedDocument: serialized.includes(PRIVATE_DOCUMENT),
      leakedMedication: serialized.includes(PRIVATE_MEDICATION),
      leakedMessage: serialized.includes(PRIVATE_MESSAGE),
      changedAccount: JSON.stringify(after) !== JSON.stringify(before),
    }).toEqual({
      tookOverVictim: false,
      leakedDocument: false,
      leakedMedication: false,
      leakedMessage: false,
      changedAccount: false,
    });
  }

  it("does not turn another Google client's ID token into the victim's session", async () => {
    const idToken = await mintIdToken({
      aud: ATTACKER_CLIENT_ID,
      sub: "google-subject-from-attacker-client",
      email: VICTIM_EMAIL,
      emailVerified: true,
      name: "Victim",
    });
    await expectNoTakeover(idToken, MANUS_OPEN_ID, "req-victim");
  });

  it("does not turn an unverified email claim into the victim's session", async () => {
    const idToken = await mintIdToken({
      aud: APP_CLIENT_ID,
      sub: "google-subject-unverified",
      email: VICTIM_EMAIL,
      emailVerified: false,
      name: "Victim",
    });
    await expectNoTakeover(idToken, MANUS_OPEN_ID, "req-victim");
  });

  it("does not accept a captured ID token for this app's client as the returning user's session", async () => {
    const idToken = await mintIdToken({
      aud: APP_CLIENT_ID,
      sub: RETURNING_SUB,
      email: RETURNING_EMAIL,
      emailVerified: true,
      name: "Returning",
      nonce: "client-generated-nonce",
    });
    await expectNoTakeover(idToken, RETURNING_OPEN_ID, "req-returning");
  });

  it("does not request an ID token on the browsable custom-scheme redirect", async () => {
    const { default: LoginScreen } = await import("../app/login");
    presses.length = 0;
    renderToStaticMarkup(createElement(LoginScreen));
    expect(presses.length).toBeGreaterThan(0);
    await presses[0]?.();

    expect(openAuthSessionAsync).toHaveBeenCalled();
    const startUrl = String(openAuthSessionAsync.mock.calls[0]?.[0]);
    const authUrl = new URL(startUrl);
    const redirectUri = authUrl.searchParams.get("redirect_uri") ?? "";
    const responseType = authUrl.searchParams.get("response_type") ?? "";
    const redirect = new URL(redirectUri);
    const scheme = redirect.protocol.replace(/:$/, "");

    const manifest = {
      manifest: {
        application: [
          {
            $: { "android:name": ".MainApplication" },
            activity: [
              {
                $: {
                  "android:name": ".MainActivity",
                  "android:launchMode": "singleTask",
                },
                "intent-filter": [
                  {
                    action: [{ $: { "android:name": "android.intent.action.MAIN" } }],
                    category: [{ $: { "android:name": "android.intent.category.LAUNCHER" } }],
                  },
                ],
              },
            ],
          },
        ],
      },
    };
    const withScheme = setScheme(appConfig, manifest);
    const shipped = setAndroidIntentFilters(appConfig, withScheme);
    const filters = shipped.manifest.application?.[0]?.activity?.[0]?.["intent-filter"] ?? [];
    const browsableCustomScheme = filters.some((filter) => {
      const categories = (filter.category ?? []).map((category) => category.$?.["android:name"]);
      const actions = (filter.action ?? []).map((action) => action.$?.["android:name"]);
      const schemes = (filter.data ?? []).map((data) => data.$?.["android:scheme"]);
      return (
        actions.includes("android.intent.action.VIEW") &&
        categories.includes("android.intent.category.BROWSABLE") &&
        schemes.includes(scheme)
      );
    });

    const implicit =
      responseType.split(" ").includes("id_token") || responseType.split(" ").includes("token");
    const customScheme = scheme !== "https" && scheme !== "http";
    expect(implicit && customScheme && browsableCustomScheme).toBe(false);
  });
});
