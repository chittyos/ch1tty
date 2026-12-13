/**
 * StreamGovernor — throttles how fast a remote backend's event stream is reopened.
 *
 * The first test drives the real RemoteProxy and the real MCP SDK transport against a
 * local HTTP fixture whose event stream closes straight away, which is the condition
 * that made one ch1tty process send several GET /mcp per second to one backend. The
 * remaining tests pin the delay arithmetic with an injected clock.
 */
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { RemoteProxy } from '../src/remote-proxy.js';
import { StreamGovernor, abortableSleep } from '../src-stdio/stream-governor.js';
import type { FetchLike } from '../src-stdio/stream-governor.js';

/** A minimal MCP server: JSON replies to POST, and an event stream that ends at once. */
function startClosingStreamFixture(): Promise<{ url: string; gets: () => number; close: () => Promise<void> }> {
  let gets = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      gets += 1;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      // Ask the client to come back in 10ms, then end the stream cleanly.
      res.end('retry: 10\n\n');
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const msg = JSON.parse(body) as { id?: number; method: string };
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const result =
        msg.method === 'initialize'
          ? { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0' } }
          : { tools: [] };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        gets: () => gets,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

test('RemoteProxy does not reopen a closing event stream in a tight loop', async () => {
  const fixture = await startClosingStreamFixture();
  const proxy = new RemoteProxy();
  try {
    proxy.registerServer({
      id: 'closing-stream',
      name: 'Closing Stream',
      type: 'remote',
      access: 'read',
      category: 'code',
      endpoint: fixture.url,
    });
    await proxy.listTools('closing-stream');
    await new Promise((r) => setTimeout(r, 2_500));

    // Throttled: opens at ~0s and ~1s, the third is held until ~3s.
    // Unthrottled, the SDK reopens every ~10ms: well over 50 opens in this window.
    assert.ok(fixture.gets() >= 1, 'the event stream must still be opened');
    assert.ok(fixture.gets() <= 3, `expected at most 3 stream opens in 2.5s, saw ${fixture.gets()}`);
  } finally {
    await proxy.shutdown();
    await fixture.close();
  }
});

function harness(options: { minHealthyLifetimeMs?: number; initialDelayMs?: number; maxDelayMs?: number; growFactor?: number } = {}) {
  let clock = 0;
  const sleeps: number[] = [];
  const calls: Array<string | undefined> = [];
  const governor = new StreamGovernor('unit', {
    ...options,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  const base: FetchLike = async (_url, init) => {
    calls.push(init?.method);
    return new Response(null, { status: 200 });
  };
  return { governor, fetch: governor.wrap(base), sleeps, calls, advance: (ms: number) => (clock += ms) };
}

test('first stream open is not delayed', async () => {
  const h = harness();
  await h.fetch('http://x/mcp', { method: 'GET' });
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.governor.consecutiveShortStreams, 0);
});

test('short-lived streams back off exponentially up to the ceiling', async () => {
  const h = harness({ initialDelayMs: 1_000, maxDelayMs: 8_000 });
  for (let i = 0; i < 7; i++) {
    await h.fetch('http://x/mcp', { method: 'GET' });
    h.advance(50); // stream lived 50ms
  }
  assert.deepEqual(h.sleeps, [1_000, 2_000, 4_000, 8_000, 8_000, 8_000]);
  assert.equal(h.governor.consecutiveShortStreams, 6);
});

test('a stream that stays up resets the throttle', async () => {
  const h = harness({ minHealthyLifetimeMs: 30_000 });
  await h.fetch('http://x/mcp', { method: 'GET' });
  h.advance(10);
  await h.fetch('http://x/mcp', { method: 'GET' });
  h.advance(10);
  await h.fetch('http://x/mcp', { method: 'GET' });
  assert.deepEqual(h.sleeps, [1_000, 2_000]);

  h.advance(30_000); // this one stayed up
  await h.fetch('http://x/mcp', { method: 'GET' });
  assert.deepEqual(h.sleeps, [1_000, 2_000], 'no delay after a healthy stream');
  assert.equal(h.governor.consecutiveShortStreams, 0);

  h.advance(10);
  await h.fetch('http://x/mcp', { method: 'GET' });
  assert.deepEqual(h.sleeps, [1_000, 2_000, 1_000], 'backoff starts again from the initial delay');
});

test('requests that are not a stream open are never delayed or counted', async () => {
  const h = harness();
  await h.fetch('http://x/mcp', { method: 'GET' });
  for (let i = 0; i < 5; i++) await h.fetch('http://x/mcp', { method: 'POST', body: '{}' });
  await h.fetch('http://x/mcp', { method: 'DELETE' });
  assert.deepEqual(h.sleeps, []);
  assert.equal(h.governor.consecutiveShortStreams, 0);
  assert.equal(h.calls.length, 7);
});

test('a request with no init, or a lower-case method, counts as a stream open', async () => {
  const h = harness();
  await h.fetch('http://x/mcp');
  await h.fetch('http://x/mcp', { method: 'get' });
  assert.deepEqual(h.sleeps, [1_000]);
});

test('the delay is abandoned when the transport aborts', async () => {
  const governor = new StreamGovernor('abort', { initialDelayMs: 60_000 });
  let fetched = 0;
  const wrapped = governor.wrap(async () => {
    fetched += 1;
    return new Response(null, { status: 200 });
  });
  await wrapped('http://x/mcp', { method: 'GET' });
  const controller = new AbortController();
  const pending = wrapped('http://x/mcp', { method: 'GET', signal: controller.signal });
  controller.abort(new Error('closed'));
  await assert.rejects(pending, /closed/);
  assert.equal(fetched, 1, 'the held stream open must not be sent after abort');
});

test('abortableSleep resolves, and rejects for an already-aborted signal', async () => {
  await abortableSleep(1);
  await abortableSleep(1, null);
  await abortableSleep(1, new AbortController().signal);
  await assert.rejects(abortableSleep(60_000, AbortSignal.abort(new Error('gone'))), /gone/);
});

// ---------------------------------------------------------------------------
// Resumed POST responses: a GET that finishes a tool call must not wait behind
// the standalone reopen throttle.
// ---------------------------------------------------------------------------

/**
 * Like the fixture above, but `tools/list` is answered with an event stream
 * that sends only a priming event and closes. The result is delivered on the
 * GET that resumes it (Last-Event-ID = the priming id). Standalone GETs still
 * close at once.
 */
function startResumingFixture(): Promise<{ url: string; resumes: () => number; close: () => Promise<void> }> {
  let resumes = 0;
  const pending = new Map<string, number>();
  let seq = 0;
  const server = http.createServer((req, res) => {
    if (req.method === 'GET') {
      const lastEventId = req.headers['last-event-id'];
      const requestId = typeof lastEventId === 'string' ? pending.get(lastEventId) : undefined;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      if (requestId !== undefined) {
        resumes += 1;
        pending.delete(lastEventId as string);
        const message = JSON.stringify({ jsonrpc: '2.0', id: requestId, result: { tools: [] } });
        res.end(`id: done-${requestId}\ndata: ${message}\n\n`);
        return;
      }
      res.end('retry: 10\n\n');
      return;
    }
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      const msg = JSON.parse(body) as { id?: number; method: string };
      if (msg.id === undefined) {
        res.writeHead(202).end();
        return;
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '0' } },
          }),
        );
        return;
      }
      const primingId = `prime-${++seq}`;
      pending.set(primingId, msg.id);
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.end(`id: ${primingId}\nretry: 10\ndata:\n\n`);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        url: `http://127.0.0.1:${port}/mcp`,
        resumes: () => resumes,
        close: () =>
          new Promise<void>((done) => {
            server.closeAllConnections();
            server.close(() => done());
          }),
      });
    });
  });
}

