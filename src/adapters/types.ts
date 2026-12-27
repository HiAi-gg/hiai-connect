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

export type Adapter = {
  id: string;
  title: string;
  /** True when the adapter never uses the network. */
  offline: boolean;
  needsCredential: boolean;
  operations: Record<string, Operation>;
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
