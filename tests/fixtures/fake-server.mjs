import { createInterface } from 'node:readline';
const mode = process.argv[2] ?? 'normal';
const input = createInterface({ input: process.stdin });
const send = value => process.stdout.write(JSON.stringify(value) + '\n');
input.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.method === 'initialize') {
    if (mode === 'early-exit') return process.exit(3);
    if (mode === 'hang-initialize') return;
    if (mode === 'malformed') return process.stdout.write('{nope}\n');
    send({ id: frame.id, result: { platformOs: 'test' } });
    return;
  }
  if (frame.method === 'initialized') {
    process.stderr.write('diagnostic, not JSON\n');
    return;
  }
  if (frame.method === 'echo') {
    setTimeout(() => send({ id: frame.id, result: frame.params }), frame.params.delay ?? 0);
  } else if (frame.method === 'rpc-error') {
    send({ id: frame.id, error: { code: -32601, message: 'Unknown method' } });
  } else if (frame.method === 'hang') {
    // Intentionally no response.
  } else if (frame.method === 'late') {
    setTimeout(() => send({ id: frame.id, result: 'late' }), 100);
  } else if (frame.method === 'exit') {
    process.exit(2);
  } else if (frame.method === 'oversize') {
    process.stdout.write('x'.repeat(2048));
  } else if (frame.method === 'notify') {
    // Split a multibyte UTF-8 character and JSON frame across writes.
    const bytes = Buffer.from(JSON.stringify({ method: 'thread/test', params: { text: '한글' } }) + '\n');
    const split = bytes.indexOf(Buffer.from('한')) + 1;
    process.stdout.write(bytes.subarray(0, split));
    setTimeout(() => {
      process.stdout.write(bytes.subarray(split));
      send({ id: frame.id, result: null });
    }, 5);
  } else if (frame.method === 'ask') {
    globalThis.waiting = frame.id;
    send({ id: 'approval-1', method: 'item/commandExecution/requestApproval', params: { command: 'sample' } });
  } else if (frame.method === 'windowsSandbox/readiness') {
    send({ id: frame.id, result: { status: mode === 'sandbox-blocked' ? 'updateRequired' : 'ready' } });
  } else if (frame.method === 'command/exec') {
    if (mode === 'sandbox-blocked') send({ id: frame.id, error: { code: -32603, message: 'exec failed: windows sandbox: app runtime provisioning service is unavailable; refusing helper fallback' } });
    else send({ id: frame.id, result: { exitCode: 0, stdout: '17\n', stderr: '' } });
  } else if (frame.id === 'approval-1' && !frame.method) {
    send({ id: globalThis.waiting, result: frame });
  }
});
input.on('close', () => process.exit(0));
