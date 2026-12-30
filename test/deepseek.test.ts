import { describe, expect, it, vi } from 'vitest';
import { busy, patiently } from '../src/llm/deepseek.js';

const status = (code: number) => Object.assign(new Error(`${code}`), { status: code });

describe('waiting out a busy DeepSeek', () => {
  it('asks again while DeepSeek is too busy, then answers', async () => {
    const request = vi.fn().mockRejectedValueOnce(status(503)).mockRejectedValueOnce(status(429)).mockResolvedValue('ok');
    await expect(patiently(request, [0, 0])).resolves.toBe('ok');
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('gives up after its waits, with the busy error', async () => {
    const request = vi.fn().mockRejectedValue(status(503));
    await expect(patiently(request, [0, 0])).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("doesn't retry a request that is simply wrong", async () => {
    const request = vi.fn().mockRejectedValue(status(400));
    await expect(patiently(request, [0, 0])).rejects.toMatchObject({ status: 400 });
    expect(request).toHaveBeenCalledTimes(1);
    expect(busy(status(400))).toBe(false);
    expect(busy(new Error('network'))).toBe(false);
  });
});

describe('a backup DeepSeek key', () => {
  const reply = { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
  const client = (behaviour: () => unknown) => {
    const create = vi.fn(async () => behaviour());
    return { create, client: { chat: { completions: { create } } } as never };
  };
  const opts = { apiKey: 'main', baseUrl: 'x', model: 'm', prices: { inputHit: 0, inputMiss: 0, output: 0 }, busyWaitsMs: [] };

  it('takes over when the main key is out of credit, and the main key gets tried again after half an hour', async () => {
    const { DeepSeek } = await import('../src/llm/deepseek.js');
    let mainBroke = true;
    const main = client(() => {
      if (mainBroke) throw status(402);
      return reply;
    });
    const backup = client(() => reply);
    let clock = 0;
    const llm = new DeepSeek(opts, () => clock, { main: main.client, backup: backup.client });
    await expect(llm.complete([{ role: 'user', content: 'hi' }], { maxTokens: 5 })).resolves.toMatchObject({ text: 'ok' });
    expect([main.create.mock.calls.length, backup.create.mock.calls.length]).toEqual([1, 1]);
    // Within the half hour: straight to the backup, no wasted call on the empty key.
    clock = 10 * 60_000;
    await llm.complete([{ role: 'user', content: 'hi' }], { maxTokens: 5 });
    expect([main.create.mock.calls.length, backup.create.mock.calls.length]).toEqual([1, 2]);
    // Topped up: after the half hour it tries the main key again and stays there.
    mainBroke = false;
    clock = 31 * 60_000;
    await llm.complete([{ role: 'user', content: 'hi' }], { maxTokens: 5 });
    await llm.complete([{ role: 'user', content: 'hi' }], { maxTokens: 5 });
    expect([main.create.mock.calls.length, backup.create.mock.calls.length]).toEqual([3, 2]);
  });

  it("doesn't switch for other errors, or without a backup", async () => {
    const { DeepSeek } = await import('../src/llm/deepseek.js');
    const backup = client(() => reply);
    const bad = new DeepSeek(opts, Date.now, { main: client(() => { throw status(400); }).client, backup: backup.client });
    await expect(bad.complete([{ role: 'user', content: 'hi' }], { maxTokens: 5 })).rejects.toMatchObject({ status: 400 });
    expect(backup.create).not.toHaveBeenCalled();
    const alone = new DeepSeek(opts, Date.now, { main: client(() => { throw status(402); }).client });
    await expect(alone.complete([{ role: 'user', content: 'hi' }], { maxTokens: 5 })).rejects.toMatchObject({ status: 402 });
  });
});
