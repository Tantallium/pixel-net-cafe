import { createHash, randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const noop = { async start() {}, onLine() {}, async finish() {} };
const fileName = value => typeof value === 'string' ? basename(value.replaceAll('\\', '/')) : '';
const containers = new Set(['requests', 'request', 'prompts', 'prompt', 'tasks', 'task', 'codex-tasks']);
function directoryGoal(directory) {
  return typeof directory === 'string' && directory.split(/[\\/]+/).reverse()
    .find(part => part && !/^(?:[a-z]:|\.{1,2})$/i.test(part) && !containers.has(part.toLowerCase()));
}
const toolTypes = new Set(['command_execution', 'mcp_tool_call', 'web_search', 'collab_tool_call',
  'collab_agent_tool_call', 'image_view', 'dynamic_tool_call']);
const batchMs = 250;
const requestMs = 2500;
const drainMs = 3000;
const startOptionalFields = ['runKey', 'logicalTaskId', 'requestKey', 'commanderModel', 'commanderReasoningEffort'];
const usageKeys = ['input_tokens','cached_input_tokens','output_tokens','reasoning_output_tokens','total_tokens','requests'];

function reportedUsage(data) {
  const pairs = usageKeys.filter(key => Number.isSafeInteger(data?.[key]) && data[key] >= 0).map(key => [key,data[key]]);
  return pairs.length ? Object.fromEntries(pairs) : undefined;
}

function warnFailure(stage, error) {
  const reason = error.status ? 'HTTP ' + error.status
    : error.name === 'TimeoutError' ? '请求超时'
    : error.cause?.code === 'ECONNREFUSED' ? '连接被拒绝' : '请求或响应异常';
  console.warn(`[Net Cafe] ${stage} 上报失败（${reason}）`);
}

export function launcherPort() {
  const dir = resolve(fileURLToPath(new URL('../', import.meta.url)), process.env.PIXEL_NET_CAFE_DATA_DIR || 'data');
  try {
    const pid = readFileSync(resolve(dir, 'server.pid'), 'ascii').trim();
    if (!/^[1-9]\d*$/.test(pid) || Number(pid) > 0x7fffffff) return 4320;
    process.kill(Number(pid), 0); // Check liveness without sending a signal.
    for (const name of ['server-port.pid', 'web-backend-port.pid']) {
      try {
        const port = readFileSync(resolve(dir, name), 'ascii').trim();
        if (/^\d{1,5}$/.test(port) && +port >= 1 && +port <= 65535) return +port;
      } catch { /* Older launchers wrote only the proxy port. */ }
    }
  } catch { /* No live launcher instance. */ }
  return 4320;
}

export function createNetCafeBridge({
  request, requestPath, config, prompt, promptFile, workspace, taskDirectory, sessionId, dryRun, replayKey,
} = {}) {
  if (dryRun || process.env.PIXEL_NET_CAFE_BRIDGE === '0') return noop;
  const portText = process.env.PIXEL_NET_CAFE_PORT ?? '';
  const auto = !request?.netCafeUrl && !config?.netCafeUrl && !process.env.PIXEL_NET_CAFE_URL && !portText;
  const port = /^\d+$/.test(portText) && +portText > 0 && +portText <= 65535 ? +portText : undefined;
  const installedUrl = config?.netCafeUrl ?? ((!port && process.env.PIXEL_NET_CAFE_URL) || 'http://127.0.0.1:' + (port ?? launcherPort()));
  let base;
  try { base = new URL(request?.netCafeUrl ?? installedUrl); } catch { /* Report invalid addresses below. */ }
  if (!base || !['http:', 'https:'].includes(base.protocol) || base.username || base.password) {
    console.warn('[Net Cafe] 上报地址无效');
    return noop;
  }
  const token = process.env.PIXEL_NET_CAFE_TOKEN || config?.netCafeToken;
  const allowed = Array.isArray(config?.trustedNetCafeOrigins) ? config.trustedNetCafeOrigins : [];
  const trusted = [installedUrl, ...allowed].some(value => {
    try { return new URL(value).origin === base.origin; } catch { return false; }
  });
  const headers = { 'Content-Type': 'application/json', ...(trusted && token ? { Authorization: 'Bearer ' + token } : {}) };
  const roomId = request?.roomId ?? config?.roomId ?? process.env.PIXEL_NET_CAFE_ROOM_ID;
  const text = (value, limit) => {
    if (typeof value !== 'string') return undefined;
    const excerpt = value.slice(0, limit + 512)
      .replace(/\bBearer\s+[^\s"',;]+/gi, '[已隐藏]')
      .replace(/\b(?:set-cookie|cookie)\s*:\s*[^\r\n]+/gi, '[已隐藏]')
      .replace(/((?:[\w-]*(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|cookie)[\w-]*)["']?\s*[:=]\s*)(?:"[^"]*"?|'[^']*'?|[^\s,;}]+)/gi, '$1[已隐藏]')
      .replace(/\b(?:sk-[\w-]{12,}|ya29\.[\w.-]+|AIza[\w-]{25,})\b/g, '[已隐藏]');
    return (token ? excerpt.replaceAll(token, '[已隐藏]') : excerpt).trim().slice(0, limit) || undefined;
  };
  const externalId = value => {
    const id = text(value, 200);
    return id && !id.startsWith('-') ? id : undefined;
  };
  const eventStream = new AbortController();
  let taskId, starting, sending, ending, timer;
  let metadata = {};
  const queue = [];
  const runKey = replayKey ?? randomUUID();
  let reconnect;
  let dropped = 0;
  const requestKey = requestPath && promptFile && prompt && !request?.logicalTaskId
    ? createHash('sha256').update(JSON.stringify([requestPath, promptFile, prompt, workspace, request?.mode,
      request?.title, request?.goal, sessionId ?? request?.sessionId])).digest('hex')
    : undefined;
  let batchSeq = 0;
  let supportsBatchSeq = true;
  let unconfirmedBatches = 0;

  function stopEvents() {
    eventStream.abort();
    clearTimeout(timer);
    queue.length = 0;
    metadata = {};
  }

  async function post(route, body, readResponse = false, signal) {
    const url = new URL('/api/external-runs/' + route, base);
    if (roomId != null) url.searchParams.set('roomId', roomId);
    const response = await fetch(url, {
      method: 'POST', headers, body: JSON.stringify(body), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(requestMs)]) : AbortSignal.timeout(requestMs),
    });
    if (response.ok && readResponse) return response.json();
    if (response.status === 400) {
      const body = await response.json().catch(() => null);
      const issues = body?.details;
      const issue = Array.isArray(issues) && issues.length === 1 ? issues[0] : undefined;
      const unknownKeys = body?.code === 'VALIDATION_ERROR' && issue?.code === 'unrecognized_keys' &&
        Array.isArray(issue.path) && issue.path.length === 0 && Array.isArray(issue.keys) ? issue.keys : undefined;
      throw Object.assign(new Error('Net Cafe validation failed'), { status: 400, unknownKeys });
    }
    await response.body?.cancel();
    if (!response.ok) throw Object.assign(new Error('Net Cafe HTTP request failed'), { status: response.status });
  }

  async function postWithRetry(route, body, readResponse = false, signal) {
    try { return await post(route, body, readResponse, signal); }
    catch (err) {
      const idempotent = body.runKey !== undefined || body.batchSeq !== undefined || route.endsWith('/finish');
      if (!idempotent || signal?.aborted || (err.status && err.status < 500)) throw err;
      return post(route, body, readResponse, signal);
    }
  }

  async function postCompatible(route, body, optionalFields, readResponse = false, signal) {
    try { return await postWithRetry(route, body, readResponse, signal); }
    catch (err) {
      const keys = err.unknownKeys;
      if (!keys?.length || !keys.every(key => optionalFields.includes(key) && body[key] !== undefined)) throw err;
      // A strict older server rejected the request before writing anything.
      for (const key of keys) delete body[key];
      if (keys.includes('batchSeq')) supportsBatchSeq = false;
      return postWithRetry(route, body, readResponse, signal);
    }
  }

  function start() {
    return starting ??= (async () => {
      if (auto) base.port = String(launcherPort());
      const heading = typeof prompt === 'string' ? /^ {0,3}#{1,6}[ \t]+(.+)$/m.exec(prompt)?.[1] : undefined;
      const started = await postCompatible('start', {
        runKey, ...(requestKey ? { requestKey } : { logicalTaskId: request?.logicalTaskId ?? runKey }),
        title: text(request?.title, 200) ?? text(heading, 200) ?? text(fileName(promptFile), 200) ?? 'Codex 委派',
        commanderGoal: text(request?.goal, 500) ?? text(directoryGoal(taskDirectory), 500),
        commanderModel: text(request?.commanderModel ?? config?.commanderModel ?? process.env.PIXEL_NET_CAFE_COMMANDER_MODEL, 200),
        commanderReasoningEffort: text(request?.commanderReasoningEffort ?? config?.commanderReasoningEffort ??
          process.env.PIXEL_NET_CAFE_COMMANDER_REASONING_EFFORT, 64),
        workspacePath: text(workspace, 2000),
        mode: request?.mode === 'review' ? 'review' : 'change',
        requestedModel: text(config?.model, 200),
        requestedReasoningEffort: text(config?.reasoningEffort, 64),
        externalSessionId: externalId(sessionId ?? request?.sessionId),
        pid: process.pid,
        source: 'run-codex',
      }, startOptionalFields, true);
      if (typeof started?.taskId !== 'string' || !started.taskId) throw new Error('Net Cafe did not return a task ID');
      taskId = encodeURIComponent(started.taskId);
    })().catch(error => {
      if (replayKey) throw error;
      if (auto && !ending && (!error.status || error.status >= 500)) {
        reconnect = setTimeout(() => {
          reconnect = undefined;
          starting = undefined;
          void flush();
        }, 10000).unref();
        return;
      }
      warnFailure('start', error);
      stopEvents();
    });
  }

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    if (sending) return sending;
    sending = (async () => {
      await start();
      while (taskId && !eventStream.signal.aborted && (queue.length || Object.keys(metadata).length)) {
        const body = { ...metadata, ...(supportsBatchSeq && { batchSeq: ++batchSeq }), events: queue.slice(0, 20) };
        metadata = {};
        try { await postCompatible(taskId + '/events', body, ['batchSeq'], false, eventStream.signal); }
        catch (error) { if (replayKey) throw error; unconfirmedBatches++; }
        queue.splice(0, body.events.length);
      }
    })().finally(() => { sending = undefined; });
    return sending;
  }

  function onLine(line) {
    if (ending || eventStream.signal.aborted) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (typeof event?.type !== 'string') return;
    const emit = (type, payload) => {
      if (!taskId && queue.length >= 2000) { queue.shift(); dropped++; }
      queue.push({ type, payload });
    };
    const strings = values => Array.isArray(values) ? values.slice(0, 12).flatMap(value => text(value, 240) ?? []) : [];
    const { type, item } = event;
    if (type === 'thread.started') {
      const id = externalId(event.thread_id ?? event.threadId);
      if (id) metadata.externalSessionId = id;
    } else if (['model.confirmed', 'model.changed', 'model/rerouted'].includes(type) || type.startsWith('turn.')) {
      const fields = event.params ?? event.turn ?? event;
      const modelEvent = type === 'model.confirmed' || type === 'model.changed';
      const model = text(event.actual_model ?? event.actualModel ?? fields.actual_model ?? fields.actualModel ??
        (type === 'model/rerouted' ? event.toModel ?? fields.toModel : modelEvent ? fields.model : undefined), 200);
      const effort = text(event.actual_reasoning_effort ?? event.actualReasoningEffort ??
        fields.actual_reasoning_effort ?? fields.actualReasoningEffort ??
        (modelEvent ? fields.reasoning_effort ?? fields.reasoningEffort : undefined), 64);
      if (model && metadata.actualModel && model !== metadata.actualModel) delete metadata.actualReasoningEffort;
      if (model) metadata.actualModel = model;
      if (effort) metadata.actualReasoningEffort = effort;
      if (type === 'turn.failed') emit('error', { message: text(event.error?.message, 2000) ?? type });
      if (type.startsWith('turn.')) emit('status_change', { runtime: type,
        ...(type === 'turn.completed' && {usage:reportedUsage(event.usage ?? fields.usage)}),
        turnId: text(event.turn_id ?? event.turnId ?? event.turn?.id ?? event.params?.turnId, 200) });
    } else if (type === 'error') {
      emit('error', { message: text(event.message ?? event.error?.message, 2000) ?? type });
    } else if (type === 'progress') {
      const report = event.report ?? event.payload;
      if (typeof report?.currentGoal === 'string') metadata.progress = {
        currentGoal: text(report.currentGoal, 500) ?? '', completed: strings(report.completed),
        inProgress: strings(report.inProgress), blockers: strings(report.blockers), nextSteps: strings(report.nextSteps),
      };
    } else if (['item.started', 'item.updated', 'item.completed'].includes(type) && item) {
      const done = type === 'item.completed';
      if (toolTypes.has(item.type) && type !== 'item.updated') {
        emit(done ? 'tool_end' : 'tool_start', {
          name: text(item.tool, 160) ?? item.type, id: text(item.id, 160), command: text(item.command, 500),
          status: text(item.status, 64), exit_code: Number.isInteger(item.exit_code) ? item.exit_code : undefined,
          output: done ? text(item.aggregated_output ?? item.output, 1200) : undefined,
        });
      } else if (item.type === 'file_change' && done) {
        const changes = Array.isArray(item.changes) ? item.changes.slice(0, 12).map(change => ({
          path: text(change?.path, 300), kind: text(change?.kind ?? change?.type, 40),
        })) : [];
        emit('file_change', { changes });
      } else if (item.type === 'todo_list' || item.type === 'plan') {
        const list = item.items ?? item.plan;
        const items = Array.isArray(list) ? list.slice(0, 12).map(entry => ({
          text: text(entry?.text ?? entry?.step ?? entry, 240),
          completed: typeof entry?.completed === 'boolean' ? entry.completed : undefined,
          status: text(entry?.status, 40),
        })) : [];
        emit('plan_update', { items });
      } else if (item.type === 'agent_message' && done) {
        emit('message', { text: text(item.text, 4000) ?? '' });
      } else if (item.type === 'error' && done) {
        emit('error', { message: text(item.message, 2000) ?? 'Codex error' });
      }
    }
    if (!replayKey && !timer && !sending && (queue.length || Object.keys(metadata).length)) timer = setTimeout(flush, batchMs).unref();
  }

  function finish({ status, error, answerFile } = {}) {
    return ending ??= (async () => {
      if (reconnect && !taskId) {
        clearTimeout(reconnect);
        starting = undefined;
      }
      await start();
      if (!taskId) return;
      const deadline = setTimeout(() => eventStream.abort(), drainMs);
      try { await flush(); }
      finally { clearTimeout(deadline); }
      let summary;
      if (answerFile) {
        try {
          const file = await open(answerFile, 'r');
          try {
            const buffer = Buffer.alloc(8192);
            const { bytesRead } = await file.read(buffer);
            const first = buffer.toString('utf8', 0, bytesRead).split(/\r?\n[ \t]*\r?\n/)
              .find(paragraph => paragraph.trim() && !/^\s*#[^\r\n]*\s*$/.test(paragraph));
            summary = text(first, 2000);
          } finally { await file.close(); }
        } catch { /* The answer can be absent after a failed run. */ }
      }
      const messages = [text(error, 2000)];
      if (dropped) messages.push(`离线期间超出缓存的活动：${dropped} 条`);
      if (unconfirmedBatches || queue.length || Object.keys(metadata).length) {
        messages.push(`活动同步缺口：${unconfirmedBatches} 批未确认，${queue.length} 条事件待发送` +
          (Object.keys(metadata).length ? '，有待发送元数据' : ''));
      }
      const message = messages.filter(Boolean).join('；') || undefined;
      await postWithRetry(taskId + '/finish', { status, message, summary }).catch(error => {
        if (replayKey) throw error;
        warnFailure('finish', error);
      });
    })();
  }

  return { start, onLine, finish, flush };
}
