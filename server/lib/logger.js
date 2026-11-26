// JSON-lines logging with automatic redaction of anything that looks like a secret or personal contact data.
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };
const SECRET_KEY = /(authorization|password|passwd|server[_-]?key|secret|token|cookie|signature|csrf)/i;
const PERSONAL_KEY = /^(phone|customer_?phone|email|customer_?email|address|address_?line|name|customer_?name|data_?base64)$/i;

function scrub(value, depth = 0) {
  if (depth > 4) return "[deep]";
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => scrub(v, depth + 1));
  if (value && typeof value === "object" && !(value instanceof Error)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, SECRET_KEY.test(k) ? "[redacted]" : PERSONAL_KEY.test(k) ? "[personal]" : scrub(v, depth + 1)]));
  }
  if (typeof value === "string" && value.length > 300) return `${value.slice(0, 300)}…`;
  return value;
}

export function createLogger({ level = "info", stream = process.stdout } = {}) {
  const threshold = LEVELS[level] ?? LEVELS.info;
  const write = (name, message, fields) => {
    if (LEVELS[name] < threshold) return;
    const entry = { t: new Date().toISOString(), level: name, msg: message, ...(fields ? scrub(fields) : {}) };
    if (fields?.err instanceof Error) entry.err = { name: fields.err.name, message: fields.err.message, stack: fields.err.stack?.split("\n").slice(0, 5).join(" | ") };
    stream.write(`${JSON.stringify(entry)}\n`);
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
  };
}

export const silentLogger = createLogger({ level: "silent" });
