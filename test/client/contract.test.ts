// The two shared contract suites, run against the IndexedDB-backed store. Their factories are
// synchronous but opening is not, so the store is opened in beforeEach and the factory hands over
// the already-open store (a fresh database per test). The assertions are the shared ones.
import { beforeEach } from "vitest";
import type { LocalStore } from "../../src/data/store.ts";
import { describeClientStateContract } from "../shared/client-state-contract.ts";
import { describeStoreContract } from "../shared/store-contract.ts";
import { dbName, openStore } from "./helpers.ts";

let current: LocalStore;

beforeEach(async () => {
  current = await openStore(dbName());
});

describeStoreContract("LocalStore (IndexedDB)", () => current);
describeClientStateContract("LocalStore (IndexedDB)", () => current);
