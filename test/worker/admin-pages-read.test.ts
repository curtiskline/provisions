// worker/admin-views.ts: the read-only admin pages, through the real table and the real gate.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ADMIN_HEADERS } from "../../worker/admin-pages.ts";
import { dayOfMs, humanBytes } from "../../worker/admin-render.ts";
import { ADMIN_ENV, ADMIN_HOST, accessToken, gatedApp, OPERATOR } from "./access-helpers.ts";
import { resetDatabase } from "./helpers.ts";

resetDatabase();
const db = env.DB;
const BASE = `https://${ADMIN_HOST}`;
const DAY = 24 * 3600 * 1000;
const IP = "198.51.100.77";
const AGENT = "DistinctiveBrowser/9.9 (Quux)";
const U1 = "USERID-plugh-1";
const U2 = "USERID-plugh-2";
const ITEM = "ITEMNAME-plugh";
const NOTE = "NOTETEXT-plugh";
const STORE = "STORENAME-plugh";
// The user and invitation ids are posted in the household page's action forms by design, so they are
// swept only in logs (below); everything else must appear nowhere.
const SECRETS = [
  IP,
  AGENT,
  "Quux",
  ITEM,
  NOTE,
  STORE,
  "SESSTOKEN-plugh",
  "SESSID-plugh",
  "PERSONNAME-plugh",
  "KEYHASH-plugh",
];

const logged: string[] = [];
beforeEach(() => {
  logged.length = 0;
  for (const level of ["log", "warn", "error", "info", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map(String).join(" "));
    });
  }
});
afterEach(() => vi.restoreAllMocks());

type Opts = {
  method?: string;
  settings?: Record<string, unknown>;
  token?: string | null;
};
async function get(path: string, opts: Opts = {}): Promise<Response> {
  const token = opts.token === undefined ? await accessToken() : opts.token;
  const headers = new Headers();
  if (token !== null) headers.set("cf-access-jwt-assertion", token);
  return gatedApp().request(
    `${BASE}${path}`,
    { method: opts.method ?? "GET", headers },
    { ...env, ...ADMIN_ENV, ...opts.settings },
  );
}
const body = async (path: string, opts: Opts = {}) => (await get(path, opts)).text();

// "Now" is read once, so a run that crosses UTC midnight still compares like with like.
const T0 = Date.now();
const stamp = new Date(T0).toISOString();
async function user(id: string, address: string) {
  await db
    .prepare(
      `INSERT INTO "user" ("id","name","email","emailVerified","createdAt","updatedAt")
       VALUES (?1, ?4, ?2, 1, ?3, ?3)`,
    )
    .bind(id, address, stamp, "PERSONNAME-plugh")
    .run();
}
async function household(id: string, name: string, createdAt = Date.parse("2026-12-01T10:00:00Z")) {
  await db
    .prepare('INSERT INTO "household" ("id","name","created_at") VALUES (?1,?2,?3)')
    .bind(id, name, createdAt)
    .run();
}
async function member(
  userId: string,
  address: string,
  householdId: string,
  role = "member",
  joinedAt = Date.parse("2026-12-02T10:00:00Z"),
) {
  await user(userId, address);
  await db
    .prepare(
      'INSERT INTO "member" ("user_id","household_id","role","joined_at") VALUES (?1,?2,?3,?4)',
    )
    .bind(userId, householdId, role, joinedAt)
    .run();
}
let sessions = 0;
async function session(userId: string, updatedAt: string, expiresAt: string) {
  sessions += 1;
  await db
    .prepare(
      `INSERT INTO "session" ("id","expiresAt","token","createdAt","updatedAt","ipAddress","userAgent","userId")
       VALUES (?1,?2,?3,?4,?4,?5,?6,?7)`,
    )
    .bind(
      `SESSID-plugh-${sessions}`,
      expiresAt,
      `SESSTOKEN-plugh-${sessions}`,
      updatedAt,
      IP,
      AGENT,
      userId,
    )
    .run();
}
async function invite(
  id: string,
  address: string,
  householdId: string,
  o: { expiresAt?: number | null; void?: number; by?: string | null } = {},
) {
  await db
    .prepare(
      `INSERT INTO "invite" ("id","email","household_id","role","invited_by","created_at","expires_at","used_at","cancelled_at","void")
       VALUES (?1,?2,?3,'member',?4,?5,?6,NULL,NULL,?7)`,
    )
    .bind(
      id,
      address,
      householdId,
      o.by ?? null,
      Date.parse("2026-12-10T10:00:00Z"),
      o.expiresAt === undefined ? T0 + 5 * DAY : o.expiresAt,
      o.void ?? 0,
    )
    .run();
}
/** Fills a household's own list with distinctive text and these numbers of rows. */
async function fill(id: string, adds: number, items: number, stores: number) {
  await runInDurableObject(env.HOUSEHOLD.getByName(id), (_i, state) => {
    const sql = state.storage.sql;
    // Object storage outlives a test (only D1 is reset), so start from empty.
    for (const table of ["adds", "items", "stores"]) sql.exec(`DELETE FROM ${table}`);
    for (let n = 0; n < adds; n++) {
      sql.exec(
        "INSERT INTO adds (id, data) VALUES (?, ?)",
        `a${n}`,
        JSON.stringify({ note: NOTE }),
      );
    }
    for (let n = 0; n < items; n++) {
      sql.exec(
        "INSERT INTO items (id, data) VALUES (?, ?)",
        `i${n}`,
        JSON.stringify({ name: ITEM }),
      );
    }
    for (let n = 0; n < stores; n++) {
      sql.exec(
        "INSERT INTO stores (id, data) VALUES (?, ?)",
        `s${n}`,
        JSON.stringify({ name: STORE }),
      );
    }
  });
}

