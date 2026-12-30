import {
  chmodSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { type Deps, MAX_RESPONSE_BYTES, main } from "../../scripts/admin.ts";
import { planImport } from "../../scripts/import/tasks-csv.ts";
import { formatStamp } from "../../shared/clock.ts";
import {
  buildExportFile,
  type ExportRows,
  MAX_BATCH_ROWS,
  parseExportText,
} from "../../shared/export-format.ts";
import { matchKey, NORMALIZE_VERSION } from "../../shared/normalize.ts";

const REPO = resolve(import.meta.dirname, "../..");
const FIXTURE = join(REPO, "test/fixtures/sample-history.csv");
const SAMPLE = readFileSync(FIXTURE, "utf8");
// Obviously fake, and random for this run.
const TOKEN = Array.from(crypto.getRandomValues(new Uint8Array(24)), (b) =>
  b.toString(16).padStart(2, "0"),
).join("");
const URL_OK = "https://list.example.com";

const serverHandlers = new WeakSet<Handler>();

let root: string; // a scratch folder OUTSIDE the repository
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "provisions-cli-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

interface Call {
  path: string;
  /** The query string, such as "?household=household" (empty when there is none). */
  query: string;
  body: Record<string, unknown>;
  init: RequestInit;
}
type Answer = { status?: number; body?: unknown; raw?: string };
type Handler = (call: Call, n: number) => Answer | Promise<Answer>;

interface RunOptions {
  env?: Record<string, string | undefined>;
  handler?: Handler;
  fetchThrows?: Error;
  repoRoot?: string;
  now?: Date;
  deps?: Partial<Deps>;
  /** True when `handler` answers the households route itself; otherwise it is answered for it. */
  handlesHouseholds?: boolean;
}

/** Runs the tool with a fake fetch and captured output. HOME and the XDG folders are inside `root`. */
async function run(argv: string[], options: RunOptions = {}) {
  const calls: Call[] = [];
  let handled = 0;
  let out = "";
  let err = "";
  const env = {
    HOME: join(root, "home"),
    XDG_DATA_HOME: join(root, "data"),
    XDG_CONFIG_HOME: join(root, "config"),
    PROVISIONS_URL: URL_OK,
    PROVISIONS_ADMIN_TOKEN: TOKEN,
    ...options.env,
  };
  const fetchFn = async (
    input: Parameters<typeof fetch>[0],
    init?: RequestInit,
  ): Promise<Response> => {
    if (options.fetchThrows !== undefined) throw options.fetchThrows;
    const url = new URL(String(input));
    const call: Call = {
      path: url.pathname,
      query: url.search,
      body: JSON.parse(String(init?.body ?? "{}")),
      init: init ?? {},
    };
    calls.push(call);
    // A custom handler is about the data routes; the one-household answer is supplied for it, and
    // `n` counts only the calls the handler sees.
    const own =
      options.handler === undefined ||
      options.handlesHouseholds === true ||
      serverHandlers.has(options.handler);
    const answer =
      !own && call.path === "/api/admin/households"
        ? { body: { households: [HOUSEHOLD] } }
        : await (options.handler ?? serverFor())(call, own ? calls.length : ++handled);
    return new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
    });
  };
  const code = await main(argv, env, {
    fetch: fetchFn as typeof fetch,
    stdout: (t) => {
      out += t;
    },
    stderr: (t) => {
      err += t;
    },
    now: () => options.now ?? new Date("2026-12-24T10:20:30.123Z"),
    sleep: async () => {},
    repoRoot: options.repoRoot ?? REPO,
    ...options.deps,
  });
  return { code, out, err, all: out + err, calls };
}

const NOW_MS = new Date("2026-12-24T10:20:30.123Z").getTime();
const stamp = formatStamp(1_700_000_000_000, 0, "device-a");
const item = (id: string, name: string) => ({
  id,
  name,
  nameStamp: stamp,
  key: matchKey(name),
  extraKeys: [],
  dontSuggest: false,
  dontSuggestStamp: "",
});
const ROWS: ExportRows = {
  items: [item("i1", "milk"), item("i2", "eggs")],
  pointers: [{ id: "i3", target: "i1" }],
  adds: [],
  purchases: [{ id: "p1", itemId: "i1", date: "2026-01-02" }],
  stores: [{ id: "s1", name: "Corner Shop", nameStamp: stamp, removedStamp: null }],
};
const HOUSEHOLD = { id: "household", name: "Home", createdAt: 1_700_000_000_000, memberCount: 2 };
const TABLES = ["items", "pointers", "adds", "purchases", "stores"] as const;

/** A small fake deployment: every table in one page. */
function serverFor(
  options: {
    hasData?: boolean;
    sequences?: number[];
    wipePages?: number;
    /** A server from before stores: its export ends after purchases and has no stores page. */
    noStoresPage?: boolean;
    households?: { id: string; name: string; createdAt: number; memberCount: number }[];
  } = {},
): Handler {
  const tables: readonly (typeof TABLES)[number][] = options.noStoresPage
    ? TABLES.filter((table) => table !== "stores")
    : TABLES;
  let exportPage = 0;
  let wipeCalls = 0;
  const handler: Handler = ({ path, body }) => {
    switch (path) {
      case "/api/admin/households":
        return { body: { households: options.households ?? [HOUSEHOLD] } };
      case "/api/admin/members":
        return {
          body: {
            members: [{ email: "owner@example.com", role: "owner", joinedAt: 1_700_000_000_000 }],
            invitations: [],
          },
        };
      case "/api/admin/invite":
        return { body: { usable: true, listed: true, expiresAt: 1_700_600_000_000 } };
      case "/api/admin/invite/cancel":
        return { body: { cancelled: 1 } };
      case "/api/admin/member/remove":
        return { body: { removed: true } };
      case "/api/admin/status":
        return {
          body: { state: "ready", epoch: "e1", sequence: 5, hasData: options.hasData ?? false },
        };
      case "/api/admin/export": {
        const cursor = body.cursor as { table: (typeof TABLES)[number] };
        // A server from before stores refuses a table it does not know.
        if (!tables.includes(cursor.table)) return { status: 400, body: { error: "bad_request" } };
        const index = tables.indexOf(cursor.table);
        const next = tables[index + 1];
        const sequence = options.sequences?.[exportPage] ?? 5;
        exportPage += 1;
        return {
          body: {
            table: cursor.table,
            rows: ROWS[cursor.table],
            next: next === undefined ? null : { table: next, after: "" },
            state: "ready",
            epoch: "e1",
            sequence,
          },
        };
      }
      case "/api/admin/import/begin": {
        if (body.wipe === true) {
          wipeCalls += 1;
          return {
            body: { state: "importing", more: wipeCalls < (options.wipePages ?? 1), deleted: 7 },
          };
        }
        return { body: { state: "importing" } };
      }
      case "/api/admin/import/batch":
        if (options.noStoresPage && "stores" in body) {
          return { status: 400, body: { error: "invalid_batch" } };
        }
        return { body: { counts: {} } };
      case "/api/admin/import/finish":
        return { body: { epoch: "e2" } };
      case "/api/admin/check":
        return { body: { phase: "items", checked: 4, counts: {}, ids: {}, next: null } };
      default:
        return { status: 404, body: { error: "not_found" } };
    }
  };
  serverHandlers.add(handler);
  return handler;
}

function repoLikeFolder(): string {
  const folder = join(root, "fake-repo");
  mkdirSync(folder);
  writeFileSync(join(folder, "package.json"), "{}");
  return folder;
}

function copyFixtureOutside(): string {
  const file = join(root, "history.csv");
  writeFileSync(file, SAMPLE);
  return file;
}

function exportFileIn(dir: string): string {
  const file = join(dir, "export.json");
  writeFileSync(
    file,
    JSON.stringify(
      buildExportFile({
        exportedAt: "2026-12-24T00:00:00.000Z",
        epoch: "e1",
        state: "ready",
        sequenceStart: 5,
        sequenceEnd: 5,
        rows: ROWS,
      }),
    ),
  );
  return file;
}

const mode = (path: string) => statSync(path).mode & 0o777;

// ---- the token ---------------------------------------------------------------------------------

describe("the admin token", () => {
  test("--token is rejected in every spelling, and the value is not echoed", async () => {
    for (const argv of [
      ["check", "--token", "sekrit-value-1"],
      ["check", "--token=sekrit-value-2"],
      ["--token", "sekrit-value-3", "check"],
      ["check", "-t", "sekrit-value-4"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.all).not.toContain("sekrit-value");
      expect(result.calls).toEqual([]);
    }
  });

  test("it is read from the environment and sent only as a bearer header, never in a body or URL", async () => {
    const result = await run(["check"]);
    expect(result.code).toBe(0);
    const [call] = result.calls;
    expect(((call?.init.headers ?? {}) as Record<string, string>).authorization).toBe(
      `Bearer ${TOKEN}`,
    );
    expect(JSON.stringify(call?.body)).not.toContain(TOKEN);
    expect(call?.init.redirect).toBe("error");
    expect(call?.init.method).toBe("POST");
  });

  test("it is read from an owner-only file when the variable is unset; a file others can read is refused", async () => {
    const dir = join(root, "config", "provisions");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "admin-token");
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o644 });
    const open = await run(["check"], { env: { PROVISIONS_ADMIN_TOKEN: undefined } });
    expect(open.code).toBe(1);
    expect(open.err).toMatch(/chmod 600/);
    expect(open.all).not.toContain(TOKEN);
    expect(open.calls).toEqual([]);

    rmSync(file);
    writeFileSync(file, `${TOKEN}\n`, { mode: 0o600 });
    const closed = await run(["check"], { env: { PROVISIONS_ADMIN_TOKEN: undefined } });
    expect(closed.code).toBe(0);
    expect(((closed.calls[0]?.init.headers ?? {}) as Record<string, string>).authorization).toBe(
      `Bearer ${TOKEN}`,
    );
  });

  test("a missing or short token stops before any request", async () => {
    const none = await run(["check"], { env: { PROVISIONS_ADMIN_TOKEN: undefined } });
    expect(none.code).toBe(1);
    expect(none.calls).toEqual([]);
    const short = await run(["check"], { env: { PROVISIONS_ADMIN_TOKEN: "short-token" } });
    expect(short.code).toBe(1);
    expect(short.all).not.toContain("short-token");
  });

  test("the token never appears in output, even when the server echoes it or fetch fails with it in the message", async () => {
    const echoed = await run(["check"], {
      handler: () => ({ status: 400, body: { error: TOKEN, detail: `Bearer ${TOKEN}` } }),
    });
    expect(echoed.code).toBe(1);
    expect(echoed.all).not.toContain(TOKEN);

    const thrown = await run(["check"], {
      fetchThrows: new TypeError(`fetch failed: Authorization: Bearer ${TOKEN}`),
    });
    expect(thrown.code).toBe(1);
    expect(thrown.err).toMatch(/could not reach the server/);
    expect(thrown.all).not.toContain(TOKEN);

    // Even a value the server hands back that happens to be the token is scrubbed from what is printed.
    const code = await run(["sign-in-code", "someone@example.com"], {
      handler: () => ({ body: { code: TOKEN, expiresInSeconds: 600 } }),
    });
    expect(code.all).not.toContain(TOKEN);
  });

  test("a 401 and a 404 are explained without quoting the server", async () => {
    const denied = await run(["check"], {
      handler: () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    expect(denied.err).toMatch(/refused the admin token/);
    const absent = await run(["check"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
    });
    expect(absent.err).toMatch(/404/);
  });
});

// ---- the target --------------------------------------------------------------------------------

describe("the target", () => {
  test("a remote target that is not https is refused before any request", async () => {
    for (const url of ["http://list.example.com", "ftp://list.example.com", "list.example.com"]) {
      const result = await run(["check", "--url", url]);
      expect(result.code, url).toBe(1);
      expect(result.calls, url).toEqual([]);
    }
    expect(
      (await run(["check"], { env: { PROVISIONS_URL: "http://list.example.com" } })).calls,
    ).toEqual([]);
  });

  test("plain http is allowed for localhost and 127.0.0.1 only; credentials, paths and queries are refused", async () => {
    expect((await run(["check", "--url", "http://localhost:8787"])).code).toBe(0);
    expect((await run(["check", "--url", "http://127.0.0.1:8787"])).code).toBe(0);
    expect((await run(["check", "--url", "http://localhost.example.com"])).calls).toEqual([]);
    for (const url of [
      "https://user:pass@list.example.com",
      "https://list.example.com/app",
      "https://list.example.com/?x=1",
    ]) {
      const result = await run(["check", "--url", url]);
      expect(result.code, url).toBe(1);
      expect(result.calls, url).toEqual([]);
    }
  });

  test("no deployment is an error that says how to set one", async () => {
    const result = await run(["check"], { env: { PROVISIONS_URL: undefined } });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/--url|PROVISIONS_URL/);
  });
});

// ---- dry run -----------------------------------------------------------------------------------

