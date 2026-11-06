import type { HttpDeps } from '../src/http.js';

export interface Recorded {
  method: string;
  url: string;
  headers: Headers;
  body?: Uint8Array;
}

/** Fake fetch: routes every request to `handler` and records it. Sleeps are recorded, not slept. */
export function fakeHttp(handler: (req: Recorded) => Response | Promise<Response>) {
  const calls: Recorded[] = [];
  const sleeps: number[] = [];
  const deps: HttpDeps = {
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      let body: Uint8Array | undefined;
      if (init?.body instanceof Uint8Array) body = init.body;
      else if (typeof init?.body === 'string') body = new TextEncoder().encode(init.body);
      else if (init?.body instanceof URLSearchParams) body = new TextEncoder().encode(init.body.toString());
      const rec: Recorded = { method: init?.method ?? 'GET', url, headers: new Headers(init?.headers), body };
      calls.push(rec);
      return handler(rec);
    }) as typeof fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
  };
  return { deps, calls, sleeps };
}

export const json = (data: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(data), { ...init, headers: { 'content-type': 'application/json', ...(init.headers as Record<string, string>) } });

export const text = (s: string) => new TextDecoder().decode(new TextEncoder().encode(s));

export function streamOf(...chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(c) {
      for (const ch of chunks) c.enqueue(ch);
      c.close();
    },
  });
}

/** Smallest valid ZIP: just an end-of-central-directory record. */
export function emptyZip(padding = 0): Uint8Array {
  const out = new Uint8Array(padding + 22);
  new DataView(out.buffer).setUint32(padding, 0x06054b50, true);
  return out;
}
