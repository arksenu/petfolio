import { useEffect, useRef } from "react";
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => {
  const platform = {
    OS: "ios",
    select<T>(specifics: { ios?: T; android?: T; native?: T; default?: T }) {
      return specifics.ios ?? specifics.native ?? specifics.default;
    },
  };
  return { platform };
});

vi.mock("react-native", () => ({
  Platform: native.platform,
  Linking: {
    async getInitialURL() {
      return (
        globalThis as unknown as { __petfolioTestBoundary: { launchUrl: string | null } }
      ).__petfolioTestBoundary.launchUrl;
    },
    async openURL(url: string) {
      (
        globalThis as unknown as { __petfolioTestBoundary: { openedUrls: string[] } }
      ).__petfolioTestBoundary.openedUrls.push(url);
    },
    async canOpenURL() {
      return true;
    },
    addEventListener() {
      return { remove() {} };
    },
    removeEventListener() {},
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
  View: ({ children }: { children?: React.ReactNode }) => children ?? null,
  Text: ({ children }: { children?: React.ReactNode }) => children ?? null,
  ActivityIndicator: () => null,
  AppState: { addEventListener: () => ({ remove() {} }) },
  NativeModules: {},
  TurboModuleRegistry: { get: () => null },
  Appearance: {
    getColorScheme: () => "light",
    addChangeListener: () => ({ remove() {} }),
  },
  useColorScheme: () => "light",
  Dimensions: { get: () => ({ width: 390, height: 844, scale: 2, fontScale: 2 }) },
  PixelRatio: { get: () => 2, roundToNearestPixel: (n: number) => n },
}));

vi.mock("expo-notifications", () => ({
  setNotificationHandler() {},
  scheduleNotificationAsync: async () => "notification-placeholder",
  cancelScheduledNotificationAsync: async () => {},
  cancelAllScheduledNotificationsAsync: async () => {},
  getAllScheduledNotificationsAsync: async () => [],
  getPermissionsAsync: async () => ({ status: "denied" }),
  requestPermissionsAsync: async () => ({ status: "denied" }),
}));

const routeParamsBox = vi.hoisted(() => ({
  current: {} as Record<string, string | string[] | undefined>,
}));

const stableRouter = vi.hoisted(() => ({
  replace() {},
  push() {},
  back() {},
  canGoBack: () => false,
}));

vi.mock("expo-router", () => ({
  useLocalSearchParams: () => {
    // expo-router/build/hooks.js useLocalSearchParams: decode each route param.
    const params = routeParamsBox.current;
    return Object.fromEntries(
      Object.entries(params).map(([key, value]) => {
        if (value === undefined) return [key, undefined];
        if (Array.isArray(value)) {
          return [
            key,
            value.map((entry) => {
              try {
                return decodeURIComponent(entry);
              } catch {
                return entry;
              }
            }),
          ];
        }
        try {
          return [key, decodeURIComponent(value)];
        } catch {
          return [key, value];
        }
      }),
    );
  },
  useRouter: () => stableRouter,
}));

vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: ({ children }: { children?: React.ReactNode }) => children ?? null,
  SafeAreaProvider: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

import OAuthCallback from "../app/oauth/callback";
import * as Auth from "../lib/_core/auth";
import { AuthProvider, useAuthContext } from "../lib/auth-context";
import { PetProvider, usePetStore } from "../lib/pet-store";
import { createTRPCClient, trpc } from "../lib/trpc";
import { startOAuthLogin } from "../constants/oauth";

const ATTACKER_SESSION = "attacker-session-placeholder";
const SERVER_SESSION = "server-issued-session-placeholder";
const FORGED_EMAIL = "victim@example.com";
const FORGED_NAME = "Victim Display Name";
const FORGED_OPEN_ID = "forged-profile-open-id";

type CapturedRequest = {
  url: string;
  authorization: string | null;
};

type Boundary = {
  secureStore: Map<string, string>;
  launchUrl: string | null;
  openedUrls: string[];
};

function boundary(): Boundary {
  return (globalThis as unknown as { __petfolioTestBoundary: Boundary }).__petfolioTestBoundary;
}

const requests: CapturedRequest[] = [];

function forgedUserParam(): string {
  const payload = {
    id: 7,
    openId: FORGED_OPEN_ID,
    name: FORGED_NAME,
    email: FORGED_EMAIL,
    loginMethod: "email",
    lastSignedIn: "2026-01-01T00:00:00.000Z",
  };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
}

function callbackUrl(query: Record<string, string>): string {
  const params = new URLSearchParams(query);
  return `manus20260126013713://oauth/callback?${params.toString()}`;
}

/**
 * expo-router/build/fork/getStateFromPath-forks.js parseQueryParams:
 * read the deep-link query with URLSearchParams and unwrap a single value.
 * useLocalSearchParams then decodes again, so this returns the pre-decode values.
 */
function routeParamsFromUrl(url: string): Record<string, string> {
  const searchParams = new URL(url).searchParams;
  const params: Record<string, string> = {};
  for (const name of searchParams.keys()) {
    const values = searchParams.getAll(name);
    if (values.length === 1) params[name] = values[0];
  }
  return params;
}

function installFetch() {
  requests.length = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    requests.push({ url, authorization: headers.get("authorization") });

    if (url.includes("/api/oauth/mobile")) {
      return jsonResponse({
        app_session_id: SERVER_SESSION,
        user: {
          id: 3,
          openId: "server-account-open-id",
          name: "Server Account",
          email: "server-account@example.com",
          loginMethod: "email",
          lastSignedIn: "2026-01-02T00:00:00.000Z",
        },
      });
    }

    if (url.includes("/api/auth/me")) {
      return jsonResponse({
        user: {
          id: 3,
          openId: "server-account-open-id",
          name: "Server Account",
          email: "server-account@example.com",
          loginMethod: "email",
          lastSignedIn: "2026-01-02T00:00:00.000Z",
        },
      });
    }

    return jsonResponse({ error: { message: "not used", code: -32000 } }, 500);
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function attackerAuthorized(): CapturedRequest[] {
  return requests.filter((request) => request.authorization === `Bearer ${ATTACKER_SESSION}`);
}

async function resetDevice() {
  boundary().secureStore.clear();
  boundary().launchUrl = null;
  boundary().openedUrls.length = 0;
  window.localStorage.clear();
  native.platform.OS = "ios";
  await Auth.removeSessionToken();
  await Auth.clearUserInfo();
  requests.length = 0;
}

function AuthProbe({
  onChange,
}: {
  onChange: (state: { loading: boolean; email: string | null; openId: string | null }) => void;
}) {
  const auth = useAuthContext();
  useEffect(() => {
    onChange({
      loading: auth.loading,
      email: auth.user?.email ?? null,
      openId: auth.user?.openId ?? null,
    });
  }, [auth.loading, auth.user, onChange]);
  return null;
}

function PetSyncDriver({ onDone }: { onDone: (error?: unknown) => void }) {
  const store = usePetStore();
  const auth = useAuthContext();
  const started = useRef(false);
  useEffect(() => {
    if (started.current || !store.state.isInitialized || auth.loading) return;
    started.current = true;
    if (!auth.isAuthenticated) {
      onDone();
      return;
    }
    void (async () => {
      try {
        const pet = await store.addPet({
          name: "Victim Pet",
          species: "dog",
          breed: "mixed",
          weightUnit: "lb",
        });
        await store.updatePet({ ...pet, name: "Victim Pet Edited" });
        await store.addDocument({
          petId: pet.id,
          title: "Rabies certificate",
          category: "vet_visit",
          fileUri: "file://victim-record",
          fileType: "pdf",
          date: "2026-02-01T00:00:00.000Z",
        });
        await store.updateDocument({
          id: "doc-edited",
          petId: pet.id,
          title: "Rabies certificate edited",
          category: "vet_visit",
          fileUri: "file://victim-record",
          fileType: "pdf",
          date: "2026-02-02T00:00:00.000Z",
          createdAt: "2026-02-01T00:00:00.000Z",
        });
        await store.addMedication({
          petId: pet.id,
          name: "Apoquel",
          dosage: "16mg",
          frequency: "once_daily",
          startDate: "2026-02-01T00:00:00.000Z",
          isOngoing: true,
        });
        await store.updateMedication({
          id: "med-edited",
          petId: pet.id,
          name: "Apoquel edited",
          dosage: "16mg",
          frequency: "once_daily",
          startDate: "2026-02-01T00:00:00.000Z",
          isOngoing: true,
          doseLog: [],
          createdAt: "2026-02-01T00:00:00.000Z",
          updatedAt: "2026-02-02T00:00:00.000Z",
        });
        await store.syncWithCloud();
        onDone();
      } catch (error) {
        onDone(error);
      }
    })();
  }, [store, auth.loading, auth.isAuthenticated, onDone]);
  return null;
}

function renderCallback(params: Record<string, string>, withPets: boolean) {
  routeParamsBox.current = params;
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const client = createTRPCClient();
  let authState = { loading: true, email: null as string | null, openId: null as string | null };
  let petsDone = !withPets;
  let petsError: unknown;
  let renderer: ReactTestRenderer;
  act(() => {
    renderer = create(
      <trpc.Provider client={client} queryClient={queryClient}>
        <QueryClientProvider client={queryClient}>
          <AuthProvider>
            <PetProvider>
              <OAuthCallback />
              <AuthProbe
                onChange={(next) => {
                  authState = next;
                }}
              />
              {withPets ? (
                <PetSyncDriver
                  onDone={(error) => {
                    petsDone = true;
                    petsError = error;
                  }}
                />
              ) : null}
            </PetProvider>
          </AuthProvider>
        </QueryClientProvider>
      </trpc.Provider>,
    );
  });
  return {
    get authState() {
      return authState;
    },
    get petsDone() {
      return petsDone;
    },
    get petsError() {
      return petsError;
    },
    unmount() {
      act(() => {
        renderer.unmount();
      });
    },
  };
}

async function settle(tree: ReturnType<typeof renderCallback>) {
  const start = Date.now();
  while (Date.now() - start < 5000) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (!tree.authState.loading && tree.petsDone) return;
  }
  throw new Error(
    `callback did not settle (loading=${tree.authState.loading}, petsDone=${tree.petsDone})`,
  );
}

async function relaunchNative(): Promise<{ email: string | null; openId: string | null }> {
  let authState = { loading: true, email: null as string | null, openId: null as string | null };
  let renderer: ReactTestRenderer;
  act(() => {
    renderer = create(
      <AuthProvider>
        <AuthProbe
          onChange={(next) => {
            authState = next;
          }}
        />
      </AuthProvider>,
    );
  });
  const start = Date.now();
  while (authState.loading && Date.now() - start < 4000) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }
  const snapshot = { email: authState.email, openId: authState.openId };
  act(() => {
    renderer.unmount();
  });
  return snapshot;
}

