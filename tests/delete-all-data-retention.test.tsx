/**
 * Delete All Data must erase the signed-in account's cloud copy, not only
 * this device. These tests fail while medical records and concierge chats
 * remain readable after the settings action reports that deletion finished.
 *
 * Requires MySQL/MariaDB. vitest.config.ts defaults DATABASE_URL to a local
 * socket. The test applies drizzle/*.sql when the schema is missing.
 */
import React, { useState } from "react";
import { act } from "react";
import TestRenderer, { type ReactTestRenderer } from "react-test-renderer";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import mysql from "mysql2/promise";
import express from "express";
import { createServer, type Server } from "node:http";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCClient as createVanillaClient, httpBatchLink } from "@trpc/client";
import superjson from "superjson";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const browserStorage = new Map<string, string>();
(globalThis as { window?: unknown }).window = {
  confirm: () => true,
  alert: () => {
    signals.deleteFinished = true;
  },
  localStorage: {
    getItem: (key: string) => (browserStorage.has(key) ? browserStorage.get(key)! : null),
    setItem: (key: string, value: string) => {
      browserStorage.set(key, value);
    },
    removeItem: (key: string) => {
      browserStorage.delete(key);
    },
  },
  location: { protocol: "http:", hostname: "127.0.0.1", port: "3099" },
  navigator: { userAgent: "node" },
};

const signals = vi.hoisted(() => ({
  deleteFinished: false,
  secureItems: new Map<string, string>(),
}));

vi.mock("react-native", () => {
  const React = require("react");
  return {
    Platform: {
      OS: "web",
      select: (spec: Record<string, unknown>) => spec.web ?? spec.default,
    },
    StyleSheet: {
      create: (styles: unknown) => styles,
      flatten: (style: unknown) => style,
      hairlineWidth: 1,
    },
    View: (props: { children?: React.ReactNode }) => React.createElement("div", props, props.children),
    Text: (props: { children?: React.ReactNode }) => React.createElement("span", props, props.children),
    TouchableOpacity: (props: { children?: React.ReactNode; onPress?: () => void }) =>
      React.createElement("button", { onClick: props.onPress }, props.children),
    ScrollView: (props: { children?: React.ReactNode }) => React.createElement("div", props, props.children),
    ActivityIndicator: () => null,
    Modal: (props: { children?: React.ReactNode }) => React.createElement("div", props, props.children),
    Alert: {
      alert: (_title: string, _message?: string, buttons?: Array<{ style?: string; onPress?: () => void }>) => {
        if (buttons && buttons.length > 0) {
          const confirm = buttons.find((button) => button.style === "destructive") ?? buttons[buttons.length - 1];
          confirm?.onPress?.();
          return;
        }
        signals.deleteFinished = true;
      },
    },
  };
});

vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium" },
  NotificationFeedbackType: { Success: "success", Error: "error" },
}));

vi.mock("expo-linking", () => ({
  createURL: (path: string) => path,
  parse: () => ({}),
}));

vi.mock("expo-router", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), back: vi.fn() }),
}));

vi.mock("expo-secure-store", () => ({
  getItemAsync: async (key: string) => signals.secureItems.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    signals.secureItems.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    signals.secureItems.delete(key);
  },
}));

vi.mock("expo-notifications", () => ({
  setNotificationHandler: vi.fn(),
  getPermissionsAsync: vi.fn().mockResolvedValue({ status: "granted" }),
  requestPermissionsAsync: vi.fn().mockResolvedValue({ status: "granted" }),
  scheduleNotificationAsync: vi.fn().mockResolvedValue("notification"),
  cancelScheduledNotificationAsync: vi.fn(),
  cancelAllScheduledNotificationsAsync: vi.fn(),
  getAllScheduledNotificationsAsync: vi.fn().mockResolvedValue([]),
  SchedulableTriggerInputTypes: { DATE: "date", DAILY: "daily" },
}));

