/**
 * Residual health alerts after local data is removed.
 *
 * The phone scheduler stand-in follows expo-notifications 0.32.15:
 * schedule stores title/body, cancel drops that request, and a due date
 * trigger presents the stored title and body. These tests call the app's
 * own reminder, vaccination, delete, sign-out, and account-switch paths.
 */
import Module, { createRequire } from "node:module";
import React, { act } from "react";
import TestRenderer, { type ReactTestInstance } from "react-test-renderer";
import { beforeEach, describe, expect, it, vi } from "vitest";

const nodeRequire = createRequire(import.meta.url);
const reactNativeStub = nodeRequire.resolve("./stubs/react-native.cjs");
const resolveFilename = Module._resolveFilename as (
  request: string,
  parent: NodeModule | null | undefined,
  isMain: boolean,
  options?: Record<string, unknown>
) => string;
Module._resolveFilename = function (request, parent, isMain, options) {
  if (request === "react-native") {
    return reactNativeStub;
  }
  return resolveFilename.call(this, request, parent, isMain, options);
} as typeof Module._resolveFilename;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PET_NAME = "MochiPebble";
const REMINDER_TITLE = "Kidney diet check";
const VACCINE_NAME = "Feline leukemia titer";
const REMINDER_DATE = "2030-06-01";
const VACCINE_EXPIRATION = "2030-06-20";
const AFTER_ALERTS = new Date("2031-01-01T00:00:00.000Z");

type VisibleAlert = { identifier: string; title: string; body: string };

type ScheduledRequest = {
  identifier: string;
  content: { title?: string | null; body?: string | null; data?: unknown };
  triggerAt: number | null;
  triggerType: string | null;
};

const notificationCenter = vi.hoisted(() => {
  const scheduled = new Map<string, ScheduledRequest>();
  const presented: VisibleAlert[] = [];

  function visibleFrom(request: ScheduledRequest): VisibleAlert {
    return {
      identifier: request.identifier,
      title: request.content?.title ?? "",
      body: request.content?.body ?? "",
    };
  }

  return {
    scheduled,
    presented,
    reset() {
      scheduled.clear();
      presented.length = 0;
    },
    async scheduleNotificationAsync(request: {
      identifier?: string;
      content?: ScheduledRequest["content"];
      trigger?: { type?: string; date?: Date | number } | null;
    }) {
      const identifier = request.identifier ?? `generated-${scheduled.size + 1}`;
      const trigger = request.trigger ?? null;
      let triggerAt: number | null = null;
      let triggerType: string | null = null;
      if (trigger && typeof trigger === "object") {
        triggerType = trigger.type ?? null;
        if (trigger.date instanceof Date) {
          triggerAt = trigger.date.getTime();
        } else if (typeof trigger.date === "number") {
          triggerAt = trigger.date;
        }
      }
      scheduled.set(identifier, {
        identifier,
        content: {
          title: request.content?.title ?? null,
          body: request.content?.body ?? null,
          data: request.content?.data,
        },
        triggerAt,
        triggerType,
      });
      return identifier;
    },
    async cancelScheduledNotificationAsync(identifier: string) {
      scheduled.delete(identifier);
    },
    async cancelAllScheduledNotificationsAsync() {
      scheduled.clear();
    },
    async getAllScheduledNotificationsAsync() {
      return [...scheduled.values()].map((request) => ({
        identifier: request.identifier,
        content: { ...request.content },
        trigger: request.triggerAt == null ? null : { type: request.triggerType, date: request.triggerAt },
      }));
    },
    /**
     * Background/lock-screen delivery: a due request with a title or body is
     * shown, then a one-shot date trigger is dropped from the pending queue.
     */
    async deliverDueNotifications(asOf: Date) {
      const due: VisibleAlert[] = [];
      for (const request of [...scheduled.values()]) {
        if (request.triggerAt == null || request.triggerAt > asOf.getTime()) {
          continue;
        }
        const alert = visibleFrom(request);
        if (alert.title || alert.body) {
          due.push(alert);
          presented.push(alert);
        }
        if (request.triggerType === "date") {
          scheduled.delete(request.identifier);
        }
      }
      return due;
    },
  };
});

