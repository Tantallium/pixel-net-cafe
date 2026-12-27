import { describe, expect, it } from 'vitest';
import { TurnEvents } from '../src/adapters/codex/events.js';
import { codexTokenInfo, geminiModelStats, summarizeUsage, type UsageEvent } from '../src/usage/index.js';

const tokens = (input = 100, cached = 60, output = 12, reasoning = 3) => ({
  input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning,
  total_tokens: input + output,
});
const rollout = (last: unknown, total?: unknown, turn_id?: string): UsageEvent => ({
  type: 'event_msg', payload: { type: 'token_count', turn_id, info: { last_token_usage: last, total_token_usage: total } },
});
const cli = (usage?: unknown, turn_id?: string): UsageEvent => ({
  type: 'status_change', source: 'codex', payload: { runtime: 'turn.completed' },
  rawPayload: { type: 'turn.completed', usage, turn_id },
});
const rateOnly = { type: 'event_msg', payload: { type: 'token_count', info: null, rate_limits: { used_percent: 20 } } };
const unknown = {
  status: 'unknown', requests: null, inputTokens: null, cachedInputTokens: null, uncachedInputTokens: null,
  outputTokens: null, reasoningOutputTokens: null, cacheHitRate: null,
};
const one = {
  status: 'complete', requests: 1, inputTokens: 100, cachedInputTokens: 60, uncachedInputTokens: 40,
  outputTokens: 12, reasoningOutputTokens: 3, cacheHitRate: 0.6,
};

