import type { DiffFileSummary, TaskDiffSummary, TaskFileDiff } from '@pixel-net-cafe/shared';

export type DiffLine = { kind: 'add' | 'remove' | 'context' | 'meta'; text: string; old?: number; next?: number };
export function parsePatch(patch: string): DiffLine[] {
  let old = 0, next = 0, inHunk = false;
  return patch.replace(/\r\n/g, '\n').replace(/\n$/, '').split('\n').map((line) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { old = Number(hunk[1]); next = Number(hunk[2]); inHunk = true; }
    if (!inHunk || hunk || line.startsWith('\\')) return { kind: 'meta', text: line };
    if (line.startsWith('+')) return { kind: 'add', text: line.slice(1), next: next++ };
    if (line.startsWith('-')) return { kind: 'remove', text: line.slice(1), old: old++ };
    if (line.startsWith(' ')) return { kind: 'context', text: line.slice(1), old: old++, next: next++ };
    inHunk = false;
    return { kind: 'meta', text: line };
  });
}

export type DiffPair = { left?: DiffLine; right?: DiffLine; meta?: DiffLine };
export function splitPatch(lines: DiffLine[]): DiffPair[] {
  const result: DiffPair[] = [];
  let removed: DiffLine[] = [], added: DiffLine[] = [];
  const flush = () => {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) result.push({ left: removed[i], right: added[i] });
    removed = []; added = [];
  };
  for (const line of lines) {
    if (line.kind === 'remove') {
      if (added.length) flush();
      removed.push(line);
    } else if (line.kind === 'add') added.push(line);
    else {
      flush();
      result.push(line.kind === 'meta' ? { meta: line } : { left: line, right: line });
    }
  }
  flush();
  return result;
}

const sampleFiles: (DiffFileSummary & { body: string })[] = [
  { path: 'src/seats/lifecycle.ts', status: 'modified', additions: 11, deletions: 4, body:
`@@ -18,8 +18,15 @@ export function reconcileSeats(
   const seats = new Map(snapshot.seats.map((seat) => [seat.id, seat]));
-  for (const event of events) {
-    seats.set(event.seat.id, event.seat);
+  for (const { seat, reason } of events) {
+    if (reason === 'removed') {
+      seats.delete(seat.id);
+      continue;
+    }
+    seats.set(seat.id, seat);
   }
-  return [...seats.values()];
+  return [...seats.values()].sort((a, b) => a.slotIndex - b.slotIndex);
 }
\x20
-export const canAssign = (seat: Seat) => !seat.taskId;
+export function canAssign(seat: Seat): boolean {
+  return seat.status === 'free' && seat.taskId === null;
+}
+` },
  { path: 'src/seats/lifecycle.test.ts', status: 'added', additions: 8, deletions: 0, body:
`@@ -0,0 +1,8 @@
+import { expect, it } from 'vitest';
+import { reconcileSeats } from './lifecycle';
+
+it('removes a released slot by id', () => {
+  const seat = { id: 'seat-4', slotIndex: 3, status: 'free', taskId: null };
+  const events = [{ seat, reason: 'removed' }];
+  expect(reconcileSeats({ seats: [seat] }, events)).toEqual([]);
+});
` },
  { path: 'src/legacy/seat-cache.ts', status: 'deleted', additions: 0, deletions: 3, body:
`@@ -1,3 +0,0 @@
-export const seatCache = new Map();
-
-export const clearSeats = () => seatCache.clear();
` },
  { path: 'docs/seat-lifecycle.md', oldPath: 'docs/seats.md', status: 'renamed', additions: 1, deletions: 1, body:
`similarity index 88%
rename from docs/seats.md
rename to docs/seat-lifecycle.md
@@ -1,3 +1,3 @@
-# 工位列表
+# 工位生命周期
\x20
 扩容时创建可用席位，缩容后释放超额席位。
` },
];

export const demoDiffSummary = (taskId: string): TaskDiffSummary => ({
  taskId, worktreePath: null, baseRef: '2714344',
  files: sampleFiles.map(({ body: _, ...file }) => file),
  totalAdditions: sampleFiles.reduce((n, file) => n + file.additions, 0),
  totalDeletions: sampleFiles.reduce((n, file) => n + file.deletions, 0),
  generatedAt: 0,
});
export function demoDiffFile(taskId: string, path: string): TaskFileDiff | undefined {
  const sample = sampleFiles.find((file) => file.path === path);
  if (!sample) return undefined;
  const { body, status, additions, deletions, oldPath = path } = sample;
  const old = status === 'added' ? '/dev/null' : 'a/' + oldPath;
  const next = status === 'deleted' ? '/dev/null' : 'b/' + path;
  return { taskId, path, status, additions, deletions, truncated: false,
    patch: 'diff --git a/' + oldPath + ' b/' + path + '\n--- ' + old + '\n+++ ' + next + '\n' + body };
}