const storageMemory = vi.hoisted(() => {
  const memory = new Map<string, string>();
  return {
    memory,
    reset() {
      memory.clear();
    },
  };
});

const dialogs = vi.hoisted(() => {
  const pending: Promise<unknown>[] = [];
  return {
    pending,
    reset() {
      pending.length = 0;
    },
    note(result: unknown) {
      pending.push(Promise.resolve(result));
    },
    async flush() {
      while (pending.length > 0) {
        const batch = pending.splice(0, pending.length);
        await Promise.all(batch);
      }
    },
  };
});

vi.mock("expo-modules-core", () => ({
  EventEmitter: class EventEmitter {},
  NativeModule: class NativeModule {},
  requireNativeModule: () => ({}),
  requireNativeViewManager: () => () => null,
  Platform: {
    OS: "ios",
    select: (options: { ios?: unknown; default?: unknown }) => options.ios ?? options.default,
  },
  CodedError: class CodedError extends Error {},
  UnavailabilityError: class UnavailabilityError extends Error {},
}));

vi.mock("nativewind", () => ({
  colorScheme: { set: () => undefined },
  vars: () => ({}),
  styled: (component: unknown) => component,
}));

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: vi.fn().mockResolvedValue({ status: "granted" }),
  requestPermissionsAsync: vi.fn().mockResolvedValue({ status: "granted" }),
  scheduleNotificationAsync: notificationCenter.scheduleNotificationAsync,
  cancelScheduledNotificationAsync: notificationCenter.cancelScheduledNotificationAsync,
  cancelAllScheduledNotificationsAsync: notificationCenter.cancelAllScheduledNotificationsAsync,
  getAllScheduledNotificationsAsync: notificationCenter.getAllScheduledNotificationsAsync,
  deliverDueNotifications: notificationCenter.deliverDueNotifications,
  SchedulableTriggerInputTypes: {
    DATE: "date",
    DAILY: "daily",
    TIME_INTERVAL: "timeInterval",
  },
}));

globalThis.__petfolioAlert = (
  _title: string,
  _message: string,
  buttons?: { style?: string; onPress?: () => unknown }[]
) => {
  const choice =
    buttons?.find((button) => button.style === "destructive") ??
    buttons?.filter((button) => button.style !== "cancel").at(-1);
  const result = choice?.onPress?.();
  dialogs.note(result);
  return result;
};

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storageMemory.memory.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storageMemory.memory.set(key, value);
    },
    removeItem: async (key: string) => {
      storageMemory.memory.delete(key);
    },
  },
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async () => null,
  setItemAsync: async () => undefined,
  deleteItemAsync: async () => undefined,
}));

vi.mock("expo-haptics", () => ({
  impactAsync: async () => undefined,
  notificationAsync: async () => undefined,
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({
    push: () => undefined,
    replace: () => undefined,
    back: () => undefined,
  }),
}));

vi.mock("../constants/oauth", () => ({
  SESSION_TOKEN_KEY: "app_session_token",
  USER_INFO_KEY: "manus-runtime-user-info",
  getApiBaseUrl: () => "http://127.0.0.1",
}));

vi.mock("../lib/_core/api", () => ({
  logout: async () => undefined,
  getMe: async () => null,
}));

vi.mock("../lib/trpc", () => {
  const procedure = {
    useQuery: () => ({
      refetch: async () => ({ data: null }),
      data: null,
      isLoading: false,
    }),
    useMutation: () => ({
      mutateAsync: async () => ({}),
    }),
  };
  const router = new Proxy({}, { get: () => procedure });
  return {
    trpc: new Proxy({}, { get: () => router }),
    createTRPCClient: () => ({}),
  };
});

