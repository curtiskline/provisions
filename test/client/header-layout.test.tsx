// Class-level guard for the screen headers: a long status chip ("Offline · 4 changes waiting")
// once squeezed the "Add" heading to no width at 390 px. jsdom has no layout, so this checks the
// classes that decide it: the heading and the back control never shrink, and what sits beside
// them may shrink or wrap.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openAdd } from "./add-helpers.tsx";
import { cleanupMounted } from "./app-helpers.tsx";
import { renderList } from "./list-helpers.tsx";

beforeEach(() => history.replaceState(null, "", "/"));
afterEach(cleanupMounted);

const classes = (el: Element | null) => [...(el?.classList ?? [])];

describe("screen headers", () => {
  it("Add: the heading and the back control keep their size; the count and chip share the rest", async () => {
    const { m } = await openAdd(["Milk"]);
    const header = m.el.querySelector("header") as HTMLElement;
    const heading = header.querySelector("h1");
    const back = header.querySelector("button[aria-label='Back to the list']");
    expect(heading?.textContent).toBe("Add");
    expect(classes(heading)).toContain("shrink-0");
    expect(classes(heading)).not.toContain("flex-1");
    expect(classes(back)).toContain("shrink-0");
    // The count and the status area are in one container that may shrink and wrap.
    const rest = heading?.nextElementSibling as HTMLElement;
    expect(classes(rest)).toEqual(expect.arrayContaining(["min-w-0", "flex-1", "flex-wrap"]));
    expect(rest.textContent).toContain("on the list");
    expect(rest.querySelector("[role=status]")).not.toBeNull();
  });

  it("List: the heading keeps its size; the chip area is the part that gives", async () => {
    const { m } = await renderList(() => undefined);
    const header = m.el.querySelector("header") as HTMLElement;
    const heading = header.querySelector("h1");
    expect(classes(heading)).toContain("shrink-0");
    const chipArea = header.querySelector("[role=status]")?.parentElement ?? null;
    expect(classes(chipArea)).toEqual(expect.arrayContaining(["min-w-0", "flex-1"]));
  });
});
