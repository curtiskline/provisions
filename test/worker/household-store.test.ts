import { runInDurableObject } from "cloudflare:test";
import { aroundEach } from "vitest";
import { HouseholdStore, type SqlLike } from "../../worker/household-store.ts";
import { describeServerStoreContract } from "../shared/server-store-contract.ts";
import { describeStoreContract } from "../shared/store-contract.ts";
import { freshHousehold } from "./helpers.ts";

// The contract suites build their store synchronously, but a Durable Object's storage may only be
// used from inside that object's own context (anything else fails with "Cannot perform I/O on behalf
// of a different Durable Object"). So each suite test is run INSIDE a fresh object: aroundEach wraps
// the test function in runInDurableObject, and the factory hands back a store over that object's
// storage. The suites' own assertions run unchanged.
let storage: DurableObjectStorage;

aroundEach(async (runTest) => {
  await runInDurableObject(freshHousehold(), async (_instance, state) => {
    storage = state.storage;
    await runTest();
  });
});

const makeStore = () =>
  new HouseholdStore(storage.sql as unknown as SqlLike, (fn) => storage.transactionSync(fn));

describeStoreContract("SQL", makeStore);
describeServerStoreContract("SQL", makeStore);
