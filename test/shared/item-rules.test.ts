import { describe, expect, it } from "vitest";
import { resolveItem } from "../../shared/items.ts";
import { MAX_NAME_LENGTH, matchKey } from "../../shared/normalize.ts";
import { applyOp, InvalidOperationError } from "../../shared/reducer.ts";
import { purchase } from "../../shared/status.ts";
import { assertItemInvariants, resolvedIn } from "./item-invariants.ts";
import { MemoryStore } from "./memory-store.ts";
import { addOf, applyAll, convergeOnSetup, interleavings, itemOf, op } from "./op-helpers.ts";

const A = "device-a";
const B = "device-b";
const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 24, 8, 0, 0);
const at = (hours: number) => T0 + hours * H;

/** Each arrival order of two ops, applied after `setup`; returns the final stores. */
function bothOrders(
  setup: ReturnType<typeof op.add>[],
  first: ReturnType<typeof op.add>,
  second: ReturnType<typeof op.add>,
) {
  const ab = applyAll([...setup, first, second]);
  const ba = applyAll([...setup, second, first]);
  assertItemInvariants(ab.snapshot());
  assertItemInvariants(ba.snapshot());
  return { ab, ba };
}

describe("creating items by typed name", () => {
  it("typed text with a new key creates an item, and the same key typed again resolves to it", () => {
    const store = applyAll([op.addTyped(A, at(0), "a1", "item-hummus", "Hummus")]);
    const state = store.snapshot();
    expect(itemOf(state, "item-hummus")).toMatchObject({
      name: "Hummus",
      key: "hummus",
      extraKeys: [],
      dontSuggest: false,
    });
    expect(addOf(state, "a1").itemId).toBe("item-hummus");
    // The lookup a phone uses for typed text, including the plural.
    expect(store.getKeyOwner(matchKey("hummus"))).toBe("item-hummus");
    expect(store.getKeyOwner(matchKey("HUMMUS "))).toBe("item-hummus");

    // Typed again by a phone that has the item: the add carries the ID and creates nothing new.
    applyAll([op.add(A, at(1), "a2", "item-hummus")], store);
    expect(store.snapshot().items).toHaveLength(1);
    assertItemInvariants(store.snapshot());
  });

  it("the shown name is trimmed and has inner whitespace collapsed", () => {
    const store = applyAll([op.addTyped(A, at(0), "a1", "item-oat", "  Oat   milk ")]);
    expect(itemOf(store.snapshot(), "item-oat").name).toBe("Oat milk");
  });

  it("both devices create an item with the same key offline: the first to arrive is the item, the other ID a pointer to it, in each order", () => {
    const fromA = op.addTyped(A, at(1), "a1", "item-a", "Avocado");
    const fromB = op.addTyped(B, at(1), "b1", "item-b", "avocados");
    const { ab, ba } = bothOrders([], fromA, fromB);

    const aFirst = ab.snapshot();
    expect(aFirst.items.map((i) => i.id)).toEqual(["item-a"]);
    expect(aFirst.pointers).toEqual([{ id: "item-b", target: "item-a" }]);
    expect(itemOf(aFirst, "item-a").name).toBe("Avocado");
    // Both adds land on the one item.
    expect(resolvedIn(aFirst, addOf(aFirst, "a1").itemId)).toBe("item-a");
    expect(resolvedIn(aFirst, addOf(aFirst, "b1").itemId)).toBe("item-a");

    const bFirst = ba.snapshot();
    expect(bFirst.items.map((i) => i.id)).toEqual(["item-b"]);
    expect(bFirst.pointers).toEqual([{ id: "item-a", target: "item-b" }]);
    expect(itemOf(bFirst, "item-b").name).toBe("avocados");
    expect(resolvedIn(bFirst, addOf(bFirst, "a1").itemId)).toBe("item-b");
  });

  it("anything the proposing device says later about a proposed-then-pointer ID still lands on the item", () => {
    const setup = [
      op.addTyped(A, at(1), "a1", "item-a", "Chips"),
      op.addTyped(B, at(1.1), "b1", "item-b", "chips"),
    ];
    const store = applyAll([
      ...setup,
      op.add(B, at(2), "b2", "item-b"),
      op.dontSuggest(B, at(3), "item-b", true),
      op.rename(B, at(4), "item-b", "Salty chips"),
    ]);
    const state = store.snapshot();
    expect(resolvedIn(state, addOf(state, "b2").itemId)).toBe("item-a");
    expect(itemOf(state, "item-a")).toMatchObject({ name: "Salty chips", dontSuggest: true });
    assertItemInvariants(state);
  });

  it("an add proposing an item ID that belongs to a different item is invalid and writes nothing", () => {
    const store = applyAll([op.addTyped(A, at(0), "a1", "item-milk", "Milk")]);
    const before = JSON.stringify(store.snapshot());
    expect(() => applyOp(store, op.addTyped(A, at(1), "a2", "item-milk", "Flour"))).toThrow(
      InvalidOperationError,
    );
    expect(JSON.stringify(store.snapshot())).toBe(before);
    // An ID that is a pointer to a different item is equally refused.
    applyAll([op.addTyped(B, at(2), "b1", "item-b", "milk")], store);
    expect(() => applyOp(store, op.addTyped(B, at(3), "b2", "item-b", "Flour"))).toThrow(
      InvalidOperationError,
    );
  });

  it("a proposal naming an item it already resolves to adds to it", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a1", "item-milk", "Milk"),
      op.addTyped(A, at(1), "a2", "item-milk", "milks"),
    ]);
    const state = store.snapshot();
    expect(state.items).toHaveLength(1);
    expect(state.adds).toHaveLength(2);
  });

  it("a typed add whose add ID exists changes nothing, even if the key is now free", () => {
    const add = op.addTyped(A, at(0), "a1", "item-milk", "Milk");
    const store = applyAll([add, op.rename(A, at(1), "item-milk", "Oat milk")]);
    const before = JSON.stringify(store.snapshot());
    expect(applyOp(store, add).outcome).toBe("no-effect");
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });
});