describe('Codex local observations', () => {
  it('ignores rate limits, arbitrary messages and metadata, preserving unknowns', () => {
    expect(summarizeUsage([])).toEqual(unknown);
    expect(summarizeUsage([rateOnly, cli(), { ...cli(tokens()), type: 'model_change' },
      { ...cli(tokens()), type: 'message' }, { type: 'turn.failed' }])).toEqual(unknown);
    expect(codexTokenInfo({ rate_limits: {}, last_token_usage: { input_tokens: '12' } })).toBeNull();
    expect(codexTokenInfo({ last_token_usage: { ...tokens(), other: 100 }, raw: 'unrelated' }))
      .toEqual({ last_token_usage: tokens() });
  });

  it('does not infer request count from a CLI turn or add cached and reasoning twice', () => {
    const event = { id: 'a', ...cli(tokens(), 't') };
    expect(summarizeUsage([event, { ...event, type: 'model_change' }, event, { ...event, id: 'b' }]))
      .toEqual({ ...one, status: 'partial', requests: null });
    expect(summarizeUsage([cli({ ...tokens(), requests: 4 })])).toEqual({ ...one, requests: 4 });
  });

  it('reads the real CLI adapter output without treating a model verification event as another receipt', () => {
    const events: UsageEvent[] = [];
    const turn = new TurnEvents({
      event: (type, payload, rawPayload) => events.push({ type, source: 'codex', payload, rawPayload }),
      verifiedModel: (_model, _effort, rawPayload) => events.push({ type: 'model_change', source: 'codex', rawPayload }),
      externalSession() {}, progress() {},
    });
    const lines = [{ type: 'turn.started' }, { type: 'turn.completed', actual_model: 'fixture', usage: tokens() }];
    turn.write(Buffer.from(lines.map(row => JSON.stringify(row)).join('\n')));
    turn.flushLine();
    expect(turn.completed).toBe(true);
    expect(summarizeUsage(events)).toEqual({ ...one, requests: null, status: 'partial' });
  });

  it('accepts bridge payloads and distinguishes a reported cold cache from an absent cache count', () => {
    const bridge = (turnId: string, usage: unknown) => ({
      type: 'status_change', source: 'codex', payload: { runtime: 'turn.completed', turnId, usage },
    });
    const cold = bridge('a', tokens(203414, 0));
    const warm = bridge('b', tokens(203411, 202432));
    expect(summarizeUsage([cold])).toMatchObject({ requests: null, cacheHitRate: 0, uncachedInputTokens: 203414 });
    expect(summarizeUsage([cold, warm, cold])).toEqual({
      status: 'partial', requests: null, inputTokens: 406825, cachedInputTokens: 202432, uncachedInputTokens: 204393,
      outputTokens: 24, reasoningOutputTokens: 6, cacheHitRate: 202432 / 406825,
    });
    expect(summarizeUsage([bridge('c', { input_tokens: 203414 })])).toMatchObject({
      requests: null, inputTokens: 203414, cachedInputTokens: null, uncachedInputTokens: null, cacheHitRate: null,
    });
  });

  it('replays descending pages, ignoring duplicate snapshots and earlier session totals', () => {
    const first = { ...rollout(tokens(), tokens(5000, 4600, 612, 203), 't'), sequence: 1 };
    const second = { ...rollout(tokens(300, 40), tokens(5300, 4640, 624, 206), 't'), sequence: 2 };
    const page = [{ ...first, sequence: 5 }, { ...rateOnly, sequence: 4 }, { ...second, sequence: 3 }, second, first];
    expect(summarizeUsage(page)).toEqual({
      status: 'complete', requests: 2, inputTokens: 400, cachedInputTokens: 100, uncachedInputTokens: 300,
      outputTokens: 24, reasoningOutputTokens: 6, cacheHitRate: 0.25,
    });
    expect(page[0].sequence).toBe(5);
  });

  it('counts equal requests within one turn when snapshots advance and reconciles the CLI receipt', () => {
    const first = { type: 'status_change', payload: { runtime: 'token_count', info: codexTokenInfo({
      last_token_usage: tokens(), total_token_usage: tokens(),
    }) }, rawPayload: { watchTurnId: 't', watchOrdinal: 1 } };
    const second = rollout(tokens(), tokens(200, 120, 24, 6), 't');
    expect(summarizeUsage([first, second, cli(tokens(200, 120, 24, 6), 't')]))
      .toEqual({ ...one, requests: 2, inputTokens: 200, cachedInputTokens: 120, uncachedInputTokens: 80,
        outputTokens: 24, reasoningOutputTokens: 6 });
    expect(summarizeUsage([first, cli(tokens(200, 120, 24, 6), 't')]))
      .toMatchObject({ status: 'partial', requests: null, inputTokens: 200 });
  });

  it('recognizes one request reported through both CLI and rollout without a turn identifier', () => {
    expect(summarizeUsage([{ type: 'turn.started' }, rollout(tokens(), tokens()), cli(tokens())])).toEqual(one);
    expect(summarizeUsage([rollout(tokens(), tokens()), cli(tokens())])).toEqual(one);
    expect(summarizeUsage([{ type: 'turn.started' }, cli(tokens()), { type: 'turn.started' }, cli(tokens())]))
      .toMatchObject({ status: 'partial', requests: null, inputTokens: 200 });
    expect(summarizeUsage([cli(tokens()), cli(tokens())])).toEqual({ ...one, status: 'partial', requests: null });
    expect(summarizeUsage([{ type: 'turn.started' }, rollout(tokens(), tokens(), 't'), cli(tokens(), 't')])).toEqual(one);
  });

  it('marks unmatched starts partial and does not count zero initialization or ambiguous identical readings', () => {
    const zero = tokens(0, 0, 0, 0);
    const start = { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } };
    const stop = { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't' } };
    const run = [start, rollout(zero, zero), rateOnly, rollout(tokens(), tokens())];
    expect(summarizeUsage(run)).toEqual({ ...one, status: 'partial' });
    expect(summarizeUsage([...run, stop])).toEqual(one);
    expect(summarizeUsage([rollout(zero, zero), rateOnly])).toEqual(unknown);
    expect(summarizeUsage([rollout(tokens()), rollout(tokens())])).toEqual({ ...one, status: 'partial' });
  });

  it('stays exact across a long replay with renewed event IDs, equal-sized requests and rate updates', () => {
    const records: UsageEvent[] = [];
    for (let i = 1; i <= 256; i++) {
      const turn = String(Math.ceil(i / 8));
      const total = tokens(i * 100, i * 60, i * 12, i * 3);
      records.push(rollout(tokens(), total, turn), rateOnly, rollout(tokens(), { total_tokens: total.total_tokens }, turn));
      if (i % 8 === 0) records.push(cli(tokens(800, 480, 96, 24), turn));
    }
    const twice = [...records, ...records].map((event, index) => ({ ...event, id: String(index), sequence: index + 1 }));
    expect(summarizeUsage(twice.reverse())).toEqual({
      status: 'complete', requests: 256, inputTokens: 25600, cachedInputTokens: 15360, uncachedInputTokens: 10240,
      outputTokens: 3072, reasoningOutputTokens: 768, cacheHitRate: 0.6,
    });
  });

  it('keeps duplicate request IDs and snapshots from crossing session or task boundaries', () => {
    const event = { type: 'token_count', request_id: 'r', info: { last_token_usage: tokens() }, taskId: 'a', sessionId: 's' };
    const events = [event, { ...event, id: 'copy' }, { ...event, taskId: 'b' }, { ...event, sessionId: 's2' }];
    expect(summarizeUsage(events)).toMatchObject({ status: 'complete', requests: 3, inputTokens: 300 });
    expect(summarizeUsage([event, { ...event, request_id: 'r2' }]))
      .toMatchObject({ status: 'complete', requests: 2, inputTokens: 200 });
  });

  it('measures only deltas from cumulative-only data, without inventing requests or negative usage', () => {
    const base = rollout(undefined, tokens(200, 120, 24, 6));
    expect(summarizeUsage([base])).toEqual(unknown);
    expect(summarizeUsage([base, base, rollout(undefined, tokens(300, 180, 36, 9))]))
      .toEqual({ ...one, requests: null, status: 'partial' });
    expect(summarizeUsage([base, rollout(undefined, tokens())])).toEqual(unknown);
    expect(summarizeUsage([rollout(tokens(), tokens()), rollout(tokens(), tokens(400, 240, 48, 12))]))
      .toMatchObject({ status: 'partial', requests: 2, inputTokens: 200 });
  });

  it('preserves observed usage on cancellation, errors, missing receipts and truncated pages', () => {
    const sample = rollout(tokens(), tokens(), 't');
    for (const end of [{ type: 'event_msg', payload: { type: 'turn_aborted' } }, { type: 'error' },
      { type: 'status_change', payload: { task: { status: 'cancelled' } } }, cli(undefined, 'other')])
      expect(summarizeUsage([sample, end])).toEqual({ ...one, status: 'partial' });
    expect(summarizeUsage([sample], { incomplete: true })).toEqual({ ...one, status: 'partial' });
    expect(summarizeUsage([sample, rateOnly])).toEqual(one);
  });

  it('never treats unreported or impossible fields as zero, or zero input as a 0% hit rate', () => {
    for (const invalid of [undefined, null, '50', -1, 0.5, 101, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      const missing = { ...tokens(), cached_input_tokens: invalid };
      expect(summarizeUsage([rollout(tokens(), tokens()), rollout(missing, tokens(200, 120, 24, 6))]))
        .toMatchObject({ status: 'partial', cachedInputTokens: null, uncachedInputTokens: null, cacheHitRate: null });
    }
    expect(summarizeUsage([cli(tokens(0, 0, 5, 20))]))
      .toMatchObject({ inputTokens: 0, uncachedInputTokens: 0, cacheHitRate: null, reasoningOutputTokens: null });
    expect(summarizeUsage([cli(tokens(20, 0, 5, 0))])).toMatchObject({ cachedInputTokens: 0, cacheHitRate: 0 });
  });
});

