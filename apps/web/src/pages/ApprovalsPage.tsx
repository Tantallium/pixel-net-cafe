import { ShieldCheck } from 'lucide-react';
import { client } from '../api/client';
import { mergeRecords, useRequest } from '../api/useRequest';
import { useEntityStore } from '../stores/domain';
import { ApprovalAudit, ApprovalCard } from '../components/ApprovalQueue';
import { Page } from './Page';

export function ApprovalsPage() {
  const pending = useEntityStore((s) => s.pendingApprovals);
  const receipts = useEntityStore((s) => s.approvalReceipts);
  const request = useRequest(client.approvals);
  const hasSnapshot = useEntityStore((s) => s.hasSnapshot);
  const queueKnown = hasSnapshot || request.ready;
  const all = mergeRecords(mergeRecords(request.value, pending), receipts);
  const queue = all.filter((approval) => approval.status === 'pending').sort((a, b) => a.createdAt - b.createdAt);
  const audit = all.filter((approval) => approval.status !== 'pending').sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt));
  return <Page title="审批中心" icon={ShieldCheck}>
    {request.error && <p className="request-error" role="alert">{request.error} <button className="action" onClick={request.reload}>重试读取</button></p>}
    <section className="approval-queue">
      <header><h2>待审批请求</h2><span className="count-badge">{queueKnown ? queue.length : '—'}</span></header>
      {queue.map((approval) => <ApprovalCard approval={approval} key={approval.id} />)}
      {!queue.length && (queueKnown || request.loading) && <p className="empty">{queueKnown ? '暂无待审批请求。' : '正在读取审批请求…'}</p>}
    </section>
    {(request.ready || audit.length > 0) && <ApprovalAudit items={audit} />}
  </Page>;
}
