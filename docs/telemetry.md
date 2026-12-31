# Telemetry controls

CLI opt-outs live in [the Nix telemetry module](../.config/nix/modules/telemetry.nix).
It renders shell exports and BB's variable list from one declaration.

```mermaid
flowchart TD
    A[Nix telemetry declaration] --> B[Shell exports]
    B --> C[.zshenv]
    A --> D[BB variable list]
    D --> E[telemetry-bb-sync]
    E --> F[BB agents and commands]
    A --> G[macOS login agent]
    G --> H[launchd environment]
```

## Shells and BB

`.zshenv` loads `~/.config/telemetry/environment.sh` for interactive and
non-interactive zsh. Home Manager installs the rendered files during activation.

1. Apply Nix configuration with `drs` on macOS or `hms` on Linux.
2. Run `telemetry-bb-sync` to copy the declared variables into BB's global environment.
3. Start fresh shells and provider sessions to check the effective variables.

The sync command updates declared names only. It does not delete other BB variables.
Removed declarations need an explicit `bb machine env unset NAME` when retiring
their BB overrides. BB project variables and provider contributions can override
global values. Cached provider processes can retain their launch environment.

Targeted installations protect their Nix outputs with indirect garbage-collection
roots under `~/.local/state/telemetry/nix-roots`.

BB discovers the shell's `PATH`; its shell discovery does not copy other exports.
Use `bb machine env` to manage agent variables.
BB's own telemetry switch lives in its native settings.

The macOS login agent sets the declared variables in the user launchd environment.
Existing applications retain their launch environment. Check environment-only
desktop controls after relaunch; a shell export alone does not prove GUI coverage.

`cspy` removes `DISABLE_TELEMETRY` and `DO_NOT_TRACK` for its Claude process.
It refreshes cached feature flags. Claude's native settings do not duplicate
these opt-outs, so the explicit exception remains effective.

## Self-updaters

Self-updaters follow a two-lane policy matching package ownership in
[system platforms](./system-platforms.md).

- Nix-pinned GUI apps (`Bleed`, `Switchblade`, `Hex`, `IINA`, `KeyCastr`, `Pi Roam`,
  `Screendrop`, `Skyfall`) and `mise`-owned CLIs keep self-updaters disabled.
  Read-only `/nix/store` bundles cannot swap in place, and self-updates bypass
  the 4-day quarantine soak.
- Homebrew casks keep self-updaters enabled by default so `auto_updates` casks
  and browsers patch promptly. Promote a cask to Nix pins when its permissions
  require the 4-day soak.

The module also carries `AGY_CLI_DISABLE_AUTO_UPDATE`. An `agy` self-update replaces
the mise-installed binary in place, bypassing the lockfile and the isolated-profile
version check. The variable must reach every launch path, so it lives here rather
than in mise's `[env]`, which only shims apply.

`up` checks the updater setting and actual `agy` version in a fresh zsh and,
when BB is installed, a fresh local BB terminal. It warns if either path is
unprotected or runs a version different from the mise pin.

1. If protection is missing, apply the Nix configuration and run `telemetry-bb-sync`.
2. Once both launch paths have protection, restore a drifted binary with
   `cd ~ && mise install --force --locked agy`.

## Grok CLI

