import { afterEach, describe, expect, it } from "vitest";
import {
  FirestoreCreativeTestRepo,
  InMemoryCreativeTestRepo,
  configureCreativeTestRepoForTests,
  getCreativeTestRepo,
  type CreativeTestEntry,
  type CreativeTestRepo,
} from "../../src/store/creative-test-repo.js";

const entry = (studyId: string, accountId = "act_3001", createdAt = 1000): CreativeTestEntry => ({
  studyId, accountId, campaignId: "4001", adSetId: "5001", createdAt,
});

function fakeFirestore() {
  const written = new Map<string, CreativeTestEntry>();
  const db = {
    collection: (c: string) => ({
      doc: (userId: string) => ({
        collection: (sub: string) => {
          const prefix = `${c}/${userId}/${sub}/`;
          return {
            doc: (id: string) => ({
              set: async (doc: CreativeTestEntry) => { written.set(prefix + id, doc); },
              delete: async () => { written.delete(prefix + id); },
            }),
            where: (field: keyof CreativeTestEntry, op: string, value: string) => ({
              get: async () => {
                expect(op).toBe("==");
                const docs = [...written.entries()]
                  .filter(([key, doc]) => key.startsWith(prefix) && doc[field] === value)
                  .map(([, doc]) => ({ data: () => doc }));
                return { docs };
              },
            }),
          };
        },
      }),
    }),
  };
  return { db, written };
}

function behavesAsRegistry(make: () => CreativeTestRepo) {
  it("lists a tenant's tests of one account, newest first", async () => {
    const repo = make();
    await repo.record("user-1", entry("9001", "act_3001", 100));
    await repo.record("user-1", entry("9002", "act_3001", 300));
    await repo.record("user-1", entry("9003", "act_3002", 200));
    expect((await repo.list("user-1", "act_3001")).map((e) => e.studyId)).toEqual(["9002", "9001"]);
  });

  it("never lists another tenant's tests", async () => {
    const repo = make();
    await repo.record("user-1", entry("9001"));
    expect(await repo.list("user-2", "act_3001")).toEqual([]);
  });

  it("removes one test for its tenant only", async () => {
    const repo = make();
    await repo.record("user-1", entry("9001"));
    await repo.record("user-2", entry("9001"));
    await repo.remove("user-1", "9001");
    expect(await repo.list("user-1", "act_3001")).toEqual([]);
    expect((await repo.list("user-2", "act_3001")).map((e) => e.studyId)).toEqual(["9001"]);
  });
}

describe("creative-test-repo", () => {
  afterEach(() => configureCreativeTestRepoForTests(undefined));

  describe("InMemoryCreativeTestRepo", () => behavesAsRegistry(() => new InMemoryCreativeTestRepo()));

  describe("FirestoreCreativeTestRepo", () => {
    behavesAsRegistry(() => new FirestoreCreativeTestRepo(fakeFirestore().db as never));

    it("keeps each test under its tenant: users/{tenant}/creative_tests/{study}", async () => {
      const { db, written } = fakeFirestore();
      await new FirestoreCreativeTestRepo(db as never).record("user-1", entry("9001"));
      expect([...written.keys()]).toEqual(["users/user-1/creative_tests/9001"]);
    });
  });

  it("uses the in-memory registry when Firestore is off", () => {
    expect(getCreativeTestRepo()).toBeInstanceOf(InMemoryCreativeTestRepo);
  });
});