vi.mock("../lib/concierge-store", () => ({
  useConcierge: () => ({
    clearAllData: async () => undefined,
  }),
}));

vi.mock("../hooks/use-colors", () => ({
  useColors: () =>
    new Proxy(
      {},
      {
        get: () => "#445566",
      }
    ),
}));

vi.mock("../components/screen-container", () => ({
  ScreenContainer: ({ children }: { children?: React.ReactNode }) => children ?? null,
}));

vi.mock("../components/ui/icon-symbol", () => ({
  IconSymbol: () => null,
}));

import * as Notifications from "expo-notifications";
import { AuthProvider } from "../lib/auth-context";
import { PetProvider, usePetStore } from "../lib/pet-store";
import { useAuth } from "../hooks/use-auth";
import SettingsScreen from "../app/(tabs)/settings";
import AccountScreen from "../app/account";

type Latest = {
  auth: ReturnType<typeof useAuth> | null;
  pets: ReturnType<typeof usePetStore> | null;
};

const latest: Latest = { auth: null, pets: null };

function Harness() {
  latest.auth = useAuth();
  latest.pets = usePetStore();
  return (
    <>
      <SettingsScreen />
      <AccountScreen />
    </>
  );
}

function collectText(node: ReactTestInstance): string[] {
  const texts: string[] = [];
  for (const child of node.children) {
    if (typeof child === "string") {
      texts.push(child);
    } else {
      texts.push(...collectText(child));
    }
  }
  return texts;
}

function findPressable(root: ReactTestInstance, label: string) {
  return root.findAll((node) => node.type === "TouchableOpacity").find((node) =>
    collectText(node).some((text) => text.includes(label))
  );
}

async function disclosedText() {
  const pending = await Notifications.getAllScheduledNotificationsAsync();
  const delivered = await Notifications.deliverDueNotifications(AFTER_ALERTS);
  return [...pending, ...delivered]
    .map((alert) => `${alert.content?.title ?? alert.title ?? ""}\n${alert.content?.body ?? alert.body ?? ""}`)
    .join("\n");
}

async function pendingText() {
  const pending = await Notifications.getAllScheduledNotificationsAsync();
  return pending.map((alert) => `${alert.content.title ?? ""}\n${alert.content.body ?? ""}`).join("\n");
}

async function tick() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function mount() {
  let renderer: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      <AuthProvider>
        <PetProvider>
          <Harness />
        </PetProvider>
      </AuthProvider>
    );
  });
  for (let attempt = 0; attempt < 20; attempt += 1) {
    await tick();
    if (latest.auth && !latest.auth.loading && latest.pets?.state.isInitialized) {
      return renderer!;
    }
  }
  throw new Error("Pet store did not finish loading");
}

const ownerA = {
  id: 11,
  openId: "owner-a",
  name: "Owner A",
  email: "owner-a@example.com",
  loginMethod: "google",
  lastSignedIn: new Date("2030-01-01T00:00:00.000Z"),
};

const ownerB = {
  id: 22,
  openId: "owner-b",
  name: "Owner B",
  email: "owner-b@example.com",
  loginMethod: "google",
  lastSignedIn: new Date("2030-02-01T00:00:00.000Z"),
};

async function signIn(user: typeof ownerA) {
  await act(async () => {
    latest.auth?.setUser(user);
  });
  await tick();
}

