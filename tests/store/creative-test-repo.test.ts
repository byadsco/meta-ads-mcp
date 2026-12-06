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
  const queries: Array<{ field: string; direction: string; limit: number }> = [];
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
            orderBy: (field: keyof CreativeTestEntry, direction: string) => ({
              limit: (limit: number) => ({
                get: async () => {
                  queries.push({ field, direction, limit });
                  const docs = [...written.entries()]
                    .filter(([key]) => key.startsWith(prefix))
                    .map(([, doc]) => doc)
                    .sort((a, b) => (direction === "desc" ? Number(b[field]) - Number(a[field]) : Number(a[field]) - Number(b[field])))
                    .slice(0, limit)
                    .map((doc) => ({ data: () => doc }));
                  return { docs };
                },
              }),
            }),
          };
        },
      }),
    }),
  };
  return { db, written, queries };
}

function behavesAsRegistry(make: () => CreativeTestRepo) {
  it("gives a tenant's newest tests across its accounts, newest first, no more than asked", async () => {
    const repo = make();
    await repo.record("user-1", entry("9001", "act_3001", 100));
    await repo.record("user-1", entry("9002", "act_3001", 300));
    await repo.record("user-1", entry("9003", "act_3002", 200));
    expect((await repo.newest("user-1", 10)).map((e) => e.studyId)).toEqual(["9002", "9003", "9001"]);
    expect((await repo.newest("user-1", 2)).map((e) => e.studyId)).toEqual(["9002", "9003"]);
  });

  it("never gives another tenant's tests", async () => {
    const repo = make();
    await repo.record("user-1", entry("9001"));
    expect(await repo.newest("user-2", 10)).toEqual([]);
  });

  it("removes one test for its tenant only", async () => {
    const repo = make();
    await repo.record("user-1", entry("9001"));
    await repo.record("user-2", entry("9001"));
    await repo.remove("user-1", "9001");
    expect(await repo.newest("user-1", 10)).toEqual([]);
    expect((await repo.newest("user-2", 10)).map((e) => e.studyId)).toEqual(["9001"]);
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

    // One field ordered and a limit: Firestore's automatic index serves it, and no read goes past the limit.
    it("asks Firestore for no more than it needs, by creation time", async () => {
      const { db, queries } = fakeFirestore();
      await new FirestoreCreativeTestRepo(db as never).newest("user-1", 201);
      expect(queries).toEqual([{ field: "createdAt", direction: "desc", limit: 201 }]);
    });
  });

  it("uses the in-memory registry when Firestore is off", () => {
    expect(getCreativeTestRepo()).toBeInstanceOf(InMemoryCreativeTestRepo);
  });
});
