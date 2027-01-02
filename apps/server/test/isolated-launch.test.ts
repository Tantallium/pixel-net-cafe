import { expect, it } from 'vitest';
import { loadConfig } from '@pixel-net-cafe/config';
import { childEnvironment, turnArgs } from '../src/adapters/codex/process.js';
import { permissions } from '../src/adapters/codex/actions.js';

for (const preferMxc of [true, false]) {
  for (const external of [null, 'session-123']) {
    it(`keeps the isolated Codex permissions for mxc=${preferMxc}, resume=${!!external}`, () => {
      const c = loadConfig({ PIXEL_NET_CAFE_PREFER_MXC: String(preferMxc) });
      const args = turnArgs(c, process.cwd(), 'test-model', 'medium', external);
      expect(args.includes('resume')).toBe(!!external);
      expect(args.includes('features.prefer_mxc=true')).toBe(preferMxc);
      expect(args.includes('windows.sandbox="elevated"')).toBe(!preferMxc && process.platform === 'win32');
      expect(args).toEqual(expect.arrayContaining([...permissions, '--ignore-user-config', '--ignore-rules', 'shell_tool']));
      expect(args[args.indexOf('shell_tool')-1]).toBe('--disable');
      expect(args[args.indexOf('-a')+1]).toBe('never');
      expect(args.at(-1)).toBe('-');
      expect(childEnvironment()).not.toHaveProperty('CODEX_WINDOWS_REGISTERED_CORE');
    });
  }
}
