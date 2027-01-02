import { opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { openRollout, sessionPath } from '../watchers/source.js';
import { counts, type Counts } from './index.js';

export type Boundary = { path: string; offset: number; fileKey?: string };
export type MeterSource = { home: string; boundary(thread: string): Boundary | undefined };
const keys = ['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens'] as const;
type Meter = {
  id: string; firstAt: number; at: number; turn: Counts; thread: Counts; requests: Map<string, Counts>; invalid?: boolean;
};
const same = (a: Counts, b: Counts) => keys.every(key => a[key] === b[key]);

// A fast CLI may exit before the watcher sees a new thread. Probe only the
// standard directories, then verify containment and the session header as usual.
async function recentRollout(home: string, thread: string) {
  const root = join(home,'sessions');
  const days = [Date.now(), Date.now()-86400000].map(ms => {
    const d = new Date(ms);
    return join(root, String(d.getFullYear()), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0'));
  });
  let candidate: string | undefined;
  for (const dir of [...days, root]) {
    try {
      let scanned = 0;
      for await (const entry of await opendir(sessionPath(home,dir))) {
        if (++scanned > 4096) return;
        if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('-'+thread+'.jsonl')) continue;
        if (candidate) return;
        candidate = join(dir,entry.name);
      }
    } catch { /* Missing day or inaccessible directory. */ }
  }
  return candidate;
}

// A native exec resume receipt can be a thread snapshot. Read only a bounded tail
// of the watcher's verified file, and retain no prompt, reply or request ID in events.
export async function cliMeters(source: MeterSource, thread: string, saved?: Boundary,
  budget = {remaining: 2 * 1024 * 1024}): Promise<Meter[]> {
  try {
    const boundary = saved ?? source.boundary(thread);
    if (budget.remaining <= 0) return [];
    const path = boundary?.path ?? await recentRollout(source.home,thread);
    if (!path) return [];
    const { file } = await openRollout(source.home,path,thread);
    try {
      const st = await file.stat({bigint:true});
      // Saved task boundaries are strict. Live reads can advance past a lagging cursor.
      const offset = saved ? saved.offset : Number(st.size);
      if (!Number.isSafeInteger(offset) || offset <= 0 || st.size < offset ||
        (boundary?.fileKey && boundary.fileKey !== [st.dev,st.ino,st.birthtimeNs].join('/'))) return [];
      const bytes = Buffer.alloc(Math.min(offset,budget.remaining));
      budget.remaining -= bytes.length;
      const from = offset - bytes.length;
      if ((await file.read(bytes,0,bytes.length,from)).bytesRead !== bytes.length) return [];
      const turns = new Map<string,Meter>();
      const marker = Buffer.from('"token_usage_record"');
      let start = from ? bytes.indexOf(10) + 1 : 0;
      if (from && !start) return [];
      for (let end; (end = bytes.indexOf(10,start)) >= 0; start = end + 1) {
        if (end - start > 16384 || !bytes.subarray(start,end).includes(marker)) continue;
        let line;
        try { line = JSON.parse(bytes.toString('utf8',start,end)); } catch { continue; }
        const p = line?.payload, at = Date.parse(line?.timestamp);
        if (line?.type !== 'token_usage_record' || p?.thread_id !== thread || !Number.isFinite(at)
          || typeof p.turn_id !== 'string' || !p.turn_id || p.turn_id.length > 200) continue;
        const row: Meter = turns.get(p.turn_id) ?? {id:p.turn_id,firstAt:at,at,turn:{},thread:{},requests:new Map()};
        turns.set(row.id,row);
        const usage = counts(p.usage);
        if (typeof p.response_id !== 'string' || !p.response_id) row.invalid = true;
        else {
          const prior = row.requests.get(p.response_id);
          if (prior) {
            if (!same(prior,usage)) row.invalid = true;
            continue;
          }
          row.requests.set(p.response_id,usage);
        }
        row.at = at;
        row.turn = counts(p.turn_token_usage);
        row.thread = counts(p.thread_token_usage);
      }
      return [...turns.values()];
    } finally { await file.close(); }
  } catch { return []; } // The watcher may be behind, or the log moved or was rotated.
}

// Reconcile the receipt against both possible scopes. Time alone never identifies a turn.
// Count unique responses only when their sums prove we have the entire turn.
export function matchMeter(meters: Meter[], raw: unknown, start: number, end: number, id?: string,
  external?: { after: number }) {
  const receipt = counts(raw);
  if (receipt.input_tokens === undefined || receipt.output_tokens === undefined) return;
  const matches = (total: Counts) => keys.every(k => receipt[k] === undefined || total[k] === receipt[k]);
  const skew = 2000;
  // A delayed bridge start can follow the first response. Never reach back
  // across a prior task, and never choose between identical candidate totals.
  const candidates = meters.filter(m => m.at <= end + skew && (!id || m.id === id)
    && (external ? m.firstAt > external.after : m.firstAt >= start - skew)
    && (matches(m.thread) || matches(m.turn)));
  if (candidates.length !== 1) return;
  const row = candidates[0];
  if (row.turn.input_tokens === undefined || row.turn.output_tokens === undefined) return;
  const usage = { ...row.turn };
  delete usage.requests;
  const requests = [...row.requests.values()];
  if (!row.invalid && requests.length && keys.every(key => row.turn[key] === undefined ||
    requests.reduce((sum,r) => sum + (r[key] ?? NaN),0) === row.turn[key])) usage.requests = requests.length;
  if (external && !id && row.firstAt < start - skew) {
    // Without a turn ID a wholly offline run must still have recent evidence.
    if (!usage.requests || row.at < start - 300_000 ||
      meters.some(m => m.id !== row.id && m.at >= row.at && m.at <= end + skew)) return;
  }
  return { turnId:row.id, usage, usageScope:'turn' as const };
}

// For managed Codex exec snapshots without request evidence, only differences
// within the same task and thread are attributable. Exclude earlier task history.
export function threadDelta(raw: unknown, prior: Counts | undefined): Counts {
  if (!prior) return {};
  const current = counts(raw), delta: Counts = {};
  for (const key of keys) {
    if (current[key] === undefined || prior[key] === undefined) continue;
    const n = current[key] - prior[key];
    if (n < 0) return {};
    delta[key] = n;
  }
  if (!delta.input_tokens && !delta.output_tokens) return {};
  return counts(delta);
}
