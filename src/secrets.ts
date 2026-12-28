/**
 * Per-user secret store for credentials Meelin must hold itself (imported MCP keys, OAuth tokens).
 * Lives in the user's Meelin home (never in a workspace), file mode 0600, and agents are hard-denied from it.
 * Config files only ever contain references: ${secret:name} or ${ENV_VAR} / ${ENV_VAR:-default}.
 */
import { existsSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import { globalDir } from "./config";

const file = () => join(globalDir(), "secrets.json");
const known = new Set<string>(); // values handed out this process: redacted from any output

function load(): Record<string, string> {
  try { return existsSync(file()) ? JSON.parse(readFileSync(file(), "utf8")) : {}; } catch { return {}; }
}
function save(all: Record<string, string>) {
  writeFileSync(file(), JSON.stringify(all, null, 2), { mode: 0o600 });
  try { chmodSync(file(), 0o600); } catch {}
}

export function getSecret(name: string): string | undefined {
  const v = load()[name];
  if (v) remember(v);
  return v;
}
export function setSecret(name: string, value: string) { const all = load(); all[name] = value; save(all); remember(value); }
export function deleteSecret(prefixOrName: string) {
  const all = load();
  for (const k of Object.keys(all)) if (k === prefixOrName || k.startsWith(prefixOrName + ".")) delete all[k];
  save(all);
}
export function listSecretNames(prefix = ""): string[] { return Object.keys(load()).filter((k) => k.startsWith(prefix)); }
export function getSecretJson<T>(name: string): T | undefined { const v = getSecret(name); try { return v ? JSON.parse(v) : undefined; } catch { return undefined; } }
export function setSecretJson(name: string, v: unknown) { setSecret(name, JSON.stringify(v)); }

function remember(v: string) {
  if (v.length >= 8) known.add(v);
  try { const j = JSON.parse(v); for (const x of Object.values(j ?? {})) if (typeof x === "string" && x.length >= 12) known.add(x); } catch {}
}
/** Replace any secret value this process has used with [REDACTED]. */
export function redactKnownSecrets(s: string): string {
  for (const v of known) if (s.includes(v)) s = s.split(v).join("[REDACTED]");
  return s;
}

export class MissingSecretError extends Error {}
/** Expand ${secret:x}, ${ENV}, ${ENV:-default}. Throws when a referenced secret/env var is absent. */
export function expandRefs(v: string): string {
  return v.replace(/\$\{(secret:)?([A-Za-z0-9_.:\-]+?)(?::-([^}]*))?\}/g, (_m, isSecret, name, dflt) => {
    if (isSecret) {
      const s = getSecret(name);
      if (s == null) throw new MissingSecretError(`missing secret "${name}" — run: meelin mcp secret set ${name}`);
      return s;
    }
    const e = process.env[name] ?? dflt;
    if (e == null) throw new MissingSecretError(`environment variable ${name} is not set`);
    if (e.length >= 8) known.add(e);
    return e;
  });
}

/** Heuristic: does this key/value pair look like a credential that must not sit in a config file? */
export function looksSecret(key: string, value: string): boolean {
  if (typeof value !== "string" || !value || /^\$\{.+\}$/.test(value.trim())) return false;
  if (/\b(sk-[A-Za-z0-9_-]{16,}|sk-ant-|AKIA[0-9A-Z]{16}|ghp_|gho_|github_pat_|xox[abpr]-|AIza[0-9A-Za-z_-]{30,}|glpat-|npm_[A-Za-z0-9]{20,})/.test(value)) return true;
  if (/^Bearer\s+\S{8,}$/i.test(value)) return true;
  const keyish = /(key|token|secret|passw|pwd|auth|credential|cookie|session|bearer)/i.test(key);
  if (keyish && value.length >= 8 && !/^(https?:\/\/[^@]*|\/|\.\/|~\/|[a-z]+:\/\/[^@]*)$/i.test(value) && !/^(true|false|\d+)$/i.test(value)) return true;
  return false;
}
