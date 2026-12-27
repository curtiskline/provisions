import { describe, expect, test } from "vitest";
import {
  CONTENT_ALLOW_LIST,
  checkContents,
  checkFiles,
  IGNORE_MARKER,
  MAX_BYTES,
  scanContent,
} from "../../scripts/check-no-personal-data.ts";

const f = (path: string, size = 10) => ({ path, size });

describe("personal-data guard", () => {
  test("passes when the only CSV is under test/fixtures/", () => {
    expect(checkFiles([f("src/a.ts"), f("test/fixtures/sample.csv")])).toEqual([]);
  });

  test("allows exactly the import template, and still refuses any other CSV beside it", () => {
    expect(checkFiles([f("docs/import-template.csv")])).toEqual([]);
    expect(checkFiles([f("docs/other.csv")]).map((v) => v.path)).toEqual(["docs/other.csv"]);
    expect(checkFiles([f("docs/sub/import-template.csv")])).toHaveLength(1);
    expect(checkFiles([f("docs/Import-template.csv")])).toHaveLength(1);
    expect(checkFiles([f("./docs/import-template.csv")])).toHaveLength(1);
    expect(checkFiles([f("docs\\import-template.csv")])).toHaveLength(1);
    expect(checkFiles([f("import-template.csv")])).toHaveLength(1);
    expect(checkFiles([f("docs/import-template.csv.bak.csv")])).toHaveLength(1);
  });

  test("fails naming a CSV at the root", () => {
    const v = checkFiles([f("export.csv")]);
    expect(v).toHaveLength(1);
    expect(v[0]?.path).toBe("export.csv");
  });

  test("fails for a CSV in another folder", () => {
    expect(checkFiles([f("docs/data.CSV")])).toHaveLength(1);
  });

  test.each([".env.local", ".env", ".dev.vars", ".dev.vars.production", ".provisions.local.json"])(
    "fails for %s, also in a subfolder",
    (name) => {
      expect(checkFiles([f(name)]).map((v) => v.path)).toEqual([name]);
      expect(checkFiles([f(`sub/${name}`)])).toHaveLength(1);
    },
  );

  test("fails for a JSON file over the size threshold", () => {
    const v = checkFiles([f("data/big.json", MAX_BYTES + 1)]);
    expect(v.map((x) => x.path)).toEqual(["data/big.json"]);
  });

  test("allows the lockfile to be large", () => {
    expect(checkFiles([f("package-lock.json", MAX_BYTES * 4)])).toEqual([]);
  });

  test("passes for the example files", () => {
    expect(
      checkFiles([f(".env.example"), f(".dev.vars.example"), f(".provisions.local.example.json")]),
    ).toEqual([]);
  });
});

// The content scan. The fake values below are assembled from pieces so that this file does not
// itself look like what the guard looks for (it is also on the guard's allow-list for its fixtures).
const at = (user: string, domain: string) => `${user}@${domain}`;
const kinds = (text: string, path = "src/a.ts") => scanContent(path, text).map((f) => f.kind);
const HOME = ["", "Users", "alice", "code", "app"].join("/");
const LINUX_HOME = ["", "home", "alice", ".config"].join("/");
const WINDOWS_HOME = ["C:", "Users", "alice", "Documents"].join("\\");
const RANDOM = "k9f3a7c1d5e8b2046f1a9c3e7d5b8a21";

describe("content scan: email addresses", () => {
  test("flags a real-looking address, naming the kind and not the text", () => {
    const found = scanContent("docs/a.md", `contact ${at("alice", "gmail.com")} today`);
    expect(found).toEqual([{ path: "docs/a.md", line: 1, kind: "email address" }]);
    expect(JSON.stringify(found)).not.toContain("alice");
  });

  test.each([
    at("someone", "example.com"),
    at("user:pass", "list.example.com"),
    at("a", "evil.example"),
    at("noreply", "anthropic.com"),
    at("12345+name", "users.noreply.github.com"),
  ])("allows %s", (address) => {
    expect(kinds(`x ${address} y`)).toEqual([]);
  });

  test("does not mistake package names and pinned actions for addresses", () => {
    expect(kinds("uses: actions/checkout@fbc6f3992d24b796d5a048ff273f7fcc4a7b6c09")).toEqual([]);
    expect(kinds('import x from "@types/node"; npm i left-pad@1.3.0')).toEqual([]);
  });

  test("reports the right line number", () => {
    const found = scanContent("a.txt", `one\ntwo\n${at("bob", "gmail.com")}\n`);
    expect(found.map((f) => f.line)).toEqual([3]);
  });
});

describe("content scan: home paths", () => {
  test.each([HOME, LINUX_HOME, WINDOWS_HOME])("flags %s", (path) => {
    expect(kinds(`cd ${path}`)).toEqual(["absolute home path"]);
  });

  test("allows placeholders and generic folders", () => {
    expect(kinds("cd /Users/<name>/code and /home/$USER/x and /home/runner/work")).toEqual([]);
  });
});

