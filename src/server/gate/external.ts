/** An owner-written note about provider access that does not go through this server. */
export type ExternalConnections = { checkedOn: string | null; items: Record<string, string>[] };

export function jsonObject(name: string, raw?: string): Record<string, unknown> | undefined {
  if (!raw?.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      return value as Record<string, unknown>;
    }
  } catch {
    // The message below names the setting. The value is not repeated.
  }
  throw new Error(`invalid configuration: ${name}`);
}

export function parseExternal(raw?: string): ExternalConnections {
  const name = "CONNECT_EXTERNAL_CONNECTIONS";
  const value = jsonObject(name, raw);
  if (!value) return { checkedOn: null, items: [] };
  const { checkedOn = null, items } = value;
  const valid =
    (checkedOn === null || typeof checkedOn === "string") &&
    Array.isArray(items) &&
    items.length <= 500 &&
    items.every(
      (item) =>
        item &&
        typeof item === "object" &&
        Object.values(item).every((field) => typeof field === "string" && field.length <= 500),
    );
  if (!valid) throw new Error(`invalid configuration: ${name}`);
  return { checkedOn: checkedOn as string | null, items: items as Record<string, string>[] };
}
