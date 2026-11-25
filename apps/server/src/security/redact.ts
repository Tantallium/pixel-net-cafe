const hidden = '[REDACTED]';
const sensitiveKey = /(?:^|[_-])(?:token|password|secret|cookie|authorization|api[_-]?key)$|^(?:accessToken|refreshToken|clientSecret|setCookie)$/i;

export function redactText(text: string): string {
  const token = process.env.PIXEL_NET_CAFE_TOKEN;
  if (token) text = text.replaceAll(token, () => hidden);
  return text
    .replace(/(\b(?:authorization|(?:set-)?cookie)[ \t]*:[ \t]*)[^\r\n]+/gi, '$1' + hidden)
    .replace(/(\bBearer[ \t]+)[^\s"',;\\]+/gi, '$1' + hidden)
    .replace(/(\b(?:[\w-]+[_-])?(?:access[_-]?token|refresh[_-]?token|api[_-]?key|client[_-]?secret|token|password|secret|(?:set-)?cookie|authorization)["']?[ \t]*[:=][ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,;&}"']+)/gi, '$1' + hidden)
    .replace(/\b(?:sk-[\w-]+|ya29\.[\w.-]+|AIza[\w-]+)/g, hidden);
}

export function redact(value: unknown): unknown {
  const ancestors = new WeakSet<object>();
  function visit(node: unknown, depth: number): unknown {
    if (typeof node === 'string') return redactText(node);
    if (!node || typeof node !== 'object') return node;
    if (depth >= 32 || ancestors.has(node)) return hidden;
    ancestors.add(node);
    const result = Array.isArray(node)
      ? node.map(item => visit(item, depth + 1))
      : Object.fromEntries(Object.entries(node).map(([key, item]) =>
        [redactText(key), sensitiveKey.test(key) ? hidden : visit(item, depth + 1)]));
    ancestors.delete(node);
    return result;
  }
  return visit(value, 0);
}
