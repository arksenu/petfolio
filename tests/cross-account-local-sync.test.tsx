import React, { act } from "react";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "../drizzle/schema";
import { PetProvider, usePetStore } from "../lib/pet-store";
import { resetMemoryPetDb } from "./memory-pet-db";
import { cloudCallerFor, setClientSession } from "./session-bridge";

vi.mock("expo-notifications", () => ({
  setNotificationHandler: () => {},
  scheduleNotificationAsync: async () => "notification",
  cancelScheduledNotificationAsync: async () => {},
  getAllScheduledNotificationsAsync: async () => [],
  cancelAllScheduledNotificationsAsync: async () => {},
}));

vi.mock("react-native", () => ({
  Platform: {
    OS: "web",
    select: (spec: Record<string, unknown>) => spec.web,
  },
}));

vi.mock("../server/db", async () => import("./memory-pet-db"));

vi.mock("@/hooks/use-auth", async () => {
  const ReactMod = await import("react");
  const bridge = await import("./session-bridge");
  return {
    useAuth: () => {
      const [, setTick] = ReactMod.useState(0);
      ReactMod.useEffect(() => {
        const listener = () => setTick((value) => value + 1);
        bridge.authListeners.add(listener);
        return () => {
          bridge.authListeners.delete(listener);
        };
      }, []);
      return {
        user: bridge.authUser,
        loading: false,
        error: null,
        isAuthenticated: Boolean(bridge.authUser),
        refresh: async () => {},
        logout: async () => {
          bridge.setClientSession(null, null);
        },
        setUser: () => {},
      };
    },
  };
});

vi.mock("@/lib/trpc", async () => {
  const { appRouter: router } = await import("../server/routers");
  const bridge = await import("./session-bridge");

  async function call(path: string[], input: unknown) {
    const ctx = await bridge.callerContext();
    const caller = router.createCaller(ctx) as Record<string, unknown>;
    let node: unknown = caller;
    for (const part of path) {
      node = (node as Record<string, unknown>)[part];
    }
    if (typeof node !== "function") {
      throw new Error(`No procedure at ${path.join(".")}`);
    }
    return (node as (value: unknown) => Promise<unknown>)(input);
  }

  function procedure(path: string[]) {
    return new Proxy(function () {}, {
      get(_target, prop) {
        if (prop === "useQuery") {
          return (input?: unknown) => ({
            data: undefined,
            isLoading: false,
            isFetching: false,
            refetch: async () => ({ data: await call(path, input) }),
          });
        }
        if (prop === "useMutation") {
          return () => ({
            mutateAsync: (input: unknown) => call(path, input),
          });
        }
        if (typeof prop !== "string") return undefined;
        return procedure([...path, prop]);
      },
    });
  }

  return {
    trpc: procedure([]),
    createTRPCClient: () => procedure([]),
  };
});

const VICTIM_NAME = "VictimPetNala";
const VICTIM_CHIP = "chip-victim-981237";
const VICTIM_CLINIC = "Victim Clinic North";
const VICTIM_CLINIC_NOTE = "victim-clinic-note-kidney";
const VICTIM_DOC_NOTE = "victim-lab-note-anemia";
const VICTIM_VAX_NOTE = "victim-rabies-lot-note";
const VICTIM_MED = "VictimMedApoquel";
const VICTIM_MED_INSTRUCTION = "victim-give-with-food";
const VICTIM_WEIGHT_NOTE = "victim-weight-note-march";
const VICTIM_REMINDER = "VictimReminderHeartworm";
const ATTACKER_PET = "AttackerPetMilo";

const victimUser: User = {
  id: 11,
  openId: "victim-open",
  name: "Victim",
  email: "victim@example.com",
  loginMethod: "google",
  role: "user",
  createdAt: new Date("2024-01-01T00:00:00Z"),
  updatedAt: new Date("2024-01-01T00:00:00Z"),
  lastSignedIn: new Date("2024-01-01T00:00:00Z"),
};

const attackerUser: User = {
  id: 22,
  openId: "attacker-open",
  name: "Attacker",
  email: "attacker@example.com",
  loginMethod: "google",
  role: "user",
  createdAt: new Date("2024-02-01T00:00:00Z"),
  updatedAt: new Date("2024-02-01T00:00:00Z"),
  lastSignedIn: new Date("2024-02-01T00:00:00Z"),
};

