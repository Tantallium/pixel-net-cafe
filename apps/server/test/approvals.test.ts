import { expect, it } from 'vitest';
import type { Approval } from '@pixel-net-cafe/shared';
import { setup } from './helpers.js';

it('commits one approval audit and returns the identical receipt on concurrent same-key retries', async () => {
  const s = await setup();
  const t = await s.create('approve');
  const input = { category: 'other' as const, title: '确认', reasonCode: 'policy', summary: '测试', commandOrPath: 'test' };
  const first = await s.ok<Approval>('POST','/approvals',{ ...input, taskId: t.id, agentId: t.workerId });
  const waiting = s.runner.starts[0].approval(input);
  let snap = await s.snapshot();
  expect(snap.tasks[0].status).toBe('waiting');
  expect(snap.agents.find(a => a.id === t.workerId)!.status).toBe('waiting');
  expect(snap.pendingApprovals).toHaveLength(2);
  const path = '/approvals/' + first.id + '/decision';
  const decision = { idempotencyKey: 'owner-choice', decision: 'approved', decidedBy: 'owner', note: 'ok' };
  for (const key of ['', '   ', 'a'.repeat(129)]) {
    expect((await s.call('POST',path,{ ...decision, idempotencyKey: key })).statusCode).toBe(400);
  }
  const before = s.events.latest();
  const [a,b] = await Promise.all([s.ok<Approval>('POST',path,decision), s.ok<Approval>('POST',path,decision)]);
  expect(a).toEqual(b);
  expect(a).toMatchObject({ status: 'approved', decidedBy: 'owner', decisionNote: 'ok', decidedAt: expect.any(Number) });
  expect(s.events.latest()).toBe(before + 1);
  const conflict = await s.call('POST',path,{ ...decision, idempotencyKey: 'new' });
  expect(conflict.statusCode).toBe(409);
  expect(conflict.json().code).toBe('APPROVAL_ALREADY_DECIDED');
  snap = await s.snapshot();
  expect(snap.tasks[0].status).toBe('waiting');
  await s.ok('POST','/approvals/' + snap.pendingApprovals[0].id + '/decision',{ ...decision, decision: 'rejected' });
  expect((await waiting).status).toBe('rejected');
  expect((await s.snapshot()).tasks[0].status).toBe('running');
  expect(await s.ok('GET','/approvals')).toHaveLength(2);
});

it('rejects mismatched approval owners and expires outstanding requests on interruption', async () => {
  const s = await setup();
  const t = await s.create('run');
  const input = { category: 'other' as const, title: '确认', reasonCode: 'policy', summary: '测试', commandOrPath: 'test' };
  expect((await s.call('POST','/approvals',{ ...input, taskId: t.id, agentId: 'commander-gemini' })).statusCode).toBe(409);
  const pending = s.runner.starts[0].approval(input);
  expect(() => s.events.atomic(() => {
    s.manager['approvals'].expire(t.id);
    throw Error('rollback');
  })).toThrow('rollback');
  expect((await s.snapshot()).pendingApprovals).toHaveLength(1);
  const observed = await Promise.race([pending.then(a => a.status), Promise.resolve().then(() => 'waiting')]);
  expect(observed).toBe('waiting');
  const approval = (await s.snapshot()).pendingApprovals[0];
  await s.ok('POST','/approvals/' + approval.id + '/decision',
    { idempotencyKey: 'after-rollback', decision: 'approved', decidedBy: 'owner' });
  expect((await pending).status).toBe('approved');
  const outstanding = s.runner.starts[0].approval(input);
  await s.ok('POST','/tasks/' + t.id + '/interrupt');
  expect((await outstanding).status).toBe('expired');
  expect((await s.snapshot()).pendingApprovals).toEqual([]);
});
