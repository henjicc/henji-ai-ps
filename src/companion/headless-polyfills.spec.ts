import { describe, expect, it, vi } from "vitest";
import {
  base64ToBytes,
  bytesToBase64,
  installHeadlessPolyfills,
  type NativeHostBridge,
} from "./headless-polyfills";
import {
  buildCompanionHistoryAssetUrl,
  isNativeHistoryAssetUrl,
  parseNativeHistoryAssetFile,
  setNativeHistoryAssetMode,
} from "./net-proxy";

function createMockNative(): NativeHostBridge & {
  fetchStarts: Array<{ reqId: number; spec: Record<string, unknown> }>;
  fetchAborts: number[];
  wsConnects: Array<{ wsId: number; url: string }>;
  wsSends: Array<{ wsId: number; data: string; isBinary: boolean }>;
  flushed: Array<{ reqId: number; ok: boolean }>;
} {
  const fetchStarts: Array<{ reqId: number; spec: Record<string, unknown> }> = [];
  const fetchAborts: number[] = [];
  const wsConnects: Array<{ wsId: number; url: string }> = [];
  const wsSends: Array<{ wsId: number; data: string; isBinary: boolean }> = [];
  const flushed: Array<{ reqId: number; ok: boolean }> = [];
  return {
    fetchStarts,
    fetchAborts,
    wsConnects,
    wsSends,
    flushed,
    log: () => {},
    nowMs: () => 1234.5,
    setTimer: () => {},
    clearTimer: () => {},
    randomBytesBase64: (n: number) =>
      bytesToBase64(Uint8Array.from({ length: n }, (_, i) => (i * 37) & 0xff)),
    desktopCall: () => {},
    postToUI: () => {},
    fetchStart: (reqId, specJson) => {
      fetchStarts.push({ reqId, spec: JSON.parse(specJson) });
    },
    fetchAbort: (reqId) => fetchAborts.push(reqId),
    wsConnect: (wsId, url) => wsConnects.push({ wsId, url }),
    wsSend: (wsId, data, isBinary) => wsSends.push({ wsId, data, isBinary }),
    wsClose: () => {},
    decodeImage: () => {},
    notifyBoot: () => {},
    notifyFlushDone: (reqId, ok) => flushed.push({ reqId, ok }),
  };
}