test('RemoteProxy finishes a resumed tool-list response without waiting on the reopen throttle', async () => {
  const fixture = await startResumingFixture();
  const proxy = new RemoteProxy();
  try {
    proxy.registerServer({
      id: 'resuming',
      name: 'Resuming',
      type: 'remote',
      access: 'read',
      category: 'code',
      endpoint: fixture.url,
    });
    // Connecting opens the standalone stream, which closes at once, so the
    // governor is already counting short-lived streams when the tool-list
    // response is resumed a few milliseconds later.
    const started = Date.now();
    await proxy.listTools('resuming');
    const elapsed = Date.now() - started;

    assert.equal(fixture.resumes(), 1, 'the tool-list response must have been resumed over GET');
    // Treated as a standalone reopen, this resume would wait 1s or more.
    assert.ok(elapsed < 800, `resumed tool-list took ${elapsed}ms`);
  } finally {
    await proxy.shutdown();
    await fixture.close();
  }
});

function sse(text: string, contentType = 'text/event-stream'): Response {
  return new Response(text, { status: 200, headers: { 'Content-Type': contentType } });
}

/** A harness whose base fetch replies from a queue, so each call's response can be scripted. */
function scripted(options: { resumeTtlMs?: number } = {}) {
  let clock = 0;
  const sleeps: number[] = [];
  const replies: Array<Response | Error> = [];
  const governor = new StreamGovernor('unit', {
    ...options,
    now: () => clock,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock += ms;
    },
  });
  const fetch = governor.wrap(async () => {
    const reply = replies.shift() ?? new Response(null, { status: 200 });
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const get = (lastEventId?: string) =>
    fetch('http://x/mcp', { method: 'GET', headers: lastEventId ? { 'Last-Event-ID': lastEventId } : {} });
  const post = async (reply: Response) => {
    replies.push(reply);
    const res = await fetch('http://x/mcp', { method: 'POST', body: '{}' });
    return { res, text: await res.text() };
  };
  /** Drive the standalone throttle up: `n` short-lived standalone opens. */
  const shortStandaloneOpens = async (n: number) => {
    for (let i = 0; i < n; i++) {
      await get();
      clock += 10;
    }
  };
  return { governor, get, post, replies, sleeps, shortStandaloneOpens, advance: (ms: number) => (clock += ms) };
}

test('a GET resuming a POST response is not delayed and does not touch the standalone streak', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(4); // sleeps 1s, 2s, 4s
  const { text } = await h.post(sse('id: p1\ndata:\n\n'));
  assert.equal(text, 'id: p1\ndata:\n\n', 'the response body must pass through unchanged');

  const before = [...h.sleeps];
  const streak = h.governor.consecutiveShortStreams;
  await h.get('p1');
  assert.deepEqual(h.sleeps, before, 'the resume must not sleep');
  assert.equal(h.governor.consecutiveShortStreams, streak);

  h.advance(10);
  await h.get();
  assert.equal(h.sleeps.at(-1), 8_000, 'the next standalone reopen is still throttled, from where it left off');
});

