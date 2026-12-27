/** Local observations only. A partial report covers the records we could verify. */
export interface UsageSummary {
  status: 'unknown' | 'partial' | 'complete';
  requests: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  uncachedInputTokens: number | null;
  outputTokens: number | null;
  reasoningOutputTokens: number | null;
  cacheHitRate: number | null;
}

/** Accept both persisted AgentEvents and offline CLI / rollout records. */
export interface UsageEvent {
  id?: string; sequence?: number; sessionId?: string; taskId?: string | null;
  source?: string; type?: string; payload?: unknown; rawPayload?: unknown;
  turn_id?: string; request_id?: string; usage?: unknown; info?: unknown; stats?: unknown;
}

const fields = ['requests', 'input_tokens', 'cached_input_tokens', 'output_tokens', 'reasoning_output_tokens'] as const;
export type Counts = Partial<Record<typeof fields[number] | 'total_tokens', number>>;
const object = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

function pick<K extends string>(data: unknown, keys: readonly K[]) {
  const source = object(data), result: Partial<Record<K, number>> = {};
  for (const key of keys) {
    const n = source[key];
    if (valid(n)) result[key] = n;
  }
  return result;
}

export function counts(data: unknown): Counts {
  const row = pick(data, [...fields, 'total_tokens'] as const);
  if (valid(row.input_tokens) && valid(row.cached_input_tokens) && row.cached_input_tokens > row.input_tokens)
    delete row.cached_input_tokens;
  if (valid(row.output_tokens) && valid(row.reasoning_output_tokens) && row.reasoning_output_tokens > row.output_tokens)
    delete row.reasoning_output_tokens;
  return row;
}

/** Store just the numeric counters. Rate-limit refreshes alone are not requests. */
export function codexTokenInfo(info: unknown) {
  const result: { last_token_usage?: Counts; total_token_usage?: Counts } = {};
  for (const key of ['last_token_usage', 'total_token_usage'] as const) {
    const row = counts(object(info)[key]);
    if (Object.keys(row).length) result[key] = row;
  }
  return result.last_token_usage || result.total_token_usage ? result : null;
}

export function geminiModelStats(models: unknown) {
  const entries = Object.entries(object(models)).map(([name, value]) => {
    const api = pick(object(value).api, ['totalRequests', 'totalErrors'] as const);
    const tokens = pick(object(value).tokens, ['prompt', 'cached', 'candidates', 'thoughts'] as const);
    return [name, { api, tokens }] as const;
  });
  return entries.some(([, stats]) => stats.api.totalRequests !== undefined || Object.keys(stats.tokens).length)
    ? Object.fromEntries(entries) : null;
}

// A missing cache count in even one measured request invalidates the combined
// hit rate. Never substitute a zero or average per-request percentages.
function sum(rows: Counts[]): Counts {
  const result: Counts = {};
  if (rows.length) for (const key of fields) {
    let n: number | undefined = 0;
    for (const row of rows) {
      if (row[key] === undefined) { n = undefined; break; }
      n += row[key];
    }
    if (valid(n)) result[key] = n;
  }
  return result;
}

type Stream = { current?: string; previous?: Counts; lastOnly?: string; lastReceipt?: string; snapshots: Set<string> };
type Turn = { samples: Counts[]; receipt?: Counts; anonymous: boolean; open?: boolean };

function sample(stream: Stream, key: string, request: unknown, info: unknown) {
  const snapshot = codexTokenInfo(info);
  if (!snapshot) return;
  const { last_token_usage: last, total_token_usage: total } = snapshot;
  const requestKey = typeof request === 'string' && request ? 'request:' + request : undefined;
  const fingerprint = total && JSON.stringify(total.total_tokens ?? total);
  if ((requestKey && stream.snapshots.has(requestKey)) || (fingerprint && stream.snapshots.has(fingerprint))) return;
  if (requestKey) stream.snapshots.add(requestKey);
  if (fingerprint) stream.snapshots.add(fingerprint);
  const lastOnly = last && !total && !requestKey ? JSON.stringify([key, last]) : undefined;
  // Identical last-only readings with no stable request ID are ambiguous.
  if (lastOnly && stream.lastOnly === lastOnly) return { partial: true };
  stream.lastOnly = lastOnly;
  const previous = stream.previous;
  stream.previous = total;
  // An initialization snapshot with all-zero counters is not evidence of a call.
  if (!requestKey && last && !Object.values(last).some(n => n > 0)) return;
  const delta: Counts = {};
  let inconsistent = false;
  if (total && previous) for (const field of fields) {
    const before = previous[field], after = total[field];
    if (before === undefined || after === undefined) continue;
    const n = after - before;
    if (n < 0 || (last?.[field] !== undefined && last[field] !== n)) inconsistent = true;
    delta[field] = n;
  }
  if (last) return { row: { requests: 1, ...last }, partial: inconsistent };
  // The first cumulative reading can include earlier tasks. Only subsequent
  // deltas are attributable, and they may span several requests.
  return { row: !inconsistent && Object.keys(delta).length ? counts(delta) : undefined, partial: true };
}

