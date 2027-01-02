import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { git } from '../src/worktree/index.js';

export const fixture = fileURLToPath(new URL('./fixtures/codex-cli.mjs', import.meta.url));
export function project() {
  const parent = resolve('test-results');
  mkdirSync(parent, { recursive: true });
  const dataDir = mkdtempSync(join(parent,'wave2-'));
  const defaultWorkspace = join(dataDir,'project');
  mkdirSync(defaultWorkspace);
  git(defaultWorkspace, ['init','-b','main']);
  for (const [name, text] of [['change.txt','original\n'],['remove.txt','one\ntwo\n'],['rename me.txt','kept\n']])
    writeFileSync(join(defaultWorkspace,name),text);
  git(defaultWorkspace,['add','.']);
  git(defaultWorkspace,['-c','user.name=Test','-c','user.email=test@localhost','commit','-m','baseline']);
  return { dataDir, defaultWorkspace, codexEntry: fixture, windowsDesktop: null };
}
