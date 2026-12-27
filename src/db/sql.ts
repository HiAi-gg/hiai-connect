/** Statements use `$1` placeholders and run unchanged on SQLite and PostgreSQL. */
export type Value = string | number | null;

export interface Tx {
  query<T>(sql: string, params?: readonly Value[]): Promise<T[]>;
  /** Serializes writers that share a key until the transaction ends. */
  lock(key: string): Promise<void>;
}

export interface Db {
  tx<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