const dayAgo = (n: number) => new Date(T0 - n * DAY).toISOString().slice(0, 10);
const isoAgo = (n: number) => new Date(T0 - n * DAY).toISOString();
const future = () => new Date(T0 + 30 * DAY).toISOString();

/** One household, two members, two invitations (one void), a connector key, distinctive list text. */
async function seedMaple() {
  await household("maple", "Maple");
  await member(U1, "owner-one@example.com", "maple", "owner");
  await member(U2, "second@example.com", "maple", "member");
  await session(U1, isoAgo(2), future());
  await session(U1, isoAgo(3), future());
  await session(U2, isoAgo(20), future());
  await invite("INVITEID-plugh-1", "waiting@example.com", "maple", { by: U1 });
  await invite("INVITEID-plugh-2", "void@example.com", "maple", { expiresAt: null, void: 1 });
  await db
    .prepare(
      `INSERT INTO "connector_user_key" ("user_id","key_hash","created_at","last_used_at") VALUES (?3,'KEYHASH-plugh',?1,?2)`,
    )
    .bind(Date.parse("2026-12-01T00:00:00Z"), Date.parse("2026-12-20T00:00:00Z"), U1)
    .run();
  await db
    .prepare('INSERT INTO "code_request" ("email","requested_at") VALUES (?1,?2)')
    .bind("codeaddr-xyzzy@example.com", T0 - 1000)
    .run();
  await fill("maple", 5, 3, 2);
}

const ALL_PATHS = [
  "/admin/",
  "/admin",
  "/admin/households",
  "/admin/households/maple",
  "/admin/admin.css",
  "/admin/households/nope",
  "/admin/households?page=9",
];

