type Stream = Pick<EventSource, 'close' | 'onopen' | 'onerror' | 'addEventListener'>;
/** Polling survives failed startup and expired authentication; SSE is recreated after a failed connection. */
export function observeState<T extends { cursor: number }>(options: {
  read: (signal: AbortSignal) => Promise<T>;
  open: (cursor: number) => Stream;
  state: (value: T) => void;
  connected: (value: boolean) => void;
  error: (value: string) => void;
  pollMs?: number;
  coalesceMs?: number;
}) {
  const abort = new AbortController();
  let stream: Stream | undefined, loading = false, dirty = false;
  let scheduled: ReturnType<typeof setTimeout> | undefined;
  const changed = () => {
    if (abort.signal.aborted || scheduled !== undefined) return;
    // A fixed window, not a trailing debounce: continuous activity cannot postpone refresh forever.
    scheduled = setTimeout(() => { scheduled = undefined; void reload(); }, options.coalesceMs ?? 200);
  };
  async function reload() {
    if (abort.signal.aborted) return;
    if (loading) { dirty = true; return; }
    loading = true;
    try {
      const value = await options.read(AbortSignal.any([abort.signal, AbortSignal.timeout(5000)]));
      if (abort.signal.aborted) return;
      options.state(value); options.error('');
      if (!stream) {
        const current = options.open(value.cursor); stream = current;
        current.onopen = () => { if (stream === current && !abort.signal.aborted) options.connected(true); };
        current.onerror = () => {
          current.close();
          if (stream === current) { stream = undefined; options.connected(false); }
        };
        current.addEventListener('change', changed);
        current.addEventListener('reset', changed);
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        stream?.close(); stream = undefined; options.connected(false);
        options.error(error instanceof Error ? error.message : '연결 실패 · 자동 재연결 중');
      }
    } finally {
      loading = false;
      if (dirty) { dirty = false; changed(); }
    }
  }
  const timer = setInterval(() => void reload(), options.pollMs ?? 3000);
  void reload();
  return () => { abort.abort(); stream?.close(); stream = undefined; clearInterval(timer); clearTimeout(scheduled); };
}
