export function basicAuthorization(clientId: string, clientSecret: string): string {
  const credentials = Buffer.from(`${clientId}:${clientSecret}`, "utf8").toString("base64");
  return `Basic ${credentials}`;
}