vi.mock("@/lib/notifications", () => ({
  scheduleReminderNotification: vi.fn(),
  scheduleVaccinationWarnings: vi.fn(),
  cancelReminderNotifications: vi.fn(),
  cancelVaccinationNotifications: vi.fn(),
}));

vi.mock("@/components/screen-container", () => {
  const React = require("react");
  return {
    ScreenContainer: (props: { children?: React.ReactNode }) => React.createElement("div", null, props.children),
  };
});

vi.mock("@/components/ui/icon-symbol", () => {
  const React = require("react");
  return {
    IconSymbol: () => React.createElement("i"),
  };
});

vi.mock("@/hooks/use-colors", () => ({
  useColors: () =>
    new Proxy(
      {},
      {
        get: () => "#000000",
      },
    ),
}));

const memoryStorage = vi.hoisted(() => new Map<string, string>());

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => (memoryStorage.has(key) ? memoryStorage.get(key)! : null),
    setItem: async (key: string, value: string) => {
      memoryStorage.set(key, value);
    },
    removeItem: async (key: string) => {
      memoryStorage.delete(key);
    },
    clear: async () => {
      memoryStorage.clear();
    },
  },
}));

import { trpc, createTRPCClient } from "@/lib/trpc";
import { AuthProvider } from "@/lib/auth-context";
import { PetProvider, usePetStore } from "@/lib/pet-store";
import { ConciergeProvider, useConcierge } from "@/lib/concierge-store";
import { useAuth } from "@/hooks/use-auth";
import * as Auth from "@/lib/_core/auth";
import SettingsScreen from "@/app/(tabs)/settings";
import { appRouter, type AppRouter } from "@/server/routers";
import { createContext } from "@/server/_core/context";
import { registerOAuthRoutes } from "@/server/_core/oauth";
import { sdk } from "@/server/_core/sdk";
import * as db from "@/server/db";

const API_BASE = process.env.EXPO_PUBLIC_API_BASE_URL || "http://127.0.0.1:3099";

const PET_NAME = "RetentionPet";
const DOC_TITLE = "RetentionLabReport";
const DOC_URI = "https://files.example.test/retention-lab-report";
const MED_NAME = "RetentionMed";
const DOSE_NOTE = "RetentionDoseNote";
const VAX_NAME = "RetentionVax";
const REMINDER_TITLE = "RetentionReminder";
const WEIGHT_NOTE = "RetentionWeight";
const CLINIC_NAME = "RetentionClinic";
const CHAT_BODY = "RetentionChatSecret about the prescription";
const OTHER_PET = "OtherUserPet";
const OTHER_MED = "OtherUserMed";

const MARKERS = [PET_NAME, DOC_TITLE, DOC_URI, MED_NAME, DOSE_NOTE, VAX_NAME, REMINDER_TITLE, WEIGHT_NOTE, CLINIC_NAME, CHAT_BODY];

type StoreApi = {
  pet: ReturnType<typeof usePetStore>;
  concierge: ReturnType<typeof useConcierge>;
  auth: ReturnType<typeof useAuth>;
};

function Bridge({ api }: { api: { current: StoreApi | null } }) {
  const pet = usePetStore();
  const concierge = useConcierge();
  const auth = useAuth();
  api.current = { pet, concierge, auth };
  return null;
}

function Harness({ api }: { api: { current: StoreApi | null } }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } },
      }),
  );
  const [trpcClient] = useState(() => createTRPCClient());
  return (
    <trpc.Provider client={trpcClient} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <AuthProvider>
          <PetProvider>
            <ConciergeProvider>
              <Bridge api={api} />
              <SettingsScreen />
            </ConciergeProvider>
          </PetProvider>
        </AuthProvider>
      </QueryClientProvider>
    </trpc.Provider>
  );
}

function authedClient(token: string) {
  return createVanillaClient<AppRouter>({
    links: [
      httpBatchLink({
        url: `${API_BASE}/api/trpc`,
        transformer: superjson,
        headers: () => ({ Authorization: `Bearer ${token}` }),
      }),
    ],
  });
}