describe("import --dry-run", () => {
  test("sends no request at all, needs no token, and prints the report and the three replay numbers", async () => {
    const file = copyFixtureOutside();
    const result = await run(
      ["import", file, "--dry-run", "--timezone", "America/Denver", "--warm-up", "10"],
      {
        env: { PROVISIONS_ADMIN_TOKEN: undefined, PROVISIONS_URL: undefined },
        fetchThrows: new Error("the network must not be touched"),
      },
    );
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.out).toMatch(/on the first 30 tiles:\s+83\.8%/);
    expect(result.out).toMatch(/reachable by search:\s+2\.7%/);
    expect(result.out).toMatch(/new items:\s+13\.5%/);
    // The merge report shows names (that is its purpose) but only to this terminal.
    expect(result.out).toContain("avocados  <-  avocados x6, Avocado x4, avocado x3");
    expect(result.out).toContain("Dry run: nothing was sent");
    // Nothing was written anywhere.
    expect(existsSync(join(root, "data"))).toBe(false);
  });

  test("a simple file is read by its header, says so, notes that --timezone does nothing, and sends nothing", async () => {
    const file = join(root, "simple.csv");
    writeFileSync(
      file,
      "item,note,bought\nmilk,,2026-01-05\nmilk,,2026-01-12\nAvocado,,2026-01-12\navocados,2 ripe,\n",
    );
    const result = await run(["import", file, "--dry-run", "--timezone", "America/Denver"], {
      env: { PROVISIONS_ADMIN_TOKEN: undefined, PROVISIONS_URL: undefined },
      fetchThrows: new Error("the network must not be touched"),
    });
    expect(result.code).toBe(0);
    expect(result.calls).toEqual([]);
    expect(result.out).toContain("Layout: simple");
    expect(result.out).toContain("--timezone has no effect on a simple file");
    expect(result.out).toContain("Rows read: 4 (bought 3, still to buy 1)");
    expect(result.out).toContain("Items: 2; purchase days: 3; open lines: 1");
    expect(result.out).toMatch(/new items:/);
    expect(result.out).toContain("Dry run: nothing was sent");
    expect(result.out).not.toContain("flag");
  });

  test("without --timezone a simple file prints no time zone line", async () => {
    const file = join(root, "simple.csv");
    writeFileSync(file, "item\nmilk\n");
    const result = await run(["import", file, "--dry-run"]);
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("--timezone");
  });

  test("a simple file prints which columns were used, in a dry run and a real run", async () => {
    const file = join(root, "simple.csv");
    writeFileSync(file, "item,note,date\nmilk,,2026-01-05\n");
    const dry = await run(["import", file, "--dry-run"]);
    expect(dry.out).toContain("Columns used: item, note. Ignored: date.");
    expect(dry.out).toContain('No "bought" column: every row is a line still to buy.');
    const real = await run(["import", file]);
    expect(real.out).toContain("Columns used: item, note. Ignored: date.");
  });

  test("a file where every row is skipped stops with a failure after the counts and sends nothing", async () => {
    const file = join(root, "nothing.csv");
    writeFileSync(file, "item,bought\n!!!,\nmilk,nonsense\n");
    const dry = await run(["import", file, "--dry-run"]);
    expect(dry.code).toBe(1);
    expect(dry.out).toContain("Skipped dates (1)");
    expect(dry.out.indexOf("Skipped dates")).toBeLessThan(
      dry.out.indexOf("nothing in this file can be imported"),
    );
    expect(dry.calls).toEqual([]);
    const real = await run(["import", file]);
    expect(real.code).toBe(1);
    expect(real.out).toContain("Rows read: 2");
    expect(real.err).toContain("nothing in this file can be imported");
    expect(real.calls).toEqual([]);
  });

  test("a header-only simple file is not treated as nothing to import", async () => {
    const file = join(root, "empty.csv");
    writeFileSync(file, "item,note,bought\n");
    expect((await run(["import", file, "--dry-run"])).code).toBe(0);
  });

  test("a semicolon-separated or non-UTF-8 file is refused with a plain message", async () => {
    const semi = join(root, "semi.csv");
    writeFileSync(semi, "item;note;bought\nmilk;;\n");
    expect((await run(["import", semi, "--dry-run"])).err).toContain("semicolon-separated");
    const utf16 = join(root, "utf16.csv");
    writeFileSync(utf16, Buffer.from("\ufeffitem\nmilk\n", "utf16le"));
    expect((await run(["import", utf16, "--dry-run"])).err).toContain("not UTF-8");
  });

  test("a real run prints counts and header names only: no item, note or bad date value", async () => {
    const file = join(root, "private.csv");
    writeFileSync(
      file,
      "item,note,bought\nzorblax tonic,quizzical jar,\nplinth wafers,,2026-01-05\nsnorkel jam,,notadateQX7\n",
    );
    const result = await run(["import", file]);
    expect(result.code).toBe(0);
    for (const secret of ["zorblax", "quizzical", "plinth", "notadateQX7", "snorkel"]) {
      expect(result.all).not.toContain(secret);
    }
    expect(result.out).toContain("unreadable date 1");
  });

  test("a file that is neither layout is rejected naming both", async () => {
    const file = join(root, "other.csv");
    writeFileSync(file, "name,when\nmilk,2026-01-01\n");
    const result = await run(["import", file, "--dry-run"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("item, note, bought");
    expect(result.err).toContain("taskName");
  });

  test("a file missing a required column is rejected naming the column", async () => {
    const file = join(root, "bad.csv");
    writeFileSync(file, SAMPLE.replace("completedDate", "finished"));
    const result = await run(["import", file, "--dry-run"]);
    expect(result.code).toBe(1);
    expect(result.err).toContain("missing required column: completedDate");
  });

  test("an unknown time zone is an error", async () => {
    const result = await run([
      "import",
      copyFixtureOutside(),
      "--dry-run",
      "--timezone",
      "Nowhere/Land",
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/time zone/);
  });

  test("--report writes the merge report to a new owner-only file outside the repository", async () => {
    const report = join(root, "report.txt");
    const result = await run(["import", copyFixtureOutside(), "--dry-run", "--report", report]);
    expect(result.code).toBe(0);
    expect(readFileSync(report, "utf8")).toContain("Combined spellings");
    expect(mode(report)).toBe(0o600);
    // And it is never overwritten.
    const again = await run(["import", copyFixtureOutside(), "--dry-run", "--report", report]);
    expect(again.code).toBe(1);
    expect(again.err).toMatch(/overwrite/);
  });
});

// ---- path safety -------------------------------------------------------------------------------

describe("paths inside the repository", () => {
  test("a CSV inside the repository is refused, even the fixture", async () => {
    const result = await run(["import", FIXTURE, "--dry-run"]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/inside the repository/);
    expect(result.calls).toEqual([]);
  });

  test("the CSV, --out, --report and the restore file are each refused inside a repository folder", async () => {
    const repo = repoLikeFolder();
    const inside = join(repo, "history.csv");
    writeFileSync(inside, SAMPLE);
    const csv = await run(["import", inside, "--dry-run"], { repoRoot: repo });
    expect(csv.code).toBe(1);
    expect(csv.err).toMatch(/inside the repository/);

    const out = await run(["export", "--out", join(repo, "export.json")], { repoRoot: repo });
    expect(out.code).toBe(1);
    expect(out.err).toMatch(/inside the repository/);
    expect(existsSync(join(repo, "export.json"))).toBe(false);

    const report = await run(
      ["import", copyFixtureOutside(), "--dry-run", "--report", join(repo, "r.txt")],
      {
        repoRoot: repo,
      },
    );
    expect(report.code).toBe(1);
    expect(existsSync(join(repo, "r.txt"))).toBe(false);

    const restoreFile = exportFileIn(repo);
    const restore = await run(["restore", restoreFile], { repoRoot: repo });
    expect(restore.code).toBe(1);
    expect(restore.calls).toEqual([]);
  });

  test("a symlink does not get around it, for a file to read or a folder to write", async () => {
    const repo = repoLikeFolder();
    const secret = join(repo, "history.csv");
    writeFileSync(secret, SAMPLE);
    const outside = join(root, "elsewhere");
    mkdirSync(outside);
    const link = join(outside, "link.csv");
    symlinkSync(secret, link);
    const read = await run(["import", link, "--dry-run"], { repoRoot: repo });
    expect(read.code).toBe(1);
    expect(read.err).toMatch(/inside the repository/);

    const folderLink = join(outside, "folder-link");
    symlinkSync(repo, folderLink);
    const write = await run(["export", "--out", join(folderLink, "export.json")], {
      repoRoot: repo,
    });
    expect(write.code).toBe(1);
    expect(readdirSync(repo).sort()).toEqual(["history.csv", "package.json"]);

    // A link at the output name itself is never followed either: creation fails rather than writing through it.
    const target = join(root, "victim.txt");
    writeFileSync(target, "keep");
    const fileLink = join(outside, "out.json");
    symlinkSync(target, fileLink);
    const through = await run(["export", "--out", fileLink], { repoRoot: repo });
    expect(through.code).toBe(1);
    expect(readFileSync(target, "utf8")).toBe("keep");
  });

  test("the default data folder inside the repository is refused", async () => {
    const repo = repoLikeFolder();
    const result = await run(["export"], {
      repoRoot: repo,
      env: { XDG_DATA_HOME: join(repo, "data") },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/repository/);
  });

  test("a cloud-synced folder is refused", async () => {
    const cloud = join(root, "Dropbox");
    mkdirSync(cloud);
    const result = await run(["export", "--out", join(cloud, "export.json")]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/cloud-synced/);
  });
});

// ---- output files ------------------------------------------------------------------------------

describe("files the tool writes", () => {
  test("an export goes to a 0700 per-user folder as a 0600 file, under a timestamped name, and never overwrites", async () => {
    const first = await run(["export"]);
    expect(first.code).toBe(0);
    const dir = join(root, "data", "provisions");
    expect(mode(dir)).toBe(0o700);
    const [name] = readdirSync(dir);
    expect(name).toBe("provisions-export-20261224T102030Z.json");
    const file = join(dir, name as string);
    expect(mode(file)).toBe(0o600);
    expect(parseExportText(readFileSync(file, "utf8"), NOW_MS).ok).toBe(true);
    expect(JSON.parse(readFileSync(file, "utf8")).normalizeVersion).toBe(NORMALIZE_VERSION);
    expect(first.out).toMatch(/Exported 2 items, 1 pointers, 0 adds, 1 purchases, 1 stores to /);
    expect(first.out).toMatch(/cloud-synced/);

    // The same second again: a new file, the first untouched.
    const before = readFileSync(file, "utf8");
    const second = await run(["export"]);
    expect(second.code).toBe(0);
    expect(readdirSync(dir).sort()).toEqual([
      "provisions-export-20261224T102030Z-2.json",
      "provisions-export-20261224T102030Z.json",
    ]);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  test("--out creates a new 0600 file and refuses an existing one", async () => {
    const target = join(root, "mine.json");
    expect((await run(["export", "--out", target])).code).toBe(0);
    expect(mode(target)).toBe(0o600);
    const content = readFileSync(target, "utf8");
    const again = await run(["export", "--out", target]);
    expect(again.code).toBe(1);
    expect(readFileSync(target, "utf8")).toBe(content);
  });

  test("a default folder that other users can open is refused", async () => {
    const dir = join(root, "data", "provisions");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    const result = await run(["export"]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/chmod 700/);
  });

  test("an export during which a push lands is read again and is consistent", async () => {
    const result = await run(["export"], {
      handler: serverFor({ sequences: [5, 6, 6, 6, 6, 6, 6, 6] }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/reading again/);
    const dir = join(root, "data", "provisions");
    const [name] = readdirSync(dir);
    const parsed = parseExportText(readFileSync(join(dir, name as string), "utf8"), NOW_MS);
    expect(parsed.ok && parsed.value.sequenceStart).toBe(6);
    expect(parsed.ok && parsed.value.sequenceEnd).toBe(6);
    // A data set that never settles is an error, not a bad file.
    const never = await run(["export", "--out", join(root, "never.json")], {
      handler: serverFor({ sequences: Array.from({ length: 100 }, (_, i) => i) }),
    });
    expect(never.code).toBe(1);
    expect(existsSync(join(root, "never.json"))).toBe(false);
  });
});

// ---- the real commands -------------------------------------------------------------------------

describe("import (real run)", () => {
  test("a simple file is sent as batches with its items, purchases and open lines", async () => {
    const file = join(root, "simple.csv");
    writeFileSync(file, "item,note,bought\nmilk,,2026-01-05\neggs,a dozen,\n");
    const result = await run(["import", file]);
    expect(result.code).toBe(0);
    const batches = result.calls.filter((c) => c.path === "/api/admin/import/batch");
    const sent = (name: string) =>
      batches.reduce((n, b) => n + ((b.body[name] as unknown[] | undefined)?.length ?? 0), 0);
    expect([sent("items"), sent("purchases"), sent("ops")]).toEqual([2, 1, 1]);
    expect(result.out).toContain("Layout: simple");
    expect(result.out).not.toContain("milk");
  });

  test("begins, sends small idempotent batches in order, finishes, and prints counts only", async () => {
    const file = copyFixtureOutside();
    const result = await run(["import", file, "--timezone", "America/Denver"]);
    expect(result.code).toBe(0);
    const paths = result.calls.map((c) => c.path);
    // The household is resolved first, once; then the original sequence follows.
    expect(paths[0]).toBe("/api/admin/households");
    expect(paths[1]).toBe("/api/admin/import/begin");
    expect(result.calls[1]?.body).toEqual({});
    expect(paths.at(-1)).toBe("/api/admin/import/finish");
    const batches = result.calls.filter((c) => c.path === "/api/admin/import/batch");
    expect(paths.slice(2, -1).every((p) => p === "/api/admin/import/batch")).toBe(true);
    const planned = await planImport(SAMPLE, { timeZone: "America/Denver" });
    if (!planned.ok) throw new Error(planned.error);
    const sent = (name: string) =>
      batches.reduce((n, b) => n + ((b.body[name] as unknown[] | undefined)?.length ?? 0), 0);
    expect(sent("items")).toBe(planned.value.items.length);
    expect(sent("purchases")).toBe(planned.value.purchases.length);
    expect(sent("ops")).toBe(planned.value.ops.length);
    for (const b of batches) {
      const rows = Object.values(b.body).reduce(
        (n: number, list) => n + (list as unknown[]).length,
        0,
      );
      expect(rows).toBeLessThanOrEqual(MAX_BATCH_ROWS);
    }
    // Counts, not names.
    expect(result.out).toMatch(/Items: 22; purchase days: \d+; open lines: 4/);
    expect(result.out).not.toContain("avocado");
    // Nothing about the household was written to disk.
    expect(existsSync(join(root, "data"))).toBe(false);
  });

  test("begin on an object that holds data stops with a message about --wipe and sends no batch", async () => {
    const result = await run(["import", copyFixtureOutside()], {
      handler: ({ path }) =>
        path === "/api/admin/import/begin" ? { status: 409, body: { error: "has_data" } } : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/--wipe/);
    expect(result.calls.map((c) => c.path)).toEqual([
      "/api/admin/households",
      "/api/admin/import/begin",
    ]);
  });

  test("a run that fails partway stops with an error; the same command run again completes", async () => {
    const file = copyFixtureOutside();
    let batchCalls = 0;
    const server = serverFor();
    const flaky: Handler = (call) => {
      if (call.path === "/api/admin/import/batch") {
        batchCalls += 1;
        if (batchCalls === 3) return { status: 400, body: { error: "bad_request" } };
      }
      return server(call, 0);
    };
    const first = await run(["import", file], { handler: flaky });
    expect(first.code).toBe(1);
    expect(first.calls.filter((c) => c.path === "/api/admin/import/finish")).toHaveLength(0);
    const second = await run(["import", file]);
    expect(second.code).toBe(0);
    expect(second.calls.at(-1)?.path).toBe("/api/admin/import/finish");
  });

  test("a server error is retried; the batch is safe to send again", async () => {
    let seen = 0;
    const server = serverFor();
    const result = await run(["import", copyFixtureOutside()], {
      handler: (call) => {
        if (call.path === "/api/admin/import/batch" && ++seen === 2)
          return { status: 503, body: {} };
        return server(call, 0);
      },
    });
    expect(result.code).toBe(0);
  });

  test("--wipe exports first when the server holds data, into the data folder, then wipes in repeated calls", async () => {
    const dir = join(root, "data", "provisions");
    let exportedBeforeBegin = false;
    const server = serverFor({ hasData: true, wipePages: 3 });
    const handler: Handler = (call, n) => {
      if (
        call.path === "/api/admin/import/begin" &&
        call.body.wipe === true &&
        !exportedBeforeBegin
      ) {
        exportedBeforeBegin = existsSync(dir) && readdirSync(dir).length === 1;
      }
      return server(call, n);
    };
    const result = await run(["import", copyFixtureOutside(), "--wipe"], { handler });
    expect(result.code).toBe(0);
    expect(exportedBeforeBegin).toBe(true);
    const begins = result.calls.filter((c) => c.path === "/api/admin/import/begin");
    expect(begins.map((c) => c.body)).toEqual([{ wipe: true }, { wipe: true }, { wipe: true }]);
    expect(result.out).toMatch(/exporting it before the wipe/);
    const [name] = readdirSync(dir);
    expect(mode(join(dir, name as string))).toBe(0o600);
  });

  test("--wipe on an empty object takes no export", async () => {
    const result = await run(["import", copyFixtureOutside(), "--wipe"]);
    expect(result.code).toBe(0);
    expect(existsSync(join(root, "data"))).toBe(false);
  });
});

describe("restore", () => {
  test("an invalid file is rejected before any request, and says where without quoting content", async () => {
    const file = join(root, "bad.json");
    writeFileSync(file, JSON.stringify({ format: "provisions-export", version: 99 }));
    const result = await run(["restore", file]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toMatch(/not valid \(version 99 is newer than this tool reads/);
    const garbage = join(root, "garbage.json");
    writeFileSync(garbage, "not json at all");
    expect((await run(["restore", garbage])).calls).toEqual([]);
  });

  test("a file written under newer matching rules is refused before any request, naming both numbers", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...written, normalizeVersion: NORMALIZE_VERSION + 1 }));
    const result = await run(["restore", file]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toContain(
      `newer matching rules (file ${NORMALIZE_VERSION + 1}, this tool ${NORMALIZE_VERSION})`,
    );
  });

  test("a file written under older rules is re-keyed on the way in, and the tool says how many", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    // "Kiwis" was keyed "kiwis" under version 1.
    written.normalizeVersion = 1;
    written.rows.items = [{ ...item("i1", "Kiwis"), key: "kiwis" }, item("i2", "eggs")];
    written.rows.pointers = [];
    written.rows.purchases = [];
    writeFileSync(file, JSON.stringify(written));
    const result = await run(["restore", file], { handler: serverFor({ hasData: false }) });
    expect(result.code).toBe(0);
    expect(result.out).toContain("1 items were re-keyed");
    const sent = result.calls.find(
      (c) => c.path === "/api/admin/import/batch" && c.body.items !== undefined,
    );
    const items = (sent?.body.items ?? []) as { key: string }[];
    expect(items.map((row) => row.key)).toEqual([matchKey("Kiwis"), "egg"]);
  });

  test("a file whose items would collide under the current rules is refused before any request", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    written.normalizeVersion = 1;
    written.rows.items = [
      { ...item("i1", "Kiwi"), key: "kiwi" },
      { ...item("i2", "Kiwis"), key: "kiwis" },
    ];
    written.rows.pointers = [];
    written.rows.purchases = [];
    writeFileSync(file, JSON.stringify(written));
    const result = await run(["restore", file]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toMatch(/2 items would share a match key/);
    expect(result.all).not.toMatch(/kiwi/i);
  });

  test("a file from before normalizeVersion existed is still restored", async () => {
    const file = exportFileIn(root);
    const { normalizeVersion: _dropped, ...older } = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify(older));
    const result = await run(["restore", file], { handler: serverFor({ hasData: false }) });
    expect(result.code).toBe(0);
  });

  test("a valid file is exported-if-data, wiped, sent in order and finished, then checked", async () => {
    const file = exportFileIn(root);
    const result = await run(["restore", file], { handler: serverFor({ hasData: true }) });
    expect(result.code).toBe(0);
    const paths = result.calls.map((c) => c.path);
    const firstBegin = paths.indexOf("/api/admin/import/begin");
    expect(paths.indexOf("/api/admin/export")).toBeGreaterThan(-1);
    expect(paths.indexOf("/api/admin/export")).toBeLessThan(firstBegin);
    const batches = result.calls
      .filter((c) => c.path === "/api/admin/import/batch")
      .map((c) => Object.keys(c.body)[0]);
    expect(batches).toEqual(["stores", "items", "pointers", "purchases"]);
    expect(paths.indexOf("/api/admin/import/finish")).toBeGreaterThan(
      paths.lastIndexOf("/api/admin/import/batch"),
    );
    expect(paths.at(-1)).toBe("/api/admin/check");
    expect(result.out).toMatch(/no violations/);
  });
});

describe("the small commands", () => {
  test("check prints counts and row IDs, and exits 1 when there are violations", async () => {
    const clean = await run(["check"]);
    expect(clean.code).toBe(0);
    expect(clean.out).toMatch(/Checked 4 rows: no violations/);
    const bad = await run(["check"], {
      handler: () => ({
        body: {
          phase: "items",
          checked: 9,
          counts: { "add-points-nowhere": 2 },
          ids: { "add-points-nowhere": ["a1", "a2"] },
          next: null,
        },
      }),
    });
    expect(bad.code).toBe(1);
    expect(bad.out).toMatch(/add-points-nowhere: 2 \(ids: a1, a2\)/);
  });

  test("check suggests rekey when keys are out of date, and only then", async () => {
    const page = (counts: Record<string, number>) => () => ({
      body: {
        phase: "items",
        checked: 3,
        counts,
        ids: { "item-key-not-from-name": ["i1"] },
        next: null,
      },
    });
    const stale = await run(["check"], { handler: page({ "item-key-not-from-name": 1 }) });
    expect(stale.code).toBe(1);
    expect(stale.out).toMatch(/item-key-not-from-name: 1 \(ids: i1\)/);
    expect(stale.out).toMatch(/run the rekey command/);
    const other = await run(["check"], { handler: page({ "add-points-nowhere": 1 }) });
    expect(other.out).not.toMatch(/rekey/);
    expect((await run(["check"])).out).not.toMatch(/rekey/);
  });

  test("init on a fresh deployment says it is set up and sends only the init call", async () => {
    const result = await run(["init"], {
      handler: () => ({ body: { state: "ready", created: true } }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("Set up: the list is ready and empty.\n");
    expect(result.calls.map((c) => c.path)).toEqual(["/api/admin/households", "/api/admin/init"]);
    expect(result.calls[0]?.init.method).toBe("POST");
  });

  test("init on a deployment that is already set up says so and exits 0", async () => {
    const result = await run(["init"], {
      handler: () => ({ body: { state: "ready", created: false } }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("Already set up.\n");
  });

  test("init refused during an import says what state it is in and what to run", async () => {
    const result = await run(["init"], {
      handler: () => ({ status: 409, body: { error: "importing" } }),
    });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toMatch(/import is under way/);
    expect(result.err).toMatch(/import command again/);
    expect(result.err).toMatch(/import --wipe/);
  });

  test("init refused on a server that holds rows says to use import --wipe", async () => {
    const result = await run(["init"], {
      handler: () => ({ status: 409, body: { error: "has_data" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/not set up but already holds rows/);
    expect(result.err).toMatch(/import with --wipe/);
  });

  test("init after an unfinished wipe says to run the wipe again", async () => {
    const result = await run(["init"], {
      handler: () => ({ status: 409, body: { error: "wipe_incomplete" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /earlier wipe did not finish; run the same command again with --wipe/,
    );
  });

  test("init takes no arguments and is in the usage text", async () => {
    const extra = await run(["init", "now"]);
    expect(extra.code).toBe(2);
    expect(extra.calls).toEqual([]);
    expect((await run(["--help"])).out).toMatch(/^ {2}init$/m);
  });

  test("rekey posts to the rekey route and prints counts only", async () => {
    const result = await run(["rekey"], {
      handler: () => ({ body: { checked: 12, changed: 3 } }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe("Checked 12 items: 3 re-keyed.\n");
    expect(result.calls.map((c) => c.path)).toEqual(["/api/admin/households", "/api/admin/rekey"]);
    expect(result.calls[0]?.init.method).toBe("POST");
  });

  test("rekey reports a collision with a count and the IDs, and says what to do", async () => {
    const result = await run(["rekey"], {
      handler: () => ({
        status: 409,
        body: { error: "collision", items: ["i1", "i2", "bad id!"] },
      }),
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain("3 items would share a match key");
    expect(result.out).toContain("nothing was changed");
    expect(result.out).toContain("i1, i2, <invalid id>");
    expect(result.out).toContain("Combine them in the app, then run rekey again.");
  });

  test("rekey reports an empty key, a household that is not ready, and a bad answer", async () => {
    const empty = await run(["rekey"], {
      handler: () => ({ status: 409, body: { error: "empty_key", items: ["i9"] } }),
    });
    expect(empty.code).toBe(1);
    expect(empty.out).toContain("1 items have a name that gives no match key");
    const notReady = await run(["rekey"], {
      handler: () => ({ status: 409, body: { error: "not_ready" } }),
    });
    expect(notReady.code).toBe(1);
    expect(notReady.err).toMatch(/not ready/);
    const bad = await run(["rekey"], {
      handler: () => ({ body: { checked: "many", changed: 1 } }),
    });
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/unexpected answer to rekey/);
    const refused = await run(["rekey"], { handler: () => ({ status: 401, body: {} }) });
    expect(refused.err).toMatch(/refused the admin token/);
  });

  test("rekey takes no arguments and is in the usage text", async () => {
    const extra = await run(["rekey", "now"]);
    expect(extra.code).toBe(2);
    expect(extra.calls).toEqual([]);
    expect((await run(["--help"])).out).toMatch(/^ {2}rekey$/m);
  });

  test("sign-in-code prints only the code and its lifetime; an unlisted address is refused without echoing it", async () => {
    const ok = await run(["sign-in-code", "someone@example.com"], {
      handler: () => ({ body: { code: "123456", expiresInSeconds: 600 } }),
    });
    expect(ok.code).toBe(0);
    expect(ok.out).toBe("123456 (valid for 10 minutes)\n");
    expect(ok.err).toBe("");
    const refused = await run(["sign-in-code", "stranger@example.com"], {
      handler: () => ({ status: 403, body: { error: "not_listed" } }),
    });
    expect(refused.code).toBe(1);
    expect(refused.all).not.toContain("stranger");
    expect(refused.all).not.toMatch(/\d{6}/);
  });

  test("end-sessions does not echo the address", async () => {
    const result = await run(["end-sessions", "someone@example.com"], {
      handler: () => ({ body: { ok: true } }),
    });
    expect(result.code).toBe(0);
    expect(result.all).not.toContain("someone");
    expect(result.calls[0]?.body).toEqual({ email: "someone@example.com" });
  });

  test("usage mistakes exit 2 and send nothing", async () => {
    for (const argv of [
      [],
      ["unknown"],
      ["import"],
      ["restore"],
      ["end-sessions", "not-an-address"],
      ["export", "extra"],
      ["check", "--nope"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls).toEqual([]);
    }
    expect((await run(["--help"])).code).toBe(0);
  });
});

// ======================================================================================================
// More checks on files, paths and refusals
// ======================================================================================================

const ESC = "\u001b";
// biome-ignore lint/suspicious/noControlCharactersInRegex: the point of the check
const CONTROLS = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;

/** A rich, valid export: items (one with an extra key), a pointer, an add and a purchase. */
function richRows(): ExportRows {
  return {
    items: [
      { ...item("i-milk", "milk"), extraKeys: ["moo juice"] },
      item("i-eggs", "eggs"),
      item("i-oats", "oats"),
    ],
    pointers: [{ id: "i-old", target: "i-milk" }],
    adds: [
      {
        id: "a1",
        itemId: "i-old",
        note: "2",
        urgent: false,
        stamp,
        deviceTime: 1,
        checks: [],
        cancelled: [],
        removedStamp: null,
        noteStamp: stamp,
        urgentStamp: stamp,
      },
    ],
    purchases: [{ id: "p1", itemId: "i-eggs", date: "2026-01-02" }],
    stores: [],
  };
}

function writeExport(rows: ExportRows, name = "export.json"): string {
  const file = join(root, name);
  writeFileSync(
    file,
    JSON.stringify(
      buildExportFile({
        exportedAt: "2026-12-24T00:00:00.000Z",
        epoch: "e1",
        state: "ready",
        sequenceStart: 5,
        sequenceEnd: 5,
        rows,
      }),
    ),
  );
  return file;
}

/** A server that remembers what each batch holds, so the order of batches can be checked. */
function recordingServer(known: Set<string>, problems: string[]): Handler {
  const base = serverFor({ hasData: false });
  return (call, n) => {
    if (call.path === "/api/admin/import/batch") {
      const b = call.body as Record<string, { id?: string; itemId?: string; target?: string }[]>;
      for (const row of [...(b.pointers ?? [])]) {
        if (!known.has(row.target as string)) problems.push(`pointer ${row.id} before its target`);
      }
      for (const row of [...(b.purchases ?? []), ...(b.adds ?? []), ...(b.ops ?? [])]) {
        if (!known.has(row.itemId as string)) problems.push(`row ${row.id} before its item`);
      }
      for (const row of [...(b.items ?? []), ...(b.pointers ?? [])]) known.add(row.id as string);
    }
    return base(call, n);
  };
}

describe("M1: the whole file is validated before anything is sent", () => {
  const cases: Record<string, (rows: ExportRows) => void> = {
    "two items owning one key": (r) => {
      r.items.push(item("i-dup", "milk"));
    },
    "a key owned through an extra key": (r) => {
      (r.items[1] as { extraKeys: string[] }).extraKeys = ["milk"];
    },
    "a pointer cycle": (r) => {
      r.pointers = [
        { id: "pa", target: "pb" },
        { id: "pb", target: "pa" },
      ];
    },
    "a dangling pointer": (r) => {
      r.pointers.push({ id: "pz", target: "nowhere" });
    },
    "a pointer to itself": (r) => {
      r.pointers.push({ id: "pz", target: "pz" });
    },
    "a control character in an ID": (r) => {
      (r.items[0] as { id: string }).id = `i-milk${ESC}[2J`;
    },
    "a year-9000 stamp": (r) => {
      (r.items[2] as { nameStamp: string }).nameStamp = formatStamp(
        Date.UTC(9000, 0, 1),
        0,
        "device-a",
      );
    },
    "a purchase dated 9999-99-99": (r) => {
      (r.purchases[0] as { date: string }).date = "9999-99-99";
    },
    "an add naming a missing item": (r) => {
      (r.adds[0] as { itemId: string }).itemId = "nothing";
    },
    "a purchase naming a missing item": (r) => {
      (r.purchases[0] as { itemId: string }).itemId = "nothing";
    },
    "a note with an escape sequence": (r) => {
      (r.adds[0] as { note: string }).note = `${ESC}]52;c;ZXZpbA==\u0007`;
    },
  };

  for (const [name, mutate] of Object.entries(cases)) {
    test(`${name}: restore is rejected and NO request is sent`, async () => {
      const rows = richRows();
      mutate(rows);
      const result = await run(["restore", writeExport(rows)]);
      expect(result.code).toBe(1);
      expect(result.calls).toEqual([]);
      expect(result.err).toMatch(/not valid \(rows\./);
      expect(result.all).not.toMatch(CONTROLS);
    });
  }

  test("the reviewer's file with all of it at once", async () => {
    const rows = richRows();
    for (const mutate of Object.values(cases)) mutate(rows);
    const result = await run(["restore", writeExport(rows)]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
  });

  test("a row too large for one request is rejected before any request, naming its table and ID", async () => {
    const rows = richRows();
    (rows.adds[0] as { checks: unknown[] }).checks = Array.from({ length: 4000 }, (_, c) => ({
      id: `check-with-a-long-id-${c}`.padEnd(60, "x"),
      stamp,
      deviceTime: 1,
      date: "2026-01-02",
    }));
    const result = await run(["restore", writeExport(rows)]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toContain("a row in adds (id a1) is too large for one request");
  });

  test("batches are sent items, pointers, purchases, adds, and each names only what an earlier batch has", async () => {
    const known = new Set<string>();
    const problems: string[] = [];
    const rows = richRows();
    const result = await run(["restore", writeExport(rows)], {
      handler: recordingServer(known, problems),
    });
    expect(result.code).toBe(0);
    const order = result.calls
      .filter((c) => c.path === "/api/admin/import/batch")
      .map((c) => Object.keys(c.body)[0]);
    expect(order).toEqual(["items", "pointers", "purchases", "adds"]);
    expect(problems).toEqual([]);
  });

  test("a CSV import is held to the same pre-flight: a completed date in year 9000 sends nothing", async () => {
    const csv = `${SAMPLE.trimEnd()}\nTk9999,future milk,6Xsec,,true,,4,,,Groceries,,2025-01-02T17:30:00.654321Z,,9000-01-04T17:30:00.123456Z\n`;
    const file = join(root, "future.csv");
    writeFileSync(file, csv);
    const real = await run(["import", file, "--timezone", "UTC"]);
    expect(real.code).toBe(1);
    expect(real.calls).toEqual([]);
    expect(real.err).toMatch(/refused by the server/);
    expect(real.err).toMatch(/plan\.purchases\[\d+\]\.date/);
    // A dry run says so too, but still sends nothing.
    const dry = await run(["import", file, "--dry-run", "--timezone", "UTC"]);
    expect(dry.code).toBe(1);
    expect(dry.calls).toEqual([]);
    expect(dry.out).toMatch(/WARNING: the server would refuse this import/);
  });

  test("the sample CSV passes the pre-flight and its batches arrive in a safe order", async () => {
    const known = new Set<string>();
    const problems: string[] = [];
    const result = await run(["import", copyFixtureOutside(), "--timezone", "America/Denver"], {
      handler: recordingServer(known, problems),
    });
    expect(result.code).toBe(0);
    expect(problems).toEqual([]);
    const kinds = result.calls
      .filter((c) => c.path === "/api/admin/import/batch")
      .map((c) => Object.keys(c.body)[0] as string);
    const rank = ["items", "pointers", "purchases", "adds", "ops"];
    expect(kinds.map((k) => rank.indexOf(k))).toEqual(
      [...kinds.map((k) => rank.indexOf(k))].sort((a, b) => a - b),
    );
  });

  test("a safety export that would not restore stops the wipe before it starts", async () => {
    const calls: string[] = [];
    const base = serverFor({ hasData: true });
    const result = await run(["restore", writeExport(richRows())], {
      handler: async (call, n) => {
        calls.push(call.path);
        const answer = (await base(call, n)) as Answer;
        if (call.path === "/api/admin/export") {
          const body = answer.body as { table: string; rows: unknown[] };
          // A pointer to nothing: the export would not pass restore validation.
          if (body.table === "pointers") body.rows = [{ id: "ptr", target: "nowhere" }];
        }
        return answer;
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/not restorable/);
    expect(calls).not.toContain("/api/admin/import/begin");
    expect(calls).not.toContain("/api/admin/import/batch");
  });
});

describe("connector-key", () => {
  test("create is gone: a usage error that points to Settings, and nothing is sent", async () => {
    for (const argv of [
      ["connector-key", "create", "someone@example.com"],
      ["connector-key", "create"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls).toEqual([]);
      expect(result.err).toContain("each member makes their own key in the app");
      expect(result.all).not.toContain("someone@example.com");
      expect(result.all).not.toMatch(/pvc_/);
    }
  });

  test("list asks about one household, prints each address with its dates; hostile values are refused", async () => {
    const day = Date.UTC(2026, 11, 20);
    const result = await run(["connector-key", "list", "--household", "second"], {
      handler: () => ({
        body: {
          keys: [
            { email: "a@example.com", createdAt: day, lastUsedAt: null },
            { email: "b@example.com", createdAt: day, lastUsedAt: day + 86_400_000 },
          ],
        },
      }),
    });
    expect(result.out).toBe(
      "a@example.com  created 2026-12-20  last used never\nb@example.com  created 2026-12-20  last used 2026-12-21\n",
    );
    const sent = afterProbe(result.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe("/api/admin/connector-key/list");
    expect(sent[0]?.query).toBe("?household=second");
    const empty = await run(["connector-key", "list"], { handler: () => ({ body: { keys: [] } }) });
    expect(empty.out).toBe("No connector keys.\n");
    for (const keys of [
      "x",
      [{ email: 5, createdAt: day, lastUsedAt: null }],
      [{ email: "a@example.com", createdAt: "yesterday", lastUsedAt: null }],
      [{ email: "a@example.com", createdAt: day, lastUsedAt: -1 }],
    ]) {
      const bad = await run(["connector-key", "list"], { handler: () => ({ body: { keys } }) });
      expect(bad.code).toBe(1);
    }
    const hostile = await run(["connector-key", "list"], {
      handler: () => ({
        body: { keys: [{ email: `a${ESC}[2J@example.com`, createdAt: day, lastUsedAt: null }] },
      }),
    });
    expect(hostile.all).not.toMatch(CONTROLS);
  });

  test("revoke says whether there was a key and does not echo the address", async () => {
    const yes = await run(["connector-key", "revoke", "someone@example.com"], {
      handler: () => ({ body: { revoked: true } }),
    });
    expect(yes.out).toBe("Key revoked.\n");
    const sent = afterProbe(yes.calls);
    expect(sent[0]?.path).toBe("/api/admin/connector-key/revoke");
    expect(sent[0]?.query).toBe("?household=household");
    expect(sent[0]?.body).toEqual({ email: "someone@example.com" });
    const no = await run(["connector-key", "revoke", "someone@example.com"], {
      handler: () => ({ body: { revoked: false } }),
    });
    expect(no.out).toBe("That address has no key in that household.\n");
    expect(`${yes.all}${no.all}`).not.toContain("someone");
    const odd = await run(["connector-key", "revoke", "someone@example.com"], {
      handler: () => ({ body: { revoked: "yes" } }),
    });
    expect(odd.code).toBe(1);
  });

  test("usage mistakes exit 2 and send nothing; list and revoke are in the usage text, create is not", async () => {
    for (const argv of [
      ["connector-key"],
      ["connector-key", "frob"],
      ["connector-key", "list", "extra"],
      ["connector-key", "revoke"],
      ["connector-key", "revoke", "a@example.com", "b@example.com"],
      ["connector-key", "revoke", "not-an-address"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls).toEqual([]);
    }
    const usage = (await run(["--help"])).out;
    expect(usage).toMatch(/^ {2}connector-key list$/m);
    expect(usage).toMatch(/^ {2}connector-key revoke <address>$/m);
    expect(usage).not.toMatch(/connector-key create/);
    expect(usage).toMatch(/each member in the app/);
  });
});

describe("M2: nothing hostile reaches the terminal", () => {
  test("a hostile sign-in code is refused, not printed", async () => {
    for (const code of [`${ESC}]52;c;ZXZpbA==\u0007`, "12", "123456789012", "12 34", "١٢٣٤"]) {
      const result = await run(["sign-in-code", "someone@example.com"], {
        handler: () => ({ body: { code, expiresInSeconds: 600 } }),
      });
      expect(result.code, code).toBe(1);
      expect(result.all).not.toMatch(CONTROLS);
      expect(result.out).toBe("");
    }
    const lifetimes = [-1, 1.5, Number.MAX_SAFE_INTEGER + 2, "600", null];
    for (const expiresInSeconds of lifetimes) {
      const result = await run(["sign-in-code", "someone@example.com"], {
        handler: () => ({ body: { code: "123456", expiresInSeconds } }),
      });
      expect(result.code, String(expiresInSeconds)).toBe(1);
      expect(result.out).toBe("");
    }
    const good = await run(["sign-in-code", "someone@example.com"], {
      handler: () => ({ body: { code: "123456", expiresInSeconds: 600 } }),
    });
    expect(good.out).toBe("123456 (valid for 10 minutes)\n");
  });

  test("check: counts must be safe whole numbers, kinds a short lowercase word, IDs in the app's alphabet", async () => {
    const page = (counts: unknown, ids: unknown = {}) => ({
      body: { phase: "items", checked: 3, counts, ids, next: null },
    });
    for (const bad of [
      page({ "add-points-nowhere": -1 }),
      page({ "add-points-nowhere": 1.5 }),
      page({ "add-points-nowhere": "9" }),
      page({ "add-points-nowhere": Number.MAX_SAFE_INTEGER + 2 }),
      page({ [`${ESC}[2Jx`]: 1 }),
      page({ UPPER: 1 }),
      page({ [`${"x".repeat(41)}`]: 1 }),
      page({ "add-points-nowhere": 1 }, { [`${ESC}x`]: ["a"] }),
      { body: { phase: "items", checked: -3, counts: {}, ids: {}, next: null } },
      { body: { phase: "nonsense", checked: 3, counts: {}, ids: {}, next: null } },
    ]) {
      const result = await run(["check"], { handler: () => bad });
      expect(result.code).toBe(1);
      expect(result.all).not.toMatch(CONTROLS);
      expect(result.err).toMatch(/unexpected answer to a check page/);
    }
    const shown = await run(["check"], {
      handler: () =>
        page(
          { "add-points-nowhere": 2 },
          { "add-points-nowhere": ["a-good_id-1", `${ESC}]52;c;Zm9v\u0007`, "has space"] },
        ),
    });
    expect(shown.code).toBe(1);
    expect(shown.out).toContain(
      "add-points-nowhere: 2 (ids: a-good_id-1, <invalid id>, <invalid id>)",
    );
    expect(shown.all).not.toMatch(CONTROLS);
  });

  test("a hostile export page (state, epoch, sequence, table, rows) is refused", async () => {
    const real = serverFor();
    const mutate = (change: (body: Record<string, unknown>) => void): Handler => {
      return async (call, n) => {
        const answer = (await real(call, n)) as Answer;
        if (call.path === "/api/admin/export") change(answer.body as Record<string, unknown>);
        return answer;
      };
    };
    for (const change of [
      (b: Record<string, unknown>) => {
        b.state = `${ESC}[31mready`;
      },
      (b: Record<string, unknown>) => {
        b.epoch = 5;
      },
      (b: Record<string, unknown>) => {
        b.epoch = "e".repeat(129);
      },
      (b: Record<string, unknown>) => {
        b.sequence = -4;
      },
      (b: Record<string, unknown>) => {
        b.table = "pointers";
      },
      (b: Record<string, unknown>) => {
        b.rows = Array.from({ length: 201 }, () => ({}));
      },
      (b: Record<string, unknown>) => {
        b.next = { table: `${ESC}x`, after: "" };
      },
    ]) {
      const result = await run(["export", "--out", join(root, `hostile-${Math.random()}.json`)], {
        handler: mutate(change),
      });
      expect(result.code).toBe(1);
      expect(result.all).not.toMatch(CONTROLS);
    }
  });

  test("a hostile error code from the server is not printed", async () => {
    const result = await run(["check"], {
      handler: () => ({ status: 409, body: { error: `${ESC}]52;c;Zm9v\u0007` } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toBe("the server answered 409\n");
  });

  test("whatever reaches stdout or stderr loses control characters, in the one output path", async () => {
    // An unexpected error's message, and a file name the tool echoes back.
    const result = await run(["export", "--out", join(root, `named${ESC}[2Jx.json`)], {
      deps: {
        now: () => {
          throw new Error(`boom ${ESC}]52;c;Zm9v\u0007 and\rforged line\u009b`);
        },
      },
    });
    expect(result.code).toBe(1);
    expect(result.all).not.toMatch(CONTROLS);
    expect(result.err).toContain("boom ?]52;c;Zm9v? and?forged line?");
    // Newlines the tool itself writes survive.
    expect(result.err.endsWith("\n")).toBe(true);
    const named = await run(["export", "--out", join(root, `named${ESC}[2Jx.json`)]);
    expect(named.code).toBe(0);
    expect(named.out).toContain("named?[2Jx.json");
    expect(named.all).not.toMatch(CONTROLS);
  });

  test("a hostile CSV: names with escape sequences, bidi and zero-width characters never reach the terminal or the report file", async () => {
    const row = (id: string, name: string, done = "true") =>
      `${id},"${name}",6Xsec,,${done},,4,,,Groceries,,2025-01-02T17:30:00.654321Z,,2025-01-04T17:30:00.123456Z`;
    const header = SAMPLE.split("\n")[0] as string;
    const csv = [
      header,
      row("T1", "milk"),
      row("T2", `evil${ESC}]52;c;ZXZpbA==\u0007clip`),
      row("T3", `rev\u202eersed name`),
      row("T4", `zero\u200bwidth and\u2066isolate\u2069s`),
      row("T5", `bells\u0007and\u009bcsi`),
      row("T6", "two avocados\u2028forged line"),
      row("T7", "avocado"),
      row("T8", "Avocado"),
    ].join("\n");
    const file = join(root, "hostile.csv");
    writeFileSync(file, `${csv}\n`);
    const report = join(root, "hostile-report.txt");
    const result = await run([
      "import",
      file,
      "--dry-run",
      "--timezone",
      "UTC",
      "--report",
      report,
    ]);
    expect(result.all).not.toMatch(CONTROLS);
    expect(result.all).not.toContain("\u2028");
    const saved = readFileSync(report, "utf8");
    expect(saved).not.toMatch(CONTROLS);
    // Names with controls are skipped as unusable; the skip list shows them made harmless.
    expect(saved).toContain("no usable name");
    expect(saved).toContain("evil?]52;c;ZXZpbA==?clip");
    // Real runs print counts only, and still nothing hostile.
    const real = await run(["import", file, "--timezone", "UTC"]);
    expect(real.code).toBe(0);
    expect(real.all).not.toMatch(CONTROLS);
  });

  test("a hostile server cannot make the tool print the token either", async () => {
    const result = await run(["check"], {
      handler: ({ init }) => ({
        status: 500,
        body: { error: "x", echo: (init.headers as Record<string, string>).authorization },
      }),
    });
    expect(result.all).not.toContain(TOKEN);
  });
});

describe("L1: the repository guard", () => {
  // Case-sensitivity of the volume the temporary folder is on.
  const probe = mkdtempSync(join(tmpdir(), "provisions-case-"));
  writeFileSync(join(probe, "Probe"), "x");
  const caseInsensitive = existsSync(join(probe, "pROBE"));
  rmSync(probe, { recursive: true, force: true });

  test.skipIf(!caseInsensitive)(
    "a wrong-case spelling of a path inside the repository is still inside (case-insensitive volume)",
    async () => {
      const repo = join(root, "Fake-Repo");
      mkdirSync(repo);
      writeFileSync(join(repo, "package.json"), "{}");
      writeFileSync(join(repo, "History.csv"), SAMPLE);
      // The repository root is given in one case and the file in another.
      const read = await run(["import", join(root, "fake-repo", "history.CSV"), "--dry-run"], {
        repoRoot: join(root, "FAKE-REPO"),
      });
      expect(read.code).toBe(1);
      expect(read.err).toMatch(/inside the repository/);
      const write = await run(["export", "--out", join(root, "FAKE-repo", "out.json")], {
        repoRoot: repo,
      });
      expect(write.code).toBe(1);
      expect(write.err).toMatch(/inside the repository/);
      expect(existsSync(join(repo, "out.json"))).toBe(false);
      const restore = await run(["restore", join(root, "fake-REPO", "history.csv")], {
        repoRoot: repo,
      });
      expect(restore.code).toBe(1);
      expect(restore.calls).toEqual([]);
    },
  );

  test("a folder inside the repository whose name starts with two dots is inside; a real sibling is not", async () => {
    const repo = repoLikeFolder();
    mkdirSync(join(repo, "..data"));
    writeFileSync(join(repo, "..data", "history.csv"), SAMPLE);
    const inside = await run(["import", join(repo, "..data", "history.csv"), "--dry-run"], {
      repoRoot: repo,
    });
    expect(inside.code).toBe(1);
    expect(inside.err).toMatch(/inside the repository/);
    const out = await run(["export", "--out", join(repo, "..data", "export.json")], {
      repoRoot: repo,
    });
    expect(out.code).toBe(1);
    expect(existsSync(join(repo, "..data", "export.json"))).toBe(false);

    const sibling = join(root, "..sibling");
    mkdirSync(sibling);
    writeFileSync(join(sibling, "history.csv"), SAMPLE);
    const outside = await run(["import", join(sibling, "history.csv"), "--dry-run"], {
      repoRoot: repo,
    });
    expect(outside.code).toBe(0);
  });

  test("isInside: the folder itself and everything under it, nothing beside or above", async () => {
    const { isInside } = await import("../../scripts/admin.ts");
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("/a/b", "/a/b/c")).toBe(true);
    expect(isInside("/a/b", "/a/b/..c/d")).toBe(true);
    expect(isInside("/a/b", "/a/b/..")).toBe(false);
    expect(isInside("/a/b", "/a")).toBe(false);
    expect(isInside("/a/b", "/a/bc")).toBe(false);
    expect(isInside("/a/b", "/elsewhere")).toBe(false);
  });
});

describe("L3: the tool does not loop forever on a hostile server", () => {
  const advancing = (n: number) => ({ table: "items", after: `after-${n}` });

  test("an export cursor that does not advance stops the export", async () => {
    let pages = 0;
    const result = await run(["export", "--out", join(root, "stuck.json")], {
      handler: () => {
        pages += 1;
        return {
          body: {
            table: "items",
            rows: [],
            next: { table: "items", after: "same" },
            state: "ready",
            epoch: "e1",
            sequence: 5,
          },
        };
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/did not advance/);
    expect(pages).toBeLessThanOrEqual(3);
    expect(existsSync(join(root, "stuck.json"))).toBe(false);
  });

  test("an export cursor that goes back to an earlier table, or repeats one, stops it", async () => {
    let n = 0;
    const result = await run(["export", "--out", join(root, "loop.json")], {
      handler: () => {
        n += 1;
        const table = n === 1 ? "items" : "pointers";
        const next = n === 1 ? { table: "pointers", after: "" } : { table: "items", after: "" };
        return { body: { table, rows: [], next, state: "ready", epoch: "e1", sequence: 5 } };
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/did not advance/);
  });

  test("a server that pages forever is stopped by the row cap or the page cap", async () => {
    let pages = 0;
    const rows = Array.from({ length: 200 }, () => ({}));
    const result = await run(["export", "--out", join(root, "forever.json")], {
      handler: () => {
        pages += 1;
        return {
          body: {
            table: "items",
            rows,
            next: advancing(pages),
            state: "ready",
            epoch: "e1",
            sequence: 5,
          },
        };
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/too many rows/);
    // 500,000 rows at 200 a page.
    expect(pages).toBe(2501);
  });

  test("a server that pages forever with empty pages is stopped by the page cap", async () => {
    let pages = 0;
    const result = await run(["export", "--out", join(root, "empty-forever.json")], {
      handler: () => {
        pages += 1;
        return {
          body: {
            table: "items",
            rows: [],
            next: advancing(pages),
            state: "ready",
            epoch: "e1",
            sequence: 5,
          },
        };
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/too many pages/);
    expect(pages).toBe(10_000);
  });

  test("a check cursor that does not advance, or never ends, stops the check", async () => {
    const stuck = await run(["check"], {
      handler: () => ({
        body: {
          phase: "items",
          checked: 1,
          counts: {},
          ids: {},
          next: { phase: "items", after: "x" },
        },
      }),
    });
    expect(stuck.code).toBe(1);
    expect(stuck.err).toMatch(/did not advance/);
    let pages = 0;
    const endless = await run(["check"], {
      handler: () => {
        pages += 1;
        return {
          body: {
            phase: "items",
            checked: 1,
            counts: {},
            ids: {},
            next: { phase: "items", after: `after-${pages}` },
          },
        };
      },
    });
    expect(endless.code).toBe(1);
    expect(endless.err).toMatch(/too many pages/);
  });

  test("a wipe that says 'more' while deleting nothing stops, and one that never ends is capped", async () => {
    const idle = await run(["restore", exportFileIn(root)], {
      handler: (call, n) =>
        call.path === "/api/admin/import/begin"
          ? { body: { state: "importing", more: true, deleted: 0 } }
          : serverFor()(call, n),
    });
    expect(idle.code).toBe(1);
    expect(idle.err).toMatch(/deleted none/);
    expect(idle.calls.filter((c) => c.path === "/api/admin/import/begin")).toHaveLength(1);

    let calls = 0;
    const endless = await run(["restore", exportFileIn(root)], {
      handler: (call, n) => {
        if (call.path !== "/api/admin/import/begin") return serverFor()(call, n);
        calls += 1;
        return { body: { state: "importing", more: true, deleted: 1 } };
      },
    });
    expect(endless.code).toBe(1);
    expect(endless.err).toMatch(/did not finish/);
    expect(calls).toBe(10_000);

    const nonsense = await run(["restore", exportFileIn(root)], {
      handler: (call, n) =>
        call.path === "/api/admin/import/begin"
          ? { body: { state: "importing", more: true, deleted: -5 } }
          : serverFor()(call, n),
    });
    expect(nonsense.code).toBe(1);
    expect(nonsense.err).toMatch(/unexpected answer to a wipe call/);
  });

  test("an answer larger than the response cap is refused without being read whole", async () => {
    const huge = "x".repeat(MAX_RESPONSE_BYTES + 10);
    const result = await run(["check"], { handler: () => ({ raw: huge }) });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/larger than this tool will read/);
    // And a normal 200-row page is far below the cap.
    const page = JSON.stringify({
      rows: Array.from({ length: 200 }, (_, n) => ({
        ...item(`i${n}`, "milk"),
        pad: "x".repeat(400),
      })),
    });
    expect(page.length * 100).toBeLessThan(MAX_RESPONSE_BYTES * 2);
    expect(page.length).toBeLessThan(MAX_RESPONSE_BYTES / 50);
  });
});

describe("the token file and the token", () => {
  const configDir = () => join(root, "config", "provisions");
  const withFile = (content: string, fileMode = 0o600, dirMode = 0o700) => {
    mkdirSync(configDir(), { recursive: true });
    chmodSync(configDir(), dirMode);
    const file = join(configDir(), "admin-token");
    writeFileSync(file, content, { mode: fileMode });
    chmodSync(file, fileMode);
    return file;
  };
  const viaFile = () => run(["check"], { env: { PROVISIONS_ADMIN_TOKEN: undefined } });

  test("a file readable by the group (0640), or writable by it (0620), is refused; 0600 and 0400 are fine", async () => {
    for (const bad of [0o640, 0o620, 0o604, 0o660]) {
      rmSync(configDir(), { recursive: true, force: true });
      withFile(`${TOKEN}\n`, bad);
      const result = await viaFile();
      expect(result.code, bad.toString(8)).toBe(1);
      expect(result.err).toMatch(/chmod 600/);
      expect(result.calls).toEqual([]);
    }
    for (const good of [0o600, 0o400]) {
      rmSync(configDir(), { recursive: true, force: true });
      withFile(`${TOKEN}\n`, good);
      expect((await viaFile()).code, good.toString(8)).toBe(0);
    }
  });

  test("a file owned by someone else is refused", async () => {
    withFile(`${TOKEN}\n`);
    const uid = process.getuid?.() ?? 0;
    const spy = vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    try {
      const result = await viaFile();
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/belongs to another user/);
      expect(result.calls).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  test("a folder that group or others can write to is refused", async () => {
    for (const dirMode of [0o775, 0o757, 0o777]) {
      rmSync(configDir(), { recursive: true, force: true });
      withFile(`${TOKEN}\n`, 0o600, dirMode);
      const result = await viaFile();
      expect(result.code, dirMode.toString(8)).toBe(1);
      expect(result.err).toMatch(/folder holding the admin token file is writable/);
      expect(result.calls).toEqual([]);
    }
    rmSync(configDir(), { recursive: true, force: true });
    withFile(`${TOKEN}\n`, 0o600, 0o755);
    expect((await viaFile()).code).toBe(0);
  });

  test("a single trailing line break is trimmed; whitespace anywhere else is refused with a clear message", async () => {
    for (const ok of [`${TOKEN}\n`, `${TOKEN}\r\n`, TOKEN]) {
      rmSync(configDir(), { recursive: true, force: true });
      withFile(ok);
      const result = await viaFile();
      expect(result.code, JSON.stringify(ok)).toBe(0);
      expect(((result.calls[0]?.init.headers ?? {}) as Record<string, string>).authorization).toBe(
        `Bearer ${TOKEN}`,
      );
    }
    for (const bad of [
      `${TOKEN.slice(0, 20)}\n${TOKEN.slice(20)}\n`,
      `${TOKEN.slice(0, 20)} ${TOKEN.slice(20)}\n`,
      `${TOKEN.slice(0, 20)}\t${TOKEN.slice(20)}`,
      ` ${TOKEN}\n`,
      `${TOKEN} \n`,
      `${TOKEN}\n\n`,
      `${TOKEN}\nsecond line\n`,
    ]) {
      rmSync(configDir(), { recursive: true, force: true });
      withFile(bad);
      const result = await viaFile();
      expect(result.code, JSON.stringify(bad)).toBe(1);
      expect(result.err).toMatch(/contains a space or line break/);
      expect(result.all).not.toContain(TOKEN.slice(0, 20));
      expect(result.calls).toEqual([]);
    }
    const env = await run(["check"], {
      env: { PROVISIONS_ADMIN_TOKEN: `${TOKEN.slice(0, 20)} ${TOKEN.slice(20)}` },
    });
    expect(env.code).toBe(1);
    expect(env.calls).toEqual([]);
  });

  test("the help text recommends the token file and warns that addresses reach the shell history", async () => {
    const result = await run(["--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/token FILE/);
    expect(result.out).toMatch(/recommended/);
    expect(result.out).toMatch(/shell history/);
    const example = readFileSync(join(REPO, ".dev.vars.example"), "utf8");
    expect(example).toMatch(/token FILE/);
    expect(example).toMatch(/shell history/);
  });
});

describe("the target: only real local hosts get plain http", () => {
  test("a hostname that merely starts with 127.0.0.1 or localhost is not local", async () => {
    for (const url of [
      "http://127.0.0.1.evil.example",
      "http://localhost.evil.example",
      "http://127.0.0.1@evil.example",
      "http://evil.example/127.0.0.1",
      "http://[::1]",
      "http://127.0.0.2",
      "http://0.0.0.0",
    ]) {
      const result = await run(["check"], { env: { PROVISIONS_URL: url } });
      expect(result.code, url).toBe(1);
      expect(result.calls, url).toEqual([]);
    }
    expect((await run(["check"], { env: { PROVISIONS_URL: "http://127.0.0.1:8787" } })).code).toBe(
      0,
    );
  });
});

describe("files the tool writes are complete and on disk before a wipe", () => {
  test("a large export is written whole, and the write is forced to disk before the first wipe call", async () => {
    const events: string[] = [];
    const rows = Array.from({ length: 200 }, (_, n) => ({
      id: `p${String(n).padStart(4, "0")}`,
      itemId: "i1",
      date: "2026-01-02",
    }));
    const pages = 40;
    let page = 0;
    const base = serverFor({ hasData: true });
    const result = await run(["restore", exportFileIn(root)], {
      deps: {
        writeFd: (fd, text) => {
          events.push(`write:${text.length}`);
          writeFileSync(fd, text);
          fsyncSync(fd);
          events.push("synced");
        },
      },
      handler: (call, n) => {
        if (call.path === "/api/admin/import/begin") events.push("begin");
        if (call.path === "/api/admin/export") {
          const cursor = call.body.cursor as { table: string };
          if (cursor.table === "purchases") {
            page += 1;
            return {
              body: {
                table: "purchases",
                rows: rows.map((r) => ({ ...r, id: `${r.id}-${page}` })),
                next: page < pages ? { table: "purchases", after: `p${page}` } : null,
                state: "ready",
                epoch: "e1",
                sequence: 5,
              },
            };
          }
        }
        return base(call, n);
      },
    });
    expect(result.code).toBe(0);
    const firstBegin = events.indexOf("begin");
    expect(events.indexOf("synced")).toBeGreaterThan(-1);
    expect(events.indexOf("synced")).toBeLessThan(firstBegin);
    const dir = join(root, "data", "provisions");
    const [name] = readdirSync(dir);
    const text = readFileSync(join(dir, name as string), "utf8");
    expect(text.endsWith("}\n")).toBe(true);
    const parsed = parseExportText(text, NOW_MS);
    expect(parsed.ok && parsed.value.rows.purchases.length).toBe(pages * 200);
    expect(statSync(join(dir, name as string)).size).toBe(Buffer.byteLength(text));
  });

  test("a failed write removes the partial file and stops the wipe from starting", async () => {
    const calls: string[] = [];
    const result = await run(["import", copyFixtureOutside(), "--wipe"], {
      deps: {
        writeFd: (fd) => {
          writeFileSync(fd, "partial");
          throw new Error("disk full");
        },
      },
      handler: (call, n) => {
        calls.push(call.path);
        return serverFor({ hasData: true })(call, n);
      },
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/could not write the output file completely/);
    expect(calls).not.toContain("/api/admin/import/begin");
    expect(readdirSync(join(root, "data", "provisions"))).toEqual([]);
  });
});

describe("an interrupted wipe", () => {
  test("a plain import refused with wipe_incomplete says to run the same command again with --wipe", async () => {
    const result = await run(["import", copyFixtureOutside()], {
      handler: ({ path }) =>
        path === "/api/admin/import/begin"
          ? { status: 409, body: { error: "wipe_incomplete" } }
          : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /earlier wipe did not finish; run the same command again with --wipe/,
    );
    expect(result.calls.map((c) => c.path)).toEqual([
      "/api/admin/households",
      "/api/admin/import/begin",
    ]);
  });

  test("batch and finish refusals with wipe_incomplete give the same message", async () => {
    const server = serverFor();
    for (const path of ["/api/admin/import/batch", "/api/admin/import/finish"]) {
      const result = await run(["import", copyFixtureOutside()], {
        handler: (call, n) =>
          call.path === path
            ? { status: 409, body: { error: "wipe_incomplete" } }
            : server(call, n),
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/run the same command again with --wipe/);
    }
  });

  test("with --wipe the continuing run takes no second safety export while the server says the wipe is unfinished", async () => {
    const base = serverFor({ hasData: true, wipePages: 2 });
    const calls: string[] = [];
    const result = await run(["import", copyFixtureOutside(), "--wipe"], {
      handler: async (call, n) => {
        calls.push(call.path);
        const answer = (await base(call, n)) as Answer;
        if (call.path === "/api/admin/status") {
          (answer.body as Record<string, unknown>).wiping = true;
        }
        return answer;
      },
    });
    expect(result.code).toBe(0);
    expect(calls).not.toContain("/api/admin/export");
    expect(result.out).toMatch(/earlier wipe did not finish/);
    expect(existsSync(join(root, "data"))).toBe(false);
  });
});

// ======================================================================================================
// Stores in export and restore (export file version 2)
// ======================================================================================================

describe("stores in the export, the restore and the wipe safety export", () => {
  const dataDir = () => join(root, "data", "provisions");
  const writtenExports = () =>
    existsSync(dataDir())
      ? readdirSync(dataDir()).map((name) =>
          JSON.parse(readFileSync(join(dataDir(), name), "utf8")),
        )
      : [];

  test("export writes version 2 with the store rows, and prints their count", async () => {
    const result = await run(["export"]);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Exported 2 items, 1 pointers, 0 adds, 1 purchases, 1 stores to /);
    const [file] = writtenExports();
    expect(file.version).toBe(2);
    expect(file.rows.stores).toEqual(ROWS.stores);
    // The server was asked for every table, the stores page last.
    const tables = result.calls
      .filter((c) => c.path === "/api/admin/export")
      .map((c) => (c.body.cursor as { table: string }).table);
    expect(tables).toEqual(["items", "pointers", "adds", "purchases", "stores"]);
  });

  test("an older server with no stores page still exports: the file has no stores and says 0 stores", async () => {
    const result = await run(["export"], { handler: serverFor({ noStoresPage: true }) });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Exported 2 items, 1 pointers, 0 adds, 1 purchases, 0 stores to /);
    expect(result.out).not.toMatch(/WARNING/);
    const [file] = writtenExports();
    expect(file.version).toBe(2);
    expect(file.rows.stores).toEqual([]);
    // The file restores.
    const restored = await run(["restore", join(dataDir(), readdirSync(dataDir())[0] as string)]);
    expect(restored.code).toBe(0);
  });

  test("restore prints the store count, sends the stores first, and sends exactly the file's rows", async () => {
    const file = exportFileIn(root);
    const result = await run(["restore", file], { handler: serverFor({ hasData: false }) });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Restoring 2 items, 1 pointers, 0 adds, 1 purchases, 1 stores\./);
    const batches = result.calls.filter((c) => c.path === "/api/admin/import/batch");
    expect(Object.keys(batches[0]?.body ?? {})).toEqual(["stores"]);
    expect(batches[0]?.body.stores).toEqual(ROWS.stores);
  });

  test("the safety export before a restore's wipe writes the store rows and counts them", async () => {
    const file = exportFileIn(root);
    const result = await run(["restore", file], { handler: serverFor({ hasData: true }) });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(
      /exporting it before the wipe[\s\S]*Exported 2 items, 1 pointers, 0 adds, 1 purchases, 1 stores to /,
    );
    const [safety] = writtenExports();
    expect(safety.rows.stores).toEqual(ROWS.stores);
    // The safety export was taken before the first wipe call.
    const paths = result.calls.map((c) => c.path);
    expect(paths.indexOf("/api/admin/export")).toBeLessThan(
      paths.indexOf("/api/admin/import/begin"),
    );
  });

  test("the safety export before an import --wipe writes and counts stores too", async () => {
    const result = await run(["import", copyFixtureOutside(), "--wipe"], {
      handler: serverFor({ hasData: true }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Exported 2 items, 1 pointers, 0 adds, 1 purchases, 1 stores to /);
    expect(writtenExports()[0].rows.stores).toEqual(ROWS.stores);
  });

  test("a wipe is not started when the safety export of stores would not restore", async () => {
    // The server hands back a store row the file checks refuse (a name that is not clean).
    const broken = serverFor({ hasData: true });
    const result = await run(["restore", exportFileIn(root)], {
      handler: (call, n) => {
        const answer = broken(call, n) as { body?: { table?: string; rows?: unknown[] } };
        if (call.path === "/api/admin/export" && answer.body?.table === "stores") {
          return { body: { ...answer.body, rows: [{ ...ROWS.stores[0], name: " padded " }] } };
        }
        return answer;
      },
    });
    expect(result.code).toBe(1);
    expect(result.all).toMatch(/not restorable/);
    expect(result.calls.some((c) => c.path === "/api/admin/import/begin")).toBe(false);
  });

  test("a file marked version 3 is refused as newer, before any request", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...written, version: 3 }));
    const result = await run(["restore", file]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toMatch(
      /version 3 is newer than this tool reads \(version 2\); update the tool/,
    );
  });

  describe("a server from before stores", () => {
    const withoutStores = () => {
      const file = exportFileIn(root);
      const written = JSON.parse(readFileSync(file, "utf8"));
      written.rows.stores = [];
      writeFileSync(file, JSON.stringify(written));
      return file;
    };
    const beyondProbe = (calls: { path: string }[]) =>
      calls.filter(
        (c) => c.path.startsWith("/api/admin/import/") || c.path === "/api/admin/status",
      );

    test("restore of a file with stores is refused before the safety export, any wipe or any import request", async () => {
      const result = await run(["restore", exportFileIn(root)], {
        handler: serverFor({ hasData: true, noStoresPage: true }),
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/server is older than this tool and cannot hold them/);
      expect(result.err).toMatch(/deploy the current version first/);
      // The household is resolved first, then the one stores probe, and nothing else.
      expect(result.calls.map((c) => c.path)).toEqual([
        "/api/admin/households",
        "/api/admin/export",
      ]);
      expect(result.calls[1]?.body).toEqual({ cursor: { table: "stores", after: "" } });
      expect(result.calls[1]?.query).toBe("?household=household");
      expect(beyondProbe(result.calls)).toEqual([]);
      expect(existsSync(dataDir())).toBe(false);
    });

    test("restore of a file without stores works as before and sends no stores batch", async () => {
      const result = await run(["restore", withoutStores()], {
        handler: serverFor({ hasData: true, noStoresPage: true }),
      });
      expect(result.code).toBe(0);
      const batches = result.calls
        .filter((c) => c.path === "/api/admin/import/batch")
        .map((c) => Object.keys(c.body));
      expect(batches).toEqual([["items"], ["pointers"], ["purchases"]]);
      expect(
        result.calls.some(
          (c) =>
            c.path === "/api/admin/export" &&
            (c.body.cursor as { table: string }).table === "stores",
        ),
      ).toBe(false);
    });

    test("a server that answers the stores probe with something else is not mistaken for an old one", async () => {
      const result = await run(["restore", exportFileIn(root)], {
        handler: () => ({ status: 500, body: { error: "boom" } }),
        deps: { sleep: async () => {} },
      });
      expect(result.code).toBe(1);
      expect(result.err).not.toMatch(/older than this tool/);
      expect(beyondProbe(result.calls)).toEqual([]);
    });

    test("import --wipe never carries store rows, so it is not probed and works as before", async () => {
      const result = await run(["import", copyFixtureOutside(), "--wipe"], {
        handler: serverFor({ hasData: true, noStoresPage: true }),
      });
      expect(result.code).toBe(0);
      expect(
        result.calls
          .filter((c) => c.path === "/api/admin/import/batch")
          .every((c) => !("stores" in c.body)),
      ).toBe(true);
    });
  });

  test("restore of a file with stores probes the stores page once, before the wipe, then proceeds", async () => {
    const result = await run(["restore", exportFileIn(root)], {
      handler: serverFor({ hasData: false }),
    });
    expect(result.code).toBe(0);
    const paths = result.calls.map((c) => c.path);
    const probes = result.calls.filter(
      (c) =>
        c.path === "/api/admin/export" && (c.body.cursor as { table: string }).table === "stores",
    );
    expect(probes).toHaveLength(1);
    expect(result.calls.indexOf(probes[0] as (typeof result.calls)[number])).toBeLessThan(
      paths.indexOf("/api/admin/import/begin"),
    );
    expect(paths).toContain("/api/admin/import/finish");
  });

  test("a version 1 file without stores restores (this is what an older tool wrote)", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    written.version = 1;
    written.rows.stores = undefined;
    writeFileSync(file, JSON.stringify(written));
    const result = await run(["restore", file], { handler: serverFor({ hasData: false }) });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Restoring 2 items, 1 pointers, 0 adds, 1 purchases, 0 stores\./);
    const batches = result.calls
      .filter((c) => c.path === "/api/admin/import/batch")
      .map((c) => Object.keys(c.body)[0]);
    expect(batches).toEqual(["items", "pointers", "purchases"]);
  });

  test("a version 1 file that has a stores key, and a version 2 file without one, are refused before any request", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...written, version: 1 }));
    const v1 = await run(["restore", file]);
    expect(v1.code).toBe(1);
    expect(v1.calls).toEqual([]);
    expect(v1.err).toMatch(/not valid \(rows\.stores\)/);

    written.rows.stores = undefined;
    writeFileSync(file, JSON.stringify(written));
    const v2 = await run(["restore", file]);
    expect(v2.code).toBe(1);
    expect(v2.calls).toEqual([]);
    expect(v2.err).toMatch(/not valid \(rows\.stores\)/);
  });

  test("a restore file with a store name that clashes with another is refused before any request", async () => {
    const file = exportFileIn(root);
    const written = JSON.parse(readFileSync(file, "utf8"));
    written.rows.stores = [ROWS.stores[0], { ...ROWS.stores[0], id: "s2", name: "corner shop" }];
    writeFileSync(file, JSON.stringify(written));
    const result = await run(["restore", file]);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.err).toMatch(/not valid \(rows\.stores\[0\]\.name\)/);
    expect(result.all).not.toMatch(/corner/i);
  });

  test("check names store problems by kind and row ID, and follows the stores phase to the end", async () => {
    const phases = ["items", "keys", "pointers", "adds", "purchases", "stores", "changes"];
    const result = await run(["check"], {
      handler: ({ body }) => {
        const cursor = body.cursor as { phase: string };
        const at = phases.indexOf(cursor.phase);
        const next = phases[at + 1];
        const stores = cursor.phase === "stores";
        return {
          body: {
            phase: cursor.phase,
            checked: stores ? 3 : 1,
            counts: stores
              ? { "store-malformed": 1, "store-name-duplicate": 2, "store-row-limit": 1 }
              : {},
            ids: stores
              ? {
                  "store-malformed": ["s-bad"],
                  "store-name-duplicate": ["s-a", "s-b"],
                  "store-row-limit": ["stores"],
                }
              : {},
            next: next === undefined ? null : { phase: next, after: "" },
          },
        };
      },
    });
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/Checked 9 rows: 4 violations/);
    expect(result.out).toMatch(/store-malformed: 1 \(ids: s-bad\)/);
    expect(result.out).toMatch(/store-name-duplicate: 2 \(ids: s-a, s-b\)/);
    expect(result.out).toMatch(/store-row-limit: 1 \(ids: stores\)/);
    const asked = result.calls
      .filter((c) => c.path === "/api/admin/check")
      .map((c) => (c.body.cursor as { phase: string }).phase);
    expect(asked).toEqual(phases);
  });
});

// ---- households --------------------------------------------------------------------------------

const HOME_QUERY = "?household=household";
const households = (calls: Call[]) => calls.filter((c) => c.path === "/api/admin/households");
const OTHER = { id: "second", name: "Cabin", createdAt: 1_700_100_000_000, memberCount: 1 };

/** A check that takes three pages, to prove every page carries the household. */
const pagedCheck: Handler = (call, n) => {
  if (call.path === "/api/admin/households") return { body: { households: [HOUSEHOLD] } };
  const phases = ["items", "keys", "pointers"];
  const index = n - 2;
  return {
    body: {
      phase: phases[index],
      checked: 1,
      counts: {},
      ids: {},
      next: index === 2 ? null : { phase: phases[index + 1], after: "" },
    },
  };
};

describe("the households command", () => {
  test("prints one line per household, oldest first, and sends no household parameter", async () => {
    const result = await run(["households"], {
      handler: serverFor({ households: [HOUSEHOLD, OTHER] }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      "household  Home  created 2023-11-14  2 members\nsecond  Cabin  created 2023-11-16  1 members\n",
    );
    expect(result.calls.map((c) => [c.path, c.query])).toEqual([["/api/admin/households", ""]]);
  });

  test("says so when there are none", async () => {
    const result = await run(["households"], { handler: serverFor({ households: [] }) });
    expect(result.code).toBe(0);
    expect(result.out).toBe("No households.\n");
  });

  test("an answer of the wrong shape is refused, and a name is printed safely", async () => {
    for (const body of [
      {},
      { households: [{ id: "bad id!", name: "x", createdAt: 1, memberCount: 1 }] },
      { households: [{ id: "a", name: "x", createdAt: "no", memberCount: 1 }] },
      { households: [{ id: "a", name: 5, createdAt: 1, memberCount: 1 }] },
      { households: [{ id: "a", name: "x", createdAt: 1, memberCount: -1 }] },
    ]) {
      const result = await run(["households"], {
        handler: () => ({ body }),
        handlesHouseholds: true,
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/unexpected answer to a households request/);
    }
    const hostile = await run(["households"], {
      handlesHouseholds: true,
      handler: () => ({
        body: { households: [{ ...HOUSEHOLD, name: "Home\u001b]52;c;eA==\u0007" }] },
      }),
    });
    expect(hostile.out).not.toContain("\u001b");
    expect(hostile.out).toContain("Home?]52;c;eA==?");
  });
});

/** A named household is still checked against the server first: one unscoped `households` probe. */
function afterProbe(calls: Call[]): Call[] {
  expect(calls[0]?.path).toBe("/api/admin/households");
  expect(calls[0]?.query).toBe("");
  return calls.slice(1);
}

describe("choosing the household", () => {
  test("a command resolves the only household once, and every request carries it", async () => {
    const result = await run(["export"]);
    expect(result.code).toBe(0);
    expect(households(result.calls)).toHaveLength(1);
    expect(result.calls[0]?.path).toBe("/api/admin/households");
    expect(result.calls[0]?.query).toBe("");
    const rest = result.calls.slice(1);
    expect(rest.map((c) => c.path)).toEqual(
      ["items", "pointers", "adds", "purchases", "stores"].map(() => "/api/admin/export"),
    );
    expect(rest.every((c) => c.query === HOME_QUERY)).toBe(true);
  });

  test("--household is used as given (after one probe that it exists on this server) on every request of a multi-page export", async () => {
    const result = await run(["export", "--household", "second"], {
      handler: serverFor({ households: [HOUSEHOLD, OTHER] }),
    });
    expect(result.code).toBe(0);
    const rest = afterProbe(result.calls);
    expect(rest).toHaveLength(5);
    expect(rest.every((c) => c.query === "?household=second")).toBe(true);
  });

  test("a multi-page check resolves once and sends the household on every page", async () => {
    const result = await run(["check"], { handler: pagedCheck, handlesHouseholds: true });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Checked 3 rows/);
    expect(households(result.calls)).toHaveLength(1);
    const pages = result.calls.filter((c) => c.path === "/api/admin/check");
    expect(pages).toHaveLength(3);
    expect(pages.every((c) => c.query === HOME_QUERY)).toBe(true);
  });

  test("import --wipe: the status, safety export, wipe calls, batches and finish all carry it, resolved once", async () => {
    const file = copyFixtureOutside();
    const result = await run(["import", file, "--wipe", "--household", "second"], {
      handler: serverFor({ hasData: true, wipePages: 3, households: [HOUSEHOLD, OTHER] }),
    });
    expect(result.code).toBe(0);
    const sent = afterProbe(result.calls);
    const paths = new Set(sent.map((c) => c.path));
    for (const path of [
      "/api/admin/status",
      "/api/admin/export",
      "/api/admin/import/begin",
      "/api/admin/import/batch",
      "/api/admin/import/finish",
    ]) {
      expect(paths.has(path), path).toBe(true);
    }
    expect(sent.filter((c) => c.path === "/api/admin/import/begin")).toHaveLength(3);
    expect(sent.every((c) => c.query === "?household=second")).toBe(true);
  });

  test("import --wipe without --household resolves exactly once", async () => {
    const result = await run(["import", copyFixtureOutside(), "--wipe"], {
      handler: serverFor({ hasData: true }),
    });
    expect(result.code).toBe(0);
    expect(households(result.calls)).toHaveLength(1);
    expect(result.calls[0]?.path).toBe("/api/admin/households");
    expect(result.calls.slice(1).every((c) => c.query === HOME_QUERY)).toBe(true);
  });

  test("restore: the safety export, wipe, batches, finish and the final check all carry it, resolved once", async () => {
    const file = exportFileIn(root);
    const result = await run(["restore", file], { handler: serverFor({ hasData: true }) });
    expect(result.code).toBe(0);
    expect(households(result.calls)).toHaveLength(1);
    const paths = result.calls.map((c) => c.path);
    expect(paths.at(-1)).toBe("/api/admin/check");
    expect(paths).toContain("/api/admin/export");
    expect(paths).toContain("/api/admin/import/begin");
    expect(result.calls.slice(1).every((c) => c.query === HOME_QUERY)).toBe(true);
    const named = await run(["restore", file, "--household", "second"], {
      handler: serverFor({ hasData: true, households: [HOUSEHOLD, OTHER] }),
    });
    expect(named.code).toBe(0);
    const namedSent = afterProbe(named.calls);
    expect(namedSent.length).toBeGreaterThan(4);
    expect(namedSent.every((c) => c.query === "?household=second")).toBe(true);
  });

  test("init, rekey and check take the household too", async () => {
    for (const command of ["init", "rekey", "check"]) {
      const result = await run([command, "--household", "second"], {
        handler: serverFor({ households: [HOUSEHOLD, OTHER] }),
      });
      const sent = afterProbe(result.calls);
      expect(sent, command).toHaveLength(1);
      expect(sent[0]?.query, command).toBe("?household=second");
    }
  });

  test("no household at all: the message says to make one with household create, and nothing else is sent", async () => {
    const result = await run(["check"], { handler: serverFor({ households: [] }) });
    expect(result.code).toBe(1);
    expect(result.err).toContain("There is no household yet. Make one with: household create");
    expect(result.calls.map((c) => c.path)).toEqual(["/api/admin/households"]);
  });

  test("several households: lists each id and name, says to pass --household, and sends nothing else", async () => {
    const result = await run(["export"], {
      handler: serverFor({ households: [HOUSEHOLD, OTHER] }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("--household <id>");
    expect(result.err).toContain("household  Home");
    expect(result.err).toContain("second  Cabin");
    expect(result.calls.map((c) => c.path)).toEqual(["/api/admin/households"]);
    const bad = await run(["export"], {
      handler: () => ({ body: { households: [{ ...HOUSEHOLD, id: "x y" }, OTHER] } }),
      handlesHouseholds: true,
    });
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/unexpected answer to a households request/);
  });

  test("a 404 no_household from a route prints the no-household message", async () => {
    for (const argv of [["init"], ["rekey"], ["import", copyFixtureOutside()]]) {
      const result = await run(argv, {
        handler: ({ path }) =>
          path === "/api/admin/init" ||
          path === "/api/admin/rekey" ||
          path === "/api/admin/import/begin"
            ? { status: 404, body: { error: "no_household" } }
            : {},
      });
      expect(result.code, argv[0]).toBe(1);
      expect(result.err, argv[0]).toContain(
        "There is no household yet. Make one with: household create",
      );
    }
  });

  test("a bad --household id sends nothing and is a usage error", async () => {
    for (const bad of ["a b", "x/y", "", "a".repeat(65), "id?x=1", "é"]) {
      for (const argv of [
        ["export"],
        ["check"],
        ["init"],
        ["rekey"],
        ["members"],
        ["connector-key", "list"],
        ["connector-key", "revoke", "a@example.com"],
        ["invite", "a@example.com"],
        ["member", "remove", "a@example.com", "--yes"],
        ["import", copyFixtureOutside()],
        ["restore", exportFileIn(root)],
      ]) {
        const result = await run([...argv, "--household", bad]);
        expect(result.code, `${argv[0]} ${bad}`).toBe(2);
        expect(result.calls, `${argv[0]} ${bad}`).toEqual([]);
      }
    }
  });

  test("--household on a deployment-wide command is a usage error and sends nothing", async () => {
    for (const argv of [
      ["end-sessions", "a@example.com"],
      ["sign-in-code", "a@example.com"],
      ["households"],
    ]) {
      const result = await run([...argv, "--household", "household"]);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls, argv.join(" ")).toEqual([]);
    }
  });

  test("deployment-wide commands never send the parameter", async () => {
    for (const argv of [
      ["end-sessions", "a@example.com"],
      ["sign-in-code", "a@example.com"],
    ]) {
      const result = await run(argv, { handler: () => ({ body: { keys: [], revoked: true } }) });
      expect(result.calls.length, argv.join(" ")).toBeGreaterThan(0);
      expect(
        result.calls.every((c) => c.query === ""),
        argv.join(" "),
      ).toBe(true);
    }
  });

  test("import --dry-run sends nothing and does not resolve, with or without --household", async () => {
    const file = copyFixtureOutside();
    for (const extra of [[], ["--household", "second"]]) {
      const result = await run(["import", file, "--dry-run", ...extra], {
        env: { PROVISIONS_ADMIN_TOKEN: undefined, PROVISIONS_URL: undefined },
        fetchThrows: new Error("the network must not be touched"),
      });
      expect(result.code).toBe(0);
      expect(result.calls).toEqual([]);
    }
  });

  test("the token is read lazily and is still scrubbed through the scoped client", async () => {
    const result = await run(["export"], {
      handler: () => ({ status: 400, body: { error: TOKEN } }),
      handlesHouseholds: true,
    });
    expect(result.code).toBe(1);
    expect(result.all).not.toContain(TOKEN);
    const none = await run(["export", "--household", "second"], {
      env: { PROVISIONS_ADMIN_TOKEN: undefined },
    });
    expect(none.code).toBe(1);
    expect(none.calls).toEqual([]);
  });
});

// ---- members, invitations -----------------------------------------------------------------------

describe("the members command", () => {
  test("lists members and pending invitations with dates, and 'never' for no expiry", async () => {
    const result = await run(["members", "--household", "second"], {
      handler: ({ path }) =>
        path === "/api/admin/members"
          ? {
              body: {
                members: [
                  { email: "owner@example.com", role: "owner", joinedAt: 1_700_000_000_000 },
                  { email: "kid@example.com", role: "member", joinedAt: 1_700_100_000_000 },
                ],
                invitations: [
                  { email: "new@example.com", createdAt: 1_700_200_000_000, expiresAt: null },
                  {
                    email: "later@example.com",
                    createdAt: 1_700_200_000_000,
                    expiresAt: 1_700_800_000_000,
                  },
                ],
              },
            }
          : {},
    });
    expect(result.code).toBe(0);
    const sent = afterProbe(result.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.query).toBe("?household=second");
    expect(sent[0]?.body).toEqual({});
    expect(result.out).toContain("owner@example.com  owner  joined 2023-11-14");
    expect(result.out).toContain("kid@example.com  member  joined 2023-11-16");
    expect(result.out).toContain("new@example.com  invited 2023-11-17  expires never");
    expect(result.out).toContain("later@example.com  invited 2023-11-17  expires 2023-11-24");
    expect(result.out).not.toContain("No pending invitations.");
  });

  test("says when there are no pending invitations, and resolves the only household", async () => {
    const result = await run(["members"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("owner@example.com  owner");
    expect(result.out).toContain("No pending invitations.");
    expect(result.calls.map((c) => [c.path, c.query])).toEqual([
      ["/api/admin/households", ""],
      ["/api/admin/members", HOME_QUERY],
    ]);
  });

  test("a malformed answer is refused, and takes no arguments", async () => {
    for (const body of [
      {},
      { members: [], invitations: 3 },
      { members: [{ email: "a@example.com", role: "boss", joinedAt: 1 }], invitations: [] },
      { members: [{ email: "a@example.com", role: "owner", joinedAt: "x" }], invitations: [] },
      {
        members: [],
        invitations: [{ email: "a@example.com", createdAt: 1, expiresAt: "soon" }],
      },
    ]) {
      const result = await run(["members"], {
        handler: ({ path }) => (path === "/api/admin/members" ? { body } : {}),
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/unexpected answer to a members request/);
    }
    expect((await run(["members", "extra"])).code).toBe(2);
  });
});

describe("the invite command", () => {
  const usable = (expiresAt: number | null) => (call: Call) =>
    call.path === "/api/admin/invite" ? { body: { usable: true, listed: true, expiresAt } } : {};

  test("says NO email is sent, that the person signs in with a code, and exits 0 when usable", async () => {
    const result = await run(["invite", "new@example.com", "--household", "second"], {
      handler: usable(1_700_600_000_000),
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/No email is sent/);
    expect(result.out).toMatch(/sign in with a code/);
    expect(result.out).toContain("usable");
    expect(result.out).toContain("2023-11-21");
    expect(result.all).not.toContain("new@example.com");
    const sent = afterProbe(result.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ email: "new@example.com" });
    expect(sent[0]?.query).toBe("?household=second");
  });

  test("a usable invitation that never expires says never", async () => {
    const result = await run(["invite", "new@example.com"], { handler: usable(null) });
    expect(result.code).toBe(0);
    expect(result.out).toContain("never");
  });

  test("a void invitation says why that can be, and exits 0 (it is not an error)", async () => {
    const result = await run(["invite", "new@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/invite"
          ? { body: { usable: false, listed: true, expiresAt: null } }
          : {},
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/No email was sent/);
    expect(result.out).toMatch(/void/);
    expect(result.out).toMatch(/member of, or invited to, another household/);
    expect(result.out).toMatch(/already holds your invitation/);
    expect(result.all).not.toContain("new@example.com");
  });

  test("is never retried, even when the server fails", async () => {
    const result = await run(["invite", "new@example.com"], {
      handler: (call) => (call.path === "/api/admin/invite" ? { status: 503, body: {} } : {}),
    });
    expect(result.code).toBe(1);
    expect(result.calls.filter((c) => c.path === "/api/admin/invite")).toHaveLength(1);
  });

  test("the daily limit, a bad address and no household each get a clear message", async () => {
    const answer = (status: number, error: string) => (call: Call) =>
      call.path === "/api/admin/invite" ? { status, body: { error } } : {};
    const limit = await run(["invite", "a@example.com"], { handler: answer(409, "limit") });
    expect(limit.code).toBe(1);
    expect(limit.err).toMatch(/daily limit/);
    const bad = await run(["invite", "a@example.com"], { handler: answer(400, "bad_request") });
    expect(bad.code).toBe(1);
    expect(bad.err).toMatch(/cannot be invited|can be invited/);
    const none = await run(["invite", "a@example.com"], { handler: answer(404, "no_household") });
    expect(none.code).toBe(1);
    expect(none.err).toContain("There is no household yet. Make one with: household create");
    for (const result of [limit, bad, none]) expect(result.all).not.toContain("a@example.com");
  });

  test("a household that already has members: the tool says they invite from Settings", async () => {
    const full = await run(["invite", "a@example.com"], {
      handler: (call: Call) =>
        call.path === "/api/admin/invite" ? { status: 409, body: { error: "has_members" } } : {},
    });
    expect(full.code).toBe(1);
    expect(full.err).toContain("already has members");
    expect(full.err).toContain("Settings");
    expect(full.err).toContain("Nothing was changed");
    expect(full.all).not.toContain("a@example.com");
  });

  test("needs exactly one address, and an answer of the wrong shape is refused", async () => {
    for (const argv of [
      ["invite"],
      ["invite", "nobody"],
      ["invite", "a@example.com", "b@example.com"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls, argv.join(" ")).toEqual([]);
    }
    const odd = await run(["invite", "a@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/invite" ? { body: { usable: "yes", expiresAt: 1 } } : {},
    });
    expect(odd.code).toBe(1);
    expect(odd.err).toMatch(/unexpected answer to an invite request/);
  });
});

describe("the member remove command", () => {
  test("without --yes it sends nothing, exits 2 and says to add --yes", async () => {
    const result = await run(["member", "remove", "kid@example.com"]);
    expect(result.code).toBe(2);
    expect(result.calls).toEqual([]);
    expect(result.err).toMatch(/--yes/);
    expect(result.all).not.toContain("kid@example.com");
  });

  test("with --yes it removes, says what is deleted, and carries the household", async () => {
    const result = await run(
      ["member", "remove", "kid@example.com", "--yes", "--household", "second"],
      {
        handler: (call) =>
          call.path === "/api/admin/member/remove" ? { body: { removed: true } } : {},
      },
    );
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/account, sessions and connector key/);
    expect(result.all).not.toContain("kid@example.com");
    const sent = afterProbe(result.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ email: "kid@example.com" });
    expect(sent[0]?.query).toBe("?household=second");
  });

  test("resolves the only household first when none is given", async () => {
    const result = await run(["member", "remove", "kid@example.com", "--yes"]);
    expect(result.code).toBe(0);
    expect(result.calls.map((c) => [c.path, c.query])).toEqual([
      ["/api/admin/households", ""],
      ["/api/admin/member/remove", HOME_QUERY],
    ]);
  });

  test("not_a_member says that address is not a member of that household; no_household says so too", async () => {
    const notMember = await run(["member", "remove", "kid@example.com", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/member/remove"
          ? { status: 404, body: { error: "not_a_member" } }
          : {},
    });
    expect(notMember.code).toBe(1);
    expect(notMember.out).toContain("That address is not a member of that household.");
    expect(notMember.all).not.toContain("kid@example.com");
    const none = await run(["member", "remove", "kid@example.com", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/member/remove"
          ? { status: 404, body: { error: "no_household" } }
          : {},
    });
    expect(none.code).toBe(1);
    expect(none.err).toContain("There is no household yet.");
  });

  test("is not retried, and needs the remove word and one address", async () => {
    const failed = await run(["member", "remove", "kid@example.com", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/member/remove" ? { status: 503, body: {} } : {},
    });
    expect(failed.code).toBe(1);
    expect(failed.calls.filter((c) => c.path === "/api/admin/member/remove")).toHaveLength(1);
    for (const argv of [
      ["member"],
      ["member", "add", "a@example.com"],
      ["member", "remove", "--yes"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls, argv.join(" ")).toEqual([]);
    }
  });
});

describe("sign-in-code for an address that is not a member", () => {
  test("says so without echoing the address, and exits 1", async () => {
    const refuse = () => ({ status: 403, body: { error: "not_listed" } });
    const code = await run(["sign-in-code", "who@example.com"], { handler: refuse });
    expect(code.code).toBe(1);
    expect(code.out).toContain("not a member of a household, or has no invitation");
    expect(code.out).toContain("no code was made");
    expect(code.all).not.toContain("who@example.com");
  });
});

describe("the usage text", () => {
  test("lists the household commands, --household and --yes", async () => {
    const result = await run(["--help"]);
    expect(result.code).toBe(0);
    for (const word of [
      "households",
      "members",
      "invite",
      "member remove",
      "--yes",
      "--household",
    ]) {
      expect(result.out, word).toContain(word);
    }
    expect(result.out).toMatch(/only household/);
    for (const word of [
      'household create "<name>"',
      "household delete --household <id> --yes",
      "EXPORT FIRST",
      "ADMIN_SIGN_IN_CODES",
      "APP_URL",
    ]) {
      expect(result.out, word).toContain(word);
    }
  });
});

describe("the allow-list as a gate: members, invite and invite cancel", () => {
  const members = (listed: (boolean | undefined)[]) => (call: Call) =>
    call.path === "/api/admin/members"
      ? {
          body: {
            members: [
              {
                email: "a@example.com",
                role: "owner",
                joinedAt: 1_700_000_000_000,
                ...flag(listed[0]),
              },
              {
                email: "b@example.com",
                role: "member",
                joinedAt: 1_700_000_000_000,
                ...flag(listed[1]),
              },
            ],
            invitations: [
              {
                email: "c@example.com",
                createdAt: 1_700_000_000_000,
                expiresAt: null,
                ...flag(listed[2]),
              },
            ],
          },
        }
      : {};
  const flag = (value: boolean | undefined) => (value === undefined ? {} : { listed: value });

  test("members marks the people and invitations the list blocks and ends with a warning", async () => {
    const result = await run(["members"], { handler: members([true, false, false]) });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/b@example.com .*NOT ON ALLOWED_EMAILS/);
    expect(result.out).toMatch(/c@example.com .*NOT ON ALLOWED_EMAILS/);
    expect(result.out).not.toMatch(/a@example.com .*NOT ON/);
    expect(result.out).toMatch(/WARNING: 2 of these are not on ALLOWED_EMAILS/);
    expect(result.out).toMatch(/member remove/);
    expect(result.out).toMatch(/invite cancel/);
  });

  test("members with no list (no field) or everyone listed prints no warning", async () => {
    for (const listed of [
      [undefined, undefined, undefined],
      [true, true, true],
    ]) {
      const result = await run(["members"], { handler: members(listed) });
      expect(result.code).toBe(0);
      expect(result.out).not.toMatch(/NOT ON|WARNING/);
    }
  });

  test("invite warns when the address is not on the list, and a void one is exit 0", async () => {
    const result = await run(["invite", "new@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/invite"
          ? { body: { usable: true, listed: false, expiresAt: 1_700_600_000_000 } }
          : {},
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/WARNING: that address is not on ALLOWED_EMAILS/);
    expect(result.out).toMatch(/cannot sign in until/);
    const voided = await run(["invite", "new@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/invite"
          ? { body: { usable: false, listed: false, expiresAt: null } }
          : {},
    });
    expect(voided.code).toBe(0);
    expect(voided.out).toMatch(/void/);
    expect(voided.all).not.toContain("new@example.com");
  });

  test("invite cancel needs --yes (nothing sent without it), sends the household, and reports the count", async () => {
    const refused = await run(["invite", "cancel", "new@example.com"]);
    expect(refused.code).toBe(2);
    expect(refused.calls).toEqual([]);
    const result = await run([
      "invite",
      "cancel",
      "new@example.com",
      "--yes",
      "--household",
      "second",
    ]);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/Cancelled 1 pending invitation/);
    const sent = afterProbe(result.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.path).toBe("/api/admin/invite/cancel");
    expect(sent[0]?.query).toBe("?household=second");
    expect(sent[0]?.body).toEqual({ email: "new@example.com" });
    expect(result.all).not.toContain("new@example.com");
  });

  test("invite cancel: not_invited is said plainly and exits 1", async () => {
    const result = await run(["invite", "cancel", "new@example.com", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/invite/cancel"
          ? { status: 404, body: { error: "not_invited" } }
          : {},
    });
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/no pending invitation/);
  });
});

describe("a server from before households", () => {
  /** An old server: it has no `households` route (a plain 404), and answers the rest as before. */
  const old =
    (inner: Handler = serverFor({ hasData: false })): Handler =>
    (call, n) =>
      call.path === "/api/admin/households" ||
      [
        "/api/admin/members",
        "/api/admin/invite",
        "/api/admin/invite/cancel",
        "/api/admin/member/remove",
      ].includes(call.path)
        ? { status: 404, body: { error: "not_found" } }
        : inner(call, n);

  test("export, check and init go on without a household: no household parameter on any request", async () => {
    for (const argv of [["export"], ["check"], ["init"]]) {
      const inner: Handler = (call, n) =>
        call.path === "/api/admin/init"
          ? { body: { state: "ready", created: false } }
          : serverFor({ hasData: false })(call, n);
      const result = await run(argv, { handler: old(inner), handlesHouseholds: true });
      expect(result.code, argv[0]).toBe(0);
      expect(result.calls[0]?.path).toBe("/api/admin/households");
      expect(result.calls.slice(1).length).toBeGreaterThan(0);
      expect(
        result.calls.every((c) => c.query === ""),
        argv[0],
      ).toBe(true);
      expect(result.all).not.toMatch(/no admin routes/);
    }
  });

  test("the commands that only exist on a new server say the server is older than the tool", async () => {
    for (const argv of [
      ["households"],
      ["members"],
      ["invite", "a@example.com"],
      ["invite", "cancel", "a@example.com", "--yes"],
      ["member", "remove", "a@example.com", "--yes"],
    ]) {
      const result = await run(argv, { handler: old(), handlesHouseholds: true });
      expect(result.code, argv.join(" ")).toBe(1);
      expect(result.err, argv.join(" ")).toMatch(/older than this tool/);
      expect(result.err).not.toMatch(/no admin routes/);
    }
  });

  test("--household against an old server stops after the one probe: nothing is wiped or sent", async () => {
    const file = exportFileIn(root);
    for (const argv of [
      ["restore", file, "--household", "second"],
      ["import", copyFixtureOutside(), "--wipe", "--household", "second"],
      ["init", "--household", "second"],
      ["export", "--household", "second"],
    ]) {
      const result = await run(argv, { handler: old(), handlesHouseholds: true });
      expect(result.code, argv[0]).not.toBe(0);
      expect(
        result.calls.map((c) => c.path),
        argv[0],
      ).toEqual(["/api/admin/households"]);
      expect(result.err, argv[0]).toMatch(/older than this tool/);
      expect(result.err, argv[0]).toMatch(/without --household/);
    }
  });

  test("a 401 or a no_household 404 from the households call is NOT taken for an old server", async () => {
    const unauthorized = await run(["export"], {
      handler: () => ({ status: 401, body: {} }),
      handlesHouseholds: true,
    });
    expect(unauthorized.code).toBe(1);
    expect(unauthorized.err).toMatch(/refused the admin token/);
    expect(unauthorized.calls).toHaveLength(1);
    const none = await run(["export"], {
      handler: () => ({ status: 404, body: { error: "no_household" } }),
      handlesHouseholds: true,
    });
    expect(none.code).toBe(1);
    expect(none.calls).toHaveLength(1);
  });
});

describe("no_household when --household was named", () => {
  test("says there is no household with that id and points at the households command", async () => {
    const result = await run(["export", "--household", "ghost"], {
      handler: () => ({ status: 404, body: { error: "no_household" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/no household with that id/);
    expect(result.err).toMatch(/households command/);
    expect(result.err).not.toMatch(/no household yet/);
  });
});

// ---- invitation emails, household create and delete, the switched-off sign-in code -------------

describe("the invite command reports the email", () => {
  const answer = (extra: Record<string, unknown>) => (call: Call) =>
    call.path === "/api/admin/invite"
      ? { body: { usable: true, listed: true, expiresAt: 1_700_600_000_000, ...extra } }
      : {};

  test("an invitation that was emailed says so, and does not tell the operator to do anything", async () => {
    const result = await run(["invite", "new@example.com"], { handler: answer({ emailed: true }) });
    expect(result.code).toBe(0);
    expect(result.out).toContain("The invitation is usable (expires 2023-11-21).");
    expect(result.out).toContain("The invitation email was sent.");
    expect(result.out).not.toMatch(/NOT sent|Tell the person/);
    expect(result.all).not.toContain("new@example.com");
  });

  test.each([
    ["no-site-address", /APP_URL/],
    ["sending-off", /EMAIL_SENDING=off/],
    ["failed", /did not accept it/],
    ["refused-name", /cannot be put in an email/],
  ])(
    "an email that did not go out (%s) says why, to tell the person, and how to send a new one",
    async (reason, why) => {
      const result = await run(["invite", "new@example.com", "--household", "second"], {
        handler: answer({ emailed: false, reason }),
      });
      expect(result.code).toBe(0);
      expect(result.out).toContain("The invitation email was NOT sent");
      expect(result.out).toMatch(why);
      expect(result.out).toContain("Tell the person yourself");
      expect(result.out).toContain(URL_OK);
      expect(result.out).toContain("invite cancel new@example.com --yes --household second");
      expect(result.out).toContain("then invite new@example.com --household second");
    },
  );

  test("a void invitation sends no email and says so", async () => {
    const result = await run(["invite", "new@example.com"], {
      handler: answer({ usable: false, emailed: false, reason: "void" }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/void/);
    expect(result.out).toMatch(/No email was sent/);
    expect(result.out).not.toMatch(/NOT sent/);
  });

  test("a server from before invitation emails keeps the old words", async () => {
    const result = await run(["invite", "new@example.com"], { handler: answer({}) });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/No email is sent by this server version/);
    expect(result.out).toMatch(/sign in with a code/);
  });

  test("an answer with an emailed flag that is not true or false is refused", async () => {
    const result = await run(["invite", "new@example.com"], {
      handler: answer({ emailed: "yes" }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/unexpected answer to an invite request/);
  });

  test("a hostile reason from the server is not printed", async () => {
    const result = await run(["invite", "new@example.com"], {
      handler: answer({ emailed: false, reason: "\u001b]52;c;ZXZpbA==\u0007 steal" }),
    });
    expect(result.out).not.toContain("\u001b");
    expect(result.out).toContain("the server gave no reason");
  });
});

describe("the household create command", () => {
  const made =
    (invitations: unknown[], extra: Record<string, unknown> = {}) =>
    (call: Call) =>
      call.path === "/api/admin/household/create"
        ? { body: { id: "cedar-1", name: "Alder Family", invitations, ...extra } }
        : {};

  test("sends the name and the addresses, prints the id and a line per address, and exits 0", async () => {
    const result = await run(
      ["household", "create", "Alder Family", "a@example.com", "b@example.com", "c@example.com"],
      {
        handler: made([
          { email: "a@example.com", outcome: "emailed" },
          { email: "b@example.com", outcome: "not-emailed", reason: "sending-off" },
          { email: "c@example.com", outcome: "void" },
        ]),
      },
    );
    expect(result.code).toBe(0);
    const [call] = result.calls.filter((c) => c.path === "/api/admin/household/create");
    expect(call?.body).toEqual({
      name: "Alder Family",
      emails: ["a@example.com", "b@example.com", "c@example.com"],
    });
    expect(call?.query).toBe("");
    expect(result.out).toContain("Household created: cedar-1  Alder Family");
    expect(result.out).toContain("a@example.com  invited, email sent");
    expect(result.out).toContain(
      "b@example.com  invited, NOT emailed (email sending is switched off",
    );
    expect(result.out).toContain("c@example.com  void");
    expect(result.out).toContain(`they open ${URL_OK} and sign in with that address`);
  });

  test("when every email went out there is nothing left to tell anyone", async () => {
    const result = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: made([{ email: "a@example.com", outcome: "emailed" }]),
    });
    expect(result.code).toBe(0);
    expect(result.out).not.toContain("Tell the people");
  });

  test("is sent once, never retried, even when the server fails", async () => {
    const result = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/household/create"
          ? { status: 500, body: { error: "internal" } }
          : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/nothing was created and nothing was sent/);
    expect(result.calls.filter((c) => c.path === "/api/admin/household/create")).toHaveLength(1);
  });

  test.each([
    ["invalid_name", /not a household name/],
    ["invalid_address", /cannot be invited/],
    ["no_addresses", /at least one address/],
    ["too_many_addresses", /at most 10/],
  ])("a refusal (%s) is explained and nothing was made", async (error, words) => {
    const result = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/household/create" ? { status: 400, body: { error } } : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(words);
    expect(result.err).toContain("nothing was made");
  });

  test("a server from before households says it is too old", async () => {
    const result = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/older than this tool/);
  });

  test.each([
    ["no name", ["household", "create"]],
    ["no address", ["household", "create", "Alder Family"]],
    ["an address that is not one", ["household", "create", "Alder Family", "nobody"]],
    [
      "eleven addresses",
      [
        "household",
        "create",
        "Alder Family",
        ...Array.from({ length: 11 }, (_, i) => `p${i}@example.com`),
      ],
    ],
    [
      "--household",
      ["household", "create", "Alder Family", "a@example.com", "--household", "second"],
    ],
    ["no subcommand", ["household"]],
    ["an unknown subcommand", ["household", "rename"]],
  ])("with %s it is a usage error and nothing is sent", async (_what, argv) => {
    const result = await run(argv);
    expect(result.code).toBe(2);
    expect(result.calls).toEqual([]);
  });

  test("an answer of the wrong shape is refused, and hostile text in it is not printed", async () => {
    for (const body of [
      {},
      { id: "bad id", name: "x", invitations: [] },
      { id: "cedar-1", name: "x", invitations: [{ email: "a@example.com", outcome: "maybe" }] },
      { id: "cedar-1", name: "x", invitations: "none" },
    ]) {
      const result = await run(["household", "create", "Alder Family", "a@example.com"], {
        handler: (call) => (call.path === "/api/admin/household/create" ? { body } : {}),
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(/unexpected answer to a household create request/);
    }
    const hostile = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: made([{ email: "a@example.com", outcome: "emailed" }], {
        name: "Evil\u001b]52;c;ZXZpbA==\u0007",
      }),
    });
    expect(hostile.out).not.toContain("\u001b");
  });
});

describe("the household delete command", () => {
  const deleted =
    (members = 2) =>
    (call: Call) =>
      call.path === "/api/admin/household/delete" ? { body: { deleted: true, members } } : {};

  test("--household is required even when only one household exists: usage error, nothing sent", async () => {
    for (const argv of [
      ["household", "delete"],
      ["household", "delete", "--yes"],
    ]) {
      const result = await run(argv, { handler: deleted() });
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.err).toContain("--household <id>");
      expect(result.calls).toEqual([]);
    }
  });

  test("without --yes it shows what would be deleted and the way to export first, deletes nothing and exits 2", async () => {
    const result = await run(["household", "delete", "--household", "household"], {
      handler: deleted(),
    });
    expect(result.code).toBe(2);
    expect(result.out).toContain("Home");
    expect(result.out).toContain("(household)");
    expect(result.out).toContain("2 member account(s)");
    expect(result.out).toContain("Nothing was deleted");
    expect(result.out).toContain("export --household household");
    expect(result.out).toContain("--yes");
    expect(result.calls.map((c) => c.path)).toEqual(["/api/admin/households"]);
  });

  test("with --yes it sends the id as the confirmation, scoped to that household, once", async () => {
    const result = await run(["household", "delete", "--household", "household", "--yes"], {
      handler: deleted(3),
    });
    expect(result.code).toBe(0);
    const sent = result.calls.filter((c) => c.path === "/api/admin/household/delete");
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ confirm: "household" });
    expect(sent[0]?.query).toBe("?household=household");
    expect(result.out).toContain("Deleted the household Home (household)");
    expect(result.out).toContain("3 member account(s)");
  });

  test("an id that is not in the list is refused before anything is sent to delete", async () => {
    const result = await run(["household", "delete", "--household", "other", "--yes"], {
      handler: deleted(),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("There is no household with that id");
    expect(result.calls.some((c) => c.path === "/api/admin/household/delete")).toBe(false);
  });

  test("a delete that did not finish says to run it again, and is not retried by the tool", async () => {
    const result = await run(["household", "delete", "--household", "household", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/household/delete"
          ? { status: 500, body: { error: "internal" } }
          : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/did not finish/);
    expect(result.err).toMatch(/running the same command again/);
    expect(result.calls.filter((c) => c.path === "/api/admin/household/delete")).toHaveLength(1);
  });

  test("a household that is already gone answers 404 and says so", async () => {
    const result = await run(["household", "delete", "--household", "household", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/household/delete"
          ? { status: 404, body: { error: "no_household" } }
          : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("There is no household with that id");
  });

  test("a server from before households says it is too old, and an answer of the wrong shape is refused", async () => {
    const old = await run(["household", "delete", "--household", "household", "--yes"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
      handlesHouseholds: true,
    });
    expect(old.code).toBe(1);
    expect(old.err).toMatch(/older than this tool/);
    const odd = await run(["household", "delete", "--household", "household", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/household/delete" ? { body: { deleted: "yes" } } : {},
    });
    expect(odd.code).toBe(1);
    expect(odd.err).toMatch(/unexpected answer to a household delete/);
  });

  test("household delete takes no words and a bad id is a usage error", async () => {
    expect((await run(["household", "delete", "extra", "--household", "household"])).code).toBe(2);
    const bad = await run(["household", "delete", "--household", "x y", "--yes"]);
    expect(bad.code).toBe(2);
    expect(bad.calls).toEqual([]);
  });
});

describe("the household restore-to command", () => {
  const TARGET = "0000007b-0000b26e-00001538-0c3e87bb37b3db5cc52eedb93cd3b96b";
  const UNDO = "0000007c-0000b26f-00001539-1d4f98cc48c4ec6dd63ffeb4ce4cc4a7";
  // The fake clock reads 2026-12-24T10:20:30Z.
  const THEN = "2026-12-24T07:08:30Z"; // 3 hours 12 minutes before
  const RESTORE = "/api/admin/household/restore-to";
  const baseServer = serverFor();
  const CLEAN = { phase: "items", checked: 12, counts: {}, ids: {}, next: null };
  /** The restore route answers as given; every other route is the fake deployment's. */
  const server =
    (answer: Answer | ((call: Call) => Answer), check: Answer = { body: CLEAN }) =>
    (call: Call, n: number): Answer | Promise<Answer> => {
      if (call.path === RESTORE) return typeof answer === "function" ? answer(call) : answer;
      if (call.path === "/api/admin/check") return check;
      return baseServer(call, n);
    };
  const done = (extra: Record<string, unknown> = {}): Answer => ({
    body: { household: "household", target: TARGET, undo: UNDO, epoch: "new-epoch", ...extra },
  });
  const restored = (extra: Record<string, unknown> = {}, check?: Answer) =>
    server(done(extra), check);
  const sentRestore = (calls: Call[]) => calls.filter((c) => c.path === RESTORE);
  const undoLine = `household restore-to --bookmark ${UNDO} --household household --yes`;
  const incomplete = (failed: string, extra: Record<string, unknown> = {}): Answer => ({
    status: 500,
    body: { error: "restore_incomplete", failed, undo: UNDO, target: TARGET, ...extra },
  });
  const UNKNOWN = /may or may not have happened/;

  test("without --yes it shows what would happen, how long ago, the warning and the export advice, sends nothing to restore and exits 2", async () => {
    const result = await run(["household", "restore-to", THEN], { handler: restored() });
    expect(result.code).toBe(2);
    expect(result.out).toContain("Home (household)");
    expect(result.out).toContain("2026-12-24T07:08:30Z UTC");
    expect(result.out).toContain("3 hours 12 minutes ago");
    expect(result.out).toMatch(/GONE from the server/);
    expect(result.out).toContain("export --household household");
    expect(result.out).toContain("Nothing was changed");
    expect(sentRestore(result.calls)).toEqual([]);
    expect(result.calls.every((c) => c.path === "/api/admin/households")).toBe(true);
  });

  test("with --yes it sends the time in UTC and the id as confirmation, once, scoped to the household, prints the UNDO line first, then runs the check", async () => {
    const result = await run(["household", "restore-to", "2026-12-24T00:08:30-07:00", "--yes"], {
      handler: restored(),
    });
    expect(result.code).toBe(0);
    const sent = sentRestore(result.calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ time: "2026-12-24T07:08:30.000Z", confirm: "household" });
    expect(sent[0]?.query).toBe("?household=household");
    expect(result.out).toContain("Restored the household Home (household)");
    expect(result.out).toContain(undoLine);
    expect(result.out).toMatch(/It carries --yes, so it runs at once when pasted/);
    expect(result.out.indexOf("UNDO:")).toBeLessThan(result.out.indexOf("Checked 12 rows"));
    expect(result.out).toContain("Checked 12 rows: no violations");
    // The check ran as its own request, scoped to the same household, after the restore.
    const paths = result.calls.map((c) => c.path);
    expect(paths.indexOf("/api/admin/check")).toBeGreaterThan(paths.indexOf(RESTORE));
    expect(result.calls.find((c) => c.path === "/api/admin/check")?.query).toBe(
      "?household=household",
    );
    expect(result.out).toMatch(/Phones have been told/);
    expect(result.out).toMatch(/had not sent yet are kept/);
  });

  test("a bookmark is sent as given, and the undo line is printed; the preview says whose bookmark to use", async () => {
    const result = await run(["household", "restore-to", "--bookmark", TARGET, "--yes"], {
      handler: restored(),
    });
    expect(result.code).toBe(0);
    expect(sentRestore(result.calls)[0]?.body).toEqual({ bookmark: TARGET, confirm: "household" });
    expect(result.out).toContain(undoLine);
    const preview = await run(["household", "restore-to", "--bookmark", TARGET], {
      handler: restored(),
    });
    expect(preview.code).toBe(2);
    expect(preview.out).toContain(`the saved point ${TARGET}`);
    expect(preview.out).toMatch(/belongs to the household it was printed for/);
  });

  test("the undo line single-quotes --url, and puts it on its own line when it holds a single quote", async () => {
    const quoted = await run(
      ["household", "restore-to", THEN, "--yes", "--url", "https://other.example.com"],
      { handler: restored() },
    );
    expect(quoted.out).toContain(`${undoLine} --url 'https://other.example.com'`);
    // A single quote can sit in the host of an address that is otherwise accepted, so it is sent to.
    const odd = await run(
      ["household", "restore-to", THEN, "--yes", "--url", "https://it's.example.com"],
      { handler: restored() },
    );
    expect(odd.code).toBe(0);
    expect(sentRestore(odd.calls)).toHaveLength(1);
    expect(odd.out).toContain(undoLine);
    expect(odd.out).toContain("(and add --url followed by your deployment's address");
    expect(odd.out).not.toContain("--url '");
    // A quote anywhere else is refused as a target before anything is sent.
    const refused = await run(
      ["household", "restore-to", THEN, "--yes", "--url", "http://localhost/'x"],
      { handler: restored() },
    );
    expect(refused.code).toBe(1);
    expect(refused.calls).toEqual([]);
  });

  test("an undo of an unusual shape is still printed, quoted, with a note; an unprintable one is not invented", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: restored({ undo: "weird.undo_value$1" }),
    });
    expect(result.out).toContain("--bookmark 'weird.undo_value$1'");
    expect(result.out).toMatch(/not in the usual shape/);
    expect(result.out).toMatch(/this tool will refuse that command as written/);
    expect(result.out).toMatch(/for use from Cloudflare's dashboard or API/);
    expect(result.out).not.toContain("run exactly this");
    // The tool does refuse it, as said.
    const again = await run([
      "household",
      "restore-to",
      "--bookmark",
      "weird.undo_value$1",
      "--yes",
    ]);
    expect(again.code).toBe(2);
    expect(again.calls).toEqual([]);
    const spaced = await run(["household", "restore-to", THEN, "--yes"], {
      handler: restored({ undo: "has space'quote" }),
    });
    expect(spaced.out).not.toContain("UNDO:");
    expect(spaced.err).toMatch(UNKNOWN);
  });

  test("a time with no offset is refused, saying why, and nothing is sent", async () => {
    for (const time of ["2026-12-24T07:08:30", "2026-12-24 07:08", "2026-12-24T07:08:30.5"]) {
      const result = await run(["household", "restore-to", time, "--yes"], {
        handler: restored(),
      });
      expect(result.code, time).toBe(2);
      expect(result.err).toMatch(/will not guess a time zone/);
      expect(result.calls, time).toEqual([]);
    }
  });

  test("a future time, one more than 30 days back, and nonsense are refused before any request", async () => {
    const cases: [string, number, RegExp][] = [
      ["2026-12-24T12:00:00Z", 1, /in the future/],
      ["2026-11-23T10:00:00Z", 1, /more than 30 days back/],
      ["2026-02-30T10:00:00Z", 2, /ISO 8601/],
      ["tomorrow", 2, /ISO 8601/],
    ];
    for (const [time, code, message] of cases) {
      const result = await run(["household", "restore-to", time, "--yes"], {
        handler: restored(),
      });
      expect(result.code, time).toBe(code);
      expect(result.err, time).toMatch(message);
      expect(result.calls, time).toEqual([]);
    }
  });

  test("a time and a bookmark together, neither, and a malformed bookmark are usage errors with nothing sent", async () => {
    for (const argv of [
      ["household", "restore-to", THEN, "--bookmark", TARGET, "--yes"],
      ["household", "restore-to", "--yes"],
      ["household", "restore-to", "--bookmark", "drop; table", "--yes"],
      ["household", "restore-to", THEN, "extra", "--yes"],
    ]) {
      const result = await run(argv, { handler: restored() });
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls, argv.join(" ")).toEqual([]);
    }
    const stray = await run(["check", "--bookmark", TARGET]);
    expect(stray.code).toBe(2);
    expect(stray.calls).toEqual([]);
  });

  test("with several households and no --household it stops and lists them, sending nothing to restore", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: serverFor({
        households: [
          HOUSEHOLD,
          { id: "second", name: "Away", createdAt: 1_700_000_000_000, memberCount: 1 },
        ],
      }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("--household <id>");
    expect(result.err).toContain("second");
    expect(sentRestore(result.calls)).toEqual([]);
  });

  test("--household names the household, and an id that is not listed is refused", async () => {
    const ok = await run(["household", "restore-to", THEN, "--household", "household", "--yes"], {
      handler: restored(),
    });
    expect(ok.code).toBe(0);
    const missing = await run(["household", "restore-to", THEN, "--household", "other", "--yes"], {
      handler: restored(),
    });
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("There is no household with that id");
    expect(sentRestore(missing.calls)).toEqual([]);
  });

  test.each([
    ["restart", /still be WAITING/, /expected to replace the waiting restore/],
    ["wake", /may or may not be restored yet/, null],
    ["epoch", /The list itself was restored/, null],
  ] as const)(
    "a failure at the %s step says phones have NOT been told, names the next commands and prints the undo line",
    async (failed, state, replaces) => {
      const result = await run(["household", "restore-to", THEN, "--yes"], {
        handler: server(incomplete(failed)),
      });
      expect(result.code).toBe(1);
      expect(result.out).toContain(`the step "${failed}" failed`);
      expect(result.out).toMatch(/Phones have NOT been told yet/);
      expect(result.out).toMatch(state);
      expect(result.out).toContain("check --household household");
      expect(result.out).toContain("household new-epoch --household household --yes");
      if (replaces !== null) expect(result.out).toMatch(replaces);
      expect(result.out).toContain(undoLine);
      expect(result.out).not.toMatch(/Nothing was changed|nothing was changed/);
      expect(sentRestore(result.calls)).toHaveLength(1);
      expect(result.calls.some((c) => c.path === "/api/admin/check")).toBe(false);
    },
  );

  test("an incomplete answer whose undo is unusable says it may or may not have happened, never 'nothing was changed'", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: server(incomplete("epoch", { undo: "has space" })),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(UNKNOWN);
    expect(result.err).not.toMatch(/nothing was changed/i);
  });

  test.each([
    ["a step name of the wrong shape", { failed: "Not A Step!" }],
    ["a step that is not a string", { failed: 7 }],
    ["no step", { failed: undefined }],
  ])(
    "an incomplete answer with a usable undo but %s still prints the UNDO line before failing",
    async (_name, extra) => {
      const result = await run(["household", "restore-to", THEN, "--yes"], {
        handler: server(incomplete("epoch", extra)),
      });
      expect(result.code).toBe(1);
      expect(result.out).toContain("UNDO:");
      expect(result.out).toContain(undoLine);
      expect(result.err).toMatch(UNKNOWN);
      expect(sentRestore(result.calls)).toHaveLength(1);
    },
  );

  test.each([
    [
      "before_history",
      /before this household's restore history starts/,
      /history can start a few minutes after it is made/,
    ],
    [
      "bookmark_not_valid",
      /Cloudflare refused that bookmark because it does not belong to this household/,
      /a bookmark only works for the household it was printed for/,
    ],
  ])(
    "the 409 %s refusal says nothing was changed, exits 1, is not retried and prints no undo",
    async (error, first, second) => {
      const result = await run(["household", "restore-to", THEN, "--yes"], {
        handler: server({ status: 409, body: { error } }),
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(first);
      expect(result.err).toMatch(second);
      expect(result.err).toMatch(/Nothing was changed/);
      expect(result.err).not.toMatch(/WAITING|may or may not have happened/);
      expect(result.all).not.toContain("UNDO:");
      expect(sentRestore(result.calls)).toHaveLength(1);
      expect(result.calls.some((c) => c.path === "/api/admin/check")).toBe(false);
    },
  );

  test("a 409 the tool does not know (a newer server) is reported by its code, true and no more", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: server({ status: 409, body: { error: "something_new" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("the server answered 409 (something_new)");
    expect(result.err).not.toMatch(/WAITING|UNDO/);
    expect(sentRestore(result.calls)).toHaveLength(1);
  });

  test("an answer of the wrong shape after a restore still shows the undo line", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: restored({ epoch: 7 }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/unexpected answer to a household restore-to/);
    expect(result.out).toContain(undoLine);
  });

  test("a check that found problems exits 1 and the undo line was already printed", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: restored(
        {},
        {
          body: {
            phase: "items",
            checked: 5,
            counts: { "add-points-nowhere": 2 },
            ids: { "add-points-nowhere": ["a1"] },
            next: null,
          },
        },
      ),
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain("2 violations");
    expect(result.out).toContain(undoLine);
    expect(result.out).toMatch(/the check found problems/);
  });

  test("a check request that fails says the restore itself is done and to run check again", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: restored({}, { status: 500, body: { error: "internal" } }),
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain(undoLine);
    expect(result.out).toMatch(/The restore itself is done/);
    expect(result.out).toContain("check --household household");
  });

  test("a server that cannot restore (501) says so and changed nothing", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: server({ status: 501, body: { error: "point_in_time_recovery_unavailable" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/point-in-time recovery is not available/);
    expect(result.err).toMatch(/Nothing was changed/);
  });

  test("not_scheduled says nothing was changed; schedule_unknown says a restore may be waiting, with no undo known", async () => {
    const notScheduled = await run(["household", "restore-to", THEN, "--yes"], {
      handler: server({ status: 500, body: { error: "not_scheduled" } }),
    });
    expect(notScheduled.code).toBe(1);
    expect(notScheduled.err).toMatch(/nothing was changed/);
    const unknown = await run(["household", "restore-to", THEN, "--yes"], {
      handler: server({ status: 500, body: { error: "schedule_unknown" } }),
    });
    expect(unknown.code).toBe(1);
    expect(unknown.err).toMatch(/may be WAITING/);
    expect(unknown.err).toMatch(/next time its object starts/);
    expect(unknown.err).toMatch(/No undo bookmark is known/);
    expect(unknown.err).toMatch(/"scheduled"/);
    expect(unknown.err).not.toMatch(/nothing was changed/i);
    expect(unknown.out).not.toContain("UNDO:");
  });

  test.each([
    ["a foreign 500 body", { status: 500, body: { error: "internal" } }],
    ["a 500 that is not JSON", { status: 500, raw: "<html>oops</html>" }],
    ["a 502", { status: 502, body: {} }],
    ["a 504", { status: 504, raw: "gateway timeout" }],
    ["a 524", { status: 524, body: {} }],
    ["a 501 that is not the route's own", { status: 501, body: { error: "other" } }],
  ])(
    "%s is an unknown outcome: never 'nothing was changed', run check, do not run it again",
    async (_name, answer) => {
      const result = await run(["household", "restore-to", THEN, "--yes"], {
        handler: server(answer as Answer),
      });
      expect(result.code).toBe(1);
      expect(result.err).toMatch(UNKNOWN);
      expect(result.err).toMatch(/Do NOT run it again/);
      expect(result.err).toContain("check --household household");
      expect(result.err).not.toMatch(/nothing was changed/i);
      // Not retried: the tool sent the restore exactly once.
      expect(sentRestore(result.calls)).toHaveLength(1);
    },
  );

  test("a lost answer is not retried and warns that it may have happened, without an undo", async () => {
    let calls = 0;
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: (call) => {
        if (call.path !== RESTORE) return {};
        calls += 1;
        throw new Error("socket closed");
      },
    });
    expect(result.code).toBe(1);
    expect(calls).toBe(1);
    expect(result.err).toMatch(UNKNOWN);
    expect(result.err).toMatch(/Do NOT run it again/);
  });

  test("a server from before this route says it is too old", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: server({ status: 404, body: { error: "not_found" } }),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/older than this tool and has no household restore-to/);
    expect(sentRestore(result.calls)).toHaveLength(1);
  });

  test("a server from before households stops at the households route, sending no restore", async () => {
    const result = await run(["household", "restore-to", THEN, "--yes"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
      handlesHouseholds: true,
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/older than this tool/);
    expect(result.calls.map((c) => c.path)).toEqual(["/api/admin/households"]);
  });

  test("the help names both commands and says what restore-to does not touch", async () => {
    const result = await run(["--help"]);
    expect(result.out).toContain("household restore-to <time> --yes");
    expect(result.out).toContain("household new-epoch --yes");
    expect(result.out).toMatch(/does not touch\s+accounts, members, invitations or connector keys/);
    expect(result.out).toMatch(/carries --yes, so it runs at once when\s+pasted/);
    expect(result.out).toMatch(
      /household delete, household restore-to and household new-epoch work on one household/,
    );
  });
});

describe("the household new-epoch command", () => {
  const NEW_EPOCH = "/api/admin/household/new-epoch";
  const baseServer = serverFor();
  const server =
    (answer: Answer) =>
    (call: Call, n: number): Answer | Promise<Answer> =>
      call.path === NEW_EPOCH ? answer : baseServer(call, n);

  test("without --yes it says what it does and exits 2, sending nothing to it", async () => {
    const result = await run(["household", "new-epoch"], {
      handler: server({ body: { household: "household", epoch: "e" } }),
    });
    expect(result.code).toBe(2);
    expect(result.out).toMatch(
      /every phone of that household drops its copy of the list and fetches it afresh, keeping the changes it had not sent yet/,
    );
    expect(result.calls.some((c) => c.path === NEW_EPOCH)).toBe(false);
  });

  test("with --yes it sends the id as confirmation, scoped to the household", async () => {
    const result = await run(["household", "new-epoch", "--household", "household", "--yes"], {
      handler: server({ body: { household: "household", epoch: "e" } }),
    });
    expect(result.code).toBe(0);
    const sent = result.calls.filter((c) => c.path === NEW_EPOCH);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toEqual({ confirm: "household" });
    expect(sent[0]?.query).toBe("?household=household");
    expect(result.out).toMatch(/has a new epoch/);
  });

  test("a list that is not ready, an old server and several households are explained", async () => {
    const notReady = await run(["household", "new-epoch", "--yes"], {
      handler: server({ status: 409, body: { error: "not_ready" } }),
    });
    expect(notReady.code).toBe(1);
    expect(notReady.err).toMatch(/not ready/);
    const old = await run(["household", "new-epoch", "--yes"], {
      handler: server({ status: 404, body: { error: "not_found" } }),
    });
    expect(old.err).toMatch(/older than this tool/);
    const several = await run(["household", "new-epoch", "--yes"], {
      handler: serverFor({
        households: [
          HOUSEHOLD,
          { id: "second", name: "Away", createdAt: 1_700_000_000_000, memberCount: 1 },
        ],
      }),
    });
    expect(several.code).toBe(1);
    expect(several.calls.some((c) => c.path === NEW_EPOCH)).toBe(false);
  });
});

describe("the sign-in-code command when the deployment switched it off", () => {
  test("a 404 not_found says codes from the tool are switched off and names the setting", async () => {
    const result = await run(["sign-in-code", "who@example.com"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
    });
    expect(result.code).toBe(1);
    expect(result.out).toContain(
      "Sign-in codes from this tool are switched off on this deployment",
    );
    expect(result.out).toContain("ADMIN_SIGN_IN_CODES");
    expect(result.out).toContain("no code was made");
    expect(result.all).not.toContain("who@example.com");
  });

  test("a code from a server that allows it is still printed", async () => {
    const result = await run(["sign-in-code", "who@example.com"], {
      handler: () => ({ body: { code: "123456", expiresInSeconds: 600 } }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toContain("123456 (valid for 10 minutes)");
  });
});

describe("review fixes in the admin tool", () => {
  const createPath = "/api/admin/household/create";

  test("a household name that looks like the token option is data after --", async () => {
    for (const name of ["-t", "--token", "--tokenx"]) {
      const result = await run(["household", "create", "--", name, "a@example.com"], {
        handler: (call) =>
          call.path === createPath
            ? {
                body: {
                  id: "cedar-1",
                  name: "x",
                  invitations: [{ email: "a@example.com", outcome: "emailed" }],
                },
              }
            : {},
      });
      expect(result.code, name).toBe(0);
      expect(result.calls.find((c) => c.path === createPath)?.body).toMatchObject({ name });
    }
    // Before the `--` it is still refused, in every spelling.
    for (const argv of [
      ["--token", "x", "households"],
      ["-t", "x", "households"],
      ["households", "--token=x"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.err).toContain("never accepted on the command line");
      expect(result.calls).toEqual([]);
    }
  });

  test("a server with households but without the create route says it does not know the command", async () => {
    const result = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/households"
          ? {
              body: {
                households: [{ id: "household", name: "Home", createdAt: 1, memberCount: 2 }],
              },
            }
          : { status: 404, body: { error: "not_found" } },
      handlesHouseholds: true,
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("does not know the household create command");
    expect(result.err).not.toContain("no households yet");
  });

  test("a server with households but without the delete route says it does not know the command", async () => {
    const result = await run(["household", "delete", "--household", "household", "--yes"], {
      handler: (call) =>
        call.path === "/api/admin/household/delete"
          ? { status: 404, body: { error: "not_found" } }
          : {},
    });
    expect(result.code).toBe(1);
    expect(result.err).toContain("does not know the household delete command");
  });

  test("deleting a household twice words the second as already gone or never existed", async () => {
    for (const handler of [
      (call: Call) => (call.path === "/api/admin/households" ? { body: { households: [] } } : {}),
      (call: Call) =>
        call.path === "/api/admin/households"
          ? {
              body: {
                households: [{ id: "household", name: "Home", createdAt: 1, memberCount: 2 }],
              },
            }
          : { status: 404, body: { error: "no_household" } },
    ]) {
      const result = await run(["household", "delete", "--household", "household", "--yes"], {
        handler,
        handlesHouseholds: true,
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain("already deleted, or it never existed");
    }
  });

  test.each([
    ["holds_earlier_list", /holds a list from before households[\s\S]*ALLOWED_EMAILS/],
    ["owner_unusable", /first address cannot be the owner of a new household/],
  ])("household create explains a 409 (%s) and says nothing was made", async (error, words) => {
    const result = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: (call) => (call.path === createPath ? { status: 409, body: { error } } : {}),
    });
    expect(result.code).toBe(1);
    expect(result.err).toMatch(words);
    expect(result.err.toLowerCase()).toContain("nothing was made");
  });

  test("a not-listed address is warned about, in household create and in invite", async () => {
    const created = await run(["household", "create", "Alder Family", "a@example.com"], {
      handler: (call) =>
        call.path === createPath
          ? {
              body: {
                id: "cedar-1",
                name: "Alder Family",
                invitations: [
                  { email: "a@example.com", outcome: "not-emailed", reason: "not-listed" },
                ],
              },
            }
          : {},
    });
    expect(created.code).toBe(0);
    expect(created.out).toContain("NOT emailed (that address is not on ALLOWED_EMAILS");
    expect(created.out).toContain("WARNING: that address is not on ALLOWED_EMAILS");
    const invited = await run(["invite", "a@example.com"], {
      handler: (call) =>
        call.path === "/api/admin/invite"
          ? {
              body: {
                usable: true,
                listed: false,
                expiresAt: 1_700_600_000_000,
                emailed: false,
                reason: "not-listed",
              },
            }
          : {},
    });
    expect(invited.out).toContain("not on ALLOWED_EMAILS");
    expect(invited.out).toContain("WARNING");
  });

  test("the help says how an invited person locked out of codes gets a fresh allowance", async () => {
    const result = await run(["--help"]);
    expect(result.out).toContain("fresh allowance");
    expect(result.out).toContain("invite cancel <address> --yes");
    expect(result.out).toContain("ADMIN_SIGN_IN_CODES=on");
  });
});

// ---- invite links ------------------------------------------------------------------------------

// Made up and obviously wordy: not a real token.
const LINK_URL = "https://list.example.com/join/this-is-only-a-made-up-link-for-the-tests";
const LINK_ID = "11111111-2222-3333-4444-555555555555";
const LINK_ROW = {
  id: LINK_ID,
  createdAt: 1_700_000_000_000,
  expiresAt: 1_702_592_000_000,
  maxUses: 10,
  uses: 3,
  revokedAt: null,
  status: "active",
};

describe("the link commands", () => {
  test("link create prints the link, the date it stops working, the number of households and that it is shown once", async () => {
    const result = await run(["link", "create"], {
      handler: () => ({
        body: { ok: true, id: LINK_ID, url: LINK_URL, expiresAt: 1_702_592_000_000, maxUses: 10 },
      }),
    });
    expect(result.code).toBe(0);
    expect(result.err).toBe("");
    expect(result.out).toBe(
      `Invite link: ${LINK_URL}\n` +
        "It stops working on 2023-12-14 and can start up to 10 households.\n" +
        "This is the only time the link is shown: it cannot be shown again, so copy it now (make another if it is lost).\n",
    );
    expect(result.calls.map((c) => [c.path, c.query, c.body])).toEqual([
      ["/api/admin/link/create", "", {}],
    ]);
  });

  test("link create is never repeated, and says plainly when APP_URL is not set", async () => {
    const result = await run(["link", "create"], {
      handler: () => ({ status: 409, body: { error: "no_site_address" } }),
    });
    expect(result.code).toBe(1);
    expect(result.out).toBe("");
    expect(result.err).toContain("APP_URL) is not set on the server");
    expect(result.err).toContain("Nothing was made");
    expect(result.err).toContain("wrangler secret put APP_URL");
    expect(result.calls).toHaveLength(1);
    const down = await run(["link", "create"], { handler: () => ({ status: 503, body: {} }) });
    expect(down.code).toBe(1);
    expect(down.calls).toHaveLength(1);
  });

  test("link create refuses a refused token, a bad answer and extra words", async () => {
    const refused = await run(["link", "create"], { handler: () => ({ status: 401, body: {} }) });
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("refused the admin token");
    for (const body of [
      { ok: true, id: LINK_ID, url: "https://evil.example.net/other", expiresAt: 1, maxUses: 10 },
      { ok: true, id: LINK_ID, url: "javascript:alert(1)/join/x", expiresAt: 1, maxUses: 10 },
      { ok: true, id: LINK_ID, url: LINK_URL, expiresAt: "soon", maxUses: 10 },
      { ok: true, id: LINK_ID, url: LINK_URL, expiresAt: 1, maxUses: "ten" },
      {},
    ]) {
      const result = await run(["link", "create"], { handler: () => ({ body }) });
      expect(result.code).toBe(1);
      expect(result.err).toBe("unexpected answer to a link create request\n");
      expect(result.out).toBe("");
    }
    const extra = await run(["link", "create", "now"]);
    expect(extra.code).toBe(2);
    expect(extra.calls).toEqual([]);
  });

  test("link list prints a small table and never a link", async () => {
    const result = await run(["link", "list"], {
      handler: () => ({
        body: {
          ok: true,
          links: [
            LINK_ROW,
            {
              ...LINK_ROW,
              id: "second",
              uses: 10,
              status: "used-up",
              url: LINK_URL,
              token: "never-printed",
            },
            { ...LINK_ROW, id: "third", uses: 0, status: "revoked", revokedAt: 1_700_000_500_000 },
          ],
        },
      }),
    });
    expect(result.code).toBe(0);
    expect(result.out).toBe(
      "id  made  expires  used  status\n" +
        `${LINK_ID}  2023-11-14  2023-12-14  3 of 10  active\n` +
        "second  2023-11-14  2023-12-14  10 of 10  used-up\n" +
        "third  2023-11-14  2023-12-14  0 of 10  revoked\n",
    );
    expect(result.all).not.toContain("/join/");
    expect(result.all).not.toContain("never-printed");
    expect(result.calls.map((c) => [c.path, c.query])).toEqual([["/api/admin/links", ""]]);
  });

  test("link list says when there are none, and refuses a bad answer", async () => {
    const none = await run(["link", "list"], {
      handler: () => ({ body: { ok: true, links: [] } }),
    });
    expect(none.code).toBe(0);
    expect(none.out).toBe("No invite links.\n");
    for (const links of [
      "nope",
      [{ ...LINK_ROW, status: "weird" }],
      [{ ...LINK_ROW, id: "bad id!" }],
      [{ ...LINK_ROW, createdAt: "no" }],
      [{ ...LINK_ROW, uses: -1 }],
      [{ ...LINK_ROW, maxUses: null }],
    ]) {
      const result = await run(["link", "list"], {
        handler: () => ({ body: { ok: true, links } }),
      });
      expect(result.code).toBe(1);
      expect(result.err).toBe("unexpected answer to a link list request\n");
    }
    const failed = await run(["link", "list"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
    });
    expect(failed.code).toBe(1);
    expect(failed.err).toContain("(404)");
    const extra = await run(["link", "list", "all"]);
    expect(extra.code).toBe(2);
    expect(extra.calls).toEqual([]);
  });

  test("link revoke needs --yes and sends nothing without it", async () => {
    const result = await run(["link", "revoke", LINK_ID]);
    expect(result.code).toBe(2);
    expect(result.err).toContain("Run it again with --yes to go ahead");
    expect(result.calls).toEqual([]);
  });

  test("link revoke revokes, says when it already was, and explains an unknown id", async () => {
    const done = await run(["link", "revoke", LINK_ID, "--yes"], {
      handler: () => ({ body: { ok: true, revoked: true } }),
    });
    expect(done.code).toBe(0);
    expect(done.out).toBe(
      "Link revoked. Nobody new can use it; households already made from it stay.\n",
    );
    expect(done.calls.map((c) => [c.path, c.query, c.body])).toEqual([
      ["/api/admin/link/revoke", "", { id: LINK_ID }],
    ]);
    const again = await run(["link", "revoke", LINK_ID, "--yes"], {
      handler: () => ({ body: { ok: true, revoked: false } }),
    });
    expect(again.code).toBe(0);
    expect(again.out).toBe("That link was already revoked. Nothing was changed.\n");
    const unknown = await run(["link", "revoke", "nothing", "--yes"], {
      handler: () => ({ status: 404, body: { error: "not_found" } }),
    });
    expect(unknown.code).toBe(1);
    expect(unknown.out).toContain("There is no invite link with that id");
    expect(unknown.out).toContain("Nothing was changed.");
    expect(unknown.calls).toHaveLength(1);
    const odd = await run(["link", "revoke", LINK_ID, "--yes"], {
      handler: () => ({ body: { ok: true } }),
    });
    expect(odd.code).toBe(1);
    expect(odd.err).toBe("unexpected answer to a link revoke request\n");
  });

  test("argument mistakes exit 2 and send nothing", async () => {
    for (const argv of [
      ["link"],
      ["link", "make"],
      ["link", "revoke", "--yes"],
      ["link", "revoke", "a", "b", "--yes"],
      ["link", "revoke", "not an id!", "--yes"],
      ["link", "revoke", "a".repeat(65), "--yes"],
    ]) {
      const result = await run(argv);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls, argv.join(" ")).toEqual([]);
    }
  });

  test("--household is refused by every link command, and only link create prints a link", async () => {
    for (const argv of [
      ["link", "create"],
      ["link", "list"],
      ["link", "revoke", LINK_ID, "--yes"],
    ]) {
      const result = await run([...argv, "--household", "household"]);
      expect(result.code, argv.join(" ")).toBe(2);
      expect(result.calls, argv.join(" ")).toEqual([]);
    }
    // The server is made to answer with a link on every route: only link create may print it.
    const handler: Handler = () => ({
      body: { ok: true, url: LINK_URL, links: [{ ...LINK_ROW, url: LINK_URL }], revoked: true },
    });
    for (const argv of [
      ["link", "list"],
      ["link", "revoke", LINK_ID, "--yes"],
    ]) {
      const result = await run(argv, { handler });
      expect(result.all, argv.join(" ")).not.toContain(LINK_URL);
    }
  });
});
