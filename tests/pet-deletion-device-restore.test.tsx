/** @vitest-environment jsdom */
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  callerFor,
  deletedClinicPhone,
  deletedDosage,
  deletedDoseNote,
  deletedPetLocalId,
  ownerId,
  seedAccounts,
} from "./pet-deletion-fixtures";

const storage = vi.hoisted(() => new Map<string, string>());

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => storage.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      storage.set(key, value);
    },
    removeItem: async (key: string) => {
      storage.delete(key);
    },
  },
}));

vi.mock("../lib/notifications", () => ({
  scheduleReminderNotification: async () => undefined,
  scheduleVaccinationWarnings: async () => undefined,
  cancelReminderNotifications: async () => undefined,
  cancelVaccinationNotifications: async () => undefined,
}));

vi.mock("../hooks/use-auth", () => ({
  useAuth: () => ({
    isAuthenticated: true,
    loading: false,
    user: { id: 41 },
  }),
}));

vi.mock("../lib/trpc", () => {
  const procedure = (run: (input: never) => Promise<unknown>) => ({
    useMutation: () => ({ mutateAsync: run }),
  });
  const call = async (path: string[], input?: unknown) => {
    const { appRouter } = await import("../server/routers");
    const { createAuthContext } = await import("./pet-deletion-fixtures");
    const caller = appRouter.createCaller(createAuthContext(41)) as unknown as Record<string, unknown>;
    let target: unknown = caller;
    for (const key of path) {
      target = (target as Record<string, unknown>)[key];
    }
    return (target as (value?: unknown) => Promise<unknown>)(input);
  };
  return {
    trpc: {
      sync: {
        getData: {
          useQuery: () => ({
            refetch: async () => ({ data: await call(["sync", "getData"]) }),
          }),
        },
      },
      pets: {
        upsert: procedure((input) => call(["pets", "upsert"], input)),
        delete: procedure((input) => call(["pets", "delete"], input)),
      },
      documents: {
        upsert: procedure((input) => call(["documents", "upsert"], input)),
        delete: procedure((input) => call(["documents", "delete"], input)),
      },
      vaccinations: {
        upsert: procedure((input) => call(["vaccinations", "upsert"], input)),
        delete: procedure((input) => call(["vaccinations", "delete"], input)),
      },
      reminders: {
        upsert: procedure((input) => call(["reminders", "upsert"], input)),
        delete: procedure((input) => call(["reminders", "delete"], input)),
      },
      weight: {
        add: procedure((input) => call(["weight", "add"], input)),
        delete: procedure((input) => call(["weight", "delete"], input)),
      },
      providers: {
        upsert: procedure((input) => call(["providers", "upsert"], input)),
        delete: procedure((input) => call(["providers", "delete"], input)),
      },
      medications: {
        upsert: procedure((input) => call(["medications", "upsert"], input)),
        delete: procedure((input) => call(["medications", "delete"], input)),
      },
    },
  };
});

import { PetProvider, usePetStore } from "../lib/pet-store";

type Store = ReturnType<typeof usePetStore>;

function Probe({ onStore }: { onStore: (store: Store) => void }) {
  onStore(usePetStore());
  return null;
}

async function mountStore(): Promise<{ root: Root; getStore: () => Store }> {
  let current: Store | null = null;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <PetProvider>
        <Probe onStore={(store) => { current = store; }} />
      </PetProvider>,
    );
  });
  return {
    root,
    getStore: () => {
      if (!current) throw new Error("pet store did not mount");
      return current;
    },
  };
}

async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
}

async function waitFor(predicate: () => boolean) {
  const started = Date.now();
  while (Date.now() - started < 4000) {
    await settle();
    if (predicate()) return;
  }
  throw new Error("timed out waiting for the pet store");
}

describe("pet deletion on device and later sign-in", () => {
  beforeEach(async () => {
    storage.clear();
    await seedAccounts();
  });

  it("deleting a pet drops its medication and dose log from the on-device store", async () => {
    const first = await mountStore();
    await waitFor(() => first.getStore().getMedicationsForPet(deletedPetLocalId).length === 1);
    expect(
      first.getStore().getPet(deletedPetLocalId)?.vetProviders?.some((provider) => provider.phone === deletedClinicPhone),
    ).toBe(true);

    await act(async () => {
      await first.getStore().deletePet(deletedPetLocalId);
    });
    await settle();

    expect(first.getStore().getPet(deletedPetLocalId)).toBeUndefined();
    expect(first.getStore().getMedicationsForPet(deletedPetLocalId)).toEqual([]);
    const medications = JSON.stringify(first.getStore().state.medications);
    expect(medications).not.toContain(deletedDosage);
    expect(medications).not.toContain(deletedDoseNote);

    await act(async () => {
      first.root.unmount();
    });

    const relaunch = await mountStore();
    await waitFor(() => relaunch.getStore().state.isInitialized && !relaunch.getStore().state.isSyncing);
    expect(relaunch.getStore().getMedicationsForPet(deletedPetLocalId)).toEqual([]);
    expect(JSON.stringify(relaunch.getStore().state.medications)).not.toContain(deletedDosage);

    await act(async () => {
      relaunch.root.unmount();
    });
  });

  it("a new sign-in does not restore the deleted pet's dosage, dose log, or clinic details", async () => {
    const session = await mountStore();
    await waitFor(() => session.getStore().getMedicationsForPet(deletedPetLocalId).length === 1);
    await act(async () => {
      await session.getStore().deletePet(deletedPetLocalId);
    });
    await settle();
    await act(async () => {
      session.root.unmount();
    });
    storage.clear();

    const signedInAgain = await mountStore();
    await waitFor(
      () =>
        signedInAgain.getStore().state.isInitialized &&
        !signedInAgain.getStore().state.isSyncing &&
        signedInAgain.getStore().state.pets.some((pet) => pet.id !== deletedPetLocalId),
    );
    const restored = JSON.stringify(signedInAgain.getStore().state);
    expect.soft(signedInAgain.getStore().getMedicationsForPet(deletedPetLocalId)).toEqual([]);
    expect.soft(restored).not.toContain(deletedDosage);
    expect.soft(restored).not.toContain(deletedDoseNote);
    expect.soft(restored).not.toContain(deletedClinicPhone);

    const synced = JSON.stringify(await callerFor(ownerId).sync.getData());
    expect.soft(synced).not.toContain(deletedDosage);
    expect.soft(synced).not.toContain(deletedDoseNote);
    expect.soft(synced).not.toContain(deletedClinicPhone);

    await act(async () => {
      signedInAgain.root.unmount();
    });
  });
});
