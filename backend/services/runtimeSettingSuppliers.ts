import { isDeepStrictEqual } from 'util';

/**
 * Whose each key in an agent's settings is. The record sits in the config
 * itself (`config.suppliedBy`), so a row copied from another carries it along.
 * It names a setting and a user id, never any part of a key. A setting with two
 * people's keys in it has a record for each. One saved before this has none.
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

/** Everyone on record for each setting. */
const suppliersOf = (config: unknown): Map<string, string[]> => {
  const known = new Map<string, string[]>();
  recordOf(config).forEach(({ key, by }) => known.set(key, [...(known.get(key) || []), String(by)]));
  return known;
};

const withRecord = (config: Config, suppliedBy: SuppliedSetting[]): Config => {
  const { suppliedBy: _previous, ...rest } = config;
  return suppliedBy.length ? { ...rest, suppliedBy } : rest;
};

const SECRET_NAME = /key|token|secret|pass|pwd|auth|cred|bearer|cookie|session/i;

// AUTH_DOMAIN and SESSION_REGION say where or how, not what the secret is.
const PLAIN_NAME = /(?:domain|host|hostname|region|zone|realm|tenant|issuer|audience|scopes?|mode|type|name|user|provider|version|level|port|ttl|timeout)$/i;

// A number (MAX_TOKENS), a switch (USE_AUTH), a mode word (AUTH_MODE), a host or
// address (AUTH_URL) or a reference to a variable is no secret, whatever its name says.
const PLAIN_VALUE = /^(?:[\d.,+-]{1,10}|[a-z_]{1,12}|api-key|(?:[a-z\d-]{1,63}\.){1,5}[a-z]{2,12}|https?:\/\/[^\s@?]+|\$\{\w+\})?$/i;

interface Held { name: string; held: string }

const bare = (held: string): string => held.trim().replace(/^(?:bearer|basic|token)\s+/i, '');

/** The `name=value` and `Name: value` inside a text. It splits, so a long text takes one pass. */
const pairsIn = (text: string): Held[] => {
  const assigned = text.split(/[\s&]+/)
    .flatMap((part) => (part.includes('?') ? [part, part.slice(part.indexOf('?') + 1)] : [part]))
    .filter((part) => part.indexOf('=') > 0)
    .map((part) => ({ name: part.slice(0, part.indexOf('=')).split('?').pop() || '', held: part.slice(part.indexOf('=') + 1) }));
  const headers = text.split('\n').filter((line) => line.includes(':')).map((line) => ({
    name: line.slice(0, line.indexOf(':')).split(/[\s=]/).pop() || '', held: line.slice(line.indexOf(':') + 1),
  }));
  return [...assigned, ...headers];
};

/**
 * Every value in a setting with the name it goes by: a field, a variable, a
 * header, the flag before an argument, or a pair inside a text. The word in
 * front of a header's key isn't part of the key.
 */
const valuesIn = (value: unknown, name = ''): Held[] => {
  if (typeof value === 'string') {
    return [{ name, held: value }, ...pairsIn(value)].map((one) => ({ name: one.name, held: bare(one.held) }));
  }
  if (Array.isArray(value)) {
    // `--api-key`, then the key.
    return value.flatMap((part, at) => valuesIn(part, /^-[^=]+$/.test(String(value[at - 1])) ? String(value[at - 1]) : name));
  }
  return Object.entries(asObject(value)).flatMap(([key, part]) => valuesIn(part, key));
};

interface ReadSetting extends Setting { values: Set<string>; secrets: Set<string> }

/** A setting with every value in it, and the ones their own names mark as secret. */
const read = (setting: Setting): ReadSetting => {
  const values = valuesIn(setting.value);
  const secrets = values.filter(({ name, held }) => (
    SECRET_NAME.test(name) && !PLAIN_NAME.test(name) && !PLAIN_VALUE.test(held)
  ));
  return { ...setting, values: new Set(values.map(({ held }) => held)), secrets: new Set(secrets.map(({ held }) => held)) };
};

/** What a setting with no secret is known by when its name or its other fields change. */
const addressOf = (value: unknown): string => {
  if (typeof value === 'string') return value;
  const { url, baseURL, command } = asObject(value);
  return JSON.stringify(url || baseURL || command ? [url, baseURL, command] : value);
};

const groupOf = ({ path }: Setting): string => path.slice(0, -1).join('.');

/**
 * `after` with its record brought up to date. A setting is on record to
 * everyone whose secret may be in it: whoever wrote one keeps it while any
 * secret from before is still there, under whatever name, and a writer who adds
 * a secret is named beside them. One that never had a secret goes by its
 * address. A setting whose secrets or address were all replaced is the
 * writer's alone. Nobody on record stays nobody. A record already in `after` is
 * ignored, since a request could have sent it.
 */
export const withSuppliers = (before: unknown, after: Config, writer: unknown): Config => {
  const earlier = settingsOf(before).map(read);
  const settings = settingsOf(after).map(read);
  const kept = new Set(settings.map(({ key }) => key));
  const byKey = new Map(earlier.map((one) => [one.key, one]));
  const holding = new Map<string, Set<ReadSetting>>();
  earlier.forEach((one) => one.secrets.forEach((secret) => {
    holding.set(secret, (holding.get(secret) || new Set()).add(one));
  }));
  // One with no secret that is gone under its old name was renamed.
  const moved = new Map(earlier.filter((one) => !kept.has(one.key) && !one.secrets.size)
    .map((one) => [`${groupOf(one)} ${addressOf(one.value)}`, one]));

  /** The earlier settings this one still is, or has a secret from. */
  const cameFrom = (setting: ReadSetting): ReadSetting[] => {
    const same = byKey.get(setting.key);
    if (same && isDeepStrictEqual(same.value, setting.value)) return [same];
    const sources = new Set([...setting.values].flatMap((held) => [...(holding.get(held) || [])]));
    if (sources.size || setting.secrets.size) return [...sources];
    if (same && !same.secrets.size && addressOf(same.value) === addressOf(setting.value)) return [same];
    const renamed = moved.get(`${groupOf(setting)} ${addressOf(setting.value)}`);
    return renamed ? [renamed] : [];
  };

  const known = suppliersOf(before);
  return withRecord(after, settings.flatMap((setting): SuppliedSetting[] => {
    const sources = cameFrom(setting);
    const added = !sources.some((one) => isDeepStrictEqual(one.value, setting.value))
      && [...setting.secrets].some((secret) => !sources.some((one) => one.values.has(secret)));
    const people = new Set(sources.flatMap((one) => known.get(one.key) || []));
    if (!sources.length || added) people.add(String(writer));
    return [...people].map((by) => ({ key: setting.key, by }));
  }));
};

/** `config` with the runtime of `source`, and the record that belongs to it. */
export const withRuntimeOf = (config: Config, source: Config): Config => withRecord({ ...config, runtime: source.runtime }, [
  ...recordOf(config).filter(({ key }) => !key.startsWith('runtime.')),
  ...recordOf(source).filter(({ key }) => key.startsWith('runtime.')),
]);

/**
 * `config` without the settings `isTheirs` picks, asked for each person one is
 * recorded to, or once with nobody. A tool goes whole, also when somebody else
 * has a key in it. `ended` says what kind went. The others stay as they are.
 */
export const withoutSettings = (
  config: unknown, isTheirs: (by: string | undefined) => boolean,
): { config: Config; ended: Array<'webhook' | 'keys'> } => {
  const known = suppliersOf(config);
  const gone = settingsOf(config).filter(({ key }) => (known.get(key) || [undefined]).some((by: string | undefined) => isTheirs(by)));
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
