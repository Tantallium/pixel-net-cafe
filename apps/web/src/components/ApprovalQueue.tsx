import { Clock3, ShieldAlert } from 'lucide-react';
import { useState } from 'react';
import type { Approval } from '@pixel-net-cafe/shared';
import { client } from '../api/client';
import { errorText } from '../api/useRequest';
import { recordApproval, useConnectionStore, useEntityStore } from '../stores/domain';
import { useUiStore } from '../stores/ui';
import { approvalStatus, dateTime, timeFormat } from './data';

export const approvalCategories = { delete_file: '删除文件', modify_main_branch: '修改主分支',
  system_command: '系统命令', external_publish: '对外发布', outside_workspace: '越界访问', other: '其他操作' };

const pendingDecisions = new Map<string, { decision: 'approved' | 'rejected'; key: string }>();

export function ApprovalCard({ approval }: { approval: Approval }) {
  const live = useConnectionStore((s) => s.status === 'connected');
  const agent = useEntityStore((s) => s.agents.find((item) => item.id === approval.agentId));
  const task = useEntityStore((s) => s.tasks.find((item) => item.id === approval.taskId));
  const waiting = useUiStore((s) => s.decidingApprovals.includes(approval.id));
  const [message, setMessage] = useState('');
  const decide = async (decision: 'approved' | 'rejected') => {
    if (useUiStore.getState().decidingApprovals.includes(approval.id)) return;
    useUiStore.setState((s) => ({ decidingApprovals: [...s.decidingApprovals, approval.id] }));
    setMessage('');
    const previous = pendingDecisions.get(approval.id);
    const key = previous?.decision === decision ? previous.key : crypto.randomUUID();
    pendingDecisions.set(approval.id, { decision, key });
    try {
      const receipt = await client.decide(approval.id, { decision, idempotencyKey: key });
      recordApproval(receipt);
      pendingDecisions.delete(approval.id);
    } catch (error) { setMessage(errorText(error)); }
    finally { useUiStore.setState((s) => ({ decidingApprovals: s.decidingApprovals.filter((id) => id !== approval.id) })); }
  };
  return <article className="approval-row">
    <header><div className="risk-icon"><ShieldAlert size={18} /></div><div><h3>{approval.title}</h3>
      <p>{agent?.name ?? approval.agentId} <span aria-hidden="true">/</span> {task?.title ?? approval.taskId}</p></div>
      <span className="state waiting">{approvalCategories[approval.category]}</span>
    </header>
    <p>{approval.summary}</p>
    <dl className="approval-evidence"><div><dt>命令或路径</dt><dd><code>{approval.commandOrPath}</code></dd></div>
      {approval.diffPreview && <div><dt>文件差异预览</dt><dd><pre>{approval.diffPreview}</pre></dd></div>}</dl>
    <footer><span className="approval-time"><Clock3 size={13} />{timeFormat.format(approval.createdAt)}</span>
      <div className="actions">
        {waiting ? <button className="action" disabled>等待后端确认...</button> : <>
          <button type="button" className="action" disabled={!live} onClick={() => void decide('rejected')}>拒绝</button>
          <button type="button" className="action primary" disabled={!live} onClick={() => void decide('approved')}>批准</button>
        </>}
      </div>
    </footer>
    {message && <p className="request-error" role="alert">{message}</p>}
  </article>;
}

export function ApprovalAudit({ items }: { items: Approval[] }) {
  return <section className="approval-audit">
    <header><h2>审批审计日志</h2><small>{items.length} 条回执</small></header>
    {items.length ? <div className="table-viewport"><table>
      <thead><tr><th>审批事项</th><th>风险类别</th><th>审批结果</th><th>处理人</th><th>处理时间</th></tr></thead>
      <tbody>{items.map((item) => <tr key={item.id}>
        <td>{item.title}</td><td>{approvalCategories[item.category]}</td>
        <td><span className={'state ' + (item.status === 'approved' ? 'completed' : item.status === 'rejected' ? 'failed' : '')}>{approvalStatus[item.status]}</span></td>
        <td>{item.decidedBy === 'owner' ? '店主' : item.decidedBy ?? '—'}</td>
        <td>{item.decidedAt ? dateTime.format(item.decidedAt) : '—'}</td>
      </tr>)}</tbody>
    </table></div> : <p className="empty">暂无审批回执。</p>}
  </section>;
}