/** Pass one task or session. Mark a truncated page, interrupted or open run incomplete. */
export function summarizeUsage(events: Iterable<UsageEvent>, options: { incomplete?: boolean } = {}): UsageSummary {
  const ordered = Array.from(events);
  if (ordered.every(e => valid(e.sequence))) ordered.sort((a, b) => a.sequence! - b.sequence!);
  const seen = new Set<string>(), streams = new Map<string, Stream>(), turns = new Map<string, Turn>();
  let partial = !!options.incomplete;
  for (const [index, event] of ordered.entries()) {
    if (event.type === 'model_change' || (event.type === 'message' && event.source !== 'gemini')) continue;
    const payload = object(event.payload), raw = object(event.rawPayload ?? event);
    const record = raw.type === 'event_msg' ? object(raw.payload) : raw;
    const kind = payload.runtime ?? record.runtime ?? record.type ?? event.type;
    const status = object(payload.task).status ?? payload.status;
    const scope = JSON.stringify([event.sessionId, event.taskId]);
    // Native CLI and bridge startup diagnostics stay in the timeline. They don't
    // imply a metering gap. Only recognize known messages outside an active turn.
    const item = object(record.item);
    const diagnostic = record.type === 'item.completed' && item.type === 'error' ? item.message :
      record.type === undefined ? payload.message : undefined;
    const notice = event.type === 'error' && event.source === 'codex' && !streams.get(scope)?.current &&
      typeof diagnostic === 'string' && (
        diagnostic.startsWith('Under-development features enabled: prefer_mxc. Under-development features are incomplete and may behave unpredictably.') ||
        /^Codex is ignoring \d+ unrecognized configuration settings?\. Check for typos or deprecated settings\.(?:\r?\n|$)/.test(diagnostic));
    if ((event.type === 'error' && !notice) || (typeof kind === 'string' && ['turn.failed', 'turn_failed', 'task_failed', 'turn_aborted'].includes(kind))
      || status === 'failed' || status === 'cancelled') partial = true;
    const gemini = kind === 'gemini.completed' || (event.source === 'gemini' && event.type === 'message')
      || (event.type === undefined && record.stats !== undefined);
    const start = kind === 'turn.started' || kind === 'task_started';
    if (!gemini && !start && kind !== 'turn.completed' && kind !== 'task_complete' && kind !== 'token_count') continue;
    const identity = event.id ?? event.sequence;
    if (identity !== undefined) {
      const key = JSON.stringify([scope, identity]);
      if (seen.has(key)) continue;
      seen.add(key);
    }
    let stream = streams.get(scope);
    if (!stream) streams.set(scope, stream = { snapshots: new Set() });
    const id = payload.turnId ?? record.turn_id ?? record.turnId ?? object(record.turn).id
      ?? record.watchTurnId ?? record.watchOrdinal ?? payload.commandId;
    const label = id === undefined ? undefined : JSON.stringify([scope, id]);
    const fresh = JSON.stringify([scope, 'event', index]);
    if (start) stream.current = label ?? fresh;
    const key = label ?? (gemini ? fresh : stream.current) ?? fresh;
    let row: Counts | undefined;
    if (kind === 'token_count') {
      const observation = sample(stream, key, record.request_id ?? payload.requestId, record.info ?? payload.info);
      if (observation?.partial) partial = true;
      if (!observation?.row) continue;
      row = observation.row;
    }
    // A turn can start before the CLI discloses its ID. Bind its earlier samples once.
    const active = stream.current;
    const pending = active && turns.get(active);
    if (!start && label && active && pending && pending.anonymous && !turns.has(label)) {
      turns.delete(active);
      turns.set(label, pending);
      pending.anonymous = false;
    }
    let turn = turns.get(key);
    if (!turn) turns.set(key, turn = { samples: [], anonymous: !label });
    if (start) { turn.open = true; continue; }

    if (gemini) {
      const models = geminiModelStats(object(record.stats ?? payload.stats).models);
      if (!models) { partial = true; continue; }
      const rows = Object.values(models).map(({ api, tokens }) => {
        if (api.totalErrors) partial = true;
        // Gemini separates candidate and thought tokens. Codex includes reasoning in output.
        const output = valid(tokens.candidates) && valid(tokens.thoughts) ? tokens.candidates + tokens.thoughts : tokens.candidates;
        return counts({ requests: api.totalRequests, input_tokens: tokens.prompt, cached_input_tokens: tokens.cached,
          output_tokens: output, reasoning_output_tokens: tokens.thoughts });
      });
      turn.receipt = sum(rows);
    } else if (kind === 'turn.completed' || kind === 'task_complete') {
      turn.open = false;
      stream.current = undefined;
      // A CLI turn may contain several requests. Its aggregate cannot supply a request count.
      const receipt = counts(payload.usageScope === 'turn' ? payload.usage : record.usage ?? payload.usage);
      if (fields.some(k => receipt[k] !== undefined)) {
        const signature = JSON.stringify(receipt);
        if (!label && !active && stream.lastReceipt === signature) {
          partial = true;
          turns.delete(key);
          continue;
        }
        if (turn.receipt && JSON.stringify(turn.receipt) !== signature) partial = true;
        turn.receipt = receipt;
        stream.lastReceipt = signature;
      }
    } else if (row) {
      stream.current = key;
      turn.samples.push(row);
    }
  }

  const rows: Counts[] = [];
  for (const { samples, receipt, open } of turns.values()) {
    if (open) partial = true;
    if (!samples.length && !receipt) { partial = true; continue; }
    const measured = sum(samples);
    if (receipt && samples.length && fields.some(k => valid(receipt[k]) && valid(measured[k]) && receipt[k] !== measured[k])) {
      partial = true;
      rows.push(receipt);
    } else rows.push(counts({ ...measured, ...receipt }));
  }
  const totals = sum(rows);
  const { requests, input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: reasoning } = totals;
  return {
    status: !Object.keys(totals).length ? 'unknown' : partial || fields.some(k => totals[k] === undefined) ? 'partial' : 'complete',
    requests: requests ?? null, inputTokens: input ?? null, cachedInputTokens: cached ?? null,
    uncachedInputTokens: valid(input) && valid(cached) ? input - cached : null,
    outputTokens: output ?? null, reasoningOutputTokens: reasoning ?? null,
    cacheHitRate: input && valid(cached) ? cached / input : null,
  };
}