describe("OAuth callback session fixation", () => {
  beforeEach(async () => {
    await resetDevice();
    installFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    installFetch();
  });

  it("does not adopt a session token and forged profile from callback route params", async () => {
    const url = callbackUrl({
      sessionToken: ATTACKER_SESSION,
      user: forgedUserParam(),
    });
    const params = routeParamsFromUrl(url);
    expect(params.sessionToken).toBe(ATTACKER_SESSION);
    expect(params.user).toBe(forgedUserParam());

    const tree = renderCallback(params, true);
    await settle(tree);

    expect(await Auth.getSessionToken()).not.toBe(ATTACKER_SESSION);
    expect((await Auth.getUserInfo())?.email).not.toBe(FORGED_EMAIL);
    expect(tree.authState.email).not.toBe(FORGED_EMAIL);
    expect(tree.authState.openId).not.toBe(FORGED_OPEN_ID);
    expect(attackerAuthorized()).toEqual([]);
    expect(requests.some((request) => request.url.includes("/api/oauth/mobile"))).toBe(false);

    expect(tree.petsError).toBeUndefined();
    tree.unmount();
    native.platform.OS = "ios";
    const relaunch = await relaunchNative();
    expect(relaunch.email).not.toBe(FORGED_EMAIL);
    expect(relaunch.openId).not.toBe(FORGED_OPEN_ID);
  });

  it("does not adopt a session token delivered only as the launching deep link", async () => {
    const url = callbackUrl({ sessionToken: ATTACKER_SESSION, user: forgedUserParam() });
    boundary().launchUrl = url;
    const tree = renderCallback({}, false);
    await settle(tree);

    expect(await Auth.getSessionToken()).not.toBe(ATTACKER_SESSION);
    expect((await Auth.getUserInfo())?.email).not.toBe(FORGED_EMAIL);
    expect(attackerAuthorized()).toEqual([]);
    tree.unmount();
  });

  it("does not adopt a session token from a callback url the URL parser rejects", async () => {
    boundary().launchUrl = `?sessionToken=${encodeURIComponent(ATTACKER_SESSION)}&user=${encodeURIComponent(forgedUserParam())}`;
    const tree = renderCallback({}, false);
    await settle(tree);

    expect(await Auth.getSessionToken()).not.toBe(ATTACKER_SESSION);
    expect(attackerAuthorized()).toEqual([]);
    tree.unmount();
  });

  it("does not exchange or store a session from a callback the app did not start", async () => {
    const tree = renderCallback(
      { code: "attacker-authorization-code", state: Buffer.from("https://attacker.example/callback").toString("base64") },
      false,
    );
    await settle(tree);

    expect(requests.some((request) => request.url.includes("/api/oauth/mobile"))).toBe(false);
    expect(await Auth.getSessionToken()).not.toBe(SERVER_SESSION);
    expect(await Auth.getSessionToken()).not.toBe(ATTACKER_SESSION);
    expect(tree.authState.email).toBeNull();
    tree.unmount();
  });

  it("does not treat a url session token as the result of a login the app started", async () => {
    await startOAuthLogin();
    const opened = boundary().openedUrls[0];
    expect(opened).toBeTruthy();
    const started = new URL(opened);
    const tree = renderCallback(
      {
        state: started.searchParams.get("state") ?? "",
        sessionToken: ATTACKER_SESSION,
        user: forgedUserParam(),
      },
      true,
    );
    await settle(tree);

    expect(await Auth.getSessionToken()).not.toBe(ATTACKER_SESSION);
    expect((await Auth.getUserInfo())?.email).not.toBe(FORGED_EMAIL);
    expect(tree.authState.email).not.toBe(FORGED_EMAIL);
    expect(attackerAuthorized()).toEqual([]);
    expect(tree.petsError).toBeUndefined();
    tree.unmount();
  });

  it("keeps a session issued for the login this device started", async () => {
    await startOAuthLogin();
    const opened = boundary().openedUrls[0];
    const started = new URL(opened);
    const state = started.searchParams.get("state") ?? "";
    expect(state.length).toBeGreaterThan(0);

    const tree = renderCallback({ code: "device-authorization-code", state }, false);
    await settle(tree);

    expect(requests.some((request) => request.url.includes("/api/oauth/mobile"))).toBe(true);
    expect(await Auth.getSessionToken()).toBe(SERVER_SESSION);
    const profile = await Auth.getUserInfo();
    expect(profile?.email).toBe("server-account@example.com");
    expect(profile?.email).not.toBe(FORGED_EMAIL);
    tree.unmount();
  });

  it("on web does not keep a url session or the forged profile", async () => {
    native.platform.OS = "web";
    const params = routeParamsFromUrl(
      callbackUrl({ sessionToken: ATTACKER_SESSION, user: forgedUserParam() }),
    );
    const tree = renderCallback(params, false);
    await settle(tree);

    expect(await Auth.getSessionToken()).not.toBe(ATTACKER_SESSION);
    expect((await Auth.getUserInfo())?.email).not.toBe(FORGED_EMAIL);
    expect(tree.authState.email).not.toBe(FORGED_EMAIL);
    expect(attackerAuthorized()).toEqual([]);
    tree.unmount();
  });
});