describe("rename", () => {
  it("replaces the key, keeps the item, and frees the old name", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a1", "item-milk", "Milk"),
      op.rename(A, at(1), "item-milk", "Oat milk"),
    ]);
    const state = store.snapshot();
    expect(itemOf(state, "item-milk")).toMatchObject({ name: "Oat milk", key: "oat milk" });
    expect(store.getKeyOwner("milk")).toBeUndefined();
    expect(store.getKeyOwner("oat milk")).toBe("item-milk");
    assertItemInvariants(state);
  });

  it("after Milk is renamed Oat milk, typed milk with no local match creates a new item", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a1", "item-milk", "Milk"),
      op.rename(A, at(1), "item-milk", "Oat milk"),
      op.addTyped(A, at(2), "a2", "item-new", "milk"),
    ]);
    const state = store.snapshot();
    expect(state.items.map((i) => i.id)).toEqual(["item-milk", "item-new"]);
    expect(itemOf(state, "item-new").name).toBe("milk");
    expect(state.pointers).toEqual([]);
    assertItemInvariants(state);
  });

  it("a change of capitalisation or spacing only changes the shown name", () => {
    const store = applyAll([op.addTyped(A, at(0), "a1", "item-oat", "oat milk")]);
    const result = applyOp(store, op.rename(A, at(1), "item-oat", "Oat  Milk"));
    expect(result).toEqual({ outcome: "applied", changed: [{ table: "item", id: "item-oat" }] });
    const state = store.snapshot();
    expect(itemOf(state, "item-oat")).toMatchObject({ name: "Oat Milk", key: "oat milk" });
    expect(state.keys).toEqual([["oat milk", "item-oat"]]);
  });

  it("a singular-to-plural rename keeps the key and changes the name", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a1", "item-av", "Avocado"),
      op.rename(A, at(1), "item-av", "Avocados"),
    ]);
    expect(itemOf(store.snapshot(), "item-av")).toMatchObject({ name: "Avocados", key: "avocado" });
  });

  it("a rename that meets an item of that name created meanwhile is not applied and names the owner (B syncs first)", () => {
    const setup = [op.addTyped(A, at(0), "a0", "item-x", "Crisps")];
    const rename = op.rename(A, at(1), "item-x", "Chips");
    const typed = op.addTyped(B, at(1.5), "b1", "item-b", "chips");
    const store = applyAll([...setup, typed]);
    const result = applyOp(store, rename);
    expect(result).toEqual({
      outcome: "not-applied",
      changed: [],
      reason: "name-taken",
      ownerItemId: "item-b",
    });
    const state = store.snapshot();
    expect(itemOf(state, "item-x").name).toBe("Crisps");
    expect(itemOf(state, "item-b").name).toBe("chips");
    assertItemInvariants(state);
    // The result is plain data.
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  it("the same two actions with A syncing first give one item named Chips and B's add lands on it", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a0", "item-x", "Crisps"),
      op.rename(A, at(1), "item-x", "Chips"),
    ]);
    const result = applyOp(store, op.addTyped(B, at(1.5), "b1", "item-b", "chips"));
    expect(result.changed).toEqual([
      { table: "pointer", id: "item-b" },
      { table: "add", id: "b1" },
    ]);
    const state = store.snapshot();
    expect(state.items.map((i) => i.id)).toEqual(["item-x"]);
    expect(itemOf(state, "item-x").name).toBe("Chips");
    expect(resolvedIn(state, addOf(state, "b1").itemId)).toBe("item-x");
    assertItemInvariants(state);
  });

  it("device A taps the tile for an item while B renames it: A's add lands on the renamed item in every order", () => {
    const { state } = convergeOnSetup(
      [op.addTyped(A, at(0), "a0", "item-milk", "Milk")],
      [[op.add(A, at(2), "a1", "item-milk")], [op.rename(B, at(2), "item-milk", "Oat milk")]],
    );
    expect(state.items.map((i) => i.id)).toEqual(["item-milk"]);
    expect(itemOf(state, "item-milk").name).toBe("Oat milk");
    expect(addOf(state, "a1").itemId).toBe("item-milk");
    assertItemInvariants(state);
  });

  it("concurrent renames of one item resolve to the later stamp and only the winning key remains, in every order", () => {
    const { state, orders } = convergeOnSetup(
      [op.addTyped(A, at(0), "a0", "item-x", "Flour")],
      [
        [op.rename(A, at(1), "item-x", "Plain flour")],
        [op.rename(B, at(2), "item-x", "Bread flour")],
      ],
    );
    expect(orders).toBe(2);
    expect(itemOf(state, "item-x")).toMatchObject({ name: "Bread flour", key: "bread flour" });
    expect(state.keys).toEqual([["bread flour", "item-x"]]);
  });

  it("an older rename does not replace a newer name", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a0", "item-x", "Flour"),
      op.rename(A, at(5), "item-x", "Plain flour"),
    ]);
    const result = applyOp(store, op.rename(B, at(3), "item-x", "Bread flour"));
    expect(result.outcome).toBe("no-effect");
    expect(itemOf(store.snapshot(), "item-x").name).toBe("Plain flour");
  });

  it("a rename aimed at an item that was combined away applies to the survivor only if later than the survivor's name stamp", () => {
    const setup = [
      op.addTyped(A, at(0), "a1", "item-x", "Hummus"),
      op.addTyped(A, at(0.1), "a2", "item-y", "Houmous"),
      op.rename(A, at(5), "item-y", "Chickpea dip"),
      op.combine(A, at(6), "item-x", "item-y"),
    ];
    const older = applyAll([...setup, op.rename(B, at(4), "item-x", "Dip")]);
    expect(itemOf(older.snapshot(), "item-y").name).toBe("Chickpea dip");
    const later = applyAll([...setup, op.rename(B, at(7), "item-x", "Dip")]);
    expect(itemOf(later.snapshot(), "item-y")).toMatchObject({ name: "Dip", key: "dip" });
    // The survivor kept the combined-away item's key, and released its own old key.
    expect(later.snapshot().keys).toEqual([
      ["dip", "item-y"],
      ["hummus", "item-y"],
    ]);
    assertItemInvariants(later.snapshot());
  });

  it("a rename onto a key the item already owns through a combine makes it the name's key", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a1", "item-x", "Hummus"),
      op.addTyped(A, at(0.1), "a2", "item-y", "Dip"),
      op.combine(A, at(1), "item-x", "item-y"),
      op.rename(A, at(2), "item-y", "Hummus"),
    ]);
    const state = store.snapshot();
    expect(itemOf(state, "item-y")).toMatchObject({ name: "Hummus", key: "hummus", extraKeys: [] });
    assertItemInvariants(state);
  });

  it("a rename aimed at an unknown item is not an error and changes nothing", () => {
    const store = applyAll([op.addTyped(A, at(0), "a1", "item-milk", "Milk")]);
    const before = JSON.stringify(store.snapshot());
    expect(applyOp(store, op.rename(A, at(1), "item-nope", "Oat milk")).outcome).toBe("no-effect");
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("applying a rename twice leaves state unchanged", () => {
    const rename = op.rename(A, at(1), "item-milk", "Oat milk");
    const store = applyAll([op.addTyped(A, at(0), "a1", "item-milk", "Milk"), rename]);
    const before = JSON.stringify(store.snapshot());
    expect(applyOp(store, rename).outcome).toBe("no-effect");
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });
});

