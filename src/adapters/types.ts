import type { Access, Attachment, Money } from "../core/types.js";

/** What the server derives from the input, so an agent cannot describe its own action. */
export type Described = {
  resource?: string;
  subject?: string;
  destination?: string;
  attachments?: Attachment[];
  recipients?: string[];
  cost?: Money;
  scheduledFor?: string;
};

export type OperationContext = {
  /** Decrypted credential. It never leaves the adapter. */
  credential: string | null;
  signal: AbortSignal;
  idempotencyKey: string;
  /** Recipients left after opt-outs. */
  recipients: string[] | null;
};

export type Operation = {
  access: Access;
  description: string;
  /** JSON Schema for the input. The adapter still validates it in `describe`. */
  input: Record<string, unknown>;
  describe(input: Record<string, unknown>): Described;
  execute(input: Record<string, unknown>, context: OperationContext): Promise<unknown>;
};

/** Connecting an account by signing in at the provider, with the owner's own app. */
export type SignIn = {
  /** True when the provider also needs a developer token. */
  developerToken: boolean;
  /** True when the account id can be read after signing in. */
  findsAccount: boolean;
  url(input: {
    clientId: string;
    redirectUri: string;
    state: string;
    challenge: string;
    resources: readonly string[];
  }): string;
  finish(input: {
    client: { clientId: string; clientSecret: string; developerToken?: string };
    code: string;
    redirectUri: string;
    verifier: string;
    resources: readonly string[];
  }): Promise<{ credential: string; resources: readonly string[] }>;
  /** Returns the next credential, or null when the current one is still good. */
  renew(credential: string): Promise<string | null>;
};

export type Adapter = {
  id: string;
  title: string;
  /** True when the adapter never uses the network. */
  offline: boolean;
  needsCredential: boolean;
  operations: Record<string, Operation>;
  /** How to name a resource. `null` means that the key covers the whole account. */
  resource?: { name: string; hint: string; pattern?: RegExp } | null;
  /** False when the provider has no free read, so `check` proves nothing. */
  provable?: boolean;
  /** True when an action can take minutes, for example a video upload. */
  slow?: boolean;
  signIn?: SignIn;
  /** Harmless read that proves the credential reaches each bound resource. */
  check(
    credential: string | null,
    resources: readonly string[],
    signal: AbortSignal,
  ): Promise<void>;
};

export class AdapterError extends Error {
  /** `certain` is true only when the provider surely did nothing. */
  constructor(
    readonly code: string,
    readonly certain: boolean,
  ) {
    super(code);
  }
}
