import { redact } from "./redact.js";

export type LogFn = (entry: Record<string, unknown>) => void;

export function createLogger(write: (line: string) => void = (line) => console.log(line)): LogFn {
  return (entry) => {
    const safe = redact(entry);
    write(JSON.stringify(safe));
  };
}
