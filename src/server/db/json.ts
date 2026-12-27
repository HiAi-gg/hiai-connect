/** Serialize JSON before it is bound.

Drizzle's postgres-js driver replaces the jsonb serializers with a transparent
parser. `sql.json(object)` is typed as jsonb and then reaches PostgreSQL as a
raw object. Binding the JSON text and casting `::jsonb` keeps the value a string.
*/
export function jsonText(value: unknown): string {
  const text = JSON.stringify(value);
  if (typeof text !== "string") throw new Error("json value is not serializable");
  return text;
}
