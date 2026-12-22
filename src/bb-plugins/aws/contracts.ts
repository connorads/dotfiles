import { defineRpcContract } from '@get-bb/plugin-sdk';
import { z } from 'zod';

export const choice = z.object({ profile: z.string().nullable(), region: z.string().nullable() });

export const signInPrompt = z.object({
  code: z.string().nullable(),
  url: z.string().nullable(),
});
export type SignInPrompt = z.infer<typeof signInPrompt>;

export const choiceOutcome = z.discriminatedUnion('status', [
  z.object({ status: z.literal('ok') }),
  z.object({ status: z.literal('sign-in'), message: z.string() }),
  z.object({ status: z.literal('signing-in') }),
  z.object({ status: z.literal('failed'), message: z.string() }),
]);
export type ChoiceOutcome = z.infer<typeof choiceOutcome>;

export const stateView = z.object({
  profiles: z.array(z.object({
    name: z.string(),
    region: z.string().nullable(),
    status: z.enum(['ok', 'sign-in', 'signing-in', 'error']),
    /** True when the broker currently holds valid cached credentials for this profile. */
    verified: z.boolean().optional(),
    /** Last non-sign-in credential error message while `status === 'error'`. */
    error: z.string().nullable().optional(),
    /** Active sign-in verification details while `status === 'signing-in'`. */
    signIn: signInPrompt.nullable().optional(),
    /** Epoch ms when the profile's AWS SSO session expires, when known and active. */
    ssoExpiresAt: z.number().nullable().optional(),
    /** Epoch ms when cached temporary STS credentials expire, when currently held. */
    credsExpiresAt: z.number().nullable().optional(),
    /** True when the profile supports interactive sign-in / renewal with Granted. */
    canSignIn: z.boolean().optional(),
  })),
  /** Why the profile list could not be read, if it could not. */
  error: z.string().nullable(),
});
export type StateView = z.infer<typeof stateView>;

/** Warn in the UI when an SSO session has this much time or less remaining. */
export const SSO_EXPIRING_SOON_MS = 30 * 60_000;

export const threadView = z.object({
  choice,
  /** The region the thread's agent reads now. */
  region: z.string().nullable(),
  /** When the thread's agent last received credentials, and for which profile. */
  lastFetch: z.object({ profile: z.string(), at: z.number() }).nullable(),
});
export type ThreadView = z.infer<typeof threadView>;

export const rpcContract = defineRpcContract({
  state: { input: z.null(), output: stateView },
  thread: { input: z.object({ threadId: z.string() }), output: threadView },
  setChoice: { input: z.object({ threadId: z.string(), choice }), output: choiceOutcome },
  signIn: {
    input: z.object({ profile: z.string() }),
    output: z.discriminatedUnion('ok', [z.object({ ok: z.literal(true) }), z.object({ ok: z.literal(false), message: z.string() })]),
  },
});

/** Realtime event telling windows to refetch. */
export const CHANGED = 'changed';
