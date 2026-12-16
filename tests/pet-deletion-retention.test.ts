import { beforeEach, describe, expect, it } from "vitest";
import {
  callerFor,
  deletedClinicAddress,
  deletedClinicPhone,
  deletedDosage,
  deletedDoseNote,
  deletedPetLocalId,
  keptClinicPhone,
  keptDosage,
  keptPetLocalId,
  otherPetLocalId,
  otherClinicPhone,
  otherDosage,
  otherUserId,
  ownerId,
  seedAccounts,
  textOf,
} from "./pet-deletion-fixtures";

describe("pet deletion retention", () => {
  beforeEach(async () => {
    await seedAccounts();
    await callerFor(ownerId).pets.delete({ localId: deletedPetLocalId });
  });

  it("a later account sync does not return the deleted pet's medication or clinic details", async () => {
    const owner = callerFor(ownerId);
    const synced = await owner.sync.getData();
    const syncedText = textOf(synced);

    expect(synced.pets.map((pet) => pet.localId)).not.toContain(deletedPetLocalId);
    expect(synced.documents).toHaveLength(0);
    expect(synced.vaccinations).toHaveLength(0);
    expect(synced.reminders).toHaveLength(0);
    expect(synced.weightHistory).toHaveLength(0);

    expect(synced.pets.map((pet) => pet.localId)).toContain(keptPetLocalId);
    expect(syncedText).toContain(keptDosage);
    expect(syncedText).toContain(keptClinicPhone);

    expect(synced.medications.some((row) => row.petLocalId === deletedPetLocalId)).toBe(false);
    expect(synced.providers.some((row) => row.petLocalId === deletedPetLocalId)).toBe(false);
    expect(syncedText).not.toContain(deletedDosage);
    expect(syncedText).not.toContain(deletedDoseNote);
    expect(syncedText).not.toContain(deletedClinicPhone);
    expect(syncedText).not.toContain(deletedClinicAddress);
  });

  it("the deleted pet's clinic is not listed for that pet, and another account is unchanged", async () => {
    const owner = callerFor(ownerId);
    const other = callerFor(otherUserId);

    const clinicsForDeletedPet = await owner.providers.list({ petLocalId: deletedPetLocalId });
    expect.soft(clinicsForDeletedPet).toHaveLength(0);

    const ownerSync = textOf(await owner.sync.getData());
    expect.soft(ownerSync).not.toContain(otherDosage);
    expect.soft(ownerSync).not.toContain(otherClinicPhone);

    const otherSync = await other.sync.getData();
    const otherText = textOf(otherSync);
    expect.soft(otherSync.pets.map((pet) => pet.localId)).toContain(otherPetLocalId);
    expect.soft(otherText).toContain(otherDosage);
    expect.soft(otherText).toContain(otherClinicPhone);
    expect.soft(otherText).not.toContain(deletedDosage);
    expect.soft(otherText).not.toContain(deletedClinicPhone);
  });
});
