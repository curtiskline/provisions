// What counts as a plausible host name for a deployment's own address: lower-case letters, digits
// and hyphens in dotted labels, ending in a letters-only label. No scheme, port, path or underscore.
const HOSTNAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

export const isPlausibleHostname = (value: unknown): value is string =>
  typeof value === "string" && HOSTNAME.test(value);
