type HeadersInitLike =
  | HeadersInit
  | Record<string, string | readonly string[]>
  | undefined;

export interface SmokeTransportCall {
  kind: string;
  method: string;
  url: string;
  aborted: boolean;
}

export interface SmokeTransportSnapshot {
  totalCalls: number;
  calls: SmokeTransportCall[];
  kiePolls: number;
  uploads: number;
  abortedRequests: number;
  llmUtf8SplitFrames: number;
  unexpectedRequests: number;
}

export interface ScriptedSmokeTransport {
  fetch(url: string, init?: RequestInit): Promise<Response>;
  snapshot(): SmokeTransportSnapshot;
  assertGenerationComplete(): SmokeTransportSnapshot;
  assertLlmComplete(): SmokeTransportSnapshot;
}

interface ResponseLikeOptions {
  status?: number;
  json?: unknown;
  text?: string;
  body?: { getReader(): { read(): Promise<IteratorResult<Uint8Array>> } };
  contentType?: string;
}

const KIE_CREATE_URL = "https://api.kie.ai/api/v1/jobs/createTask";
const KIE_STATUS_PREFIX = "https://api.kie.ai/api/v1/jobs/recordInfo?";
const FAL_INITIATE_URL =
  "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3";
const FAL_QUEUE_URL = "https://queue.fal.run/fal-ai/bria/eraser";
const FAL_STATUS_URL =
  "https://queue.fal.run/fal-ai/bria/eraser/requests/fal-smoke/status";
const FAL_RESULT_URL =
  "https://queue.fal.run/fal-ai/bria/eraser/requests/fal-smoke";
export const LLM_FIXTURE_BASE_URL = "https://uxp-smoke.invalid";
const LLM_URL = `${LLM_FIXTURE_BASE_URL}/v1/chat/completions`;