describe("the pages with seeded figures", () => {
  test("overview shows the totals next to their labels", async () => {
    await seedMaple();
    const res = await get("/admin/");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await res.text();
    expect(html).toContain("<h1>Overview</h1>");
    const fact = (label: string, value: string) =>
      expect(html).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
    fact("Households", "1");
    fact("People", "2");
    fact("Active in the last 7 days", "1");
    fact("Active in the last 30 days", "2");
    fact("Invitations waiting", "2");
    fact("Sign-in codes sent in the last 24 hours", "1");
    expect(html).toContain('<a href="/admin/households">Households</a>');
    expect(html).toContain(OPERATOR);
    expect(html).toContain('href="/cdn-cgi/access/logout"');
    expect(html).toContain('<a href="/admin/" aria-current="page">Overview</a>');
    expect(html).toContain('<meta name="robots" content="noindex">');
    expect(html).toContain("<title>Overview \u00b7 Provisions admin</title>");
  });

  test("/admin answers the same page as /admin/", async () => {
    await seedMaple();
    const a = await body("/admin");
    expect(a).toBe(await body("/admin/"));
  });

  test("the list shows the household's row", async () => {
    await seedMaple();
    const html = await body("/admin/households");
    expect(html).toContain("<h1>Households</h1>");
    expect(html).toContain('<a href="/admin/households/maple">Maple</a>');
    // name, made on, members, invitations, last active, items added, known items, stores
    expect(html).toContain(
      `<td>2026-12-01</td><td class="num">2</td><td class="num">2</td><td>${dayAgo(2)}</td>` +
        `<td class="num">5</td><td class="num">3</td><td class="num">2</td>`,
    );
    expect(html).toContain('<a href="/admin/households" aria-current="page">Households</a>');
    expect(html).toContain("does not include imported history");
    expect(html).toContain('<caption id="households-caption">Households</caption>');
  });

  test("the detail page shows counts, members and invitations", async () => {
    await seedMaple();
    const html = await body("/admin/households/maple");
    expect(html).toContain("<h1>Maple</h1>");
    expect(html).toContain("Made on 2026-12-01");
    const fact = (label: string, value: string) =>
      expect(html).toContain(`<dt>${label}</dt><dd>${value}</dd>`);
    fact("Items added", "5");
    fact("Known items", "3");
    fact("Stores", "2");
    fact("Imported purchases", "0");
    fact("Changes", "0");
    expect(html).toMatch(/<dt>Size on disk<\/dt><dd>\d+(\.\d)? (B|KB|MB)<\/dd>/);
    // Members: owner first, with two devices and the connector key's dates.
    expect(html).toContain(
      `<th scope="row">owner-one@example.com</th><td>Owner</td><td>2026-12-02</td><td>${dayAgo(2)}</td>` +
        `<td class="num">2</td><td class="wrap">key made 2026-12-01, last used 2026-12-20</td>`,
    );
    expect(html).toContain(
      `<th scope="row">second@example.com</th><td>Member</td><td>2026-12-02</td><td>${dayAgo(20)}</td>` +
        `<td class="num">1</td><td class="wrap">none</td>`,
    );
    // Invitations.
    expect(html).toContain(
      `<th scope="row">waiting@example.com</th><td>2026-12-10</td><td>${dayAgo(-5)}</td><td>waiting</td><td>a member</td>`,
    );
    expect(html).toContain(
      '<th scope="row">void@example.com</th><td>2026-12-10</td><td>does not end</td>',
    );
    expect(html).toMatch(/<span title="[^"]*already invited[^"]*">cannot be used<\/span>/);
    expect(html).toContain("<td>the operator</td>");
    expect(html).toContain("shows no date after they sign out");
  });

  test("a member never signed in shows 'no date', 'none' devices; a connector key never used", async () => {
    await household("quiet", "Quiet");
    await member("q1", "quiet-one@example.com", "quiet", "owner");
    await db
      .prepare(
        `INSERT INTO "connector_user_key" ("user_id","key_hash","created_at","last_used_at") VALUES ('q1','H2',?1,NULL)`,
      )
      .bind(Date.parse("2026-12-03T00:00:00Z"))
      .run();
    const html = await body("/admin/households/quiet");
    expect(html).toContain(
      `<td>no date</td><td class="num">none</td><td class="wrap">key made 2026-12-03, never used</td>`,
    );
    expect(html).toContain("No invitations waiting.");
  });

  test("the stylesheet is served as css, with no inline-style needs", async () => {
    const res = await get("/admin/admin.css");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/css; charset=utf-8");
    const css = await res.text();
    expect(css).toContain("prefers-color-scheme: dark");
    expect(css).toContain("tabular-nums");
    expect(css).not.toMatch(/https?:\/\//);
  });

  test("the stylesheet is not served without a valid token", async () => {
    const res = await get("/admin/admin.css", { token: null });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not found");
  });
});

describe("the overview's service facts", () => {
  const lines = (html: string) => html.replace(/<[^>]+>/g, "|");
  test("email off versus on, sender and address, version", async () => {
    const off = await body("/admin/", {
      settings: {
        EMAIL_SENDING: "off",
        EMAIL_FROM: "sender@example.com",
        APP_URL: "https://list.example.com",
      },
    });
    expect(off).toContain("<dt>Email sending</dt><dd>off</dd>");
    expect(off).toContain("<dt>Sender address</dt><dd>sender@example.com</dd>");
    expect(off).toContain("<dt>App address</dt><dd>https://list.example.com</dd>");
    expect(off).toContain("<dt>Version</dt><dd>dev</dd>");
    // The address is text, not a link.
    expect(off).not.toMatch(/href="https?:/);
    const on = await body("/admin/", {
      settings: { EMAIL_SENDING: undefined, EMAIL_FROM: "", APP_URL: undefined },
    });
    expect(on).toContain("<dt>Email sending</dt><dd>on</dd>");
    expect(on).toContain("<dt>Sender address</dt><dd>not set</dd>");
    expect(on).toContain("<dt>App address</dt><dd>not set</dd>");
    // Only the exact value "off" turns it off.
    const odd = await body("/admin/", { settings: { EMAIL_SENDING: "OFF" } });
    expect(odd).toContain("<dt>Email sending</dt><dd>on</dd>");
    expect(lines(off)).toContain("Version");
  });

  test("the allow list shows on or off, never its contents", async () => {
    const on = await body("/admin/", {
      settings: { ALLOWED_EMAILS: "secret-listed@example.com, other-listed@example.com" },
    });
    expect(on).toContain("<dt>Allow list</dt><dd>on</dd>");
    expect(on).not.toContain("secret-listed");
    expect(on).not.toContain("other-listed");
    for (const empty of ["", "   ", undefined]) {
      const off = await body("/admin/", { settings: { ALLOWED_EMAILS: empty } });
      expect(off).toContain("<dt>Allow list</dt><dd>off</dd>");
    }
  });

  test("the sign-in code warning appears only when that setting is on", async () => {
    const on = await body("/admin/", { settings: { ADMIN_SIGN_IN_CODES: "on" } });
    expect(on).toContain('class="notice warning"');
    expect(on).toContain("WARNING");
    for (const value of ["off", undefined, "ON", "true", ""]) {
      const html = await body("/admin/", { settings: { ADMIN_SIGN_IN_CODES: value } });
      expect(html, String(value)).not.toContain("WARNING");
      expect(html).not.toContain('class="notice');
    }
  });

  test("the app name comes from the settings, escaped", async () => {
    const html = await body("/admin/", { settings: { APP_NAME: 'Our <b>List</b> & "Co"' } });
    expect(html).toContain("Our &lt;b&gt;List&lt;/b&gt; &amp; &quot;Co&quot; admin");
    expect(html).not.toContain("<b>List</b>");
  });
});

describe("privacy", () => {
  test("no item, note, store name, address of a device or browser appears in any response or log", async () => {
    await seedMaple();
    const seen: string[] = [];
    for (const path of ALL_PATHS) {
      const res = await get(path, { settings: { APP_URL: "https://list.example.com" } });
      seen.push(await res.text());
    }
    expect(seen.join("").length).toBeGreaterThan(1000);
    for (const text of [...seen, ...logged]) {
      for (const secret of [...SECRETS, "codeaddr-xyzzy"]) {
        expect(text, secret).not.toContain(secret);
      }
    }
    for (const text of logged) {
      for (const secret of ["USERID-plugh", "INVITEID-plugh"]) {
        expect(text, secret).not.toContain(secret);
      }
    }
    // The figures themselves did load, so the check above is not vacuous.
    expect(seen[3]).toContain("<dt>Items added</dt><dd>5</dd>");
  });
});

describe("escaping", () => {
  const NAME = '<script>alert(1)</script> "Q" & Co';
  const ESCAPED = "&lt;script&gt;alert(1)&lt;/script&gt; &quot;Q&quot; &amp; Co";
  const ADDRESS = "a+b'c@example.com";

  test("a hostile household name and an address with + and ' are shown as text", async () => {
    await household("evil", NAME);
    await member("e1", ADDRESS, "evil", "owner");
    await invite("ei", ADDRESS.replace("a+b", "x+y"), "evil", { by: "e1" });
    for (const path of ["/admin/households", "/admin/households/evil"]) {
      const html = await body(path);
      expect(html, path).toContain(ESCAPED);
      expect(html, path).not.toContain("<script");
      expect(html, path).not.toContain("alert(1)</script>");
    }
    const detail = await body("/admin/households/evil");
    expect(detail).toContain(`<h1>${ESCAPED}</h1>`);
    expect(detail).toContain(`<title>${ESCAPED} \u00b7 Provisions admin</title>`);
    expect(detail).toContain(`<th scope="row">${ADDRESS}</th>`);
    expect(detail).toContain('<th scope="row">x+y\'c@example.com</th>');
  });

  test("settings are escaped where they are shown", async () => {
    const html = await body("/admin/", {
      settings: { APP_URL: 'https://x.example.com/"><i>', EMAIL_FROM: "<u>from</u>@example.com" },
    });
    expect(html).toContain("https://x.example.com/&quot;&gt;&lt;i&gt;");
    expect(html).toContain("&lt;u&gt;from&lt;/u&gt;@example.com");
    expect(html).not.toContain("<i>");
    expect(html).not.toContain("<u>");
  });
});

describe("pages that are not there", () => {
  test.each([
    ["an unknown household", "/admin/households/nope"],
    ["page=0", "/admin/households?page=0"],
    ["page=abc", "/admin/households?page=abc"],
    ["page=2 with one page", "/admin/households?page=2"],
    ["page=1.5", "/admin/households?page=1.5"],
    // Decided: a page number is written plainly, so a leading zero is refused.
    ["page=01", "/admin/households?page=01"],
    ["page=-1", "/admin/households?page=-1"],
    ["page empty", "/admin/households?page="],
    ["page huge", "/admin/households?page=99999999999999999999"],
  ])("%s is the admin 404 page", async (_name, path) => {
    await household("only", "Only");
    const res = await get(path);
    expect(res.status).toBe(404);
    const html = await res.text();
    expect(html).toContain("<h1>Not found</h1>");
    expect(html).toContain('href="/admin/admin.css"');
    expect(html).toContain("Sign out");
    expect(html).not.toContain("abc");
    expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  });

  test("a malformed id never reaches a page: the gate's plain 404", async () => {
    const res = await get("/admin/households/not%20valid");
    expect(res.status).toBe(404);
    expect(await res.text()).toBe("Not found");
  });

  test("page=1 is fine", async () => {
    await household("only", "Only");
    expect((await get("/admin/households?page=1")).status).toBe(200);
  });

  test("no households: the empty state, for the list and the overview", async () => {
    const list = await get("/admin/households");
    expect(list.status).toBe(200);
    expect(await list.text()).toContain("No households yet.");
    expect(await body("/admin/")).toContain("<dt>Households</dt><dd>0</dd>");
  });
});

describe("the pager", () => {
  test("30 households: 25 on page 1 with Next, 5 on page 2 with Previous", async () => {
    for (let n = 1; n <= 30; n++) {
      const id = `pg${String(n).padStart(2, "0")}`;
      await household(
        id,
        `Home ${String(n).padStart(2, "0")}`,
        Date.parse("2026-12-01T00:00:00Z") + n,
      );
    }
    const one = await body("/admin/households");
    expect(one.match(/<a href="\/admin\/households\/pg\d\d">/g)?.length).toBe(25);
    expect(one).toContain('<a href="/admin/households?page=2">Next</a>');
    expect(one).not.toContain(">Previous<");
    expect(one).toContain("Page 1 of 2");
    const two = await body("/admin/households?page=2");
    expect(two.match(/<a href="\/admin\/households\/pg\d\d">/g)?.length).toBe(5);
    expect(two).toContain('<a href="/admin/households?page=1">Previous</a>');
    expect(two).not.toContain(">Next<");
    expect(two).toContain("Page 2 of 2");
    expect((await get("/admin/households?page=3")).status).toBe(404);
    for (const html of [one, two]) {
      for (const [, href] of html.matchAll(/href="([^"]*)"/g)) {
        expect(href, href).toMatch(
          /^(\/admin\/households\/[A-Za-z0-9_-]+|\/admin\/households\?page=\d+|\/admin\/|\/admin\/admin\.css|\/admin\/links|\/cdn-cgi\/access\/logout|\/admin\/households)$/,
        );
      }
    }
  });

  test("one page of households has no pager", async () => {
    await household("solo", "Solo");
    const html = await body("/admin/households");
    expect(html).not.toContain("Page 1 of");
    expect(html).not.toContain(">Next<");
  });
});

describe("a household whose counts are not available", () => {
  // Injected through the bindings the gate hands the handlers: the HOUSEHOLD namespace is wrapped so
  // the object named "bad" rejects, and every other name reaches the real object.
  const settings = () => {
    const real = env.HOUSEHOLD;
    return {
      HOUSEHOLD: {
        getByName(name: string) {
          if (name === "bad") return { adminCounts: () => Promise.reject(new Error("down")) };
          return real.getByName(name);
        },
      },
    };
  };

  test("the list shows 'not available' in its cells and the other rows are fine", async () => {
    await household("bad", "Bad", Date.parse("2026-12-01T00:00:00Z"));
    await household("good", "Good", Date.parse("2026-12-02T00:00:00Z"));
    await fill("good", 4, 3, 1);
    const res = await get("/admin/households", { settings: settings() });
    expect(res.status).toBe(200);
    const html = await res.text();
    const rows = html.split("<tr>").filter((r) => r.includes('scope="row"'));
    const bad = rows.find((r) => r.includes(">Bad<")) ?? "";
    const good = rows.find((r) => r.includes(">Good<")) ?? "";
    expect(bad.match(/not available/g)?.length).toBe(3);
    expect(good).not.toContain("not available");
    expect(good).toContain('<td class="num">4</td><td class="num">3</td><td class="num">1</td>');
  });

  test("the detail page still loads with 'not available' counts", async () => {
    await household("bad", "Bad");
    await member("b1", "bad-one@example.com", "bad", "owner");
    const res = await get("/admin/households/bad", { settings: settings() });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("<dt>Items added</dt><dd>not available</dd>");
    expect(html).toContain("<dt>Size on disk</dt><dd>not available</dd>");
    expect(html).toContain("bad-one@example.com");
  });
});

describe("headers and shape of every response", () => {
  test("every response carries the admin headers exactly and nothing that runs or reaches out", async () => {
    await seedMaple();
    for (const path of ALL_PATHS) {
      const res = await get(path);
      for (const [name, value] of Object.entries(ADMIN_HEADERS)) {
        expect(res.headers.get(name), `${path} ${name}`).toBe(value);
      }
      expect(res.headers.get("set-cookie")).toBeNull();
      const text = await res.text();
      expect(text, path).not.toContain("<script");
      expect(text, path).not.toContain(' style="');
      expect(text, path).not.toContain("onclick");
      expect(text, path).not.toContain("javascript:");
      expect(text, path).not.toMatch(/https?:\/\//);
      if (!path.endsWith(".css")) {
        expect(text.match(/<h1>/g)?.length, path).toBe(1);
        expect(text).toContain(
          '<meta name="viewport" content="width=device-width, initial-scale=1">',
        );
        expect(text).toContain('<html lang="en">');
      }
    }
  });

  test("with APP_URL set, the address is shown as text and never as a link or a source", async () => {
    const html = await body("/admin/", { settings: { APP_URL: "https://list.example.com" } });
    expect(html).toContain("https://list.example.com");
    for (const [, value] of html.matchAll(/(?:href|src|action)="([^"]*)"/g)) {
      expect(value, value).toMatch(/^\//);
    }
  });

  test("HEAD answers the same status and headers with an empty body", async () => {
    await seedMaple();
    for (const path of [
      "/admin/",
      "/admin/households",
      "/admin/households/maple",
      "/admin/admin.css",
      "/admin/households/nope",
    ]) {
      const full = await get(path);
      const head = await get(path, { method: "HEAD" });
      expect(head.status, path).toBe(full.status);
      expect(head.headers.get("content-type"), path).toBe(full.headers.get("content-type"));
      for (const name of Object.keys(ADMIN_HEADERS)) {
        expect(head.headers.get(name), `${path} ${name}`).toBe(full.headers.get(name));
      }
      expect(await head.text(), path).toBe("");
    }
  });
});

describe("requests that should be 404 reach no household object", () => {
  test.each(["/admin/households/nope", "/admin/households?page=9", "/admin/households?page=abc"])(
    "%s",
    async (path) => {
      await household("only", "Only");
      const asked: string[] = [];
      const real = env.HOUSEHOLD;
      const HOUSEHOLD = {
        getByName(name: string) {
          asked.push(name);
          return real.getByName(name);
        },
      };
      const res = await get(path, { settings: { HOUSEHOLD } });
      expect(res.status).toBe(404);
      expect(asked).toEqual([]);
    },
  );
});

describe("wording and structure", () => {
  test("a household nobody is signed in to shows 'no date', never an empty cell, on both pages", async () => {
    await household("idle", "Idle");
    await member("idle1", "idle-one@example.com", "idle", "owner");
    const list = await body("/admin/households");
    expect(list).toContain("<td>no date</td>");
    expect(list).not.toContain("<td></td>");
    const detail = await body("/admin/households/idle");
    expect(detail).toContain("<td>no date</td>");
    expect(detail).not.toContain("<td></td>");
    expect(list).toContain("it shows no date when nobody is signed in");
    expect(detail).toContain("it shows no date after they sign out");
  });

  test("the unusable-invitation note shows only when such an invitation is listed", async () => {
    await seedMaple();
    const withVoid = await body("/admin/households/maple");
    expect(withVoid).toMatch(
      /An invitation marked ('|&#39;)cannot be used('|&#39;) was made for an address/,
    );
    expect(withVoid).toContain("It still counts as waiting until it is cancelled or ends.");
    // The numbers are unchanged: the void invitation still counts as waiting.
    expect(await body("/admin/")).toContain("<dt>Invitations waiting</dt><dd>2</dd>");
    await household("plain", "Plain");
    await invite("only-one", "just-waiting@example.com", "plain", { by: null });
    const without = await body("/admin/households/plain");
    expect(without).toContain("just-waiting@example.com");
    expect(without).not.toContain("cannot be used");
    expect(without).not.toContain("still counts as waiting");
  });

  test("each table's region is labelled by its caption, with constant ids", async () => {
    await seedMaple();
    const detail = await body("/admin/households/maple");
    for (const id of ["members", "invitations"]) {
      expect(detail).toContain(`aria-labelledby="${id}-caption"`);
      expect(detail).toContain(`<caption id="${id}-caption">`);
    }
    expect(detail).not.toMatch(/aria-label="(Members|Invitations)/);
    const list = await body("/admin/households");
    expect(list).toContain('role="region" aria-labelledby="households-caption"');
    expect(list).not.toContain('aria-label="Households"');
  });

  test("a current session counts as a device and an expired one does not", async () => {
    await household("dev", "Dev");
    await member("dev1", "dev-one@example.com", "dev", "owner");
    await session("dev1", isoAgo(1), future());
    await session("dev1", isoAgo(5), isoAgo(1));
    const html = await body("/admin/households/dev");
    expect(html).toContain(`<td>${dayAgo(1)}</td><td class="num">1</td>`);
  });
});

describe("dayOfMs and humanBytes", () => {
  test("dayOfMs gives a UTC day, or 'unknown' instead of throwing", () => {
    expect(dayOfMs(Date.parse("2026-12-01T23:59:59Z"))).toBe("2026-12-01");
    expect(dayOfMs(0)).toBe("1970-01-01");
    for (const bad of [
      Number.NaN,
      Infinity,
      -Infinity,
      8.64e15 + 1,
      1e300,
      "x" as unknown as number,
      undefined as unknown as number,
    ]) {
      expect(dayOfMs(bad), String(bad)).toBe("unknown");
    }
  });

  test("humanBytes rounds into the next unit at the boundary and refuses nonsense", () => {
    expect(humanBytes(0)).toBe("0 B");
    expect(humanBytes(1)).toBe("1 B");
    expect(humanBytes(1023)).toBe("1023 B");
    expect(humanBytes(1024)).toBe("1.0 KB");
    expect(humanBytes(1536)).toBe("1.5 KB");
    expect(humanBytes(1048575)).toBe("1.0 MB");
    expect(humanBytes(1048576)).toBe("1.0 MB");
    expect(humanBytes(1.2 * 1024 * 1024)).toBe("1.2 MB");
    expect(humanBytes(1024 ** 3 - 1)).toBe("1.0 GB");
    expect(humanBytes(5 * 1024 ** 4)).toBe("5120.0 GB");
    for (const bad of [-1, Number.NaN, Infinity, -Infinity])
      expect(humanBytes(bad)).toBe("unknown");
  });
});