type StoreApi = {
  state: {
    pets: Array<{
      id: string;
      name: string;
      species: "dog";
      breed: string;
      dateOfBirth?: string;
      weight?: number;
      weightUnit?: "lb" | "kg";
      microchipNumber?: string;
      photoUri?: string;
      vetProviders?: Array<{
        id: string;
        petId: string;
        clinicName: string;
        providerType: "primary_vet";
        notes?: string;
        createdAt: string;
        updatedAt: string;
      }>;
      createdAt: string;
      updatedAt: string;
    }>;
    documents: Array<{
      id: string;
      petId: string;
      title: string;
      category: "lab_results";
      fileUri: string;
      fileType?: "pdf";
      date: string;
      notes?: string;
      createdAt: string;
    }>;
    vaccinations: Array<{
      id: string;
      petId: string;
      name: string;
      dateAdministered: string;
      notes?: string;
      createdAt: string;
    }>;
    reminders: Array<{
      id: string;
      petId: string;
      title: string;
      date: string;
      isEnabled: boolean;
      createdAt: string;
    }>;
    weightHistory: Array<{
      id: string;
      petId: string;
      weight: number;
      weightUnit: "lb";
      date: string;
      notes?: string;
      createdAt: string;
    }>;
    medications: Array<{
      id: string;
      petId: string;
      name: string;
      dosage: string;
      frequency: "once_daily";
      instructions?: string;
      startDate: string;
      isOngoing: boolean;
      doseLog: Array<{ id: string; medicationId: string; takenAt: string }>;
      createdAt: string;
      updatedAt: string;
    }>;
    isLoading: boolean;
    isInitialized: boolean;
    isSyncing: boolean;
  };
  addPet: (pet: {
    name: string;
    species: "dog";
    breed: string;
    dateOfBirth?: string;
    weight?: number;
    weightUnit?: "lb";
    microchipNumber?: string;
  }) => Promise<{ id: string; name: string; microchipNumber?: string }>;
  updatePet: (pet: StoreApi["state"]["pets"][number]) => Promise<void>;
  addDocument: (doc: Omit<StoreApi["state"]["documents"][number], "id" | "createdAt">) => Promise<{ id: string }>;
  updateDocument: (doc: StoreApi["state"]["documents"][number]) => Promise<void>;
  addVaccination: (vax: Omit<StoreApi["state"]["vaccinations"][number], "id" | "createdAt">) => Promise<{ id: string }>;
  updateVaccination: (vax: StoreApi["state"]["vaccinations"][number]) => Promise<void>;
  addReminder: (reminder: Omit<StoreApi["state"]["reminders"][number], "id" | "createdAt">) => Promise<{ id: string }>;
  updateReminder: (reminder: StoreApi["state"]["reminders"][number]) => Promise<void>;
  toggleReminder: (id: string) => Promise<void>;
  addWeightEntry: (entry: Omit<StoreApi["state"]["weightHistory"][number], "id" | "createdAt">) => Promise<{ id: string }>;
  addMedication: (med: Omit<StoreApi["state"]["medications"][number], "id" | "createdAt" | "updatedAt" | "doseLog">) => Promise<{ id: string }>;
  updateMedication: (med: StoreApi["state"]["medications"][number]) => Promise<void>;
  logDose: (medicationId: string, skipped?: boolean, notes?: string) => Promise<void>;
  syncWithCloud: () => Promise<void>;
};

const latest: { store: StoreApi | null } = { store: null };

function Probe() {
  latest.store = usePetStore() as StoreApi;
  return null;
}

let root: Root | null = null;
let mountNode: HTMLDivElement | null = null;

async function settle() {
  const start = Date.now();
  let stable = 0;
  while (Date.now() - start < 4000) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const state = latest.store?.state;
    if (state?.isInitialized && !state.isLoading && !state.isSyncing) stable += 1;
    else stable = 0;
    if (stable >= 4) return;
  }
  throw new Error("pet store did not settle");
}

function mountStore() {
  mountNode = document.createElement("div");
  document.body.appendChild(mountNode);
  root = createRoot(mountNode);
  act(() => {
    root?.render(
      <React.Fragment>
        <PetProviderHost />
      </React.Fragment>,
    );
  });
}

function PetProviderHost() {
  return (
    <PetProvider>
      <Probe />
    </PetProvider>
  );
}

function unmountStore() {
  act(() => {
    root?.unmount();
  });
  mountNode?.remove();
  root = null;
  mountNode = null;
  latest.store = null;
}

async function signIn(user: User) {
  const { sdk } = await import("../server/_core/sdk");
  const token = await sdk.createSessionToken(user.openId, { name: user.name ?? user.openId });
  await act(async () => {
    setClientSession(user, token);
  });
}

async function run<T>(fn: (store: StoreApi) => Promise<T>) {
  let result!: T;
  await act(async () => {
    result = await fn(requireStore());
  });
  return result;
}

