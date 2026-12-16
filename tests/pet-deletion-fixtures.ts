import mysql from "mysql2/promise";
import { appRouter } from "../server/routers";
import type { TrpcContext } from "../server/_core/context";

export const databaseUrl =
  process.env.DATABASE_URL ?? "mysql://petfolio@127.0.0.1:3306/petfolio";

export const ownerId = 41;
export const otherUserId = 42;

export const deletedPetLocalId = "pet-deleted";
export const keptPetLocalId = "pet-kept";
export const otherPetLocalId = "pet-other-account";

export const deletedDosage = "7.5 mg nightly";
export const deletedDoseNote = "gave with food";
export const deletedClinicPhone = "555-0148";
export const deletedClinicAddress = "14 Clinic Lane";
export const keptDosage = "2 mg sibling";
export const keptClinicPhone = "555-0170";
export const otherDosage = "4 mg other-account";
export const otherClinicPhone = "555-0199";

const when = new Date("2024-06-01T12:00:00.000Z");

export function createAuthContext(userId: number): TrpcContext {
  return {
    user: {
      id: userId,
      openId: `user-${userId}`,
      email: `user-${userId}@example.com`,
      name: `User ${userId}`,
      loginMethod: "manus",
      role: "user",
      createdAt: when,
      updatedAt: when,
      lastSignedIn: when,
    },
    req: {
      protocol: "https",
      hostname: "localhost",
      headers: {},
    } as TrpcContext["req"],
    res: {
      clearCookie: () => undefined,
    } as TrpcContext["res"],
  };
}

export function callerFor(userId: number) {
  return appRouter.createCaller(createAuthContext(userId));
}

export async function resetPetTables(): Promise<void> {
  const connection = await mysql.createConnection(databaseUrl);
  try {
    await connection.query("SET FOREIGN_KEY_CHECKS = 0");
    for (const table of [
      "medications",
      "vetProviders",
      "weightHistory",
      "reminders",
      "vaccinations",
      "petDocuments",
      "pets",
    ]) {
      await connection.query(`DELETE FROM \`${table}\``);
    }
    await connection.query("SET FOREIGN_KEY_CHECKS = 1");
  } finally {
    await connection.end();
  }
}

async function seedAccount(
  userId: number,
  pets: Array<{
    localId: string;
    name: string;
    medication?: { localId: string; dosage: string; doseNote?: string };
    provider?: { localId: string; phone: string; address: string };
    withOtherRecords?: boolean;
  }>,
): Promise<void> {
  const caller = callerFor(userId);
  for (const pet of pets) {
    await caller.pets.upsert({
      localId: pet.localId,
      name: pet.name,
      species: "dog",
      breed: "mix",
    });
    if (pet.medication) {
      await caller.medications.upsert({
        localId: pet.medication.localId,
        petLocalId: pet.localId,
        name: "Carprofen",
        dosage: pet.medication.dosage,
        frequency: "once_daily",
        instructions: "with food",
        startDate: when,
        isOngoing: true,
        doseLog: pet.medication.doseNote
          ? [
              {
                id: `dose-${pet.medication.localId}`,
                medicationId: pet.medication.localId,
                takenAt: when.toISOString(),
                notes: pet.medication.doseNote,
              },
            ]
          : [],
      });
    }
    if (pet.provider) {
      await caller.providers.upsert({
        localId: pet.provider.localId,
        petLocalId: pet.localId,
        clinicName: "River Clinic",
        phone: pet.provider.phone,
        address: pet.provider.address,
        providerType: "primary_vet",
      });
    }
    if (pet.withOtherRecords) {
      await caller.documents.upsert({
        petLocalId: pet.localId,
        localId: `doc-${pet.localId}`,
        title: "Lab panel",
        category: "lab_results",
        date: when,
        notes: "deleted-with-pet",
      });
      await caller.vaccinations.upsert({
        petLocalId: pet.localId,
        localId: `vax-${pet.localId}`,
        name: "Rabies",
        dateAdministered: when,
      });
      await caller.reminders.upsert({
        petLocalId: pet.localId,
        localId: `rem-${pet.localId}`,
        title: "Refill",
        date: when,
      });
      await caller.weight.add({
        petLocalId: pet.localId,
        localId: `wt-${pet.localId}`,
        weight: "12.50",
        weightUnit: "lb",
        date: when,
      });
    }
  }
}

/** Signed-in owner stores two pets; another account stores its own pet. */
export async function seedAccounts(): Promise<void> {
  await resetPetTables();
  await seedAccount(ownerId, [
    {
      localId: deletedPetLocalId,
      name: "Moss",
      medication: {
        localId: "med-deleted",
        dosage: deletedDosage,
        doseNote: deletedDoseNote,
      },
      provider: {
        localId: "prov-deleted",
        phone: deletedClinicPhone,
        address: deletedClinicAddress,
      },
      withOtherRecords: true,
    },
    {
      localId: keptPetLocalId,
      name: "Birch",
      medication: { localId: "med-kept", dosage: keptDosage },
      provider: {
        localId: "prov-kept",
        phone: keptClinicPhone,
        address: "70 Kept Street",
      },
    },
  ]);
  await seedAccount(otherUserId, [
    {
      localId: otherPetLocalId,
      name: "Other",
      medication: { localId: "med-other", dosage: otherDosage },
      provider: {
        localId: "prov-other",
        phone: otherClinicPhone,
        address: "99 Other Road",
      },
    },
  ]);
}

export function textOf(value: unknown): string {
  return JSON.stringify(value);
}