describe('Gemini CLI model counters', () => {
  const model = { api: { totalRequests: 2, totalErrors: 0, totalLatencyMs: 40 },
    tokens: { prompt: 100, cached: 60, candidates: 9, thoughts: 3, total: 112 }, other: 'unrelated' };
  it('allows only numeric counter fields, counts models once and includes thoughts in output', () => {
    const models = geminiModelStats({ a: model, b: model });
    expect(models?.a).toEqual({ api: { totalRequests: 2, totalErrors: 0 },
      tokens: { prompt: 100, cached: 60, candidates: 9, thoughts: 3 } });
    const message = { type: 'message', source: 'gemini', id: 'm', rawPayload: { stats: { models } } };
    expect(summarizeUsage([message, message])).toEqual({ ...one, requests: 4, inputTokens: 200,
      cachedInputTokens: 120, uncachedInputTokens: 80, outputTokens: 24, reasoningOutputTokens: 6 });
    expect(summarizeUsage([{ type: 'status_change', payload: { runtime: 'gemini.completed',
      stats: { models: { a: model } } } }])).toEqual({ ...one, requests: 2 });
  });
  it('leaves unsupported counters unknown, and marks provider errors incomplete', () => {
    expect(geminiModelStats({ previous: { api: { totalLatencyMs: 100 } } })).toBeNull();
    expect(summarizeUsage([{ stats: { models: { a: { tokens: { candidates: 40 } } } } }]))
      .toEqual({ ...unknown, status: 'partial', outputTokens: 40 });
    expect(summarizeUsage([{ stats: { models: { a: { ...model, api: { totalRequests: 2, totalErrors: 1 } } } } }]))
      .toEqual({ ...one, status: 'partial', requests: 2 });
  });
});
