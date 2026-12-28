// Operations. Every one carries a random ID (so applying it twice is safe),
// the device, an ordering stamp, raw device time and the protocol version.
// An add either names an item by ID (a tap, a search result, typed text that
// matched locally) or carries typed text with a PROPOSED new item ID and the
// name (typed text that matched nothing locally).

export interface OpBase {
  /** Random operation ID. */
  id: string;
  deviceId: string;
  /** Ordering stamp from shared/clock.ts. */
  stamp: string;
  /** Raw device time, ms. */
  deviceTime: number;
  protocol: number;
}

/** Put an item on the list. Creates one add row. */
export interface AddOp extends OpBase {
  type: "add";
  addId: string;
  /** The item's ID; with `name` present, a proposed new ID. */
  itemId: string;
  /**
   * Typed text that matched no local item. Present means `itemId` is a
   * proposal: if an item already owns the name's key the add goes to that item
   * and `itemId` becomes a pointer to it; otherwise the item is created.
   */
  name?: string;
  note: string;
  urgent: boolean;
  /**
   * The store a NEW item is bought from. Used only when this add creates the item (typed text that
   * matched nothing); ignored when the add goes to an existing item, names an item by ID, or was
   * already applied. A plain ID that need not name a live store.
   */
  storeId?: string;
}

/** Set note and/or urgent on every add seen. */
export interface EditOp extends OpBase {
  type: "edit";
  addIds: string[];
  note?: string;
  urgent?: boolean;
}

/** Record a check, identified by this operation's ID, on every add seen. */
export interface CheckOp extends OpBase {
  type: "check";
  addIds: string[];
  /** Device-local date, YYYY-MM-DD. */
  date: string;
}

/** Cancel exactly the named checks (check operation IDs) on the named adds. */
export interface UncheckOp extends OpBase {
  type: "uncheck";
  targets: { addId: string; checks: string[] }[];
}

/** Record a removal on every add seen. */
export interface RemoveOp extends OpBase {
  type: "remove";
  addIds: string[];
}

/** Change an item's shown name (and so its match key). Last writer wins. */
export interface RenameOp extends OpBase {
  type: "rename";
  itemId: string;
  name: string;
}

/** Combine `sourceId` into the user-confirmed `targetId`, which survives. */
export interface CombineOp extends OpBase {
  type: "combine";
  sourceId: string;
  targetId: string;
}

/** Set or clear "don't suggest". Last writer wins. */
export interface DontSuggestOp extends OpBase {
  type: "dont-suggest";
  itemId: string;
  value: boolean;
}

/** Set the store an item is bought from. Last writer wins. `storeId` need not name a live store. */
export interface SetStoreOp extends OpBase {
  type: "set-store";
  itemId: string;
  storeId: string;
}

/** Add a store under a new ID proposed by the phone. Does nothing if that ID already has a row. */
export interface StoreAddOp extends OpBase {
  type: "store-add";
  storeId: string;
  name: string;
}

/** Rename a custom store, or a built-in one (which creates its row). Last writer wins. */
export interface StoreRenameOp extends OpBase {
  type: "store-rename";
  storeId: string;
  name: string;
}

/** Remove a store for good (the earliest removal wins). The default store cannot be removed. */
export interface StoreRemoveOp extends OpBase {
  type: "store-remove";
  storeId: string;
}

export type Op =
  | AddOp
  | EditOp
  | CheckOp
  | UncheckOp
  | RemoveOp
  | RenameOp
  | CombineOp
  | DontSuggestOp
  | SetStoreOp
  | StoreAddOp
  | StoreRenameOp
  | StoreRemoveOp;
export type OpType = Op["type"];

export const MAX_IDS_PER_OP = 200;
export const MAX_CHECKS_PER_TARGET = 200;
