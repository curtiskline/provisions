// What counts as the operator's contact address. The configuration script refuses anything else;
// the privacy page turns an address into a mail link only when it passes the same test.

/**
 * One plain address: no spaces, quotes, angle brackets, commas or semicolons, at most 254 characters.
 * Also none of ? & # % / \ : =, so a configured value can never add `mailto:` headers (?subject=,
 * &cc=), hide an address behind percent-escapes or turn the link into another kind of address.
 */
const PART = String.raw`[^\s@<>"',;?&#%/\\:=]+`;
const ADDRESS = new RegExp(`^${PART}@${PART}\\.${PART}$`);

export const isContactAddress = (value: string): boolean =>
  value.length <= 254 && ADDRESS.test(value);