test('a resume that makes no progress can be retried with the same id, a bounded number of times', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(2);
  await h.post(sse('id: p1\ndata:\n\n'));
  const before = h.sleeps.length;

  // A heartbeat-only stream, a failed fetch, an error status, a non-stream reply: none carries a newer id.
  h.replies.push(sse(': keep-alive\n\n'));
  await (await h.get('p1')).text();
  h.replies.push(new Error('socket hang up'));
  await assert.rejects(h.get('p1'), /socket hang up/);
  h.replies.push(new Response('busy', { status: 503 }));
  await h.get('p1');
  await h.get('p1');
  assert.equal(h.sleeps.length, before, 'four GETs with the same id pass undelayed');

  h.advance(10);
  await h.get('p1');
  assert.equal(h.sleeps.length, before + 1, 'the fifth is treated as a standalone reopen');
});

test('a newer id on the resumed stream supersedes the id it was resumed from', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(2);
  await h.post(sse('id: p1\ndata:\n\n'));
  h.replies.push(sse('id: p2\ndata: {}\n\n'));
  await (await h.get('p1')).text();
  assert.equal(h.governor.resumableIdCount, 1, 'p1 was replaced by p2');

  const before = h.sleeps.length;
  h.advance(10);
  await h.get('p1');
  assert.equal(h.sleeps.length, before + 1, 'p1 no longer resumes anything');
});

