import { log } from './logger.js';

/**
 * Throttles how fast a remote backend's standalone event stream is reopened.
 *
 * Why this exists. After the initialize handshake, the MCP SDK's
 * StreamableHTTPClientTransport opens a GET event stream to listen for
 * server-initiated messages. When that stream ends cleanly, SDK 1.29.0 reopens
 * it and restarts its attempt counter at zero every time, so `maxRetries` never
 * applies and the delay never grows: it is the server's `retry:` value if one
 * was sent, otherwise a flat one second. A backend that answers the GET with
 * 200 and closes straight away therefore gets reopened forever, at whatever
 * rate the round trip allows.
 *
 * Measured 2026-11-19: one ch1tty process sent about 6.8 GET /mcp per second
 * (roughly 590,000 requests a day) to a single backend this way, authenticated
 * each time, and was intermittently rate-limited as a result.
 *
 * What it does. It wraps the transport's `fetch`. Requests that are not a
 * stream open pass straight through. A stream open that follows a short-lived
 * stream is delayed, with the delay doubling up to a ceiling. A stream that
 * stays up long enough resets the delay to zero, so a healthy backend never
 * waits. Only the standalone stream is delayed; tool calls are never held.
 *
 * Resumed responses. A backend may answer a POST with an event stream, send a
 * priming event carrying an `id`, and close before the result. The SDK then
 * fetches the rest with a GET carrying that id as Last-Event-ID. That GET is
 * the tail of a tool call, not a standalone reopen, and must not wait. The
 * header alone cannot tell the two apart, because a standalone reopen also
 * sends Last-Event-ID when the backend numbered its events. So the governor
 * notes the last event id seen on every POST response stream, and lets through
 * undelayed a GET whose Last-Event-ID is one of those. The stream such a GET
 * returns is tracked the same way, so a response resumed more than once keeps
 * passing. Standalone streams are not tracked, so their reopens stay throttled.
 * This relies on event ids being unique across a session's streams, as the MCP
 * transport specification asks; a backend that reuses ids could let a
 * standalone reopen through unthrottled, once per reused id.
 */

export type FetchLike = (url: string | URL, init?: RequestInit) => Promise<Response>;

export interface StreamGovernorOptions {
  /** A stream that ends sooner than this counts as short-lived. Default 30s. */
  minHealthyLifetimeMs?: number;
  /** Delay before the first throttled reopen. Default 1s. */
  initialDelayMs?: number;
  /** Ceiling for the delay. Default 60s. */
  maxDelayMs?: number;
  /** Multiplier applied per consecutive short-lived stream. Default 2. */
  growFactor?: number;
  /** How long a POST stream's last event id stays valid for an undelayed resume. Default 5 min. */
  resumeTtlMs?: number;
  /** Most resumable ids remembered at once; the oldest is dropped first. Default 256. */
  maxResumableIds?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<void>;
}

const DEFAULTS = {
  minHealthyLifetimeMs: 30_000,
  initialDelayMs: 1_000,
  maxDelayMs: 60_000,
  growFactor: 2,
  resumeTtlMs: 300_000,
  maxResumableIds: 256,
};

