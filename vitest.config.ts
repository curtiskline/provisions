import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

// Three projects. The workerd project asserts API behaviour only and does not need the client built.
// It runs the real D1 migrations, and anything that tries to leave the sandbox gets a 599 (tests
// that exercise outbound calls, such as Plunk, replace fetch themselves).
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "node",
          environment: "node",
          // The seeded property tests are CPU-bound and take about six times longer on a
          // two-core hosted runner than on a laptop, so the default five seconds is too tight.
          testTimeout: 30_000,
          include: ["test/shared/**/*.test.ts", "test/scripts/**/*.test.ts"],
        },
      },
      {
        test: {
          name: "client",
          environment: "happy-dom",
          include: ["test/client/**/*.test.{ts,tsx}"],
          setupFiles: ["./test/client/setup.ts"],
        },
      },
      {
        plugins: [
          cloudflareTest(async () => ({
            main: "./worker/index.ts",
            wrangler: { configPath: "./wrangler.jsonc" },
            miniflare: {
              outboundService: () => new Response("blocked in tests", { status: 599 }),
              bindings: {
                TEST_MIGRATIONS: await readD1Migrations(
                  path.join(import.meta.dirname, "migrations"),
                ),
                // Obviously fake values for tests only.
                BETTER_AUTH_SECRET: "test-secret-not-real-0123456789-abcdefghij",
                ALLOWED_EMAILS: "test@example.com",
                PLUNK_API_KEY: "test-plunk-key",
                EMAIL_FROM: "sender@example.com",
                ADMIN_TOKEN: "test-admin-token",
                // The tests make people members with admin sign-in codes; a test of the switch
                // overrides this.
                ADMIN_SIGN_IN_CODES: "on",
              },
            },
          })),
        ],
        test: {
          name: "worker",
          include: ["test/worker/**/*.test.ts"],
          setupFiles: ["./test/worker/apply-migrations.ts"],
        },
      },
    ],
  },
});
