import "fake-indexeddb/auto";
import { afterEach } from "vitest";
import { countImmediateTasks, resetIdle } from "./helpers.ts";

countImmediateTasks();
afterEach(resetIdle);
