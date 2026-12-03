/**
 * Provider fallback: when the default provider is overloaded, another configured provider
 * answers and the result says so. No network: the OpenAI client is mocked.
 */
const calls: string[] = [];
let geminiStatus = 503;

jest.mock('openai', () => {
  return jest.fn().mockImplementation((opts: { baseURL: string }) => ({
    chat: {
      completions: {
        create: jest.fn(async () => {
          const isGemini = opts.baseURL.includes('generativelanguage');
          calls.push(isGemini ? 'gemini' : 'nvidia');
          if (isGemini && geminiStatus === 504) throw Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' });
          if (isGemini && geminiStatus !== 200) throw Object.assign(new Error('overloaded'), { status: geminiStatus });
          return { choices: [{ message: { content: isGemini ? 'from gemini' : 'from nvidia' } }] };
        }),
      },
    },
  }));
});
jest.mock('../../services/appSettings', () => ({ getSetting: () => null }));

describe('AI provider fallback', () => {
  const saved = { ...process.env };
  let chat: typeof import('./providers').chat;

  beforeAll(() => {
    Object.assign(process.env, {
      LLM_API_KEY: 'test-gemini-key',
      LLM_BASE_URL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      LLM_MODEL: 'gemini-test',
      LLM_API_KEY2: 'test-nvidia-key',
      LLM_BASE_URL2: 'https://integrate.api.nvidia.com/v1',
      LLM_MODEL2: 'nvidia-test',
      LLM_DEFAULT_PROVIDER: 'gemini',
    });
    jest.isolateModules(() => {
      chat = (jest.requireActual('./providers') as typeof import('./providers')).chat;
    });
  });
  afterAll(() => {
    process.env = saved;
  });
  beforeEach(() => {
    calls.length = 0;
    geminiStatus = 503;
  });

  it('falls back to NVIDIA after Gemini keeps returning 503, and reports it', async () => {
    const r = await chat([{ role: 'user', content: 'hi' }], { retries: 0 });
    expect(r.text).toBe('from nvidia');
    expect(r.provider).toBe('nvidia');
    expect(r.fallbackFrom).toMatchObject({ provider: 'gemini', code: 'AI_PROVIDER_UNAVAILABLE' });
    expect(calls).toEqual(['gemini', 'nvidia']);
  });

  it('uses the default provider without fallback when it answers', async () => {
    geminiStatus = 200;
    const r = await chat([{ role: 'user', content: 'hi' }], { retries: 0 });
    expect(r).toMatchObject({ provider: 'gemini', text: 'from gemini' });
    expect(r.fallbackFrom).toBeUndefined();
  });

  it('never falls back for an explicitly chosen provider (provider tests stay honest)', async () => {
    await expect(chat([{ role: 'user', content: 'hi' }], { providerId: 'gemini', retries: 0 })).rejects.toMatchObject({
      code: 'AI_PROVIDER_UNAVAILABLE',
    });
    expect(calls).toEqual(['gemini']);
  });

  it('hands a hung (timed-out) request to the other provider instead of retrying the same one', async () => {
    geminiStatus = 504;
    const r = await chat([{ role: 'user', content: 'hi' }], { retries: 2 });
    expect(r.provider).toBe('nvidia');
    expect(r.fallbackFrom).toMatchObject({ provider: 'gemini', code: 'AI_TIMEOUT' });
    // one Gemini attempt only (not 3 x the timeout), then NVIDIA
    expect(calls).toEqual(['gemini', 'nvidia']);
  });

  it('does not fall back on a non-outage error such as a rejected key', async () => {
    geminiStatus = 401;
    await expect(chat([{ role: 'user', content: 'hi' }], { retries: 0 })).rejects.toMatchObject({ code: 'AI_AUTH_FAILED' });
    expect(calls).toEqual(['gemini']);
  });
});
