/** Loopback port selected by the Windows launcher, falling back to 4320. */
export function launcherPort(): number;
export function createNetCafeBridge(options?: Record<string, unknown>): {
  start(): Promise<void>;
  onLine(line: string): void;
  finish(result?: {status?: string; error?: string; answerFile?: string | null}): Promise<void>;
  flush?(): Promise<void>;
};