function serialized(value: unknown): string {
  return JSON.stringify(value);
}

function delay(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function nodeText(node: { children?: unknown[] }): string {
  if (!node.children) return "";
  return node.children
    .map((child) => (typeof child === "string" ? child : nodeText(child as { children?: unknown[] })))
    .join("");
}

async function applySchemaIfNeeded() {
  const connection = await mysql.createConnection(process.env.DATABASE_URL!);
  try {
    const [rows] = await connection.query<mysql.RowDataPacket[]>("SHOW TABLES LIKE 'pets'");
    if (rows.length === 0) {
      const dir = path.resolve(__dirname, "../drizzle");
      const files = fs.readdirSync(dir).filter((name) => name.endsWith(".sql")).sort();
      for (const file of files) {
        const sql = fs.readFileSync(path.join(dir, file), "utf8").replaceAll("--> statement-breakpoint", ";");
        const statements = sql
          .split(";")
          .map((statement) => statement.trim())
          .filter((statement) => statement.length > 0);
        for (const statement of statements) {
          await connection.query(statement);
        }
      }
    }
    // schema.ts queries assignedTo, which the checked-in SQL migrations omit.
    const [assigned] = await connection.query<mysql.RowDataPacket[]>(
      "SHOW COLUMNS FROM conciergeRequests LIKE 'assignedTo'",
    );
    if (assigned.length === 0) {
      await connection.query("ALTER TABLE conciergeRequests ADD COLUMN assignedTo int NULL");
    }
  } finally {
    await connection.end();
  }
}

async function emptyAccountTables() {
  const connection = await mysql.createConnection(process.env.DATABASE_URL!);
  try {
    const tables = [
      "medications",
      "vetProviders",
      "weightHistory",
      "reminders",
      "vaccinations",
      "petDocuments",
      "conciergeMessages",
      "conciergeRequests",
      "pets",
      "users",
    ];
    for (const table of tables) {
      await connection.query(`DELETE FROM \`${table}\``);
    }
  } finally {
    await connection.end();
  }
}

describe("Delete All Data retention", () => {
  let server: Server;
  let renderer: ReactTestRenderer;
  const api: { current: StoreApi | null } = { current: null };
  let ownerClient: ReturnType<typeof authedClient>;
  let otherClient: ReturnType<typeof authedClient>;
  let staffClient: ReturnType<typeof authedClient>;
  let staffToken = "";

  beforeAll(async () => {
    await applySchemaIfNeeded();
    await emptyAccountTables();

    const app = express();
    app.use(express.json({ limit: "50mb" }));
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
      server.listen(3099, "127.0.0.1", () => resolve());
    });

    await db.upsertUser({
      openId: "retention-owner",
      name: "Owner",
      email: "owner@example.test",
      loginMethod: "email",
      role: "user",
    });
    await db.upsertUser({
      openId: "retention-other",
      name: "Other",
      email: "other@example.test",
      loginMethod: "email",
      role: "user",
    });
    await db.upsertUser({
      openId: "retention-staff",
      name: "Staff",
      email: "staff@example.test",
      loginMethod: "email",
      role: "admin",
    });

    const owner = await db.getUserByOpenId("retention-owner");
    if (!owner) throw new Error("owner row missing after upsert");
    const ownerToken = await sdk.createSessionToken(owner.openId, { name: "Owner" });
    const other = await db.getUserByOpenId("retention-other");
    const staff = await db.getUserByOpenId("retention-staff");
    if (!other || !staff) throw new Error("fixture users missing");
    const otherToken = await sdk.createSessionToken(other.openId, { name: "Other" });
    staffToken = await sdk.createSessionToken(staff.openId, { name: "Staff" });

    await Auth.setSessionToken(ownerToken);
    await Auth.setUserInfo({
      id: owner.id,
      openId: owner.openId,
      name: owner.name,
      email: owner.email,
      loginMethod: owner.loginMethod,
      lastSignedIn: new Date(),
    });

    ownerClient = authedClient(ownerToken);
    otherClient = authedClient(otherToken);
    staffClient = authedClient(staffToken);
  });

  afterAll(async () => {
    if (renderer) {
      await act(async () => {
        renderer.unmount();
      });
    }
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  });

  async function mount() {
    await act(async () => {
      renderer = TestRenderer.create(<Harness api={api} />);
    });
    const ready = Date.now() + 8000;
    while (Date.now() < ready) {
      if (api.current?.auth.isAuthenticated && api.current.pet.state.isInitialized && api.current.concierge.state.initialized) {
        return;
      }
      await act(async () => {
        await delay(30);
      });
    }
    throw new Error("signed-in stores did not initialize");
  }

  it("removes account medical records and concierge chats after Delete All Data", async () => {
    await mount();

    let petId = "";
    let medicationId = "";
    await act(async () => {
      const pet = await api.current!.pet.addPet({
        name: PET_NAME,
        species: "dog",
        breed: "mix",
        weight: 12,
        weightUnit: "lb",
      });
      petId = pet.id;
    });
    await act(async () => {
      await api.current!.pet.addDocument({
        petId,
        title: DOC_TITLE,
        category: "lab_results",
        fileUri: DOC_URI,
        fileType: "pdf",
        fileName: "lab.pdf",
        date: new Date().toISOString(),
        notes: "platelet panel",
      });
      await api.current!.pet.addVaccination({
        petId,
        name: VAX_NAME,
        dateAdministered: new Date().toISOString(),
        veterinarian: "Dr Retention",
      });
      await api.current!.pet.addReminder({
        petId,
        title: REMINDER_TITLE,
        date: new Date().toISOString(),
        isEnabled: false,
      });
      await api.current!.pet.addWeightEntry({
        petId,
        weight: 12.5,
        weightUnit: "lb",
        date: new Date().toISOString(),
        notes: WEIGHT_NOTE,
      });
      const medication = await api.current!.pet.addMedication({
        petId,
        name: MED_NAME,
        dosage: "10mg",
        frequency: "once_daily",
        startDate: new Date().toISOString(),
        isOngoing: true,
        instructions: "with food",
      });
      medicationId = medication.id;
      await api.current!.pet.updatePet({
        ...api.current!.pet.getPet(petId)!,
        vetProviders: [
          {
            id: "retention-clinic",
            petId,
            clinicName: CLINIC_NAME,
            providerType: "primary_vet",
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
      });
    });
    await act(async () => {
      await api.current!.pet.logDose(medicationId, false, DOSE_NOTE);
      api.current!.concierge.createRequest(petId, PET_NAME, CHAT_BODY);
    });

    await otherClient.pets.upsert.mutate({
      localId: "other-pet",
      name: OTHER_PET,
      species: "cat",
    });
    await otherClient.medications.upsert.mutate({
      localId: "other-med",
      petLocalId: "other-pet",
      name: OTHER_MED,
      dosage: "5mg",
      frequency: "once_daily",
      startDate: new Date(),
      isOngoing: true,
    });

    const seeded = Date.now() + 8000;
    let beforeSync = "";
    let beforeStaff = "";
    while (Date.now() < seeded) {
      const sync = await ownerClient.sync.getData.query();
      const requests = await ownerClient.concierge.listRequests.query();
      const staffList = await staffClient.admin.listRequests.query();
      beforeSync = serialized(sync);
      beforeStaff = serialized(staffList);
      const messages = await Promise.all(
        requests.map((request) => ownerClient.concierge.getMessages.query({ requestLocalId: request.localId })),
      );
      const messageDump = serialized(messages);
      const staffMessages = await Promise.all(
        staffList.map((request) => staffClient.admin.getMessages.query({ requestId: request.id })),
      );
      const ready =
        MARKERS.every((marker) => beforeSync.includes(marker) || messageDump.includes(marker) || beforeStaff.includes(marker)) &&
        messageDump.includes(CHAT_BODY) &&
        serialized(staffMessages).includes(CHAT_BODY);
      if (ready && beforeSync.includes(MED_NAME) && beforeSync.includes(DOC_URI) && beforeSync.includes(DOSE_NOTE)) {
        beforeStaff = serialized({ staffList, staffMessages });
        break;
      }
      await delay(50);
    }

    expect(beforeSync).toContain(PET_NAME);
    expect(beforeSync).toContain(DOC_TITLE);
    expect(beforeSync).toContain(DOC_URI);
    expect(beforeSync).toContain(MED_NAME);
    expect(beforeSync).toContain(DOSE_NOTE);
    expect(beforeSync).toContain(VAX_NAME);
    expect(beforeSync).toContain(REMINDER_TITLE);
    expect(beforeSync).toContain(WEIGHT_NOTE);
    expect(beforeSync).toContain(CLINIC_NAME);
    expect(beforeStaff).toContain(CHAT_BODY);

    signals.deleteFinished = false;
    (globalThis as { window: { alert: () => void } }).window.alert = () => {
      signals.deleteFinished = true;
    };
    const deleteButton = renderer.root
      .findAllByType("button")
      .find((node) => nodeText(node).includes("Delete All Data"));
    expect(deleteButton).toBeTruthy();
    await act(async () => {
      deleteButton!.props.onClick();
    });
    const finishedBy = Date.now() + 8000;
    while (!signals.deleteFinished && Date.now() < finishedBy) {
      await act(async () => {
        await delay(20);
      });
    }
    expect(signals.deleteFinished).toBe(true);

    const sync = await ownerClient.sync.getData.query();
    const requests = await ownerClient.concierge.listRequests.query();
    const messages = await Promise.all(
      requests.map((request) => ownerClient.concierge.getMessages.query({ requestLocalId: request.localId })),
    );
    const search = await ownerClient.documents.search.query({ query: "RetentionLab" });
    const staffList = await staffClient.admin.listRequests.query();
    const staffMessages = await Promise.all(
      staffList.map((request) => staffClient.admin.getMessages.query({ requestId: request.id })),
    );
    const accountDump = serialized({ sync, requests, messages, search, staffList, staffMessages });
    const accountLeftovers = MARKERS.filter((marker) => accountDump.includes(marker));

    const otherSync = await otherClient.sync.getData.query();
    const otherDump = serialized(otherSync);

    await act(async () => {
      renderer.unmount();
    });
    api.current = null;
    await mount();

    const settledBy = Date.now() + 8000;
    let settled = 0;
    while (Date.now() < settledBy && settled < 15) {
      const petState = api.current!.pet.state;
      const conciergeState = api.current!.concierge.state;
      const localDump = serialized({
        pets: petState.pets,
        documents: petState.documents,
        vaccinations: petState.vaccinations,
        reminders: petState.reminders,
        weightHistory: petState.weightHistory,
        medications: petState.medications,
        requests: conciergeState.requests,
        messagesByRequest: conciergeState.messagesByRequest,
      });
      if (MARKERS.some((marker) => localDump.includes(marker))) {
        settled = 15;
        break;
      }
      if (petState.isSyncing) {
        settled = 0;
      } else if (petState.isInitialized && conciergeState.initialized) {
        settled += 1;
      }
      await act(async () => {
        await delay(40);
      });
    }

    const petState = api.current!.pet.state;
    const conciergeState = api.current!.concierge.state;
    const deviceDump = serialized({
      pets: petState.pets,
      documents: petState.documents,
      vaccinations: petState.vaccinations,
      reminders: petState.reminders,
      weightHistory: petState.weightHistory,
      medications: petState.medications,
      requests: conciergeState.requests,
      messagesByRequest: conciergeState.messagesByRequest,
    });
    const deviceLeftovers = MARKERS.filter((marker) => deviceDump.includes(marker));

    expect(otherDump).toContain(OTHER_PET);
    expect(otherDump).toContain(OTHER_MED);
    expect({ accountLeftovers, deviceLeftovers }).toEqual({ accountLeftovers: [], deviceLeftovers: [] });
  });
});
