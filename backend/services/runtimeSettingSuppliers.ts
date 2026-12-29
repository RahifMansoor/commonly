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

// A number (MAX_TOKENS), a switch (USE_AUTH), a mode word (AUTH_MODE), an address
// (AUTH_URL) or a reference to a variable is no secret, whatever its name says.
const PLAIN_VALUE = /^(?:[\d.,+-]{1,10}|[a-z_]{1,12}|api-key|https?:\/\/[^\s@?]+|\$\{\w+\})?$/i;

interface Held { name: string; held: string }

/**
 * Every value in a setting with the name it goes by: a field, a variable, a
 * header, the flag before an argument, or the `name=value` and `Name: value`
 * inside a text. The word in front of a header's key isn't part of the key.
 */
const valuesIn = (value: unknown, name = ''): Held[] => {
  if (typeof value === 'string') {
    const inside = [
      ...Array.from(value.matchAll(/([^\s=&?]+)=([^\s&]+)/g)),
      ...Array.from(value.matchAll(/(?:^|[\s=])([\w.-]+):\s*(\S.*)$/g)),
    ].map(([, part, held]) => ({ name: part, held }));
    return [{ name, held: value }, ...inside]
      .map((one) => ({ name: one.name, held: one.held.trim().replace(/^(?:bearer|basic|token)\s+/i, '') }));
  }
  if (Array.isArray(value)) {
    // `--api-key`, then the key.
    return value.flatMap((part, at) => valuesIn(part, /^-[^=]+$/.test(String(value[at - 1])) ? String(value[at - 1]) : name));
  }
  return Object.entries(asObject(value)).flatMap(([key, part]) => valuesIn(part, key));
};

/** The ones their own names mark as secret. */
const secretsIn = (value: unknown): string[] => valuesIn(value)
  .filter(({ name, held }) => SECRET_NAME.test(name) && !PLAIN_VALUE.test(held)).map(({ held }) => held);

/** Whether any secret in `before` is a whole value in `after`, under whatever name. */
const holdsSecretOf = (before: unknown, after: unknown): boolean => {
  const now = new Set(valuesIn(after).map(({ held }) => held));
  return secretsIn(before).some((secret) => now.has(secret));
};

const addressIn = (value: unknown): string => {
  const { url, baseURL, command } = asObject(value);
  return JSON.stringify([url, baseURL, command]);
};

/**
 * Whether a saved setting still holds what its first supplier put in: any of
 * the secrets in it, under whatever name, or, when it never had one, its
 * address. Changing another field doesn't make their key the writer's.
 */
const stillTheirs = (before: unknown, after: unknown): boolean => {
  if (isDeepStrictEqual(before, after)) return true;
  if (typeof before === 'string' || typeof after === 'string') return false;
  if (secretsIn(before).length) return holdsSecretOf(before, after);
  if (secretsIn(after).length) return false;
  const address = addressIn(before);
  if (address !== addressIn({})) return address === addressIn(after);
  const env = asObject(asObject(after).env);
  return Object.entries(asObject(asObject(before).env)).some(([name, value]) => value === env[name]);
};

/**
 * `after` with its record brought up to date: a new setting, or one whose
 * secret or address was replaced, is the writer's. Any other keeps whoever
 * `before` named, or nobody, and so does one that was renamed or took over the
 * secret of another. A record already in `after` is ignored, since a
 * request could have sent it.
 */
export const withSuppliers = (before: unknown, after: Config, writer: unknown): Config => {
  const earlier = settingsOf(before);
  const settings = settingsOf(after);
  const kept = new Set(settings.map(({ key }) => key));
  const groupOf = ({ path }: Setting): string => path.slice(0, -1).join('.');
  /** The earlier setting this one still is, or got its secret from. */
  const cameFrom = (setting: Setting): Setting | undefined => (
    earlier.find((one) => one.key === setting.key && stillTheirs(one.value, setting.value))
    || earlier.find((one) => holdsSecretOf(one.value, setting.value))
    || earlier.find((one) => !kept.has(one.key) && groupOf(one) === groupOf(setting) && stillTheirs(one.value, setting.value))
  );
  const known = new Map(recordOf(before).map(({ key, by }) => [key, String(by)]));
  return withRecord(after, settings.flatMap((setting): SuppliedSetting[] => {
    const source = cameFrom(setting);
    const by = source ? known.get(source.key) : String(writer);
    return by ? [{ key: setting.key, by }] : [];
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