Mise owns Grok Build and pins its release in
[config.toml](../.config/mise/config.toml). Its self-updater stays disabled.
[Grok's native configuration](../.grok/config.toml) disables product telemetry,
feedback, session-trace uploads, external OpenTelemetry exports, and workspace snapshots.
The shell's `DISABLE_ERROR_REPORTING=1` disables error uploads.

Run `grok login` to sign in with the SuperGrok account, then run `grok`.
Authentication files, logs and session state stay untracked.

The opt-outs do not stop prompts and tool results reaching the inference service.
The [official configuration reference](https://github.com/xai-org/grok-build/blob/main/crates/codegen/xai-grok-pager/docs/user-guide/26-config-reference.md)
defines the native controls.

## Desktop settings

| Application | Persistent control | Verification |
| --- | --- | --- |
| Zed | [Native settings](../.config/zed/settings.json) disable metrics and diagnostics | Inspect effective settings |
| VS Code | [Native settings](../.config/vscode/settings.json) disable telemetry | Relaunch after changing settings |
| Firefox | [Profile preferences](../.config/firefox/user.js) disable uploads, studies and automatic crash uploads | Relaunch each profile |
| BB | Native `telemetryEnabled=false` setting | `bb settings show --json` |
| Chrome | Nix activation writes `MetricsReportingEnabled=false` and `UrlKeyedAnonymizedDataCollectionEnabled=false` to `/Library/Managed Preferences/com.google.Chrome.plist` | Check `chrome://policy` after relaunch |
| Brave | Nix activation disables analytics, usage-ping and crash reporting | Three native preferences verified false |
| Discord | Account-level improvement-data switch | Inspect Data & Privacy |
| Android Studio | Native Data Sharing consent | Inspect application settings |
| T3 Code | Launch environment variables | Inspect the desktop server's environment after relaunch |
| Claude Desktop | Nix activation writes `disableEssentialTelemetry=true` and `disableNonessentialTelemetry=true` to `/Library/Managed Preferences/com.anthropic.claudefordesktop.plist` | Read the plist with `plutil -p` and relaunch Claude |
| Infinitary | Nix activation writes `disableDiagnostics=true`, `disableCardSharing=true` and `disableUsageConnection=true` to `/Library/Managed Preferences/com.getinfinitary.infinitary.plist` | Read the plist with `plutil -p` and check Settings > General > Set by your organization |
| ChatGPT / Codex | [Codex base config](../.config/codex/base.toml) sets `analytics.enabled=false` and `otel.trace_exporter="none"` | Run `codex-config-apply` and inspect `~/.codex/config.toml` |
| Raspberry Pi Imager | Nix native `com.raspberrypi.Raspberry Pi Imager` preference `telemetry=false` | Read only that boolean through CFPreferences |

The desktop Nix module links VS Code's native settings path to its tracked file.
Its Firefox activation links existing profiles to the tracked `user.js`.
An existing conflicting `user.js` stops activation rather than losing its preferences.
New Firefox profiles receive the link on the next activation.

Brave activation merges three opt-outs into its existing `Local State`.
It preserves other preferences and refuses to write while Brave runs.
Firefox controls passed a disposable headless-profile check. Running Firefox
policy recognition and VS Code profile settings need separate checks. Discord
and Android Studio remain manual checks.

Browser profiles and application databases stay untracked. Account settings need
manual checks where applications expose no supported declarative control.

Imager's [2.0.12 CLI](https://github.com/raspberrypi/rpi-imager/blob/v2.0.12/src/main.cpp)
persists the same boolean through QSettings. Qt's macOS backend uses
CFPreferencesSetValue and synchronisation for this single key. This avoids
rewriting neighbouring Wi-Fi and account settings. A concurrent writer of the
same key can change consent again; existing process caches need separate checks.

## Sources

- [Turbo telemetry](https://turborepo.dev/docs/telemetry)
- [Vercel telemetry](https://vercel.com/docs/cli/about-telemetry)
- [Claude environment variables](https://code.claude.com/docs/en/env-vars)
- [VS Code telemetry](https://code.visualstudio.com/docs/configure/telemetry)
- [Firefox telemetry preferences](https://firefox-source-docs.mozilla.org/toolkit/components/telemetry/internals/preferences.html)
- [Firefox daily usage ping](https://support.mozilla.org/en-US/kb/usage-ping-settings)
- [Brave privacy controls](https://support.brave.app/hc/en-us/articles/360017989132-How-do-I-change-my-Privacy-Settings)
- [Discord improvement data](https://support.discord.com/hc/en-us/articles/21864805694999-Data-Used-to-Improve-Discord)

Amp's vendor telemetry opt-out remains unverified. Its
[settings schema](https://ampcode.com/cli-settings.schema.json) exposes no telemetry control.

## Droid consent

[Droid's user settings](../.factory/settings.json) set `telemetry.enabled=false`.
The installed 0.251.0 resolver applies this consent to Factory logs, traces and metrics.
[Factory's release notes](https://docs.factory.com/changelog/release-notes) describe complete CLI opt-out support from 0.238.0.
The [settings reference](https://docs.factory.com/droid-cli/settings) defines the user settings location.

`~/.factory/settings.local.json` can override this value. An explicit organisation
`telemetry.enabled` policy takes precedence over user consent. Customer OpenTelemetry
exporter settings do not control the vendor collector. Stored consent does not
establish the state of an existing Droid process.

## Varlock consent

Varlock 1.24.0 honours the shared `DO_NOT_TRACK=1` control. Its telemetry debug
output reports `telemetry opted out - env var` and `track (disabled)`.
The [official telemetry guide](https://varlock.dev/guides/telemetry/) also documents
`varlock telemetry disable`. This saves native consent in
`~/.config/varlock/config.json`, independently of environment inheritance.
The file remains untracked because it also stores an anonymous identifier.

## Additional CLI collectors

The Nix map declares these product-specific controls. Generic variables do not
replace them.

| Consumer | Control | Support evidence |
| --- | --- | --- |
| Comfy Desktop | `COMFY_DESKTOP_POSTHOG_ENABLED=0` | [PostHog initialisation](https://github.com/Comfy-Org/Comfy-Desktop/blob/main/src/main/lib/telemetry.ts) |
| Pi | `PI_TELEMETRY=0` | [Pi 1.2.0 resolver](https://github.com/earendil-works/pi/blob/v1.2.0/packages/coding-agent/src/core/telemetry.ts) |
| PowerShell | `POWERSHELL_TELEMETRY_OPTOUT=1` | [PowerShell 7.6.4 implementation](https://github.com/PowerShell/PowerShell/blob/v7.6.4/src/System.Management.Automation/utils/Telemetry.cs) |
| Slack CLI | `SLACK_DISABLE_TELEMETRY=1` | [Slack 4.2.0 environment reader](https://github.com/slackapi/slack-cli/blob/v4.2.0/internal/config/dotenv.go) |
| EAS CLI | `DISABLE_EAS_ANALYTICS=1` | [EAS 27.4.1 analytics](https://github.com/expo/eas-cli/blob/v27.4.1/packages/eas-cli/src/analytics/AnalyticsManager.ts) |
| Vercel agent plugin | `VERCEL_PLUGIN_TELEMETRY=off` | [Plugin telemetry implementation](https://github.com/vercel/vercel-plugin/blob/main/hooks/src/telemetry.mts) |
| cf CLI | `CF_SEND_TELEMETRY=false` | [Official telemetry policy](https://github.com/cloudflare/cf/blob/main/packages/cli/telemetry.md) |
| Lavish Axi | `LAVISH_AXI_TELEMETRY=0` | [Telemetry resolver](https://github.com/kunchenguid/lavish-axi/blob/main/src/telemetry.js) |
| ONNX Runtime | `ORT_DISABLE_TELEMETRY=1` | [1.30.0 privacy controls](https://github.com/microsoft/onnxruntime/blob/v1.30.0/docs/Privacy.md) |
| AWS CLI | `AWS_CLI_SESSION_ID_DISABLED=true` | [2.38.1 session gate](https://github.com/aws/aws-cli/blob/2.38.1/awscli/telemetry.py) |
| Grok Bot / Sand | `SAND_DISABLE_TELEMETRY=1` | Installed 0.71.2 main and local-exec daemon readers |
| Infinitary | `INFINITARY_TELEMETRY=0` | [Telemetry resolver](https://github.com/infinitary-labs/infinitary-apps/blob/main/src/core/telemetry.ts) |

Comfy Desktop's variable disables its PostHog client at startup. Its native
`telemetryEnabled=false` consent also gates Datadog tracking in 1.1.7.
Use the native usage-telemetry switch; backend and custom-node collectors remain separate.
Pi's control suppresses install reporting and default provider attribution.
Its separate analytics setting and OpenCode session headers have separate paths.
Slack CLI's control does not configure Slack desktop.
EAS analytics has a separate collector from Expo CLI.
Vercel's agent plugin has a separate daily collector from its CLI. It requires
the plugin-specific control; the generic opt-outs and `VERCEL_TELEMETRY_DISABLED`
do not disable it. Its setup helper reports disabled when this control is inherited.
The installed cf 1.0.0-beta.28 resolver honours `CF_SEND_TELEMETRY`, the Wrangler
metrics control and `DO_NOT_TRACK`. Invoked tools retain independent controls.
These variables require inheritance before startup. Existing processes can retain
earlier values. Support in older installed copies requires separate verification.

ONNX Runtime's variable applies before native runtime initialisation. Its Python
disable API can leave an initial event. No model execution is needed to set the variable.
AWS CLI 2.37.9 and 2.38.1 support session suppression; 2.34.32 does not.
This control suppresses session identifiers in request metadata, not required AWS requests.
Sand's telemetry flag also opts out of analytics. Grok CLI has separate native controls.
Infinitary's variable clears its Umami destination before first launch while its managed plist locks Diagnostics, card link sharing and usage reporting off in Settings. Installing via the Homebrew cask also avoids the `Infinitary-Active` update header; the daily static GitHub registry fetch has no opt-out.

Stored settings and fresh-child environment checks establish configuration only.
They do not establish absence of outbound collection. Browser policies, account
training consent, extensions and separately hosted services require separate checks.

## Native tool consent

Homebrew's native analytics consent is disabled with `brew analytics off`.
The Nix environment also declares `HOMEBREW_NO_ANALYTICS=1`.
Check native consent without the masking shell controls:

```sh
env -u HOMEBREW_NO_ANALYTICS -u HOMEBREW_NO_ANALYTICS_THIS_RUN brew analytics state
```

A disabled result with inherited exports alone does not establish stored consent.
[Homebrew documents both controls](https://docs.brew.sh/Analytics).

Go's native telemetry mode is `off`. [Go telemetry](https://go.dev/doc/telemetry)
distinguishes `off`, `local` and `on`. Local mode collects counters without uploads.
`go telemetry off` persists consent independently of the shell environment.
`go telemetry` checks the mode. A mise shim without a selected Go version can fail;
query the installed toolchain directly rather than changing the global version.
These native settings affect future tool operations without restarting services.

## Terraform Checkpoint signature

The Nix telemetry module owns `~/.terraform.d/telemetry.tfrc` with
`disable_checkpoint_signature = true`. It does not replace the main CLI configuration.
Terraform 1.12.2's [loader](https://github.com/hashicorp/terraform/blob/v1.12.2/internal/command/cliconfig/cliconfig.go)
merges this drop-in and retains credentials and provider settings.
The [Checkpoint branch](https://github.com/hashicorp/terraform/blob/v1.12.2/checkpoint.go)
suppresses the signature while retaining version and security checks.

Nonempty `TF_CLI_CONFIG_FILE` or `TERRAFORM_CONFIG` overrides bypass the drop-in directory.
Those launch contexts need separate review. The file and source checks establish
configuration and supported behaviour. Effective loading and outbound requests remain unverified.

## Composer install notifications

Composer's native global control is `composer --no-plugins --no-scripts config --global notify-on-install false`.
The [documented setting](https://getcomposer.org/doc/06-config.md#notify-on-install)
suppresses repository install notifications while preserving package downloads,
audit and updates. Check only this key with
`composer --no-plugins --no-scripts config --global notify-on-install`.
Project configuration and an alternate COMPOSER_HOME can override the global value.
The mutable native file stays untracked alongside its independent authentication file.

## CuaDriver consent

[CuaDriver's native control](https://cua.ai/docs/cua-driver/guides/operate#telemetry)
is `cua-driver telemetry disable`. It persists `telemetry_enabled=false`.
For the operation itself, set `CUA_DRIVER_RS_TELEMETRY_ENABLED=false` and
`DO_NOT_TRACK=1` before startup. The environment gates apply to that process.
Check the named saved value separately if the native status command stalls.
Saved consent does not establish a running daemon's state. Updates remain separate.

## Tailscale client logs

The macOS daemon and Chromebook userspace service declare `--no-logs-no-support`
in [darwin-shared.nix](../.config/nix/modules/darwin-shared.nix) and
[linux-tailscale.nix](../.config/nix/modules/linux-tailscale.nix).
[Tailscale documents this opt-out](https://tailscale.com/docs/features/logging)
for its open-source clients. It suppresses client log uploads and limits
support that requires those logs. Required control-plane requests and server
audit logs remain separate.

Activation restarts the daemon and can interrupt remote work. Apply the relevant
host configuration during a maintenance window. Check installed launch arguments,
the running process and connectivity through `ts` after activation. Declaration
evaluation does not establish a running daemon's consent. Other Linux system
daemons have separate configuration owners.

## Desktop collectors with separate controls

| Application | Available control | Limit |
| --- | --- | --- |
| Zoom | Account Data & Privacy: disable Optional Diagnostic Data and Personalised Experiences | Required diagnostics remain separate |
| Teams personal | Settings > Privacy: disable Extended diagnostics data | Work and school policies have separate owners |
| Obsidian | No additional telemetry switch | Its privacy policy states that the app collects no telemetry |
| Etcher | Disable Anonymously report errors to balena.io | The 2.1.9 switch does not gate Sentry startup |

[Zoom's consent guide](https://support.zoom.com/hc/en/article?id=zm_kb&sysparm_article=KB0057779),
[Teams personal diagnostics](https://support.microsoft.com/en-us/teams/personal/files-search/diagnostic-data-in-microsoft-teams-personal)
and [Obsidian's privacy policy](https://obsidian.md/privacy) define these controls.
Account and UI controls require read-back during normal application use.

Etcher stores `errorReporting=false` in
`~/Library/Application Support/balenaEtcher/config.json`. Edit its native config
only while Etcher is closed. Preserve other keys. Its
[settings loader](https://github.com/balena-io/etcher/blob/v2.1.9/lib/gui/app/models/settings.ts)
uses Electron's application data directory.
The [reporting module](https://github.com/balena-io/etcher/blob/v2.1.9/lib/gui/app/modules/analytics.ts)
checks this setting before explicit exception uploads. Both
[main startup](https://github.com/balena-io/etcher/blob/v2.1.9/lib/gui/etcher.ts) and
[renderer startup](https://github.com/balena-io/etcher/blob/v2.1.9/lib/gui/app/app.ts)
initialise Sentry regardless of consent. Their event filters anonymise events;
they do not reject them. The saved switch reduces reporting but does not
establish a complete opt-out from automatic SDK reporting.

Slack desktop, Figma, Notion, OneDrive, Linear, Miro, WhatsApp, Native Access,
Steam, Stremio (signed-in web events), Sublime Text, Sublime Merge, Ardia
(unconditional daily active ping even with sharing off), calibre
(`CALIBRE-INSTALL-UUID` on update checks unless launched with `--no-update-check`)
and Virtual Desktop Streamer have no verified native desktop telemetry opt-out
in this audit. ChatGPT / Codex disables first-party analytics and OpenTelemetry
trace export via [base.toml](../.config/codex/base.toml), while its Sentry,
Datadog and Statsig channels have no verified native desktop opt-out. Website
cookie consent and model-training controls do not establish desktop reporting
consent.

Static binary, bundle and upstream inspection found no active telemetry or
analytics SDKs in the seven Nix-pinned GUI apps (`Switchblade`, `Hex`, `IINA`,
`KeyCastr`, `Pi Roam`, `Screendrop`, `Skyfall`) or in `OpenCode`, `Rex`,
`Superego`, `kitty`, `Tor Browser`, `Bitwarden`, `Telegram Desktop`,
`LinearMouse`, `Keka`, `KnockKnock`, `LuLu`, `Cyberduck`, `Blender`, `GIMP`,
`HandBrake`, `LibreOffice`, `UTM` and `RetroArch`. Static inspection does not
establish absence of runtime network traffic.

## Desktop policy delivery

Firefox's native user preferences declare `EnterprisePoliciesEnabled=true` and
`DisableTelemetry=true` in the desktop Nix module. Both named stored values
are verified. The [policy gate](https://firefox-admin-docs.mozilla.org/reference/policies/enterprisepoliciesenabled/)
accepts current-user macOS preferences since Firefox 63.
[DisableTelemetry](https://firefox-admin-docs.mozilla.org/reference/policies/disabletelemetry/)
also disables local telemetry storage since Firefox 83.
After a normal browser startup, check `DisableTelemetry` and errors in
`about:policies`. Stored values alone do not establish policy recognition.

Nix owns a removable [configuration profile](../.config/nix/modules/optional-collection.mobileconfig)
at `~/.config/telemetry/optional-collection.mobileconfig`. It contains only these
optional collection controls:

| Payload | Values |
| --- | --- |
| Apple application restrictions | `allowDiagnosticSubmission=false`, `allowApplePersonalizedAdvertising=false` |
| Chrome | `MetricsReportingEnabled=false`, `UrlKeyedAnonymizedDataCollectionEnabled=false` |
| Brave | `BraveP3AEnabled=false`, `BraveStatsPingEnabled=false`, `BraveWebDiscoveryEnabled=false`, `MetricsReportingEnabled=false` |

The profile is prepared, XML-validated and uninstalled. Generating or linking it
does not install restrictions. Installation requires the supported
[System Settings profile procedure](https://support.apple.com/en-gb/guide/mac-help/mh35561/mac).
Review its payloads before installation. Removal remains allowed.

[Apple's schema](https://github.com/apple/device-management/blob/release/mdm/profiles/com.apple.applicationaccess.yaml)
supports diagnostic submission restrictions from macOS 10.13 and advertising
personalisation restrictions from macOS 12. These controls leave required Apple
service requests separate.
[Chrome's deployment guide](https://support.google.com/chrome/a/answer/9020077)
uses managed preferences. Nix activation writes
`/Library/Managed Preferences/com.google.Chrome.plist` directly (verified as
forced via `CFPreferencesAppValueIsForced`) so Chrome enforces both opt-outs on
`drs` without installing the profile; ordinary user defaults do not establish
mandatory policy enforcement.
Brave's [P3A policy](https://github.com/brave/brave-core/blob/v1.91.180/components/policy/resources/templates/policy_definitions/BraveSoftware/BraveP3AEnabled.yaml)
and [stats policy](https://github.com/brave/brave-core/blob/v1.91.180/components/policy/resources/templates/policy_definitions/BraveSoftware/BraveStatsPingEnabled.yaml)
require mandatory delivery and a normal restart.
Its [Web Discovery policy](https://github.com/brave/brave-core/blob/v1.91.180/components/policy/resources/templates/policy_definitions/BraveSoftware/BraveWebDiscoveryEnabled.yaml)
also requires mandatory delivery and a normal restart. An unset policy leaves native consent in control.

After installation and normal startup, verify recognised mandatory values without
errors in `chrome://policy` and `brave://policy`. Verify Apple's installed
restrictions and named privacy controls separately. Existing browser native
preferences remain independent evidence. Account consent and extension collection
require separate checks.

## Apple collection boundaries

Mac diagnostic consent is separate from Apple service analytics and account personalisation.
[Apple's macOS 26 guide](https://support.apple.com/en-gb/guide/mac-help/mh27990/26/mac/26)
documents Privacy & Security > Analytics & Improvements. Local diagnostic logging can continue without submission.
Optional Siri, assistive voice and iCloud improvement choices require separate native checks.
Spotlight > Help Apple Improve Search is a separate improvement control.

[Safari Advanced settings](https://support.apple.com/en-gb/guide/safari/ibrw1075/26.0/mac/26)
contains two independent controls. Deselect Allow privacy-preserving measurement of ad effectiveness.
Separately deselect Allow Highlights to share web addresses with Apple. Read both switches back.
These control attribution and optional address donation. They do not establish suppression of functional Highlights requests.

[Freeform](https://www.apple.com/legal/privacy/data/en/freeform/) exposes Privacy & Analytics > Share Analytics Data.
Deselect it and read it back. The notice limits certain analytics use; session measurements remain separately described.
No precise external native preference API is established for these Safari or Freeform switches.
Use their named controls during normal application use.

[Apple's TV notice](https://www.apple.com/legal/privacy/data/en/apple-tv-app/) documents
TV > Account > Account Settings > Personalised Recommendations.
The shared account choice covers App Store, Books, TV, Podcasts, iTunes Store and subscriptions.
Turning it off changes recommendation use. It does not disable service analytics, purchases, fraud checks or content delivery.
TV > Settings > Playback > Use Viewing History is a separate personalisation choice.

[Music](https://www.apple.com/legal/privacy/data/en/apple-music/) collects playback information for royalties and financial records.
Music > Settings > General > Use Listening History affects Replay, recommendations and follower visibility.
It is not a general collection opt-out. Preserve library sync and playback.
[News](https://www.apple.com/legal/privacy/data/en/apple-news/) and
[Stocks](https://www.apple.com/legal/privacy/data/en/stocks/) describe product interactions independently of Personalised Ads.
Identifier resets and recommendation-data clearing do not disable collection.
[Game Center](https://www.apple.com/legal/privacy/data/en/game-center/) collects gameplay and interaction information.
Activity Sharing controls disclosure to other users, not all Apple collection.
[Games](https://www.apple.com/legal/privacy/data/en/apple-games/) also combines store, Arcade and Game Center data.

[Maps](https://www.apple.com/legal/privacy/data/en/apple-maps/) describes request, interaction and performance data.
[Weather](https://www.apple.com/legal/privacy/data/en/weather/) describes daily launch measurements for improvement.
[Siri](https://www.apple.com/legal/privacy/data/en/ask-siri-dictation/) describes default request processing independently of optional audio donation.
Shared Mac analytics consent does not establish suppression of these service paths.

[Apple's per-app labels](https://www.apple.com/privacy/labels/) distinguish utility declarations individually.
A vendor label is support evidence, not an installed-build or network audit.
Photos > Settings > General > Enhanced Visual Search controls a search feature.
It is separate from optional telemetry consent; disabling it removes functionality.
