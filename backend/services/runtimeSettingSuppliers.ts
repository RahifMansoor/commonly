import { isDeepStrictEqual } from 'util';

/**
 * Whose each key in an agent's settings is. The record sits in the config
 * itself (`config.suppliedBy`), so a row copied from another carries it along.
 * It names a setting and a user id, never any part of a key. A setting saved
 * before this has no record.
 */
export interface SuppliedSetting { key: string; by: string }

interface Setting { key: string; path: string[]; value: unknown }
type Config = Record<string, unknown>;

const asObject = (value: unknown): Config => {
  if (value instanceof Map) return Object.fromEntries(value);
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Config : {};
};

/** The settings that hold an address or a key, or can. A connected tool counts as one, whole. */
const settingsOf = (config: unknown): Setting[] => {
  const { runtime: rawRuntime, environment: rawEnvironment } = asObject(config);
  const runtime = asObject(rawRuntime);
  const environment = asObject(rawEnvironment);
  const settings: Setting[] = [];
  const add = (path: string[], value: unknown): void => {
    if (value) settings.push({ key: path.join('.'), path, value });
  };
  add(['runtime', 'webhookUrl'], runtime.webhookUrl);
  add(['runtime', 'webhookSecret'], runtime.webhookSecret);
  for (const group of ['authProfiles', 'skillEnv']) {
    Object.entries(asObject(runtime[group])).forEach(([name, value]) => add(['runtime', group, name], value));
  }
  add(['environment', 'provider'], environment.provider);
  (Array.isArray(environment.mcp) ? environment.mcp : []).forEach((entry) => {
    const { name } = asObject(entry);
    if (typeof name === 'string') add(['environment', 'mcp', name], entry);
  });
  return settings;
};

const recordOf = (config: unknown): SuppliedSetting[] => {
  const { suppliedBy } = asObject(config);
  return Array.isArray(suppliedBy) ? suppliedBy as SuppliedSetting[] : [];
};

const withRecord = (config: Config, suppliedBy: SuppliedSetting[]): Config => {
  const { suppliedBy: _previous, ...rest } = config;
  return suppliedBy.length ? { ...rest, suppliedBy } : rest;
};

const SECRET_NAME = /key|token|secret|pass|pwd|auth|cred|bearer|cookie|session/i;

/** The values in a setting that its own names mark as secret, in a header, a variable, an argument or an address. */
const secretsIn = (value: unknown, name = ''): string[] => {
  if (typeof value === 'string') {
    if (SECRET_NAME.test(name)) return value ? [value] : [];
    return Array.from(value.matchAll(/([^\s=&?]+)=([^\s&]+)/g))
      .filter((found) => SECRET_NAME.test(found[1])).map((found) => found[2]);
  }
  if (Array.isArray(value)) {
    // `--api-key`, then the key.
    return value.flatMap((part, at) => secretsIn(part, /^-[^=]+$/.test(String(value[at - 1])) ? String(value[at - 1]) : ''));
  }
  return Object.entries(asObject(value)).flatMap(([key, part]) => secretsIn(part, key));
};

const addressIn = (value: unknown): string => {
  const { url, baseURL, command } = asObject(value);
  return JSON.stringify([url, baseURL, command]);
};

/**
 * Whether a saved setting still holds what its first supplier put in: any of
 * the secrets in it, or, when it never had one, its address. Changing another
 * field doesn't make their key the writer's.
 */
const stillTheirs = (before: unknown, after: unknown): boolean => {
  if (isDeepStrictEqual(before, after)) return true;
  if (typeof before === 'string' || typeof after === 'string') return false;
  const text = JSON.stringify(after);
  const holds = (secret: unknown): boolean => text.includes(JSON.stringify(String(secret)).slice(1, -1));
  const secrets = secretsIn(before);
  if (secrets.length) return secrets.some(holds);
  if (secretsIn(after).length) return false;
  const address = addressIn(before);
  if (address !== addressIn({})) return address === addressIn(after);
  return Object.values(asObject(asObject(before).env)).some(holds);
};

/**
 * `after` with its record brought up to date: a new setting, or one whose
 * secret or address was replaced, is the writer's. Any other keeps whoever
 * `before` named, or nobody. A record already in `after` is ignored, since a
 * request could have sent it.
 */
export const withSuppliers = (before: unknown, after: Config, writer: unknown): Config => {
  const previous = new Map(settingsOf(before).map(({ key, value }) => [key, value]));
  const known = new Map(recordOf(before).map(({ key, by }) => [key, String(by)]));
  return withRecord(after, settingsOf(after).flatMap(({ key, value }): SuppliedSetting[] => {
    const by = previous.has(key) && stillTheirs(previous.get(key), value) ? known.get(key) : String(writer);
    return by ? [{ key, by }] : [];
  }));
};

/** `config` with the runtime of `source`, and the record that belongs to it. */
export const withRuntimeOf = (config: Config, source: Config): Config => withRecord({ ...config, runtime: source.runtime }, [
  ...recordOf(config).filter(({ key }) => !key.startsWith('runtime.')),
  ...recordOf(source).filter(({ key }) => key.startsWith('runtime.')),
]);

/**
 * `config` without the settings `isTheirs` picks, given who each was recorded
 * to. `ended` says what kind went. The other settings stay as they are.
 */
export const withoutSettings = (
  config: unknown, isTheirs: (by: string | undefined) => boolean,
): { config: Config; ended: Array<'webhook' | 'keys'> } => {
  const known = new Map(recordOf(config).map(({ key, by }) => [key, String(by)]));
  const gone = settingsOf(config).filter(({ key }) => isTheirs(known.get(key)));
  const next: Config = { ...asObject(config) };
  for (const { path: [part, group, name] } of gone) {
    const block = { ...asObject(next[part]) };
    if (name === undefined) {
      delete block[group];
    } else if (Array.isArray(block[group])) {
      block[group] = (block[group] as unknown[]).filter((entry) => asObject(entry).name !== name);
    } else {
      const { [name]: _gone, ...rest } = asObject(block[group]);
      if (Object.keys(rest).length) block[group] = rest; else delete block[group];
    }
    next[part] = block;
  }
  const goneKeys = new Set(gone.map(({ key }) => key));
  // A record can outlive its setting, so theirs goes either way.
  const kept = recordOf(config).filter(({ key, by }) => !goneKeys.has(key) && !isTheirs(String(by)));
  return {
    config: withRecord(next, kept),
    ended: [
      ...(goneKeys.has('runtime.webhookUrl') ? ['webhook' as const] : []),
      ...(gone.some(({ key }) => key !== 'runtime.webhookUrl') ? ['keys' as const] : []),
    ],
  };
};
