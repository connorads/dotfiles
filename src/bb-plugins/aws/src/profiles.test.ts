import assert from 'node:assert/strict';
import { test } from 'node:test';
import { normalizeStartUrl, parseProfiles, regionConfig, REGION_PATTERN } from './profiles.ts';

test('reads profile names, regions and SSO sessions, skipping non-profile sections', () => {
  const text = `
[default]
region = eu-west-1

[sso-session acme]
sso_start_url = https://acme.awsapps.com/start
sso_region = us-east-1
sso_registration_scopes = sso:account:access
region = us-east-1

# a comment
[profile acme-dev]
sso_session = acme
sso_account_id = 111111111111
region=eu-west-2

[profile  acme-prod/ReadOnly ]
granted_sso_start_url = https://granted.awsapps.com/start#
granted_sso_region = eu-west-1
granted_sso_role_name = ReadOnly

[profile acme-chained]
source_profile = acme-dev
role_arn = arn:aws:iam::222222222222:role/Ops

[services local]
region = us-west-2
`;
  assert.deepEqual(parseProfiles(text), [
    { name: 'default', region: 'eu-west-1', ssoStartUrl: null, ssoRegion: null, ssoScopes: [] },
    {
      name: 'acme-dev',
      region: 'eu-west-2',
      ssoStartUrl: 'https://acme.awsapps.com/start',
      ssoRegion: 'us-east-1',
      ssoScopes: ['sso:account:access'],
    },
    {
      name: 'acme-prod/ReadOnly',
      region: null,
      ssoStartUrl: 'https://granted.awsapps.com/start#',
      ssoRegion: 'eu-west-1',
      ssoScopes: [],
    },
    {
      name: 'acme-chained',
      region: null,
      ssoStartUrl: 'https://acme.awsapps.com/start',
      ssoRegion: 'us-east-1',
      ssoScopes: ['sso:account:access'],
    },
  ]);
});

test('handles cyclic source_profile chains without hanging', () => {
  const text = `
[profile a]
source_profile = b
[profile b]
source_profile = a
`;
  assert.deepEqual(parseProfiles(text), [
    { name: 'a', region: null, ssoStartUrl: null, ssoRegion: null, ssoScopes: [] },
    { name: 'b', region: null, ssoStartUrl: null, ssoRegion: null, ssoScopes: [] },
  ]);
});

test('normalises SSO start URLs for keyring matching', () => {
  assert.equal(normalizeStartUrl('https://acme.awsapps.com/start/#'), 'https://acme.awsapps.com/start');
  assert.equal(normalizeStartUrl('  https://acme.awsapps.com/start/  '), 'https://acme.awsapps.com/start');
});

test('region config holds only a region', () => {
  assert.equal(regionConfig('eu-west-1'), '[default]\nregion = eu-west-1\n');
  assert.equal(regionConfig(null), '');
});

test('region names', () => {
  for (const ok of ['eu-west-1', 'us-gov-west-1', 'ap-southeast-2']) assert.ok(REGION_PATTERN.test(ok), ok);
  for (const bad of ['eu-west', 'EU-WEST-1', 'eu-west-1\n[profile x]', '']) assert.ok(!REGION_PATTERN.test(bad), bad);
});
