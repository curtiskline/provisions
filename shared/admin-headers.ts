// The headers every admin page is sent with. They live here, away from the Worker's own imports,
// so the end-to-end test can load a page with exactly these headers in a real browser.
//
// Referrer-Policy must stay "same-origin". The admin forms are plain HTML forms, and the Worker
// refuses a POST whose Origin header is not the admin host. Under "no-referrer" a browser sends
// "Origin: null" with a form POST, even to the same origin, so every button on the admin pages was
// refused. "same-origin" still sends nothing to any other site.
export const ADMIN_HEADERS: Record<string, string> = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "Cache-Control": "no-store",
  "Referrer-Policy": "same-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Strict-Transport-Security": "max-age=31536000",
};