async function scheduleHealthAlerts() {
  let petId = "";
  let reminderId = "";
  await act(async () => {
    const pet = await latest.pets!.addPet({
      name: PET_NAME,
      species: "cat",
      breed: "Domestic",
    });
    petId = pet.id;
  });
  await act(async () => {
    const reminder = await latest.pets!.addReminder({
      petId,
      title: REMINDER_TITLE,
      date: REMINDER_DATE,
      time: "09:00",
      isEnabled: true,
    });
    reminderId = reminder.id;
    await latest.pets!.addVaccination({
      petId,
      name: VACCINE_NAME,
      dateAdministered: "2029-06-01",
      expirationDate: VACCINE_EXPIRATION,
    });
  });
  const queued = await pendingText();
  expect(queued).toContain(PET_NAME);
  expect(queued).toContain(REMINDER_TITLE.toLowerCase());
  expect(queued).toContain(VACCINE_NAME);
  return { petId, reminderId };
}

async function press(root: ReactTestInstance, label: string) {
  const button = findPressable(root, label);
  expect(button, `missing control labeled ${label}`).toBeTruthy();
  await act(async () => {
    button?.props.onPress?.();
  });
  await dialogs.flush();
  await tick();
  await tick();
}

describe("health alerts after local data is cleared", () => {
  beforeEach(() => {
    notificationCenter.reset();
    storageMemory.reset();
    dialogs.reset();
    latest.auth = null;
    latest.pets = null;
  });

  it("cancels a single reminder alert when that reminder is deleted", async () => {
    await mount();
    await signIn(ownerA);
    const { reminderId } = await scheduleHealthAlerts();

    await act(async () => {
      await latest.pets!.deleteReminder(reminderId);
    });

    const queued = await pendingText();
    expect(queued).not.toContain(REMINDER_TITLE.toLowerCase());
    expect(queued).toContain(VACCINE_NAME);
    expect(queued).toContain(PET_NAME);
  });

  it("does not keep pet health text scheduled after clearAllData", async () => {
    await mount();
    await signIn(ownerA);
    await scheduleHealthAlerts();

    await act(async () => {
      await latest.pets!.clearAllData();
    });

    expect(latest.pets!.state.pets).toEqual([]);
    expect(latest.pets!.state.reminders).toEqual([]);
    expect(latest.pets!.state.vaccinations).toEqual([]);
    const visible = await disclosedText();
    expect(visible).not.toContain(PET_NAME);
    expect(visible).not.toContain(REMINDER_TITLE.toLowerCase());
    expect(visible).not.toContain(VACCINE_NAME);
  });

  it("does not reveal deleted pet health data from the settings Delete All Data action", async () => {
    const renderer = await mount();
    await signIn(ownerA);
    await scheduleHealthAlerts();

    await press(renderer.root, "Delete All Data");

    expect(latest.pets!.state.pets).toEqual([]);
    const visible = await disclosedText();
    expect(visible).not.toContain(PET_NAME);
    expect(visible).not.toContain(REMINDER_TITLE.toLowerCase());
    expect(visible).not.toContain(VACCINE_NAME);
  });

  it("does not reveal cleared pet health data after sign-out clears local data", async () => {
    const renderer = await mount();
    await signIn(ownerA);
    await scheduleHealthAlerts();

    await press(renderer.root, "Sign Out");
    await press(renderer.root, "Clear Local Data");

    expect(latest.auth!.user).toBeNull();
    expect(latest.pets!.state.pets).toEqual([]);
    expect(latest.pets!.state.reminders).toEqual([]);
    expect(latest.pets!.state.vaccinations).toEqual([]);
    const visible = await disclosedText();
    expect(visible).not.toContain(PET_NAME);
    expect(visible).not.toContain(REMINDER_TITLE.toLowerCase());
    expect(visible).not.toContain(VACCINE_NAME);
  });

  it("does not keep the previous account's health alerts after a different account signs in", async () => {
    await mount();
    await signIn(ownerA);
    await scheduleHealthAlerts();

    await signIn(ownerB);

    expect(latest.auth!.user?.id).toBe(ownerB.id);
    const visible = await disclosedText();
    expect(visible).not.toContain(PET_NAME);
    expect(visible).not.toContain(REMINDER_TITLE.toLowerCase());
    expect(visible).not.toContain(VACCINE_NAME);
  });
});