test('a GET with a Last-Event-ID that no POST stream produced is throttled', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(2);
  const before = h.sleeps.length;
  await h.get('standalone-7');
  assert.equal(h.sleeps.length, before + 1);
});

test('a response resumed more than once keeps passing', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(3);
  await h.post(sse('id: p1\ndata:\n\n'));
  const before = [...h.sleeps];

  h.replies.push(sse('id: p2\ndata:\n\n')); // the resumed stream closes again before the result
  await (await h.get('p1')).text();
  await h.get('p2');
  assert.deepEqual(h.sleeps, before);
});

test('only the last id of a stream is resumable, across chunk and line-ending boundaries', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(2);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const part of ['id: a\r\ndata: 1\r\n\r\ni', 'd:b\rdata: 2\r\r', 'id: c\n\n']) controller.enqueue(encoder.encode(part));
      controller.close();
    },
  });
  await h.post(new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream; charset=utf-8' } }));

  const before = h.sleeps.length;
  h.advance(10);
  await h.get('a');
  h.advance(10);
  await h.get('b');
  assert.equal(h.sleeps.length, before + 2, 'earlier ids of the stream are not resumable');
  h.advance(10);
  await h.get('c');
  assert.equal(h.sleeps.length, before + 2, 'the last id is');
});

test('an empty id line clears the stream id, and an id containing NUL is ignored', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(2);
  await h.post(sse('id: p1\ndata: x\n\nid\ndata: y\n\n'));
  await h.post(sse('id: q1\ndata: x\n\nid: bad\0id\ndata: y\n\n'));

  const before = h.sleeps.length;
  h.advance(10);
  await h.get('p1');
  assert.equal(h.sleeps.length, before + 1, 'p1 was cleared by the empty id');
  h.advance(10);
  await h.get('q1');
  assert.equal(h.sleeps.length, before + 1, 'q1 stays the last id; the NUL id was ignored');
});

test('a resumable id expires', async () => {
  const h = scripted({ resumeTtlMs: 1_000 });
  await h.shortStandaloneOpens(2);
  await h.post(sse('id: p1\ndata:\n\n'));
  h.advance(1_000);
  const before = h.sleeps.length;
  await h.get('p1');
  assert.equal(h.sleeps.length, before + 1);
});

test('a response still in flight is resumed undelayed however many other responses arrive', async () => {
  const h = scripted();
  await h.shortStandaloneOpens(4);
  await h.post(sse('id: in-flight\ndata:\n\n'));
  for (let i = 0; i < 1_000; i++) await h.post(sse(`id: other-${i}\ndata:\n\n`));
  assert.equal(h.governor.resumableIdCount, 1_001);

  const before = [...h.sleeps];
  await h.get('in-flight');
  assert.deepEqual(h.sleeps, before, 'the resume must not sleep');

  h.advance(10);
  await h.get();
  assert.equal(h.sleeps.at(-1), 8_000, 'standalone reopens are still throttled');
});

test('expired resumable ids are released as new ones arrive', async () => {
  const h = scripted({ resumeTtlMs: 1_000 });
  for (let i = 0; i < 50; i++) await h.post(sse(`id: old-${i}\ndata:\n\n`));
  assert.equal(h.governor.resumableIdCount, 50);

  h.advance(1_000);
  await h.post(sse('id: fresh\ndata:\n\n'));
  assert.equal(h.governor.resumableIdCount, 1);
});

test('responses that are not event streams are returned untouched', async () => {
  const h = scripted();
  const json = sse('{"id":"not-an-event-id"}', 'application/json');
  const { res } = await h.post(json);
  assert.equal(res, json);

  const empty = new Response(null, { status: 202 });
  const second = await h.post(empty);
  assert.equal(second.res, empty);

  const noBody = new Response(null, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  const third = await h.post(noBody);
  assert.equal(third.res, noBody);
});
