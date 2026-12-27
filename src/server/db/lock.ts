import type { TransactionSql } from "postgres";

import { HttpError } from "../errors.js";
import type { Database } from "./client.js";
import type { RawConnection } from "./types.js";

export async function withConnectionLock<T>(
  database: Database,
  connectionId: string,
  fn: (tx: TransactionSql, row: RawConnection) => Promise<T>,
): Promise<T> {
  const outcome = await database.sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtextextended(${connectionId}, 0))`;
    const rows = await tx<RawConnection[]>`
      SELECT * FROM connections WHERE id = ${connectionId} FOR UPDATE
    `;
    const row = rows[0];
    if (!row) throw new HttpError(404, "connection_not_found");
    return fn(tx, row);
  });
  return outcome as T;
}