describe("combine", () => {
  const setupXY = () => [
    op.addTyped(A, at(0), "ax", "item-x", "Houmous"),
    op.addTyped(A, at(0.1), "ay", "item-y", "Hummus"),
  ];

  it("moves X's keys to Y, X becomes a pointer, adds of X count for Y, and Y keeps its name", () => {
    const store = applyAll([...setupXY(), op.check(A, at(1), ["ax"], "2026-12-24")]);
    const result = applyOp(store, op.combine(A, at(2), "item-x", "item-y"));
    expect(result).toEqual({
      outcome: "applied",
      changed: [
        { table: "item", id: "item-y" },
        { table: "pointer", id: "item-x" },
      ],
    });
    const state = store.snapshot();
    expect(state.items.map((i) => i.id)).toEqual(["item-y"]);
    expect(itemOf(state, "item-y")).toMatchObject({
      name: "Hummus",
      key: "hummus",
      extraKeys: ["houmous"],
    });
    expect(state.pointers).toEqual([{ id: "item-x", target: "item-y" }]);
    expect(store.getKeyOwner(matchKey("Houmous"))).toBe("item-y");
    // The add and its purchase are stored under X and count for Y when read.
    const add = addOf(state, "ax");
    expect(add.itemId).toBe("item-x");
    expect(resolveItem(store, add.itemId)?.id).toBe("item-y");
    expect(purchase(add)?.itemId).toBe("item-x");
    expect(resolvedIn(state, purchase(add)?.itemId as string)).toBe("item-y");
    assertItemInvariants(state);
  });

  it("when both items have open adds both adds are kept, with their notes, under the survivor", () => {
    const { state } = convergeOnSetup(
      [
        ...setupXY(),
        op.add(A, at(1), "ax2", "item-x", { note: "2 tubs" }),
        op.add(A, at(1.1), "ay2", "item-y", { note: "big" }),
      ],
      [[op.combine(A, at(2), "item-x", "item-y")], []],
    );
    const open = state.adds.filter((a) => a.note !== "");
    expect(open.map((a) => a.note).sort()).toEqual(["2 tubs", "big"]);
    for (const add of state.adds) expect(resolvedIn(state, add.itemId)).toBe("item-y");
  });

  it("an add by tap on the combined-away item lands on the survivor, before or after the combine", () => {
    const { state } = convergeOnSetup(setupXY(), [
      [op.add(A, at(3), "a-late", "item-x")],
      [op.combine(B, at(2), "item-x", "item-y")],
    ]);
    expect(resolvedIn(state, addOf(state, "a-late").itemId)).toBe("item-y");
    assertItemInvariants(state);
  });

  it("one device combines X into Y while the other combines Y into X: the second to arrive does nothing and one item survives", () => {
    const xy = op.combine(A, at(2), "item-x", "item-y");
    const yx = op.combine(B, at(2), "item-y", "item-x");
    const store1 = applyAll([...setupXY(), xy]);
    expect(applyOp(store1, yx)).toEqual({ outcome: "no-effect", changed: [] });
    const first = store1.snapshot();
    expect(first.items.map((i) => i.id)).toEqual(["item-y"]);
    expect(first.pointers).toEqual([{ id: "item-x", target: "item-y" }]);

    const store2 = applyAll([...setupXY(), yx]);
    expect(applyOp(store2, xy)).toEqual({ outcome: "no-effect", changed: [] });
    const second = store2.snapshot();
    expect(second.items.map((i) => i.id)).toEqual(["item-x"]);
    expect(second.pointers).toEqual([{ id: "item-y", target: "item-x" }]);
    assertItemInvariants(first);
    assertItemInvariants(second);
    // Both keys belong to the survivor either way.
    expect(first.keys.map(([, owner]) => owner)).toEqual(["item-y", "item-y"]);
    expect(second.keys.map(([, owner]) => owner)).toEqual(["item-x", "item-x"]);
  });

  it("after X is combined into Y and Y into Z, X points directly at Z, in either arrival order", () => {
    const setup = [...setupXY(), op.addTyped(A, at(0.2), "az", "item-z", "Dip")];
    const first = op.combine(A, at(2), "item-x", "item-y");
    const second = op.combine(A, at(3), "item-y", "item-z");
    for (const order of [
      [first, second],
      [second, first],
    ]) {
      const store = applyAll([...setup, ...order]);
      const state = store.snapshot();
      expect(state.items.map((i) => i.id)).toEqual(["item-z"]);
      expect(state.pointers).toEqual([
        { id: "item-x", target: "item-z" },
        { id: "item-y", target: "item-z" },
      ]);
      assertItemInvariants(state);
    }
  });

  it("the repointed pointers are listed as changed rows", () => {
    const store = applyAll([
      ...setupXY(),
      op.addTyped(A, at(0.2), "az", "item-z", "Dip"),
      op.combine(A, at(2), "item-x", "item-y"),
    ]);
    const result = applyOp(store, op.combine(A, at(3), "item-y", "item-z"));
    expect(result.changed).toEqual([
      { table: "item", id: "item-z" },
      { table: "pointer", id: "item-y" },
      { table: "pointer", id: "item-x" },
    ]);
  });

  it("combining an item with itself, or with something that resolves to the same item, does nothing", () => {
    const store = applyAll([...setupXY(), op.combine(A, at(2), "item-x", "item-y")]);
    const before = JSON.stringify(store.snapshot());
    for (const [source, target] of [
      ["item-y", "item-y"],
      ["item-x", "item-y"],
      ["item-y", "item-x"],
      ["item-x", "item-x"],
    ] as const) {
      expect(applyOp(store, op.combine(B, at(5), source, target)).outcome).toBe("no-effect");
    }
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("a combine naming an unknown item is not an error and changes nothing", () => {
    const store = applyAll(setupXY());
    const before = JSON.stringify(store.snapshot());
    expect(applyOp(store, op.combine(A, at(2), "item-x", "item-nope")).outcome).toBe("no-effect");
    expect(applyOp(store, op.combine(A, at(2), "item-nope", "item-y")).outcome).toBe("no-effect");
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("applying a combine twice leaves state unchanged", () => {
    const combine = op.combine(A, at(2), "item-x", "item-y");
    const store = applyAll([...setupXY(), combine]);
    const before = JSON.stringify(store.snapshot());
    expect(applyOp(store, combine).outcome).toBe("no-effect");
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });

  it("a proposal for the combined-away name goes to the survivor", () => {
    const store = applyAll([
      ...setupXY(),
      op.combine(A, at(2), "item-x", "item-y"),
      op.addTyped(B, at(3), "b1", "item-b", "houmous"),
    ]);
    const state = store.snapshot();
    expect(state.pointers).toContainEqual({ id: "item-b", target: "item-y" });
    assertItemInvariants(state);
  });

  it("a name freed by a rename can be taken by a later item", () => {
    const store = applyAll([
      op.addTyped(A, at(0), "a1", "item-x", "Milk"),
      op.rename(A, at(1), "item-x", "Oat milk"),
      op.addTyped(B, at(2), "b1", "item-m", "Milk"),
    ]);
    expect(store.getKeyOwner("milk")).toBe("item-m");
    assertItemInvariants(store.snapshot());
  });
});

describe("don't suggest", () => {
  const setup = () => [op.addTyped(A, at(0), "a1", "item-x", "Chips")];

  it("set and cleared resolves to the later stamp, in every arrival order", () => {
    const { state } = convergeOnSetup(setup(), [
      [op.dontSuggest(A, at(1), "item-x", true)],
      [op.dontSuggest(B, at(2), "item-x", false)],
    ]);
    expect(itemOf(state, "item-x")).toMatchObject({ dontSuggest: false });
    const { state: second } = convergeOnSetup(setup(), [
      [op.dontSuggest(A, at(3), "item-x", true)],
      [op.dontSuggest(B, at(2), "item-x", false)],
    ]);
    expect(itemOf(second, "item-x").dontSuggest).toBe(true);
  });

  it("aimed at a pointer, it lands on the item", () => {
    const store = applyAll([
      ...setup(),
      op.addTyped(B, at(0.5), "b1", "item-b", "chips"),
      op.dontSuggest(B, at(1), "item-b", true),
    ]);
    expect(itemOf(store.snapshot(), "item-x").dontSuggest).toBe(true);
  });

  it("toggled on the source before or after a combine gives the same flag", () => {
    const base = [...setup(), op.addTyped(A, at(0.1), "a2", "item-y", "Crisps")];
    const { state } = convergeOnSetup(base, [
      [op.dontSuggest(A, at(2), "item-x", true)],
      [op.combine(B, at(3), "item-x", "item-y")],
    ]);
    expect(itemOf(state, "item-y").dontSuggest).toBe(true);
    // An older flag on the source does not beat a newer one on the target.
    const { state: other } = convergeOnSetup(base, [
      [op.dontSuggest(A, at(2), "item-x", true), op.dontSuggest(A, at(4), "item-y", false)],
      [op.combine(B, at(3), "item-x", "item-y")],
    ]);
    expect(itemOf(other, "item-y").dontSuggest).toBe(false);
  });

  it("applying it twice leaves state unchanged, and an unknown item is not an error", () => {
    const toggle = op.dontSuggest(A, at(1), "item-x", true);
    const store = applyAll([...setup(), toggle]);
    const before = JSON.stringify(store.snapshot());
    expect(applyOp(store, toggle).outcome).toBe("no-effect");
    expect(applyOp(store, op.dontSuggest(A, at(9), "item-nope", true)).outcome).toBe("no-effect");
    expect(JSON.stringify(store.snapshot())).toBe(before);
  });
});

describe("item invariants after any sequence", () => {
  it("holds across a long mixed sequence", () => {
    const ops = [
      op.addTyped(A, at(0), "a1", "i1", "Hummus"),
      op.addTyped(A, at(0.1), "a2", "i2", "Avocado"),
      op.addTyped(B, at(0.2), "b1", "i3", "avocados"),
      op.addTyped(B, at(0.3), "b2", "i4", "Flour"),
      op.rename(A, at(1), "i4", "Plain flour"),
      op.combine(A, at(2), "i1", "i4"),
      op.rename(B, at(3), "i2", "Hummus"),
      op.combine(B, at(4), "i4", "i2"),
      op.dontSuggest(A, at(5), "i1", true),
      op.add(A, at(6), "a3", "i1"),
    ];
    const store = new MemoryStore();
    for (const next of ops) {
      applyOp(store, next);
      assertItemInvariants(store.snapshot());
    }
  });

  it("every interleaving of two simple device sequences leaves a consistent state", () => {
    const setup = [
      op.addTyped(A, at(0), "a0", "i1", "Hummus"),
      op.addTyped(A, at(0.1), "a1", "i2", "Dip"),
    ];
    const seqs = [
      [op.rename(A, at(1), "i1", "Chickpea dip"), op.add(A, at(2), "a2", "i1")],
      [op.addTyped(B, at(1), "b1", "i3", "chickpea dips"), op.combine(B, at(2), "i2", "i1")],
    ];
    for (const order of interleavings(seqs)) {
      assertItemInvariants(applyAll([...setup, ...order]).snapshot());
    }
  });
});

describe("item operation validation", () => {
  const store = () => applyAll([op.addTyped(A, at(0), "a1", "item-milk", "Milk")]);

  it("rejects names that are empty, whitespace, punctuation only, or too long", () => {
    for (const name of ["", "   ", "...", "?!", "x".repeat(MAX_NAME_LENGTH + 1)]) {
      expect(() => applyOp(store(), op.rename(A, at(1), "item-milk", name))).toThrow(
        InvalidOperationError,
      );
      expect(() => applyOp(store(), op.addTyped(A, at(1), "a9", "item-new", name))).toThrow(
        InvalidOperationError,
      );
    }
  });

  it("rejects missing or non-string IDs and a non-boolean flag", () => {
    expect(() => applyOp(store(), op.rename(A, at(1), "", "Oat milk"))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.combine(A, at(1), "", "item-milk"))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.combine(A, at(1), "item-milk", ""))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.addTyped(A, at(1), "a9", "", "Flour"))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.dontSuggest(A, at(1), "", true))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(store(), op.dontSuggest(A, at(1), "item-milk", "yes" as never))).toThrow(
      InvalidOperationError,
    );
    expect(() =>
      applyOp(store(), { ...op.rename(A, at(1), "item-milk", "x"), name: 5 } as never),
    ).toThrow(InvalidOperationError);
  });

  it("an invalid item operation changes nothing", () => {
    const s = store();
    const before = JSON.stringify(s.snapshot());
    expect(() => applyOp(s, op.addTyped(A, at(1), "a9", "item-new", "!!!"))).toThrow(
      InvalidOperationError,
    );
    expect(() => applyOp(s, op.rename(A, at(1), "item-milk", "..."))).toThrow(
      InvalidOperationError,
    );
    expect(JSON.stringify(s.snapshot())).toBe(before);
  });
});
