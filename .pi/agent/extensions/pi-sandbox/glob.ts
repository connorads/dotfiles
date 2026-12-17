/**
 * The one glob dialect the policy uses: `**` spans directories, `*` and `?`
 * stay inside one segment. Shared by the host gate and the Seatbelt profile
 * compiler so both layers read a rule the same way.
 */

const GLOB_CHARACTERS = /[*?]/;

export function hasGlob(pattern: string): boolean {
  return GLOB_CHARACTERS.test(pattern);
}

export function globToRegex(pattern: string): string {
  const body = pattern
    .replace(/[.^$+()|\\]/g, "\\$&")
    .replace(/\*\*\//g, "__GLOBSTAR_SLASH__")
    .replace(/\*\*/g, "__GLOBSTAR__")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replaceAll("__GLOBSTAR_SLASH__", "(.*/)?")
    .replaceAll("__GLOBSTAR__", ".*");
  return `^${body}$`;
}

/** Characters before the first glob character, without a trailing slash. */
export function staticPrefix(pattern: string): string {
  const beforeGlob = pattern.split(/[*?]/)[0] ?? "";
  return beforeGlob.replace(/\/+$/, "");
}