describe("headless-polyfills", () => {
  it("round-trips base64 including 1-byte, 2-byte, and 3-byte padding boundaries", () => {
    for (const sample of [
      new Uint8Array([]),
      new Uint8Array([0x01]),
      new Uint8Array([0x01, 0xff]),
      new Uint8Array([0xde, 0xad, 0xbe]),
      new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    ]) {
      const encoded = bytesToBase64(sample);
      expect(Array.from(base64ToBytes(encoded))).toEqual(Array.from(sample));
    }
  });

  it("streams SSE fetch responses via ReadableStream + TextDecoderStream and supports AbortSignal", async () => {
    const sandbox: Record<string, unknown> = {};
    const mock = createMockNative();
    installHeadlessPolyfills(sandbox, mock);
    const events = sandbox.__HOST_EVENTS__ as typeof globalThis.__HOST_EVENTS__;
    const fetchFn = sandbox.fetch as (
      url: string,
      init?: Record<string, unknown>,
    ) => Promise<{
      status: number;
      url: string;
      body: { pipeThrough: (t: unknown) => AsyncIterable<string> };
    }>;
    const TextDecoderStreamCtor = sandbox.TextDecoderStream as new () => unknown;
    const AbortControllerCtor = sandbox.AbortController as new () => {
      signal: unknown;
      abort: () => void;
    };

    const p = fetchFn("https://api.example.com/v1/stream", { method: "POST", body: "hello" });
    await Promise.resolve();
    expect(mock.fetchStarts).toHaveLength(1);
    const reqId = mock.fetchStarts[0].reqId;

    events.onFetchHead(
      reqId,
      200,
      "OK",
      "https://api.example.com/v1/stream",
      JSON.stringify({ "content-type": "text/event-stream" }),
    );
    const resp = await p;
    expect(resp.status).toBe(200);

    const enc = new (sandbox.TextEncoder as new () => { encode: (s: string) => Uint8Array })();
    events.onFetchChunk(reqId, bytesToBase64(enc.encode("data: 你好\n\n")));
    events.onFetchChunk(reqId, bytesToBase64(enc.encode("data: 世界\n\n")));
    events.onFetchEnd(reqId, "", "");

    const chunks: string[] = [];
    for await (const text of resp.body.pipeThrough(new TextDecoderStreamCtor())) {
      chunks.push(text);
    }
    expect(chunks.join("")).toBe("data: 你好\n\ndata: 世界\n\n");

    // Abort in-flight request
    const ac = new AbortControllerCtor();
    const p2 = fetchFn("https://api.example.com/slow", { signal: ac.signal });
    await Promise.resolve();
    ac.abort();
    await expect(p2).rejects.toMatchObject({ name: "AbortError" });
    expect(mock.fetchAborts).toContain(mock.fetchStarts[1].reqId);
  });

  it("bridges Blob URLs, FormData multipart, WebSocket binary/text, and theme notifications", async () => {
    const sandbox: Record<string, unknown> = {};
    const mock = createMockNative();
    const env = installHeadlessPolyfills(sandbox, mock);
    const events = sandbox.__HOST_EVENTS__ as typeof globalThis.__HOST_EVENTS__;
    const URLCtor = sandbox.URL as {
      createObjectURL: (b: unknown) => string;
      revokeObjectURL: (u: string) => void;
    };
    const BlobCtor = sandbox.Blob as new (parts: unknown[], opts?: { type?: string }) => unknown;
    const FormDataCtor = sandbox.FormData as new () => {
      append: (k: string, v: unknown, f?: string) => void;
      _encodeMultipart: () => { contentType: string; bytes: Uint8Array };
    };
    const WSCtor = sandbox.WebSocket as new (url: string) => {
      binaryType: string;
      readyState: number;
      onmessage: ((ev: { data: unknown }) => void) | null;
      send: (d: unknown) => void;
    };

    const blob = new BlobCtor([new Uint8Array([1, 2, 3])], { type: "image/png" });
    const blobUrl = URLCtor.createObjectURL(blob);
    expect(env.blobStore.get(blobUrl)?.bytes).toEqual(new Uint8Array([1, 2, 3]));
    const fetchFn = sandbox.fetch as (u: string) => Promise<{ bytes: () => Promise<Uint8Array> }>;
    const res = await fetchFn(blobUrl);
    expect(Array.from(await res.bytes())).toEqual([1, 2, 3]);
    URLCtor.revokeObjectURL(blobUrl);
    expect(env.blobStore.has(blobUrl)).toBe(false);

    const fd = new FormDataCtor();
    fd.append("prompt", "cat");
    fd.append("image", blob, "ref.png");
    const mp = fd._encodeMultipart();
    expect(mp.contentType).toContain("multipart/form-data; boundary=");

    const ws = new WSCtor("ws://127.0.0.1:8188/ws");
    ws.binaryType = "arraybuffer";
    const received: unknown[] = [];
    ws.onmessage = (ev) => received.push(ev.data);
    events.onWsOpen(mock.wsConnects[0].wsId, "");
    ws.send("ping");
    ws.send(new Uint8Array([9, 8]));
    expect(mock.wsSends).toEqual([
      { wsId: mock.wsConnects[0].wsId, data: "ping", isBinary: false },
      { wsId: mock.wsConnects[0].wsId, data: bytesToBase64(new Uint8Array([9, 8])), isBinary: true },
    ]);
    events.onWsMessage(mock.wsConnects[0].wsId, bytesToBase64(new Uint8Array([7, 6])), true);
    expect(received[0]).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(received[0] as ArrayBuffer))).toEqual([7, 6]);

    const onTheme = vi.fn();
    const doc = sandbox.document as {
      theme: {
        getCurrent: () => string;
        onUpdated: { addListener: (cb: () => void) => void };
      };
    };
    doc.theme.onUpdated.addListener(onTheme);
    env.setTheme("light");
    expect(doc.theme.getCurrent()).toBe("light");
    expect(onTheme).toHaveBeenCalledTimes(1);
  });

  it("builds and parses henji-asset://history URLs in native history asset mode", () => {
    setNativeHistoryAssetMode(true);
    try {
      const url = buildCompanionHistoryAssetUrl("task_123.png", {
        maxEdge: 256,
        expectedWidth: 1024,
        expectedHeight: 768,
      });
      expect(url).toBe(
        "henji-asset://history/task_123.png?maxEdge=256&expectedW=1024&expectedH=768",
      );
      expect(isNativeHistoryAssetUrl(url!)).toBe(true);
      expect(parseNativeHistoryAssetFile(url!)).toBe("task_123.png");
      expect(parseNativeHistoryAssetFile("henji-asset://history/../secret")).toBeNull();
    } finally {
      setNativeHistoryAssetMode(false);
    }
  });
});
