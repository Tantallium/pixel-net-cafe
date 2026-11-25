import type { ApiErrorCode } from '@pixel-net-cafe/shared';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: ApiErrorCode, message: string, readonly details?: unknown) {
    super(message);
  }
}
export function required<T>(item: T | undefined, entity: string): T {
  if (item === undefined) throw new ApiError(404, 'NOT_FOUND', entity + '不存在');
  return item;
}
export function unavailable(provider: string): ApiError {
  return new ApiError(503, 'RUNTIME_UNAVAILABLE', provider + ' unavailable：运行入口不可用');
}
