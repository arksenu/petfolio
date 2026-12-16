import type { User } from "../drizzle/schema";

/**
 * Persistence stand-in for the MySQL driver. Rows keep the userId the real
 * route handlers pass in, which is the same value server/db.ts writes on insert.
 */
export const ATTACKER_OPEN_ID = "attacker-open-id";

type PetRow = {
  id: number;
  userId: number;
  localId: string;
  name: string;
  species: string;
  [key: string]: unknown;
};

type OwnedRow = {
  id: number;
  userId: number;
  localId: string;
  [key: string]: unknown;
};

const users = new Map<string, User>();
const pets: PetRow[] = [];
const documents: OwnedRow[] = [];
const vaccinations: OwnedRow[] = [];
const medications: OwnedRow[] = [];
let nextId = 1;

export function resetStore(): void {
  users.clear();
  pets.length = 0;
  documents.length = 0;
  vaccinations.length = 0;
  medications.length = 0;
  nextId = 1;
  users.set(ATTACKER_OPEN_ID, {
    id: nextId++,
    openId: ATTACKER_OPEN_ID,
    name: "Attacker",
    email: "attacker@example.com",
    loginMethod: "google",
    role: "user",
    createdAt: new Date(),
    updatedAt: new Date(),
    lastSignedIn: new Date(),
  });
}

export async function getUserByOpenId(openId: string): Promise<User | undefined> {
  return users.get(openId);
}

export async function upsertUser(user: {
  openId: string;
  name?: string | null;
  email?: string | null;
  loginMethod?: string | null;
  role?: "user" | "admin";
  lastSignedIn?: Date;
}): Promise<void> {
  const existing = users.get(user.openId);
  if (!existing) {
    users.set(user.openId, {
      id: nextId++,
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
  existing.updatedAt = new Date();
}

function petFor(userId: number, localId: string): PetRow | undefined {
  return pets.find((pet) => pet.userId === userId && pet.localId === localId);
}

export async function upsertPet(
  userId: number,
  data: { localId: string; name: string; species: string; [key: string]: unknown },
): Promise<number> {
  const existing = petFor(userId, data.localId);
  if (existing) {
    Object.assign(existing, data, { userId });
    return existing.id;
  }
  const row: PetRow = { ...data, id: nextId++, userId, localId: data.localId, name: data.name, species: data.species };
  pets.push(row);
  return row.id;
}

export async function getUserPets(userId: number): Promise<PetRow[]> {
  return pets.filter((pet) => pet.userId === userId);
}

export async function getPetDbId(userId: number, petLocalId: string): Promise<number> {
  const pet = petFor(userId, petLocalId);
  if (!pet) {
    throw new Error(`Pet not found: ${petLocalId}`);
  }
  return pet.id;
}

export async function upsertDocument(
  userId: number,
  petLocalId: string,
  data: { localId: string; [key: string]: unknown },
): Promise<number> {
  const pet = petFor(userId, petLocalId);
  if (!pet) throw new Error("Pet not found");
  const existing = documents.find((row) => row.userId === userId && row.localId === data.localId);
  if (existing) {
    Object.assign(existing, data, { userId, petId: pet.id });
    return existing.id;
  }
  const row: OwnedRow = { ...data, id: nextId++, userId, petId: pet.id, localId: data.localId };
  documents.push(row);
  return row.id;
}

export async function upsertVaccination(
  userId: number,
  petLocalId: string,
  data: { localId: string; [key: string]: unknown },
): Promise<number> {
  const pet = petFor(userId, petLocalId);
  if (!pet) throw new Error("Pet not found");
  const existing = vaccinations.find((row) => row.userId === userId && row.localId === data.localId);
  if (existing) {
    Object.assign(existing, data, { userId, petId: pet.id });
    return existing.id;
  }
  const row: OwnedRow = { ...data, id: nextId++, userId, petId: pet.id, localId: data.localId };
  vaccinations.push(row);
  return row.id;
}

export async function upsertMedication(
  userId: number,
  data: { localId: string; [key: string]: unknown },
): Promise<number> {
  const existing = medications.find((row) => row.userId === userId && row.localId === data.localId);
  if (existing) {
    Object.assign(existing, data, { userId });
    return existing.id;
  }
  const row: OwnedRow = { ...data, id: nextId++, userId, localId: data.localId };
  medications.push(row);
  return row.id;
}

export async function getUserSyncData(userId: number) {
  return {
    pets: pets.filter((row) => row.userId === userId),
    documents: documents.filter((row) => row.userId === userId),
    vaccinations: vaccinations.filter((row) => row.userId === userId),
    reminders: [],
    weightHistory: [],
    providers: [],
    medications: medications.filter((row) => row.userId === userId),
  };
}
