# AWS

Choose the AWS profile a BB thread may use. BB mints short-lived credentials
with [Granted](https://granted.dev) and serves them to that thread's agent.
Agents never sign in to AWS and never read `~/.aws`.

## Use

1. In a thread, press `⌥W` or run **Choose AWS profile** from the palette.
   Once a profile is active, a header pill shows the profile name, any region
   override, auth status dot, expiring SSO countdown and active SSO verification
   code. Threads set to **Off** hide the pill. Click the pill to reopen the
   picker anchored below it.
2. Type to filter the profiles in `~/.aws/config`. Press Enter or click to choose.
   **Off** removes AWS access for the thread. New threads and subthreads start **Off**
   and do not inherit a parent thread's profile.
3. Optionally type a region in the region field. It overrides the profile's
   region for this thread. Pressing Enter in the region field saves the current
   profile with that region, or focuses the filter when the thread is **Off**.
   Switching to a different profile drops an untouched override unless you typed
   a new region.
4. The plugin polls `granted sso-tokens expiry --json` in the background and
   maps each profile's SSO start URL server-side. For an active SSO profile, the
   picker header shows remaining SSO lifetime and a **Re-authenticate** icon
   button (or the button alone when expiry is unknown). When an SSO session has
   30 minutes or less left, the chip and picker header warn with the remaining
   time and offer **Renew sign-in**. When an SSO session expires or is missing
   from the keyring, every profile sharing that SSO start URL turns amber and
   offers **Sign in with Granted** below the profile list.
5. You can also run **Sign in to AWS profile** from the command palette. SSO
   sign-in runs `granted sso login` directly so proactive renewal works even
   while cached STS credentials are still warm, displays the AWS SSO
   verification code and link while waiting, and refreshes every sibling profile
   sharing that SSO session. Agents get a 503 asking them to have you sign in
   once temporary credentials expire.

A choice applies to the thread's next AWS call. A mid-thread switch needs no restart.

## Model

```mermaid
flowchart LR
  Person[Person: ⌥W picker] -->|choice per thread| Plugin[aws plugin server]
  Agent[Agent: aws / SDK] -->|container credentials URL + thread token| Route[/creds?thread=id]
  Route --> Plugin
  Plugin -->|granted credential-process --profile X| Granted[Granted cache / SSO]
```

- Every BB provider process, including Claude Code, Codex, Pi and ACP providers
  such as Antigravity and its isolated profiles, gets these variables at launch:
  `AWS_CONTAINER_CREDENTIALS_FULL_URI`, `AWS_CONTAINER_AUTHORIZATION_TOKEN`,
  `AWS_CONFIG_FILE` (a per-thread file holding only `region`),
  `AWS_SHARED_CREDENTIALS_FILE=/dev/null` and `AWS_EC2_METADATA_DISABLED=true`.
  The plugin registers a fallback set for built-in and ACP providers at load
  time, adds any other BB-registered providers asynchronously once startup
  settles, and registers unseen provider IDs just in time during
  `message.dispatch`. AWS SDKs and the CLI read the
  container credentials URL natively.
- The route accepts only the thread's own random token. It is registered with
  `auth: "none"` because an SDK cannot send BB's plugin token or Origin.
- A mint never passes `--auto-login`. Only the person's **Sign in** does.
- Only STS session credentials are served. A profile that returns long-lived
  IAM user keys (no session token) is refused, because an agent could keep them.
- An AWS SDK waits about 2 seconds for container credentials, and Granted takes
  5-13 seconds. The plugin mints when a profile is chosen and re-mints profiles
  used in the last two hours before their cache margin, so requests hit the cache.
  A failure is repeated for 30 seconds without running Granted again.
- Credentials are reported with at most 30 minutes' lifetime, so a long-running
  SDK process picks up a switch within that time. CLI calls pick it up at once.
- The choice is a routing preference, not a security boundary. An agent with BB
  CLI or RPC access can change it.

## Limits

- Local host only: agents reach the route through BB's loopback server.
- Existing agent processes keep their launch environment. Restart a thread once
  after installing.
- Granted has no machine-readable errors, so sign-in detection matches phrases
  in its output ([broker.ts](src/broker.ts)).

## Settings

- **Granted executable**: default `granted`. Set a full path if BB's `PATH` lacks it.
- **AWS config file**: default `~/.aws/config`. Used both to list profiles and to mint credentials through Granted (`--aws-config-file`).

## Checks

```zsh
pnpm test        # core: fake Granted + real AWS CLI against the route; ui: picker
pnpm typecheck
pnpm build
```
