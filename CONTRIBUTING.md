# Contributing

Provisions was built for one household first and is published as it is. A deployment can now hold
several households. Issues and pull requests are welcome, with no promise of a reply or of a merge.
Small changes that fix a bug, make the docs clearer or improve a rough edge are the easiest to
accept. Read "What it deliberately does not do"
in the [README](README.md) before proposing a feature.

## Local development

You need Node 24 or newer and npm.

```sh
npm install     # also installs a git pre-commit hook that runs the personal-data guard
npm run dev     # the app and the Worker locally, with a local Durable Object and D1
```

For development use `npm run dev`, not `npm run setup`. Setup creates real resources in a
Cloudflare account and deploys; `dev` touches nothing outside your machine.

Local configuration is optional and untracked. To change the app name or use a deployment of your
own, copy `.provisions.local.example.json` to `.provisions.local.json`. For the secrets the dev
server needs (sign-in, the admin token), copy `.dev.vars.example` to `.dev.vars` and fill it in.
Neither file is ever committed: the guard refuses them.

`npm run config` generates `wrangler.jsonc` from the committed `wrangler.base.jsonc` and your local
file. Never edit `wrangler.jsonc` by hand. The scripts that need it run `npm run config` first.

## The checks

```sh
npm run check        # lint, typecheck, unit tests, build and the personal-data guard
npm run test:e2e     # Playwright (Chromium) against the built app, two simulated phones
```

The pieces, which CI runs separately:

| Command              | What it does                                                                               |
| -------------------- | ------------------------------------------------------------------------------------------ |
| `npm run lint`       | Biome: lint, format and import order. `npx biome check --write <files>` fixes what it can. |
| `npm run typecheck`  | `tsc -b` over the app, the Worker and the scripts.                                         |
| `npm test`           | All unit tests. `npm test -- --project node`, `client` or `worker` runs one project.       |
| `npm run build`      | Builds the app and the Worker.                                                             |
| `npm run check:data` | The personal-data guard over every tracked file.                                           |
| `npm run test:e2e`   | The browser tests. First run `npx playwright install chromium`.                            |

Please run `npm run check` and, for anything the browser touches, `npm run test:e2e` before opening a
pull request.

## Test layout

- `test/shared`: the pure core in `shared/` (matching rules, the operation reducer, the sync
  protocol, a seeded simulation of two phones). Runs in Node.
- `test/scripts`: the admin tool, the importer, the setup script and the guards. These take fake
  dependencies (a fake `fetch`, fake files), so they touch no network and no real Cloudflare account.
- `test/client`: the React app in a simulated browser (happy-dom, with a fake IndexedDB).
- `test/worker`: the Worker, in the Workers runtime with real D1 migrations. Outbound calls are
  blocked; a test that sends email replaces `fetch` itself.
- `test/e2e`: Playwright, against the built app, with fake secrets that exist only for the run.
- `test/fixtures`: small made-up inputs. A CSV is only allowed here, and as the import template in
  `docs`.

Each behaviour gets a test that fails without it. Keep tests fast: no real sleeps and no network.

## The personal-data guard

`scripts/check-no-personal-data.ts` runs from the pre-commit hook on staged files and from
`npm run check:data` on all tracked files. It fails on:

- a CSV outside `test/fixtures/` (the one exception is the made-up `docs/import-template.csv`, an
  exact path), a file over 500 KB (the lockfile is allowed), and `.env*`,
  `.dev.vars*` and `.provisions.local.json` files;
- in text files: an email address, unless its domain is `example.com` or a subdomain of it,
  `users.noreply.github.com`, or ends in `.example`, `.invalid`, `.test` or `.localhost`, or the
  address is `noreply@anthropic.com`; an absolute home path of the form `/Users/<name>/`,
  `/home/<name>/` or `C:\Users\<name>\` (a placeholder such as `<name>`, `$USER`, or a generic folder
  like `runner` or `shared` is fine); a private key; a long literal assigned to something named
  secret, token or API key (or to one of the app's five secret names); Cloudflare-style and
  Plunk-style keys; and bearer tokens.

It reports the file, the line and the kind of match, and never the text. If a line is a false
positive, put `data-guard: ignore` in a comment on it. Files that exist to test the guard are in
`CONTENT_ALLOW_LIST` in the script. Use both rarely.

Use `@example.com` addresses, ordinary grocery names and `<placeholder>` values in code, tests,
docs and issues. If real data was committed, treat it as published: rewrite the history and rotate
any secret.

## Conventions

- TypeScript, strict. The scripts run directly under Node 24 (`node scripts/x.ts`), so they use
  `.ts` import extensions and only syntax Node can strip: no enums, no parameter properties.
- `shared/` is pure: no Node imports, no clock or network, so the Worker, the phone and the scripts
  all use it.
- Biome decides the formatting: two spaces, 100 columns.
- The Content Security Policy forbids inline styles, so React code uses Tailwind classes and never a
  `style=` attribute.
- Comments are plain sentences that say why.
- Anything outside the process (files, commands, `fetch`, the clock, random bytes) goes through an
  injected dependency in the scripts, so the tests can fake it.
- Nothing logs item names, notes, addresses, codes or tokens. Errors are logged by name.
- The admin tool never takes a secret on the command line, and never prints one.
- A route that touches a household must be registered in the isolation test,
  `test/worker/isolation.test.ts`. The test lists every route, auth route, admin route and connector
  tool and fails for one that has no entry saying how it is exercised as one household's member, so a
  new route fails until it is covered. A household's Durable Object is reached only through
  `householdStub` in `worker/household-ref.ts`, with an id from a member row or a checked admin
  parameter, never from a request body, header or query.
- Every sentence on the privacy page (`worker/privacy.ts`) must stay true of the code. A change to
  what is stored or sent, who sees it, how long it is kept or which service handles it needs a
  matching change to that page in the same pull request, and a new `PRIVACY_CHANGED` date. Numbers
  on the page come from the same constants the code uses; keep it that way.
- D1 migrations only add. Never edit a released migration; add a new file. Never edit a released
  Durable Object migration tag in `wrangler.base.jsonc`.
- No new dependency without a reason. The runtime dependencies are few on purpose.

## Proposing a change

1. For anything bigger than a fix, open an issue first and say what you want and why.
2. Make a branch, make the change with tests, and run `npm run check` (and `npm run test:e2e`).
3. Open a pull request that says what changed and why, and what you ran.

The CI workflow uses no secrets and runs code from pull requests, so it must never use
`pull_request_target`.

## CI time budget

CI should stay under about five minutes. When a run gets noticeably longer, look at the per-step
timings and fix the slow step. The Worker unit tests are the usual suspect, because most of their time
is spent bundling the code for the Workers runtime. The browser job installs no system packages, on
purpose: a stalled package mirror once took a run past the time limit.