describe("content scan: secrets", () => {
  test("flags a private key block", () => {
    expect(kinds(`-----BEGIN ${"RSA "}PRIVATE KEY-----`)).toEqual(["private key"]);
    expect(kinds(`-----BEGIN PRIVATE KEY-----`)).toEqual(["private key"]);
  });

  test.each([
    `ADMIN_TOKEN=${RANDOM}`,
    `BETTER_AUTH_SECRET: "${RANDOM}"`,
    `PLUNK_API_KEY='${RANDOM}'`,
    `const apiKey = "${RANDOM}";`,
    `export MY_SERVICE_TOKEN=${RANDOM}`,
  ])("flags %s", (line) => {
    expect(kinds(line)).toEqual(["secret assignment"]);
  });

  test("allows empty values, placeholders, names and function calls", () => {
    expect(kinds("ADMIN_TOKEN=")).toEqual([]);
    expect(kinds("ADMIN_TOKEN=<your-admin-token-here-please>")).toEqual([]);
    expect(kinds("const token = readFileSync(path)")).toEqual([]);
    expect(kinds("const token = MIN_ADMIN_TOKEN_LENGTH_FOR_THE_WORKER")).toEqual([]);
    expect(kinds("const secret = process.env.SOMETHING_LONG_ENOUGH_9")).toEqual([]);
    expect(kinds(`secret: "test-secret-not-real-${RANDOM}"`)).toEqual([]);
  });

  test("flags Cloudflare-style and Plunk-style keys", () => {
    expect(kinds(`CLOUDFLARE_API_KEY=${"a1".repeat(19)}7`)).toContain("Cloudflare key");
    expect(kinds(`key sk_${RANDOM}`)).toEqual(["Plunk key"]);
    expect(kinds(`key pk_live_${RANDOM}`)).toEqual(["Plunk key"]);
  });

  test.each([`password = "${RANDOM}"`, `DB_PASSWD: ${RANDOM}`, `const credential = '${RANDOM}';`])(
    "flags a password or credential: %s",
    (line) => {
      expect(kinds(line)).toEqual(["secret assignment"]);
    },
  );

  test("allows a placeholder password", () => {
    expect(kinds(`password: "test-password-not-real-${RANDOM}"`)).toEqual([]);
    expect(kinds("password: process.env.SOMETHING_LONG_ENOUGH_9")).toEqual([]);
  });

  test("flags a JSON Web Token, quoted or not", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4eHh4eHgifQ.c2lnbmF0dXJlc2lnbmF0dXJl";
    expect(kinds(jwt)).toEqual(["JSON Web Token"]);
    expect(kinds(`x = "${jwt}"`)).toEqual(["JSON Web Token"]);
    expect(kinds(`curl -H 'X-Thing: ${jwt}'`)).toEqual(["JSON Web Token"]);
    expect(kinds("eyJ is how a JWT starts, as in eyJhbGci.short")).toEqual([]);
  });

  test("a very long line scans in linear time", () => {
    for (const line of ["a".repeat(400_000), "eyJ".repeat(130_000), "ab_".repeat(130_000)]) {
      const started = Date.now();
      kinds(line);
      expect(Date.now() - started).toBeLessThan(2000);
    }
  });

  test("flags a bearer token", () => {
    expect(kinds(`Authorization: Bearer ${RANDOM}${RANDOM}`)).toEqual(["bearer token"]);
    expect(kinds("Authorization: Bearer <token>")).toEqual([]);
  });
});

describe("content scan: exemptions", () => {
  test("a line with the marker is skipped, its neighbours are not", () => {
    const text = `${at("a", "gmail.com")} // ${IGNORE_MARKER}\n${at("b", "gmail.com")}`;
    expect(scanContent("src/a.ts", text).map((f) => f.line)).toEqual([2]);
  });

  test("the guard's own test file and the lockfile are not scanned", () => {
    expect(CONTENT_ALLOW_LIST).toContain("test/scripts/check-no-personal-data.test.ts");
    const text = at("a", "gmail.com");
    expect(scanContent("test/scripts/check-no-personal-data.test.ts", text)).toEqual([]);
    expect(scanContent("package-lock.json", text)).toEqual([]);
    expect(scanContent("src/other.ts", text)).toHaveLength(1);
  });

  test("binary files are not scanned", () => {
    expect(scanContent("public/icon.png", at("a", "gmail.com"))).toEqual([]);
    expect(scanContent("data.bin", `${at("a", "gmail.com")}\u0000`)).toEqual([]);
  });

  test("checkContents covers several files", () => {
    const found = checkContents([
      { path: "a.md", text: "fine" },
      { path: "b.md", text: HOME },
    ]);
    expect(found).toEqual([{ path: "b.md", line: 1, kind: "absolute home path" }]);
  });
});