function storageHas(needle: string) {
  for (let i = 0; i < localStorage.length; i += 1) {
    const key = localStorage.key(i);
    if (key && (localStorage.getItem(key) ?? "").includes(needle)) return true;
  }
  return false;
}

async function waitForStorage(needle: string) {
  const start = Date.now();
  while (Date.now() - start < 3000) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    if (storageHas(needle)) return;
  }
  throw new Error(`local storage never received ${needle}`);
}

async function cloudFor(user: User) {
  const caller = await cloudCallerFor(user);
  return caller.sync.getData();
}

function cloudText(data: unknown) {
  return JSON.stringify(data);
}

async function seedVictimRecordsWhileLoggedOut() {
  setClientSession(null, null);
  mountStore();
  await settle();
  const pet = await run((store) => store.addPet({
    name: VICTIM_NAME,
    species: "dog",
    breed: "Collie",
    dateOfBirth: "2019-04-02T00:00:00.000Z",
    weight: 42,
    weightUnit: "lb",
    microchipNumber: VICTIM_CHIP,
  }));
  await run((store) => store.addDocument({
    petId: pet.id,
    title: "Bloodwork",
    category: "lab_results",
    fileUri: "file://victim-labs.pdf",
    fileType: "pdf",
    date: "2024-03-01T00:00:00.000Z",
    notes: VICTIM_DOC_NOTE,
  }));
  await run((store) => store.addVaccination({
    petId: pet.id,
    name: "Rabies",
    dateAdministered: "2024-03-01T00:00:00.000Z",
    notes: VICTIM_VAX_NOTE,
  }));
  await run((store) => store.addMedication({
    petId: pet.id,
    name: VICTIM_MED,
    dosage: "16mg",
    frequency: "once_daily",
    instructions: VICTIM_MED_INSTRUCTION,
    startDate: "2024-03-01T00:00:00.000Z",
    isOngoing: true,
  }));
  await run((store) => store.addWeightEntry({
    petId: pet.id,
    weight: 42,
    weightUnit: "lb",
    date: "2024-03-01T00:00:00.000Z",
    notes: VICTIM_WEIGHT_NOTE,
  }));
  await run((store) => store.addReminder({
    petId: pet.id,
    title: VICTIM_REMINDER,
    date: "2025-03-01T00:00:00.000Z",
    isEnabled: true,
  }));
  const loaded = latest.store?.state.pets.find((item) => item.id === pet.id);
  if (!loaded || !latest.store) throw new Error("seeded pet missing from state");
  await run((store) => store.updatePet({
    ...loaded,
    vetProviders: [
      {
        id: "victim-clinic-1",
        petId: pet.id,
        clinicName: VICTIM_CLINIC,
        providerType: "primary_vet",
        notes: VICTIM_CLINIC_NOTE,
        createdAt: "2024-03-01T00:00:00.000Z",
        updatedAt: "2024-03-01T00:00:00.000Z",
      },
    ],
  }));
  await waitForStorage(VICTIM_CHIP);
  await waitForStorage(VICTIM_MED);
  await waitForStorage(VICTIM_DOC_NOTE);
  return pet.id;
}

function requireStore() {
  const store = latest.store;
  if (!store) throw new Error("store missing");
  return store;
}

