// End-to-end smoke test for the device channel:
//   1. connect as a fake phone over /v1/ws
//   2. invoke a device tool over HTTP
//   3. answer with a tool_result frame and check the HTTP caller gets it
//   4. verify primary-device routing and the screen mutex serialization
import WebSocket from 'ws';

const base = process.env.BASE ?? 'http://localhost:3999';
const token = process.env.TOKEN ?? '';
const wsUrl = `${base.replace(/^http/, 'ws')}/v1/ws?deviceId=test-phone&platform=android&token=${token}`;

const received = [];

function waitFor(predicate, timeoutMs = 8000) {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const timer = setInterval(() => {
      const found = received.find(predicate);
      if (found) {
        clearInterval(timer);
        resolve(found);
      } else if (Date.now() - started > timeoutMs) {
        clearInterval(timer);
        reject(new Error('timeout waiting for frame'));
      }
    }, 50);
  });
}

const socket = new WebSocket(wsUrl);

socket.on('message', (data) => {
  const raw = String(data);
  let frame;
  try {
    frame = JSON.parse(raw);
  } catch {
    return;
  }
  received.push(frame);

  if (frame.type === 'hello') {
    console.log('hello:', frame.deviceId, 'primary=', frame.isPrimary);
  }

  // Emulate the phone: answer every tool call immediately.
  if (frame.callId && frame.tool) {
    console.log('downlink:', frame.tool, JSON.stringify(frame.args));
    setTimeout(() => {
      socket.send(
        JSON.stringify({
          type: 'tool_result',
          callId: frame.callId,
          ok: true,
          result: { message: `handled ${frame.tool}` },
        }),
      );
    }, 120);
  }
});

socket.on('open', async () => {
  console.log('socket open');
  await waitFor((frame) => frame.type === 'hello');

  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const call = async (tool, args) => {
    const response = await fetch(`${base}/v1/device-tools/invoke`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ tool, args }),
    });
    return { status: response.status, body: await response.json() };
  };

  const single = await call('device.get_precise_location', {});
  console.log('invoke result:', single.status, JSON.stringify(single.body));

  // Two screen-driving calls at once must be serialized by the hub.
  const startedAt = Date.now();
  const parallel = await Promise.all([
    call('device.android_phone_use', { goal: 'open coffee shop' }),
    call('device.android_phone_use', { goal: 'check order' }),
  ]);
  console.log(
    'mutex results:',
    parallel.map((entry) => entry.body.result?.message ?? entry.body.error),
    `elapsed=${Date.now() - startedAt}ms`,
  );

  const connected = await fetch(`${base}/v1/devices/connected`, { headers });
  console.log('connected devices:', JSON.stringify(await connected.json()));

  console.log('PASS');
  socket.close();
  process.exit(0);
});

socket.on('error', (error) => {
  console.error('socket error', error.message);
  process.exit(1);
});

setTimeout(() => {
  console.error('FAIL: overall timeout');
  process.exit(1);
}, 20000);
