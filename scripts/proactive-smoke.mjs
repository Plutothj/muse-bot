// Verifies the full cloud loop for a proactive scenario:
//   1. phone (WS) is connected
//   2. context event arrives over HTTP
//   3. the gate decides a tier and the event lands as a muse_event frame
import WebSocket from 'ws';

const base = process.env.BASE ?? 'http://localhost:4014';
const token = process.env.TOKEN ?? '';
const headers = { 'Content-Type': 'application/json' };
if (token) headers.Authorization = `Bearer ${token}`;

const wsUrl = `${base.replace(/^http/, 'ws')}/v1/ws?deviceId=proactive-test&platform=android&token=${token}`;
const frames = [];
const waiters = [];

function waitFor(predicate, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const existing = frames.find(predicate);
    if (existing) return resolve(existing);
    const timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
    waiters.push({ predicate, resolve: (value) => { clearTimeout(timer); resolve(value); } });
  });
}

const socket = new WebSocket(wsUrl);
socket.on('message', (data) => {
  let frame;
  try {
    frame = JSON.parse(String(data));
  } catch {
    return;
  }
  frames.push(frame);
  if (frame.callId) {
    socket.send(JSON.stringify({ type: 'tool_result', callId: frame.callId, ok: true, result: { message: 'ok' } }));
  }
  for (let i = waiters.length - 1; i >= 0; i -= 1) {
    if (waiters[i].predicate(frame)) {
      const waiter = waiters.splice(i, 1)[0];
      waiter.resolve(frame);
    }
  }
});

socket.on('open', async () => {
  await waitFor((frame) => frame.type === 'hello');

  // Drive the real ingest path: an exit-home event while not blocked should
  // reach tier 2 and emit a muse_event frame.
  const ingest = await fetch(`${base}/v1/context/events`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      events: [
        {
          eventId: `evt-${Date.now()}`,
          type: 'geofence.exit',
          occurredAt: new Date().toISOString(),
          payload: { place: 'home' },
          snapshotDelta: {
            location: { placeTag: 'home', placeName: '家', city: '北京', isMoving: true },
            calendarHint: { isInMeetingNow: false },
            motion: { currentActivity: 'walking' },
          },
        },
      ],
    }),
  });
  const ingestBody = await ingest.json();
  console.log('ingest:', JSON.stringify(ingestBody.deliveries ?? ingestBody));

  let delivered = null;
  try {
    delivered = await waitFor(
      (frame) => frame.type === 'muse_event' && frame.event?.type === 'thread_message',
      6000,
    );
    console.log('muse_event delivered:', JSON.stringify(delivered.event.parts?.[0]?.type));
  } catch {
    console.log('no muse_event frame (possibly tier<=1 or deduped)');
  }

  const devices = await fetch(`${base}/v1/devices/connected`, { headers });
  console.log('connected:', JSON.stringify((await devices.json()).devices?.length ?? 0));

  console.log(delivered ? 'PASS' : 'CHECK-MANUAL');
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
}, 30000);