/** Resolves after `ms`, or rejects as soon as `signal` aborts. */
export function abortableSleep(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (!signal) return new Promise<void>((resolve) => setTimeout(resolve, ms));
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isStreamOpen(init?: RequestInit): boolean {
  return (init?.method ?? 'GET').toUpperCase() === 'GET';
}

export class StreamGovernor {
  private readonly minHealthyLifetimeMs: number;
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private readonly growFactor: number;
  private readonly resumeTtlMs: number;
  private readonly maxResumableIds: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number, signal?: AbortSignal | null) => Promise<void>;

  private lastOpenAt: number | undefined;
  private shortStreak = 0;
  /** Last event id of each tracked response stream, mapped to when it stops being valid. */
  private readonly resumable = new Map<string, number>();

  constructor(
    private readonly serverId: string,
    options: StreamGovernorOptions = {},
  ) {
    this.minHealthyLifetimeMs = options.minHealthyLifetimeMs ?? DEFAULTS.minHealthyLifetimeMs;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULTS.initialDelayMs;
    this.maxDelayMs = options.maxDelayMs ?? DEFAULTS.maxDelayMs;
    this.growFactor = options.growFactor ?? DEFAULTS.growFactor;
    this.resumeTtlMs = options.resumeTtlMs ?? DEFAULTS.resumeTtlMs;
    this.maxResumableIds = options.maxResumableIds ?? DEFAULTS.maxResumableIds;
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? abortableSleep;
  }

  /**
   * The delay to apply before the stream open that is about to happen.
   * Advances the short-lived-stream count, so call it once per open.
   */
  nextDelayMs(): number {
    const sinceLastOpen = this.lastOpenAt === undefined ? undefined : this.now() - this.lastOpenAt;
    const previousWasShort = sinceLastOpen !== undefined && sinceLastOpen < this.minHealthyLifetimeMs;

    if (!previousWasShort) {
      if (this.shortStreak > 0) {
        log.info(`Event stream stayed up; reopen throttle cleared`, this.serverId);
      }
      this.shortStreak = 0;
      return 0;
    }

    this.shortStreak += 1;
    if (this.shortStreak === 1) {
      log.warn(
        `Event stream ended after ${sinceLastOpen}ms; throttling reopen attempts (max ${this.maxDelayMs}ms)`,
        this.serverId,
      );
    }
    return Math.min(this.initialDelayMs * this.growFactor ** (this.shortStreak - 1), this.maxDelayMs);
  }

  /** Consecutive short-lived streams seen so far. Exposed for status and tests. */
  get consecutiveShortStreams(): number {
    return this.shortStreak;
  }

  /** True, once, if `lastEventId` is the last id seen on a tracked response stream. */
  private takeResumable(lastEventId: string): boolean {
    const expiresAt = this.resumable.get(lastEventId);
    if (expiresAt === undefined) return false;
    this.resumable.delete(lastEventId);
    return this.now() < expiresAt;
  }

  private rememberResumable(id: string, previous: string | undefined): void {
    if (previous !== undefined) this.resumable.delete(previous);
    this.resumable.delete(id);
    this.resumable.set(id, this.now() + this.resumeTtlMs);
    if (this.resumable.size > this.maxResumableIds) {
      // Map iterates in insertion order, so the first key is the oldest.
      this.resumable.delete(this.resumable.keys().next().value as string);
    }
  }

  /**
   * If `response` is an event stream, returns an equivalent response whose body
   * is passed through unchanged while its event ids are noted. Anything else is
   * returned as is.
   */
  private trackResumable(response: Response): Response {
    const contentType = response.headers.get('content-type') ?? '';
    if (!response.body || !contentType.includes('text/event-stream')) return response;

    const decoder = new TextDecoder();
    let partialLine = '';
    let lastId: string | undefined;
    const noteLine = (line: string): void => {
      if (line !== 'id' && !line.startsWith('id:')) return;
      const value = line.slice(3).replace(/^ /, '');
      // Per the event stream format: an id containing NUL is ignored.
      if (value.includes('\0')) return;
      if (value === '') {
        if (lastId !== undefined) this.resumable.delete(lastId);
        lastId = undefined;
        return;
      }
      this.rememberResumable(value, lastId);
      lastId = value;
    };
    const scan = new TransformStream<Uint8Array, Uint8Array>({
      transform: (chunk, controller) => {
        controller.enqueue(chunk);
        const lines = (partialLine + decoder.decode(chunk, { stream: true })).split(/\r\n|\n|\r/);
        partialLine = lines.pop() as string;
        for (const line of lines) noteLine(line);
      },
    });
    return new Response(response.body.pipeThrough(scan), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  }

  /** A `fetch` that delays standalone stream opens as described above and passes everything else through. */
  wrap(baseFetch: FetchLike = fetch): FetchLike {
    return async (url, init) => {
      if (!isStreamOpen(init)) return this.trackResumable(await baseFetch(url, init));

      const lastEventId = new Headers(init?.headers).get('last-event-id');
      if (lastEventId !== null && this.takeResumable(lastEventId)) {
        return this.trackResumable(await baseFetch(url, init));
      }

      const delay = this.nextDelayMs();
      if (delay > 0) await this.sleep(delay, init?.signal);
      this.lastOpenAt = this.now();
      return baseFetch(url, init);
    };
  }
}
