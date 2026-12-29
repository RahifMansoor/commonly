const { withSuppliers, withRuntimeOf, withoutSettings } = require('../../../services/runtimeSettingSuppliers');

const before = {
  runtime: { runtimeType: 'webhook', webhookUrl: 'https://a.example.com', webhookSecret: 'old' },
  suppliedBy: [{ key: 'runtime.webhookUrl', by: 'ann' }],
};

describe('whose each key in an agent\'s settings is', () => {
  it('names the writer for a new or changed one, and leaves an unchanged one as it was', () => {
    const after = { runtime: { ...before.runtime, skillEnv: { s: { apiKey: 'k' } } }, suppliedBy: [{ key: 'runtime.webhookSecret', by: 'sent' }] };
    expect(withSuppliers(before, after, 'bob').suppliedBy).toEqual([
      { key: 'runtime.webhookUrl', by: 'ann' }, { key: 'runtime.skillEnv.s', by: 'bob' },
    ]);
    expect(withSuppliers(new Map(Object.entries(before)), { runtime: { webhookUrl: 'https://b.example.com' } }, 'bob').suppliedBy)
      .toEqual([{ key: 'runtime.webhookUrl', by: 'bob' }]);
  });

  const HEADERS = { Authorization: 'Bearer ann-key' };
  const http = (extra) => ({ name: 'crm', transport: 'http', url: 'https://crm.example.com/mcp', ...extra });
  const stdio = (command, env) => ({ name: 'crm', transport: 'stdio', command, ...(env ? { env } : {}) });
  it.each([
    ['another field of a tool', http({ headers: HEADERS }), http({ headers: { ...HEADERS, 'X-Team': 'b' } }), 'ann'],
    ['a tool\'s address, its key left in', http({ headers: HEADERS }), http({ url: 'https://two.example.com/mcp', headers: HEADERS }), 'ann'],
    ['a tool\'s key', http({ headers: HEADERS }), http({ headers: { Authorization: 'Bearer bob-key' } }), 'bob'],
    ['the address of a tool with no key', http(), http({ url: 'https://two.example.com/mcp' }), 'bob'],
    ['another field of a tool with no key', http(), http({ transport: 'sse' }), 'ann'],
    ['a tool that had no key, by adding one', http(), http({ headers: HEADERS }), 'bob'],
    ['a plain variable beside the key', stdio(['crm'], { CRM_TOKEN: 'ann-key', REGION: 'a' }), stdio(['crm'], { CRM_TOKEN: 'ann-key', REGION: 'b' }), 'ann'],
    ['the key beside a plain variable', stdio(['crm'], { CRM_TOKEN: 'ann-key', REGION: 'a' }), stdio(['crm'], { CRM_TOKEN: 'bob-key', REGION: 'a' }), 'bob'],
    ['an argument beside the key', stdio(['crm', '--api-key', 'ann-key']), stdio(['crm', '--api-key', 'ann-key', '--fast']), 'ann'],
    ['the key in an argument', stdio(['crm', '--api-key=ann-key', '--fast']), stdio(['crm', '--api-key=bob-key', '--fast']), 'bob'],
    ...[['MAX_TOKENS', '4096'], ['AUTH_MODE', 'token'], ['USE_AUTH', '1'], ['KEY_ROTATION', 'true']].map(([name, value]) => [
      `the key beside an unchanged ${name}`, stdio(['crm'], { API_KEY: 'ann-key', [name]: value }), stdio(['crm'], { API_KEY: 'bob-key', [name]: value }), 'bob',
    ]),
    ['a plain setting beside the key', stdio(['crm'], { API_KEY: 'ann-key', MAX_TOKENS: '4096' }), stdio(['crm'], { API_KEY: 'ann-key', MAX_TOKENS: '8192' }), 'ann'],
    ['the key, its old value left in a plain variable', stdio(['crm'], { API_KEY: 'ann-key', NOTE: 'x' }), stdio(['crm'], { API_KEY: 'bob-key', NOTE: 'was ann-key' }), 'bob'],
    ['an argument beside a header with the key', stdio(['crm', '--header', 'Authorization: Bearer ann-key']), stdio(['crm', '--header', 'Authorization: Bearer ann-key', '--fast']), 'ann'],
    ['the key of a header in an argument', stdio(['crm', '--header=X-Api-Key: ann-key', '--fast']), stdio(['crm', '--header=X-Api-Key: bob-key', '--fast']), 'bob'],
    ['the variable the key is in', stdio(['crm'], { CRM_TOKEN: 'ann-key' }), stdio(['crm'], { CRM_VALUE: 'ann-key' }), 'ann'],
    ['the key, from a header to a variable', http({ headers: HEADERS }), stdio(['crm'], { CRM_TOKEN: 'ann-key' }), 'ann'],
    ['the key beside an unchanged sign-in address', stdio(['crm'], { API_KEY: 'ann-key', AUTH_URL: 'https://id.example.com/a' }), stdio(['crm'], { API_KEY: 'bob-key', AUTH_URL: 'https://id.example.com/a' }), 'bob'],
    ...[['AUTH_DOMAIN', 'acme.auth0.example'], ['AUTH_REGION', 'us-east-1'], ['SESSION_NAME', 'crm-prod-2'], ['AUTHORITY', 'login.acme.example']].map(([name, value]) => [
      `the key beside an unchanged ${name}`, stdio(['crm'], { API_KEY: 'ann-key', [name]: value }), stdio(['crm'], { API_KEY: 'bob-key', [name]: value }), 'bob',
    ]),
    ['the key in an address', http({ url: 'https://crm.example.com/mcp?team=a&api_key=ann-key' }), http({ url: 'https://crm.example.com/mcp?team=b&api_key=ann-key' }), 'ann'],
    ['the key beside a header that names its variable', stdio(['crm', '--header', 'Authorization: Bearer ${API_KEY}'], { API_KEY: 'ann-key' }), // eslint-disable-line no-template-curly-in-string
      stdio(['crm', '--header', 'Authorization: Bearer ${API_KEY}'], { API_KEY: 'bob-key' }), 'bob'], // eslint-disable-line no-template-curly-in-string
  ])('%s changed: it is the writer\'s only when the key or address was replaced', (_, first, then, whose) => {
    const saved = { environment: { mcp: [first] }, suppliedBy: [{ key: 'environment.mcp.crm', by: 'ann' }] };
    expect(withSuppliers(saved, { environment: { mcp: [then] } }, 'bob').suppliedBy).toEqual([{ key: 'environment.mcp.crm', by: whose }]);
  });

  const withKey = stdio(['crm'], { API_KEY: 'ann-key' });
  const plain = stdio(['crm', '--fast']);
  it.each([
    ['a tool with a key is renamed', [withKey], [{ ...withKey, name: 'two' }], ['ann']],
    ['a tool with no key is renamed', [plain], [{ ...plain, name: 'two' }], ['ann']],
    ['a tool is renamed and gets another key', [withKey], [{ ...stdio(['crm'], { API_KEY: 'bob-key' }), name: 'two' }], ['bob']],
    ['a second tool takes the same key', [withKey], [withKey, { ...withKey, name: 'two' }], ['ann', 'ann']],
    ['a second tool runs the same command with no key', [plain], [plain, { ...plain, name: 'two' }], ['ann', 'bob']],
  ])('names whose the key is when %s', (_, first, then, whose) => {
    const saved = { environment: { mcp: first }, suppliedBy: [{ key: 'environment.mcp.crm', by: 'ann' }] };
    expect(withSuppliers(saved, { environment: { mcp: then } }, 'bob').suppliedBy)
      .toEqual(then.map(({ name }, at) => ({ key: `environment.mcp.${name}`, by: whose[at] })));
  });

  const recorded = (mcp, people) => ({
    environment: { mcp }, suppliedBy: people.map((by) => ({ key: 'environment.mcp.crm', by })),
  });
  const peopleOf = (config) => (config.suppliedBy || []).map(({ key, by }) => `${key.split('.').pop()}:${by}`);

  it('names everyone whose key is in a tool, and the tool goes when either of them does', () => {
    const both = stdio(['crm'], { API_KEY: 'ann-key', OTHER_TOKEN: 'bob-key' });
    const saved = withSuppliers(recorded([withKey], ['ann']), { environment: { mcp: [both] } }, 'bob');
    expect(peopleOf(saved)).toEqual(['crm:ann', 'crm:bob']);
    expect(peopleOf(withSuppliers(saved, { environment: { mcp: [{ ...both, args: ['--fast'] }] } }, 'cat'))).toEqual(['crm:ann', 'crm:bob']);
    ['ann', 'bob'].forEach((person) => {
      expect(withoutSettings(saved, (by) => by === person)).toEqual({ config: { environment: { mcp: [] } }, ended: ['keys'] });
    });
    expect(withoutSettings(saved, (by) => !by).ended).toEqual([]);
    expect(peopleOf(withSuppliers(saved, { environment: { mcp: [stdio(['crm'], { API_KEY: 'cat-key' })] } }, 'cat'))).toEqual(['crm:cat']);
  });

  it('names someone who adds a key to a tool nobody is recorded for', () => {
    const both = stdio(['crm'], { API_KEY: 'ann-key', OTHER_TOKEN: 'bob-key' });
    expect(peopleOf(withSuppliers(recorded([withKey], []), { environment: { mcp: [both] } }, 'bob'))).toEqual(['crm:bob']);
  });

  it('leaves a separate tool its own supplier when only a plain value is the same', () => {
    const first = stdio(['crm'], { API_KEY: 'ann-key', AUTH_REGION: 'us-east-1' });
    const second = { ...stdio(['mail'], { API_KEY: 'bob-key', REGION: 'us-east-1' }), name: 'mail' };
    expect(peopleOf(withSuppliers(recorded([first], ['ann']), { environment: { mcp: [first, second] } }, 'bob')))
      .toEqual(['crm:ann', 'mail:bob']);
  });

  it.each([
    ['one long word', 'a'.repeat(100000)],
    ['many pairs before a line break', `${'=a:x'.repeat(25000)}\n`],
    ['many short words', 'a '.repeat(50000)],
  ])('reads %s quickly', (_, text) => {
    const started = Date.now();
    const saved = { runtime: { skillEnv: { s: { note: text } } } };
    withSuppliers(saved, { runtime: { skillEnv: { s: { note: `${text}b` } } } }, 'bob');
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('keeps an edited one with no record that way', () => {
    const saved = { runtime: { authProfiles: { a: { type: 'api_key', provider: 'one', key: 'k-1' } } } };
    const edited = { runtime: { authProfiles: { a: { type: 'api_key', provider: 'two', key: 'k-1' } } } };
    expect(withSuppliers(saved, edited, 'bob')).toEqual(edited);
  });

  it('keeps no record when there is nothing to record', () => {
    expect(withSuppliers(null, { model: 'm', suppliedBy: [{ key: 'x', by: 'sent' }] }, 'bob')).toEqual({ model: 'm' });
    expect(withSuppliers(before, { runtime: { runtimeType: 'webhook' } }, 'bob')).toEqual({ runtime: { runtimeType: 'webhook' } });
  });

  it('carries the record along with a runtime copied from another row', () => {
    const config = { environment: { provider: { id: 'p' } }, suppliedBy: [{ key: 'environment.provider', by: 'cat' }] };
    expect(withRuntimeOf(config, before)).toEqual({
      environment: config.environment,
      runtime: before.runtime,
      suppliedBy: [{ key: 'environment.provider', by: 'cat' }, { key: 'runtime.webhookUrl', by: 'ann' }],
    });
  });

  it('takes out only the ones asked for', () => {
    const config = {
      ...before, environment: { model: 'm', mcp: [{ name: 'one' }, { name: 'two' }] }, suppliedBy: [...before.suppliedBy, { key: 'environment.mcp.two', by: 'ann' }],
    };
    expect(withoutSettings(config, (by) => by === 'ann')).toEqual({
      config: { runtime: { runtimeType: 'webhook', webhookSecret: 'old' }, environment: { model: 'm', mcp: [{ name: 'one' }] } },
      ended: ['webhook', 'keys'],
    });
    expect(withoutSettings(config, (by) => !by).ended).toEqual(['keys']);
    expect(config.runtime.webhookUrl).toBe('https://a.example.com');
  });
});
