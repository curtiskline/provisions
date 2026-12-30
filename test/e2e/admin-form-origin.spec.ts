// The admin pages sit behind Cloudflare Access, so the other end-to-end tests cannot open them.
// This one guards a thing only a real browser decides: which Origin header a plain form POST
// carries when the page was sent with the admin pages' headers. The Worker refuses an admin POST
// whose Origin is not the admin host, so the browser has to send the page's own origin.
import { expect, test } from "@playwright/test";
import { ADMIN_HEADERS } from "../../shared/admin-headers.ts";

const HOST = "https://admin.example.com";
const PAGE =
  '<!doctype html><meta charset="utf-8"><title>Admin</title>' +
  '<form method="post" action="/admin/links/new"><button type="submit">Make an invite link</button></form>';

test("a form on a page with the admin headers posts with the page's own origin", async ({
  page,
}) => {
  const posted: Record<string, string>[] = [];
  await page.route(`${HOST}/**`, async (route) => {
    const request = route.request();
    if (request.method() === "POST") {
      posted.push(await request.allHeaders());
      return route.fulfill({ status: 200, contentType: "text/html", body: "done" });
    }
    return route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: ADMIN_HEADERS,
      body: PAGE,
    });
  });

  await page.goto(`${HOST}/admin/links`);
  await page.getByRole("button", { name: "Make an invite link" }).click();
  await expect(page.getByText("done")).toBeVisible();

  expect(posted).toHaveLength(1);
  expect(posted[0]?.origin).toBe(HOST);
  expect(posted[0]?.["content-type"]).toBe("application/x-www-form-urlencoded");
});
