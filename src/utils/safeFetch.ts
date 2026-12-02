export interface SafeJsonResult<T = any> {
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

/**
 * Safely parses JSON from a fetch response without throwing `SyntaxError: Unexpected token '<'`
 * when an upstream proxy or HTML fallback returns non-JSON content.
 */
export async function safeJsonFetch<T = any>(
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<SafeJsonResult<T>> {
  const res = await fetch(input, {
    credentials: 'same-origin',
    ...init,
  });

  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const text = await res.text();
  if (!text) {
    return {
      ok: res.ok,
      status: res.status,
      data: null,
      error: res.ok ? undefined : `Empty response (${res.status})`,
    };
  }

  const trimmed = text.trimStart();
  if (!contentType.includes('application/json') && (trimmed.startsWith('<') || trimmed.startsWith('<!'))) {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Unexpected non-JSON response (${res.status})`,
    };
  }

  try {
    const parsed = JSON.parse(text) as T;
    return {
      ok: res.ok,
      status: res.status,
      data: parsed,
      error: res.ok ? undefined : (parsed as any)?.error || `Request failed (${res.status})`,
    };
  } catch {
    return {
      ok: false,
      status: res.status,
      data: null,
      error: `Invalid JSON response (${res.status})`,
    };
  }
}