describe("cross-account local pet sync", () => {
  beforeEach(() => {
    localStorage.clear();
    resetMemoryPetDb([victimUser, attackerUser]);
    setClientSession(null, null);
    latest.store = null;
  });

  afterEach(() => {
    unmountStore();
    localStorage.clear();
  });

  it("still uploads a pet created by the signed-in account", async () => {
    await signIn(attackerUser);
    mountStore();
    await settle();
    await run((store) =>
      store.addPet({
        name: ATTACKER_PET,
        species: "dog",
        breed: "Beagle",
        weightUnit: "lb",
      }),
    );
    const cloud = await cloudFor(attackerUser);
    expect(cloudText(cloud.pets)).toContain(ATTACKER_PET);
    expect(cloud.pets.every((pet) => pet.userId === attackerUser.id)).toBe(true);
  });

  it("does not copy leftover medical records into the next account when that account saves the pet", async () => {
    await seedVictimRecordsWhileLoggedOut();
    unmountStore();
    await signIn(attackerUser);
    mountStore();
    await settle();

    const pet = requireStore().state.pets.find((item) => item.microchipNumber === VICTIM_CHIP);
    if (pet) {
      await run((store) => store.updatePet({ ...pet, name: pet.name }));
    }

    const cloud = await cloudFor(attackerUser);
    const serialized = cloudText(cloud);
    expect(serialized).not.toContain(VICTIM_CHIP);
    expect(serialized).not.toContain(VICTIM_NAME);
    expect(serialized).not.toContain(VICTIM_CLINIC_NOTE);

    localStorage.clear();
    unmountStore();
    mountStore();
    await settle();
    const restored = cloudText(requireStore().state.pets);
    expect(restored).not.toContain(VICTIM_CHIP);
    expect(restored).not.toContain(VICTIM_NAME);
  });

  it("does not copy leftover records when the next account adds a weight entry", async () => {
    const petId = await seedVictimRecordsWhileLoggedOut();
    unmountStore();
    await signIn(attackerUser);
    mountStore();
    await settle();

    const pet = requireStore().state.pets.find((item) => item.id === petId);
    if (pet) {
      await run((store) =>
        store.addWeightEntry({
          petId: pet.id,
          weight: 43,
          weightUnit: "lb",
          date: "2024-04-01T00:00:00.000Z",
        }),
      );
    }

    const serialized = cloudText(await cloudFor(attackerUser));
    expect(serialized).not.toContain(VICTIM_CHIP);
    expect(serialized).not.toContain(VICTIM_NAME);
    expect(serialized).not.toContain(VICTIM_WEIGHT_NOTE);
  });

  it("does not copy leftover medications, notes, or reminders through a full sync or a later save", async () => {
    const petId = await seedVictimRecordsWhileLoggedOut();
    unmountStore();
    await signIn(attackerUser);
    mountStore();
    await settle();
    const store = requireStore();
    const pet = store.state.pets.find((item) => item.id === petId);
    if (pet) {
      await run((current) => current.syncWithCloud());
      const document = requireStore().state.documents.find((item) => item.petId === pet.id);
      const vaccination = requireStore().state.vaccinations.find((item) => item.petId === pet.id);
      const medication = requireStore().state.medications.find((item) => item.petId === pet.id);
      const reminder = requireStore().state.reminders.find((item) => item.petId === pet.id);
      if (document) await run((current) => current.updateDocument(document));
      if (vaccination) await run((current) => current.updateVaccination(vaccination));
      if (medication) {
        await run((current) => current.updateMedication(medication));
        await run((current) => current.logDose(medication.id, false));
      }
      if (reminder) {
        await run((current) => current.updateReminder(reminder));
        await run((current) => current.toggleReminder(reminder.id));
      }
    }

    const serialized = cloudText(await cloudFor(attackerUser));
    expect(serialized).not.toContain(VICTIM_CHIP);
    expect(serialized).not.toContain(VICTIM_DOC_NOTE);
    expect(serialized).not.toContain(VICTIM_VAX_NOTE);
    expect(serialized).not.toContain(VICTIM_MED);
    expect(serialized).not.toContain(VICTIM_MED_INSTRUCTION);
    expect(serialized).not.toContain(VICTIM_WEIGHT_NOTE);
    expect(serialized).not.toContain(VICTIM_REMINDER);
    expect(serialized).not.toContain(VICTIM_CLINIC);
  });

  it("does not keep the previous account's records after sign-out that leaves local data", async () => {
    await signIn(victimUser);
    mountStore();
    await settle();
    const created = await run((store) =>
      store.addPet({
        name: VICTIM_NAME,
        species: "dog",
        breed: "Collie",
        microchipNumber: VICTIM_CHIP,
        weightUnit: "lb",
      }),
    );
    await run((store) => store.addMedication({
      petId: created.id,
      name: VICTIM_MED,
      dosage: "16mg",
      frequency: "once_daily",
      instructions: VICTIM_MED_INSTRUCTION,
      startDate: "2024-03-01T00:00:00.000Z",
      isOngoing: true,
    }));
    await waitForStorage(VICTIM_CHIP);

    const victimCloud = cloudText(await cloudFor(victimUser));
    expect(victimCloud).toContain(VICTIM_CHIP);

    setClientSession(null, null);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
    });
    await signIn(attackerUser);
    await settle();

    const pet = requireStore().state.pets.find((item) => item.microchipNumber === VICTIM_CHIP);
    const medication = requireStore().state.medications.find((item) => item.name === VICTIM_MED);
    if (pet) {
      await run((store) => store.updatePet({ ...pet, name: pet.name }));
    }
    if (medication) {
      await run((store) => store.logDose(medication.id, false));
    }

    const attackerCloud = cloudText(await cloudFor(attackerUser));
    expect(attackerCloud).not.toContain(VICTIM_CHIP);
    expect(attackerCloud).not.toContain(VICTIM_MED);
    expect(attackerCloud).not.toContain(VICTIM_MED_INSTRUCTION);
  });
});