function fail(message: string): never {
  throw new Error(`UXP in-memory fixture: ${message}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) fail(message);
}

function methodOf(init?: RequestInit): string {
  return String(init?.method ?? "GET").toUpperCase();
}

function headerEntries(headers: HeadersInitLike): Array<[string, string]> {
  if (!headers) return [];
  if (Array.isArray(headers)) {
    return headers.map(([key, value]) => [String(key), String(value)]);
  }
  const candidate = headers as {
    forEach?: (callback: (value: string, key: string) => void) => void;
  };
  if (typeof candidate.forEach === "function") {
    const entries: Array<[string, string]> = [];
    candidate.forEach((value, key) => entries.push([key, value]));
    return entries;
  }
  return Object.entries(
    headers as Record<string, string | readonly string[]>,
  ).map(([key, value]) => [
    key,
    Array.isArray(value) ? value.join(", ") : String(value),
  ]);
}

function header(
  init: RequestInit | undefined,
  name: string,
): string | undefined {
  const expected = name.toLowerCase();
  return headerEntries(init?.headers).find(
    ([key]) => key.toLowerCase() === expected,
  )?.[1];
}

function assertHeader(
  init: RequestInit | undefined,
  name: string,
  expected: string,
): void {
  assert(header(init, name) === expected, `${name} header mismatch`);
}

function jsonBody(init?: RequestInit): Record<string, unknown> {
  assert(typeof init?.body === "string", "expected a JSON string request body");
  const parsed: unknown = JSON.parse(init.body);
  assert(
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed),
    "expected a JSON object request body",
  );
  return parsed as Record<string, unknown>;
}

function responseLike(options: ResponseLikeOptions = {}): Response {
  const status = options.status ?? 200;
  const text =
    options.text ??
    (options.json === undefined ? "" : JSON.stringify(options.json));
  const headers = {
    get(name: string) {
      return name.toLowerCase() === "content-type"
        ? (options.contentType ?? "application/json")
        : null;
    },
    forEach(callback: (value: string, key: string) => void) {
      callback(options.contentType ?? "application/json", "content-type");
    },
  };
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 204 ? "No Content" : "OK",
    headers,
    body: options.body ?? null,
    json: async () =>
      options.json === undefined ? JSON.parse(text) : options.json,
    text: async () => text,
  } as unknown as Response;
}

function utf8(input: string): Uint8Array {
  const bytes: number[] = [];
  for (let index = 0; index < input.length; index += 1) {
    let codePoint = input.charCodeAt(index);
    if (
      codePoint >= 0xd800 &&
      codePoint <= 0xdbff &&
      index + 1 < input.length
    ) {
      const low = input.charCodeAt(index + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
        index += 1;
      }
    }
    if (codePoint <= 0x7f) bytes.push(codePoint);
    else if (codePoint <= 0x7ff) {
      bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
    } else if (codePoint <= 0xffff) {
      bytes.push(
        0xe0 | (codePoint >> 12),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (codePoint >> 18),
        0x80 | ((codePoint >> 12) & 0x3f),
        0x80 | ((codePoint >> 6) & 0x3f),
        0x80 | (codePoint & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

function splitUtf8Frame(frame: string, codePoint: string): Uint8Array[] {
  const bytes = utf8(frame);
  const needle = utf8(codePoint);
  let offset = -1;
  outer: for (
    let index = 0;
    index <= bytes.length - needle.length;
    index += 1
  ) {
    for (let part = 0; part < needle.length; part += 1) {
      if (bytes[index + part] !== needle[part]) continue outer;
    }
    offset = index;
    break;
  }
  assert(
    offset >= 0 && needle.length > 1,
    `UTF-8 split marker ${codePoint} missing`,
  );
  return [bytes.slice(0, offset + 1), bytes.slice(offset + 1)];
}

function abortError(): Error {
  const error = new Error("Scripted request aborted");
  error.name = "AbortError";
  return error;
}

function pendingUntilAbort(
  signal: AbortSignal | null | undefined,
  onAbort: () => void,
): Promise<Response> {
  return new Promise((_, reject) => {
    const abort = () => {
      onAbort();
      reject(abortError());
    };
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
  });
}

function streamBody(
  chunks: readonly Uint8Array[],
  signal: AbortSignal | null | undefined,
  waitForAbort: boolean,
  onAbort: () => void,
): {
  getReader(): {
    read(): Promise<IteratorResult<Uint8Array>>;
    cancel(): Promise<void>;
    releaseLock(): void;
  };
} {
  let index = 0;
  return {
    getReader() {
      return {
        async cancel() {
          index = chunks.length;
        },
        releaseLock() {
          return undefined;
        },
        async read() {
          if (waitForAbort) {
            return await new Promise<IteratorResult<Uint8Array>>(
              (_, reject) => {
                const abort = () => {
                  onAbort();
                  reject(abortError());
                };
                if (signal?.aborted) abort();
                else signal?.addEventListener("abort", abort, { once: true });
              },
            );
          }
          const value = chunks[index];
          index += 1;
          return value
            ? { done: false, value }
            : { done: true, value: undefined };
        },
      };
    },
  };
}

function bodyBytes(body: BodyInit | null | undefined): Uint8Array {
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }
  fail("expected binary ArrayBuffer upload body");
}

export function createScriptedSmokeTransport(): ScriptedSmokeTransport {
  const calls: SmokeTransportCall[] = [];
  let kiePolls = 0;
  let uploads = 0;
  let abortedRequests = 0;
  let llmUtf8SplitFrames = 0;
  let unexpectedRequests = 0;

  function record(
    kind: string,
    url: string,
    init?: RequestInit,
  ): SmokeTransportCall {
    const call = { kind, method: methodOf(init), url, aborted: false };
    calls.push(call);
    return call;
  }

  async function fetch(url: string, init?: RequestInit): Promise<Response> {
    if (url === KIE_CREATE_URL) {
      const call = record("kie-create", url, init);
      assert(call.method === "POST", "KIE create must use POST");
      assertHeader(init, "Authorization", "Bearer fixture-kie-key");
      assertHeader(init, "Content-Type", "application/json");
      const body = jsonBody(init);
      const input = body.input as Record<string, unknown> | undefined;
      assert(body.model === "z-image", "KIE model mismatch");
      assert(input?.aspect_ratio === "1:1", "KIE aspect ratio mismatch");
      if (input?.prompt === "abort-me") {
        return pendingUntilAbort(init?.signal, () => {
          call.aborted = true;
          abortedRequests += 1;
        });
      }
      assert(input?.prompt === "UXP SDK smoke", "KIE prompt mismatch");
      return responseLike({
        json: { code: 200, data: { taskId: "kie-smoke-task" } },
      });
    }
    if (url.startsWith(KIE_STATUS_PREFIX)) {
      const call = record("kie-status", url, init);
      assert(call.method === "GET", "KIE status must use GET");
      assertHeader(init, "Authorization", "Bearer fixture-kie-key");
      assert(url.endsWith("taskId=kie-smoke-task"), "KIE task id mismatch");
      kiePolls += 1;
      return responseLike({
        json:
          kiePolls === 1
            ? { code: 200, data: { state: "waiting" } }
            : {
                code: 200,
                data: {
                  state: "success",
                  resultJson: JSON.stringify({
                    resultUrls: ["https://result.fixture/kie-smoke.png"],
                  }),
                },
              },
      });
    }
    if (url === FAL_INITIATE_URL) {
      const call = record("fal-initiate", url, init);
      assert(call.method === "POST", "Fal initiate must use POST");
      assertHeader(init, "Authorization", "Key fixture-fal-key");
      assertHeader(init, "Content-Type", "application/json");
      const body = jsonBody(init);
      uploads += 1;
      const name = uploads === 1 ? "image" : "mask";
      assert(uploads <= 2, "Fal initiated more than two uploads");
      assert(body.content_type === "image/png", "Fal upload MIME mismatch");
      assert(
        body.file_name === `synthetic-${name}.png`,
        "Fal upload filename mismatch",
      );
      return responseLike({
        json: {
          upload_url: `https://upload.fixture/${name}`,
          file_url: `https://files.fixture/${name}.png`,
        },
      });
    }
    if (url.startsWith("https://upload.fixture/")) {
      const call = record("fal-upload", url, init);
      assert(call.method === "PUT", "Fal upload must use PUT");
      assertHeader(init, "Content-Type", "image/png");
      const bytes = bodyBytes(init?.body);
      const png = [137, 80, 78, 71, 13, 10, 26, 10];
      assert(
        png.every((byte, index) => bytes[index] === byte),
        "Fal upload missing PNG signature",
      );
      return responseLike({ status: 204 });
    }
    if (url === FAL_QUEUE_URL) {
      const call = record("fal-queue", url, init);
      assert(call.method === "POST", "Fal queue must use POST");
      assertHeader(init, "Authorization", "Key fixture-fal-key");
      const body = jsonBody(init);
      assert(
        body.image_url === "https://files.fixture/image.png",
        "Fal image URL mismatch",
      );
      assert(
        body.mask_url === "https://files.fixture/mask.png",
        "Fal mask URL mismatch",
      );
      assert(body.mask_type === "manual", "Fal mask type mismatch");
      return responseLike({
        json: {
          request_id: "fal-smoke",
          status_url: FAL_STATUS_URL,
          response_url: FAL_RESULT_URL,
        },
      });
    }
    if (url === FAL_STATUS_URL) {
      const call = record("fal-status", url, init);
      assert(call.method === "GET", "Fal status must use GET");
      assertHeader(init, "Authorization", "Key fixture-fal-key");
      return responseLike({
        json: { status: "COMPLETED", response_url: FAL_RESULT_URL },
      });
    }
    if (url === FAL_RESULT_URL) {
      const call = record("fal-result", url, init);
      assert(call.method === "GET", "Fal result must use GET");
      assertHeader(init, "Authorization", "Key fixture-fal-key");
      return responseLike({
        json: { image: { url: "https://result.fixture/fal-smoke.png" } },
      });
    }
    if (url === LLM_URL) {
      const call = record("llm", url, init);
      assert(call.method === "POST", "LLM completion must use POST");
      assertHeader(init, "Authorization", "Bearer fixture-llm-key");
      assertHeader(init, "Accept", "text/event-stream");
      const body = jsonBody(init);
      assert(body.stream === true, "LLM request must enable streaming");
      const streamOptions = body.stream_options as
        | Record<string, unknown>
        | undefined;
      assert(
        streamOptions?.include_usage === true,
        "LLM request must request usage",
      );
      const waitForAbort = body.model === "smoke-abort";
      if (!waitForAbort) {
        assert(body.model === "smoke-llm", "LLM model mismatch");
      }
      const reasoning = splitUtf8Frame(
        'data: {"choices":[{"delta":{"reasoning_content":"思考🧠"}}]}\n\n',
        "思",
      );
      const text = splitUtf8Frame(
        'data: {"choices":[{"delta":{"content":"你好🌏"}}]}\n\n',
        "🌏",
      );
      llmUtf8SplitFrames += waitForAbort ? 1 : 2;
      const chunks = [
        ...reasoning,
        ...text,
        utf8(
          'data: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\n' +
            'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n' +
            "data: [DONE]\n\n",
        ),
      ];
      return responseLike({
        contentType: "text/event-stream",
        body: streamBody(chunks, init?.signal, waitForAbort, () => {
          call.aborted = true;
          abortedRequests += 1;
        }),
      });
    }
    unexpectedRequests += 1;
    fail(`unknown request ${methodOf(init)} ${url}`);
  }

  function snapshot(): SmokeTransportSnapshot {
    return {
      totalCalls: calls.length,
      calls: calls.map((call) => ({ ...call })),
      kiePolls,
      uploads,
      abortedRequests,
      llmUtf8SplitFrames,
      unexpectedRequests,
    };
  }

  return {
    fetch,
    snapshot,
    assertGenerationComplete() {
      const current = snapshot();
      assert(current.totalCalls === 11, "generation request count must be 11");
      assert(current.kiePolls === 2, "KIE must poll waiting then success");
      assert(current.uploads === 2, "Fal must initiate two uploads");
      assert(
        current.abortedRequests === 1,
        "generation Abort was not observed",
      );
      assert(
        current.unexpectedRequests === 0,
        "generation issued an unknown request",
      );
      return current;
    },
    assertLlmComplete() {
      const current = snapshot();
      assert(current.totalCalls === 2, "LLM request count must be 2");
      assert(current.abortedRequests === 1, "LLM Abort was not observed");
      assert(
        current.llmUtf8SplitFrames === 3,
        "LLM UTF-8 split frame count mismatch",
      );
      assert(current.unexpectedRequests === 0, "LLM issued an unknown request");
      return current;
    },
  };
}
