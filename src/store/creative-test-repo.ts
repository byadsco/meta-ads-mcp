import type { Firestore } from "@google-cloud/firestore";
import { getFirestore, isFirestoreEnabled } from "./firestore.js";

/**
 * Creative tests (SPLIT_TEST_V2) created through this server, per tenant.
 * Meta lists them nowhere through the API (measured 2026-12-06), so this is
 * the only way to find one again without its ID. Only IDs are kept; the test
 * itself is always read back from Meta with the caller's own token.
 *
 * Layout: users/{fbUserId}/creative_tests/{studyId}
 */

const USERS_COLLECTION = "users";
const SUBCOLLECTION = "creative_tests";

export interface CreativeTestEntry {
  studyId: string;
  accountId: string;
  campaignId: string;
  adSetId: string;
  createdAt: number;
}

export interface CreativeTestRepo {
  record(tenant: string, entry: CreativeTestEntry): Promise<void>;
  /** Newest first. */
  list(tenant: string, accountId: string): Promise<CreativeTestEntry[]>;
  remove(tenant: string, studyId: string): Promise<void>;
}

const newestFirst = (entries: CreativeTestEntry[]) => entries.sort((a, b) => b.createdAt - a.createdAt);

export class InMemoryCreativeTestRepo implements CreativeTestRepo {
  private readonly tenants = new Map<string, Map<string, CreativeTestEntry>>();

  async record(tenant: string, entry: CreativeTestEntry): Promise<void> {
    const own = this.tenants.get(tenant) ?? new Map<string, CreativeTestEntry>();
    own.set(entry.studyId, { ...entry });
    this.tenants.set(tenant, own);
  }

  async list(tenant: string, accountId: string): Promise<CreativeTestEntry[]> {
    return newestFirst([...(this.tenants.get(tenant)?.values() ?? [])].filter((e) => e.accountId === accountId).map((e) => ({ ...e })));
  }

  async remove(tenant: string, studyId: string): Promise<void> {
    this.tenants.get(tenant)?.delete(studyId);
  }
}

export class FirestoreCreativeTestRepo implements CreativeTestRepo {
  constructor(private readonly db: Firestore) {}

  private tests(tenant: string) {
    return this.db.collection(USERS_COLLECTION).doc(tenant).collection(SUBCOLLECTION);
  }

  async record(tenant: string, entry: CreativeTestEntry): Promise<void> {
    await this.tests(tenant).doc(entry.studyId).set(entry);
  }

  // One equality filter needs no composite index; a tenant has few tests per account, so they are sorted here.
  async list(tenant: string, accountId: string): Promise<CreativeTestEntry[]> {
    const snap = await this.tests(tenant).where("accountId", "==", accountId).get();
    return newestFirst(snap.docs.map((d) => d.data() as CreativeTestEntry));
  }

  async remove(tenant: string, studyId: string): Promise<void> {
    await this.tests(tenant).doc(studyId).delete();
  }
}

let cachedRepo: CreativeTestRepo | undefined;

export function getCreativeTestRepo(): CreativeTestRepo {
  cachedRepo ??= isFirestoreEnabled() ? new FirestoreCreativeTestRepo(getFirestore()) : new InMemoryCreativeTestRepo();
  return cachedRepo;
}

export function configureCreativeTestRepoForTests(repo: CreativeTestRepo | undefined): void {
  cachedRepo = repo;
}
