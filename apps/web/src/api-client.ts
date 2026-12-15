/** Retry only explicit unauthenticated responses: the service rejects these before mutations. */
export function createApiClient(transport: typeof fetch = (...args) => fetch(...args)) {
  let authentication: Promise<void> | undefined, generation = 0;
  function authenticate() {
    authentication ??= (async () => {
      const response = await transport('/api/session', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-AgentMeter-Client': '1' },
        body: '{}', signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error('로컬 연결 인증에 실패했습니다. 자동으로 다시 시도합니다.');
      generation++;
    })().finally(() => { authentication = undefined; });
    return authentication;
  }
  return async (path: string, options?: RequestInit): Promise<Response> => {
    const before = generation;
    const response = await transport(path, options);
    if (response.status !== 401 || options?.signal?.aborted) return response;
    await response.body?.cancel();
    if (before === generation) await authenticate();
    options?.signal?.throwIfAborted();
    return transport(path, options);
  };
}
export const apiFetch = createApiClient();
