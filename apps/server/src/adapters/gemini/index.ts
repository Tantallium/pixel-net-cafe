import { CommanderCommandRequestSchema } from '@pixel-net-cafe/protocol';
import type { CommanderTools } from '../../mcp/tools.js';
import type { z } from 'zod';

export interface CommanderAdapter {
  command(request: z.infer<typeof CommanderCommandRequestSchema>, tools?: CommanderTools, signal?: AbortSignal): Promise<unknown>;
}
