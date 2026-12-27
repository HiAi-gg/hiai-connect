import type { Db, Value } from "./sql.js";

/** The part of a postgres.js client this package needs. It is not a dependency. */
export type PostgresTx = {
  unsafe(sql: string, params?: Value[]): PromiseLike<unknown>;
};
export type PostgresClient = {
  begin<T>(work: (tx: PostgresTx) => Promise<T>): PromiseLike<unknown>;
};

/** Wraps an existing client. The caller owns the client and closes it. */
export function openPostgres(client: PostgresClient): Db {
  return {
    async tx<T>(work: Parameters<Db["tx"]>[0]) {
      return (await client.begin((tx) =>
        work({
          async query<R>(sql: string, params: readonly Value[] = []) {
            return Array.from((await tx.unsafe(sql, [...params])) as ArrayLike<R>);
          },
          async lock(key: string) {
            await tx.unsafe("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [key]);
          },
        }),
      )) as T;
    },
    async close() {},
  } as Db;
}
