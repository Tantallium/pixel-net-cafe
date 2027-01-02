import { Fragment, useCallback, useMemo, useState } from 'react';
import { Columns2, FileCode, FolderOpen, Rows3 } from 'lucide-react';
import type { DiffFileSummary } from '@pixel-net-cafe/shared';
import { client } from '../../api/client';
import { useRequest } from '../../api/useRequest';
import { useConnectionStore, useEventStore } from '../../stores/domain';
import { demoDiffFile, demoDiffSummary, parsePatch, splitPatch, type DiffLine } from './diff';

const statusLabels = { added: '新增', modified: '修改', deleted: '删除', renamed: '重命名' };

type Branch = { dirs: Map<string, Branch>; files: DiffFileSummary[] };
function fileTree(files: DiffFileSummary[]) {
  const root: Branch = { dirs: new Map(), files: [] };
  for (const file of files) {
    const dirs = file.path.split('/').slice(0, -1);
    let node = root;
    for (const dir of dirs) {
      if (!node.dirs.has(dir)) node.dirs.set(dir, { dirs: new Map(), files: [] });
      node = node.dirs.get(dir)!;
    }
    node.files.push(file);
  }
  return root;
}

const syntax = /(\/\/.*|"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`[^`]*`|\b(?:const|let|var|await|async|function|export|import|from|if|else|return|for|of|continue|type|new|interface|throw)\b|\b(?:true|false|null|undefined|\d+(?:\.\d+)?)\b)/g;

function Code({ text }: { text: string }) {
  return <>{text.split(syntax).map((part, i) => i % 2 ? <span key={i}
    className={part.startsWith('//') ? 'code-comment' : /^['"`]/.test(part) ? 'code-string' : /^\d|^(true|false|null|undefined)$/.test(part) ? 'code-number' : 'code-keyword'}>{part}</span>
    : <Fragment key={i}>{part}</Fragment>)}</>;
}

function DiffCell({ line, side }: { line?: DiffLine; side?: 'left' | 'right' }) {
  return <div className={'diff-line ' + (line?.kind ?? 'skip')}>
    <span>{side ? side === 'left' ? line?.old : line?.next : line?.old}</span>
    {!side && <span>{line?.next}</span>}
    <code>{line && <><i>{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ' '}</i><Code text={line.text} /></>}</code>
  </div>;
}

export function DiffPanel({ taskId }: { taskId: string }) {
  const demo = useConnectionStore((s) => s.status === 'demo');
  const change = useEventStore((s) => s.byTask[taskId]?.filter((event) => event.type === 'file_change').at(-1)?.sequence);
  const [path, setPath] = useState('');
  const [sideBySide, setSideBySide] = useState(false);
  const fetchSummary = useCallback(() => client.diffSummary(taskId), [taskId, change]);
  const summaryRequest = useRequest(demo ? null : fetchSummary);
  const summary = demo ? demoDiffSummary(taskId) : summaryRequest.value;
  const selected = summary?.files.find((file) => file.path === path);
  const fetchFile = useCallback(() => client.diffFile(taskId, path), [taskId, path, change]);
  const diffRequest = useRequest(path && !demo ? fetchFile : null);
  const diff = demo ? demoDiffFile(taskId, path) : diffRequest.value;
  const lines = useMemo(() => diff?.patch ? parsePatch(diff.patch) : [], [diff?.patch]);
  const root = useMemo(() => fileTree(summary?.files ?? []), [summary]);
  const renderBranch = (node: Branch) => <>
    {[...node.dirs].map(([label, branch]) => <details key={label} open>
      <summary><FolderOpen size={13} />{label}</summary>
      <div className="file-branch">{renderBranch(branch)}</div>
    </details>)}
    {node.files.map((file) => <button type="button" key={file.path} className="diff-file" title={file.path} aria-pressed={path === file.path}
      onClick={() => setPath(file.path)}>
      <FileCode size={14} /><span><strong>{file.path.split('/').at(-1)}</strong>
        <small>{statusLabels[file.status]} <b className="positive">+{file.additions}</b> <b className="negative">−{file.deletions}</b></small></span>
    </button>)}
  </>;
  return <section className="diff-panel" aria-label="文件改动">
    <div className="diff-toolbar">
      <span>{summary ? <>{summary.files.length} 个文件 <b className="positive">+{summary.totalAdditions}</b> <b className="negative">−{summary.totalDeletions}</b></> : '文件改动'}</span>
      <div className="actions">
        {!demo && <button type="button" className="action" onClick={() => { summaryRequest.reload(); if (path) diffRequest.reload(); }}>刷新</button>}
        <button type="button" className="action" aria-pressed={!sideBySide} onClick={() => setSideBySide(false)}><Rows3 size={14} />单栏</button>
        <button type="button" className="action" aria-pressed={sideBySide} onClick={() => setSideBySide(true)}><Columns2 size={14} />分栏</button>
      </div>
    </div>
    {summaryRequest.error && <p className="request-error" role="alert">{summaryRequest.error}</p>}
    {(!summary || !summary.files.length) ? <p className="empty">{summaryRequest.loading ? '正在读取变更文件…' : summary ? '暂无文件改动。' : '变更清单暂不可用。'}</p> :
      <div className="diff-layout">
        <nav className="diff-tree" aria-label="变更文件树">{renderBranch(root)}</nav>
        <div className="diff-reader">
          {selected ? <>
            <div className="diff-path"><code>{selected.oldPath ? selected.oldPath + ' → ' : ''}{selected.path}</code></div>
            {diff?.truncated && <p className="notice">补丁超过 128 千字节，显示前段内容。</p>}
            {diffRequest.error && <p className="request-error" role="alert">{diffRequest.error}</p>}
            {lines.length ? <div className={'diff-code ' + (sideBySide ? 'diff-split' : '')}>
              {sideBySide ? splitPatch(lines).map(({ left, right, meta }, index) =>
                meta ? <code className="diff-meta" key={index}>{meta.text}</code> :
                  <div className="diff-pair" key={index}><DiffCell line={left} side="left" /><DiffCell line={right} side="right" /></div>)
                : lines.map((line, index) => line.kind === 'meta' ? <code className="diff-meta" key={index}>{line.text}</code> : <DiffCell key={index} line={line} />)}
            </div> : <p className="empty">{diffRequest.loading ? '正在读取补丁…' : diff ? '这个文件没有可显示的文本补丁。' : '补丁暂不可用。'}</p>}
          </> : <p className="empty">选择文件查看差异。</p>}
        </div>
      </div>}
  </section>;
}
