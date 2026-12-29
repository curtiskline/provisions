// HTML text escaping, shared by every page and email the Worker writes itself. Use it on anything
// that came from a person or a setting; attribute values must be wrapped in double quotes.
export const escapeHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
