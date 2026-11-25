import { expect, it } from 'vitest';
import type { AgentEvent } from '@pixel-net-cafe/shared';
import { demoDiffFile, demoDiffSummary, parsePatch, splitPatch } from './diff';
import { summarize } from '../data';
import { groupEvents, mergeEvents, toolRuns } from './events';

const event = (sequence: number, type: AgentEvent['type'], payload: unknown = {}): AgentEvent => ({
  id: String(sequence), sequence, type, agentId: 'agent', sessionId: 'session', taskId: 'task',
  timestamp: sequence * 10, source: 'codex', payload,
});

it('合并倒序的历史页和实时事件，保留重复序号的实时版本', () => {
  const live = [event(5, 'message', { text: '实时记录' }), event(6, 'error')];
  const history = [event(5, 'message'), event(4, 'tool_end'), event(2, 'message')];
  expect(mergeEvents(history, live, 'message')).toEqual([history[2], live[0]]);
  expect(mergeEvents(history, live).map((item) => item.sequence)).toEqual([2, 4, 5, 6]);
});

it.each([['pending', '发起审批'], ['approved', '已批准'], ['rejected', '已拒绝'], ['expired', '已过期']])(
  '回放保留审批状态 %s 和事项', (status, label) => {
    expect(summarize(event(1, 'approval', { approval: { title: '检查配置', status } }))).toBe(label + ' · 检查配置');
  });

it('同类低级活动连续时折叠，消息切断折叠范围', () => {
  const rows = groupEvents([event(1, 'file_change'), event(2, 'file_change'), event(3, 'message'),
    event(4, 'file_change'), event(5, 'message'), event(6, 'message')]);
  expect(rows.map((row) => row.events.map((item) => item.sequence))).toEqual([[1, 2], [3], [4], [5], [6]]);
});

it('并发的工具调用按回执编号配对，并保留单独的开始或完成记录', () => {
  const events = [event(1, 'tool_start', { id: 'one' }), event(2, 'tool_start', { id: 'two' }),
    event(3, 'tool_end', { id: 'two' }), event(4, 'tool_end', { id: 'one' }), event(5, 'tool_end', { id: 'earlier' })];
  expect(toolRuns(events).map((run) => [run.start?.sequence, run.end?.sequence])).toEqual([[undefined, 5], [2, 3], [1, 4]]);
});

it('Diff 行号按每个区块重置，分栏按连续删除与新增对齐', () => {
  const lines = parsePatch('diff --git a/test b/test\r\n@@ -8,3 +8,2 @@\r\n same\r\n-before\r\n-extra\r\n+after\r\n@@ -20,1 +24,1 @@\r\n no change\r\n');
  expect(lines.slice(2, 6)).toEqual([
    { kind: 'context', text: 'same', old: 8, next: 8 }, { kind: 'remove', text: 'before', old: 9 },
    { kind: 'remove', text: 'extra', old: 10 }, { kind: 'add', text: 'after', next: 9 },
  ]);
  const split = splitPatch(lines);
  expect(split[3].left?.text).toBe('before');
  expect(split[3].right?.text).toBe('after');
  expect(split[4].right).toBeUndefined();
  expect(split[6].right?.next).toBe(24);
});

it('演示补丁按文件路径加载，四种状态与行数可对照摘要', () => {
  const summary = demoDiffSummary('task');
  expect(summary.files.map(({ status }) => status)).toEqual(['modified', 'added', 'deleted', 'renamed']);
  for (const file of summary.files) {
    const diff = demoDiffFile('task', file.path)!;
    const lines = parsePatch(diff.patch);
    expect(lines.filter((line) => line.kind === 'add')).toHaveLength(file.additions);
    expect(lines.filter((line) => line.kind === 'remove')).toHaveLength(file.deletions);
  }
  expect(demoDiffFile('task', 'missing.ts')).toBeUndefined();
});
