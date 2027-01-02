import { ProviderQuotaSnapshotSchema } from '@pixel-net-cafe/protocol';
import type { AgentProvider, ProviderQuotasState, ProviderQuotaSnapshot } from '@pixel-net-cafe/shared';

export type QuotaReading = Pick<ProviderQuotaSnapshot, 'planLabel' | 'windows' | 'source'>;
export type QuotaProvider = (provider: AgentProvider, signal: AbortSignal) => Promise<QuotaReading>;

const notes = {
  'codex-cli': '无法启动或连接 Codex CLI',
  'codex-auth': 'Codex 未以可查询额度的 ChatGPT 账号登录',
  'codex-query': 'Codex 额度接口查询失败',
  'gemini-login': '未找到 Gemini CLI 的本机 OAuth 登录',
  'gemini-no-login': '未找到 Gemini Code Assist 登录或 Antigravity CLI',
  'gemini-auth': 'Gemini CLI 登录已过期或无权查询额度',
  'gemini-query': 'Gemini Code Assist 额度接口查询失败',
  'antigravity-auth': '反重力登录不可用，已跳过本次额度查询',
  'antigravity-query': '反重力额度查询失败',
  'no-windows': '额度接口未返回可用的额度窗口',
} as const;

export class QuotaReadError extends Error {
  constructor(readonly reason: keyof typeof notes) { super(reason); }
}

const refreshIntervalMs = 5 * 60_000;
const providerTimeoutMs = 15_000;
const readingSchema = ProviderQuotaSnapshotSchema.pick({ planLabel: true, windows: true, source: true });

function emptySnapshot(provider: AgentProvider, enabled: boolean): ProviderQuotaSnapshot {
  return { provider, status: 'unavailable', planLabel: null, primaryRemainingPercent: null,
    windows: [], source: null, fetchedAt: null, note: enabled ? '等待首次额度查询' : '已禁用额度查询' };
}

export class QuotaService {
  readonly listeners = new Set<(state: ProviderQuotasState) => void>();
  private state: ProviderQuotasState;
  private initial?: NodeJS.Immediate;
  private timer?: NodeJS.Timeout;
  private inFlight?: Promise<ProviderQuotasState>;
  private readonly stop = new AbortController();

  constructor(private readonly provider?: QuotaProvider) {
    this.state = { gemini: emptySnapshot('gemini', !!provider), codex: emptySnapshot('codex', !!provider), updatedAt: Date.now() };
  }

  read() { return this.state; }

  start() {
    if (!this.provider) return;
    this.initial = setImmediate(() => { void this.refresh(); }).unref();
    this.timer = setInterval(() => { void this.refresh(); }, refreshIntervalMs).unref();
  }

  close() {
    clearImmediate(this.initial);
    clearInterval(this.timer);
    this.stop.abort();
  }

  refresh(): Promise<ProviderQuotasState> {
    if (!this.provider || this.stop.signal.aborted) return Promise.resolve(this.state);
    clearImmediate(this.initial);
    return this.inFlight ??= Promise.all([this.probe('gemini'), this.probe('codex')]).then(([gemini, codex]) => {
      if (!this.stop.signal.aborted) {
        this.state = { gemini, codex, updatedAt: Date.now() };
        for (const listener of this.listeners) listener(this.state);
      }
      return this.state;
    }).finally(() => { this.inFlight = undefined; });
  }

  private async probe(provider: AgentProvider): Promise<ProviderQuotaSnapshot> {
    const previous = this.state[provider];
    const timeout = AbortSignal.timeout(providerTimeoutMs);
    const signal = AbortSignal.any([timeout, this.stop.signal]);
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }));
    try {
      const result = await Promise.race([Promise.resolve().then(() => this.provider!(provider, signal)), aborted]);
      const reading = readingSchema.parse(result);
      if (reading.windows.length === 0) throw new QuotaReadError('no-windows');
      const remaining = reading.windows.flatMap(window => window.remainingPercent === null ? [] : [window.remainingPercent]);
      return { ...reading, provider, status: 'available', note: null, fetchedAt: Date.now(),
        primaryRemainingPercent: remaining.length ? Math.min(...remaining) : null };
    } catch (error) {
      const reason = timeout.aborted ? '额度查询超时' : error instanceof QuotaReadError
        ? notes[error.reason] : '额度查询失败';
      const stale = previous.status !== 'unavailable';
      return { ...previous, status: stale ? 'stale' : 'unavailable', fetchedAt: stale ? previous.fetchedAt : Date.now(),
        note: stale ? reason + '，显示上次查询结果' : reason };
    }
  }
}
