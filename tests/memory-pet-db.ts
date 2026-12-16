/**
 * In-memory stand-in for the MySQL calls in server/db.ts.
 * Row ownership follows the userId argument those functions persist:
 * upserts store the caller-supplied userId, and getUserSyncData returns
 * only rows with that userId. It does not add an extra ownership check.
 */
import type { User } from "../drizzle/schema";

type Row = Record<string, unknown> & { id: number; userId: number; localId?: string };

const tables = {
  pets: [] as Row[],
  documents: [] as Row[],
  vaccinations: [] as Row[],
  reminders: [] as Row[],
  weightHistory: [] as Row[],
  providers: [] as Row[],
  medications: [] as Row[],
};

let users: User[] = [];
const nextId: Record<keyof typeof tables, number> = {
  pets: 1,
  documents: 1,
  vaccinations: 1,
  reminders: 1,
  weightHistory: 1,
  providers: 1,
  medications: 1,
};

function clone<T>(value: T): T {
  return structuredClone(value);
}

function insert(table: keyof typeof tables, row: Omit<Row, "id">): number {
  const id = nextId[table]++;
  tables[table].push({ ...row, id });
  return id;
}

function findOwned(table: keyof typeof tables, userId: number, localId: string) {
  return tables[table].find((row) => row.userId === userId && row.localId === localId);
}

export function resetMemoryPetDb(seedUsers: User[]) {
  for (const key of Object.keys(tables) as (keyof typeof tables)[]) {
    tables[key] = [];
    nextId[key] = 1;
  }
  users = seedUsers.map((user) => clone(user));
}

export async function getUserByOpenId(openId: string) {
  return users.find((user) => user.openId === openId);
}

export async function upsertUser(user: { openId: string; lastSignedIn?: Date; name?: string | null; email?: string | null; loginMethod?: string | null; role?: "user" | "admin" }) {
  const existing = users.find((row) => row.openId === user.openId);
  if (!existing) return;
  if (user.lastSignedIn) existing.lastSignedIn = user.lastSignedIn;
  existing.updatedAt = new Date();
}

export async function getPetByLocalId(userId: number, localId: string) {
  const pet = findOwned("pets", userId, localId);
  return pet ? clone(pet) : undefined;
}

export async function upsertPet(userId: number, data: Record<string, unknown>) {
  const localId = String(data.localId);
  const existing = findOwned("pets", userId, localId);
  if (existing) {
    Object.assign(existing, data, { userId });
    return existing.id;
  }
  return insert("pets", { ...data, userId, localId });
}

export async function getPetDbId(userId: number, petLocalId: string) {
  const pet = findOwned("pets", userId, petLocalId);
  if (!pet) throw new Error(`Pet not found: ${petLocalId}`);
  return pet.id;
}

async function upsertChild(
  table: keyof typeof tables,
  userId: number,
  petLocalId: string,
  data: Record<string, unknown>,
) {
  const pet = findOwned("pets", userId, petLocalId);
  if (!pet) throw new Error("Pet not found");
  const localId = String(data.localId);
  const existing = findOwned(table, userId, localId);
  if (existing) {
    Object.assign(existing, data, { userId, petId: pet.id });
    return existing.id;
  }
  return insert(table, { ...data, userId, petId: pet.id, localId });
}

export async function upsertDocument(userId: number, petLocalId: string, data: Record<string, unknown>) {
  return upsertChild("documents", userId, petLocalId, data);
}

export async function upsertVaccination(userId: number, petLocalId: string, data: Record<string, unknown>) {
  return upsertChild("vaccinations", userId, petLocalId, data);
}

export async function upsertReminder(userId: number, petLocalId: string, data: Record<string, unknown>) {
  return upsertChild("reminders", userId, petLocalId, data);
}

export async function addWeightEntry(userId: number, petLocalId: string, data: Record<string, unknown>) {
  const pet = findOwned("pets", userId, petLocalId);
  if (!pet) throw new Error("Pet not found");
  const localId = String(data.localId);
  const existing = findOwned("weightHistory", userId, localId);
  if (existing) return existing.id;
  return insert("weightHistory", { ...data, userId, petId: pet.id, localId });
}

export async function upsertProvider(userId: number, data: Record<string, unknown>) {
  const localId = String(data.localId);
  const existing = findOwned("providers", userId, localId);
  if (existing) {
    Object.assign(existing, data, { userId });
    return existing.id;
  }
  return insert("providers", { ...data, userId, localId });
}

export async function upsertMedication(userId: number, data: Record<string, unknown>) {
  const localId = String(data.localId);
  const existing = findOwned("medications", userId, localId);
  if (existing) {
    Object.assign(existing, data, { userId });
    return existing.id;
  }
  return insert("medications", { ...data, userId, localId });
}

export async function getUserSyncData(userId: number) {
  const owned = (table: keyof typeof tables) =>
    tables[table].filter((row) => row.userId === userId).map((row) => clone(row));
  return {
    pets: owned("pets"),
    documents: owned("documents"),
    vaccinations: owned("vaccinations"),
    reminders: owned("reminders"),
    weightHistory: owned("weightHistory"),
    providers: owned("providers"),
    medications: owned("medications"),
  };
}
