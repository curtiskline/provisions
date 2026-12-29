// What counts as the operator's contact address. The configuration script refuses anything else;
// the privacy page turns an address into a mail link only when it passes the same test.

/** One plain address: no spaces, quotes, angle brackets, commas or semicolons, at most 254 characters. */
export const isContactAddress = (value: string): boolean =>
  value.length <= 254 && /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(value);
