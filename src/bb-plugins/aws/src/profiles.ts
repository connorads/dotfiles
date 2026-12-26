export interface AwsProfile {
  name: string;
  /** The profile's `region`, or null when the config sets none. */
  region: string | null;
  /** AWS IAM Identity Center start URL, kept server-side for expiry checks and SSO sign-in. */
  ssoStartUrl?: string | null;
  /** AWS IAM Identity Center region, kept server-side for SSO sign-in. */
  ssoRegion?: string | null;
  /** Optional `sso_registration_scopes` from `[sso-session]` or the profile. */
  ssoScopes?: readonly string[];
}

interface RawProfile {
  name: string;
  region: string | null;
  ssoSession: string | null;
  ssoStartUrl: string | null;
  ssoRegion: string | null;
  ssoScopes: string[];
  sourceProfile: string | null;
}

interface SsoSession {
  startUrl: string | null;
  region: string | null;
  scopes: string[];
}

function parseScopes(raw: string): string[] {
  return raw.split(/[,\s]+/).map(s => s.trim()).filter(Boolean);
}

/** Normalises an AWS SSO start URL for keyring matching without mutating the configured value. */
export function normalizeStartUrl(url: string): string {
  return url.trim().replace(/#$/, '').replace(/\/+$/, '');
}

/**
 * Reads profiles and their SSO session links from an AWS config file.
 * Account IDs and role ARNs are ignored; SSO URLs stay server-side for
 * expiry checks and browser sign-in.
 */
export function parseProfiles(text: string): AwsProfile[] {
  const rawProfiles: RawProfile[] = [];
  const sessions = new Map<string, SsoSession>();
  let currentProfile: RawProfile | null = null;
  let currentSession: SsoSession | null = null;

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#') || line.startsWith(';')) continue;
    const section = /^\[\s*(.+?)\s*\]$/.exec(line);
    if (section) {
      const header = section[1]!;
      currentProfile = null;
      currentSession = null;
      const ssoSessionMatch = /^sso-session\s+(.+)$/.exec(header);
      if (ssoSessionMatch) {
        const sessionName = ssoSessionMatch[1]!.trim();
        currentSession = sessions.get(sessionName) ?? { startUrl: null, region: null, scopes: [] };
        sessions.set(sessionName, currentSession);
        continue;
      }
      const name = header === 'default' ? 'default' : /^profile\s+(.+)$/.exec(header)?.[1]?.trim();
      if (name) {
        currentProfile = {
          name,
          region: null,
          ssoSession: null,
          ssoStartUrl: null,
          ssoRegion: null,
          ssoScopes: [],
          sourceProfile: null,
        };
        rawProfiles.push(currentProfile);
      }
      continue;
    }
    const pair = /^([A-Za-z0-9_]+)\s*=\s*(.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1]!.toLowerCase();
    const value = pair[2]!.trim();
    if (!value) continue;

    if (currentSession) {
      if (key === 'sso_start_url') currentSession.startUrl = value;
      else if (key === 'sso_region') currentSession.region = value;
      else if (key === 'sso_registration_scopes') currentSession.scopes = parseScopes(value);
      continue;
    }

    if (!currentProfile) continue;
    if (key === 'region') currentProfile.region = value;
    else if (key === 'sso_session') currentProfile.ssoSession = value;
    else if (key === 'sso_start_url' || key === 'granted_sso_start_url') currentProfile.ssoStartUrl = value;
    else if (key === 'sso_region' || key === 'granted_sso_region') currentProfile.ssoRegion = value;
    else if (key === 'sso_registration_scopes') currentProfile.ssoScopes = parseScopes(value);
    else if (key === 'source_profile') currentProfile.sourceProfile = value;
  }

  const byName = new Map(rawProfiles.map(p => [p.name, p]));
  const resolveSso = (profile: RawProfile, visited = new Set<string>()): {
    ssoStartUrl: string | null;
    ssoRegion: string | null;
    ssoScopes: string[];
  } => {
    const session = profile.ssoSession ? sessions.get(profile.ssoSession) : undefined;
    const ssoStartUrl = profile.ssoStartUrl ?? session?.startUrl ?? null;
    const ssoRegion = profile.ssoRegion ?? session?.region ?? null;
    const ssoScopes = profile.ssoScopes.length > 0 ? profile.ssoScopes : (session?.scopes ?? []);
    if (ssoStartUrl) return { ssoStartUrl, ssoRegion, ssoScopes };
    if (profile.sourceProfile && !visited.has(profile.sourceProfile)) {
      const parent = byName.get(profile.sourceProfile);
      if (parent) {
        visited.add(profile.name);
        return resolveSso(parent, visited);
      }
    }
    return { ssoStartUrl: null, ssoRegion, ssoScopes };
  };

  return rawProfiles.map(profile => {
    const sso = resolveSso(profile);
    return {
      name: profile.name,
      region: profile.region,
      ssoStartUrl: sso.ssoStartUrl,
      ssoRegion: sso.ssoRegion,
      ssoScopes: sso.ssoScopes,
    };
  });
}

/** The AWS config a thread reads: a region and nothing else, so no profile or credential lives there. */
export function regionConfig(region: string | null): string {
  return region ? `[default]\nregion = ${region}\n` : '';
}

/** AWS region names: letters, digits and hyphens, for example eu-west-1. */
export const REGION_PATTERN = /^[a-z]{2}(-[a-z0-9]+)+-\d+$/;

/** Warn in the UI when an SSO session has this much time or less remaining. */
export const SSO_EXPIRING_SOON_MS = 30 * 60_000;
