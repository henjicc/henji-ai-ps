import { randomBytes } from "node:crypto";
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import http from "node:http";
import { resolve } from "node:path";
import process from "node:process";
import { clearTimeout, setImmediate, setTimeout } from "node:timers";
import { fileURLToPath, URL } from "node:url";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const outputRoot = resolve(projectRoot, ".uxp-smoke");
const MAX_BODY_BYTES = 1024 * 1024;

function json(response, status, body) {
  response.writeHead(status, {
    "Access-Control-Allow-Origin": "*",
    "Content-Type": "application/json",
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    if (length > MAX_BODY_BYTES) throw new Error("request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

function targetKind(target) {
  if (target === "https://api.kie.ai/api/v1/jobs/createTask")
    return "kie-create";
  if (target.startsWith("https://api.kie.ai/api/v1/jobs/recordInfo?"))
    return "kie-status";
  if (
    target ===
    "https://rest.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3"
  )
    return "fal-initiate";
  if (target.startsWith("https://upload.fixture/")) return "fal-upload";
  if (target === "https://queue.fal.run/fal-ai/bria/eraser") return "fal-queue";
  if (
    target ===
    "https://queue.fixture/fal-ai/bria/eraser/requests/fal-smoke/status"
  )
    return "fal-status";
  if (target === "https://queue.fixture/fal-ai/bria/eraser/requests/fal-smoke")
    return "fal-result";
  return undefined;
}

function writeSse(response, payload) {
  response.write(`data: ${JSON.stringify(payload)}\n\n`);
}

async function writeSseAcrossUtf8CodePoint(response, payload, codePoint) {
  const frame = Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, "utf8");
  const encodedCodePoint = Buffer.from(codePoint, "utf8");
  const codePointOffset = frame.indexOf(encodedCodePoint);
  if (codePointOffset < 0 || encodedCodePoint.length < 2) {
    throw new Error("UTF-8 split fixture code point is missing");
  }
  const splitOffset = codePointOffset + 1;
  response.write(frame.subarray(0, splitOffset));
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  response.write(frame.subarray(splitOffset));
}

export async function createUxpSmokeFixtureServer(options = {}) {
  const nonce = options.nonce ?? randomBytes(18).toString("hex");
  const calls = [];
  let unexpectedRequests = 0;
  let kiePolls = 0;
  let kieCreates = 0;
  const pollsByKieTask = new Map();
  let uploads = 0;
  let abortedRequests = 0;
  let llmUtf8SplitFrames = 0;
  let evidence;

  const server = http.createServer(async (request, response) => {
    response.setHeader("Access-Control-Allow-Origin", "*");
    response.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization",
    );
    response.setHeader(
      "Access-Control-Allow-Methods",
      "GET, POST, PUT, OPTIONS",
    );
    if (request.method === "OPTIONS") {
      response.writeHead(204);
      response.end();
      return;
    }

    const requestUrl = new URL(request.url ?? "/", "http://127.0.0.1");
    const prefix = `/${nonce}`;
    if (!requestUrl.pathname.startsWith(`${prefix}/`)) {
      unexpectedRequests += 1;
      json(response, 403, { error: "invalid smoke nonce" });
      return;
    }

    try {
      if (
        requestUrl.pathname === `${prefix}/health` &&
        request.method === "GET"
      ) {
        json(response, 200, { ok: true, nonce });
        return;
      }

      if (
        requestUrl.pathname === `${prefix}/evidence` &&
        request.method === "POST"
      ) {
        const parsed = JSON.parse((await readBody(request)).toString("utf8"));
        evidence = { ...parsed, fixtureServer: snapshot() };
        await options.onEvidence?.(evidence);
        json(response, 200, { persisted: true, fixtureServer: snapshot() });
        return;
      }

      if (
        requestUrl.pathname === `${prefix}/v1/chat/completions` &&
        request.method === "POST"
      ) {
        const body = JSON.parse((await readBody(request)).toString("utf8"));
        calls.push({ kind: "llm", method: request.method, model: body.model });
        response.writeHead(200, {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "Content-Type": "text/event-stream",
        });
        await writeSseAcrossUtf8CodePoint(
          response,
          { choices: [{ delta: { reasoning_content: "思考🧠" } }] },
          "思",
        );
        llmUtf8SplitFrames += 1;
        if (body.model === "smoke-abort") {
          const timer = setTimeout(() => response.end(), 10_000);
          response.on("close", () => {
            clearTimeout(timer);
            if (!response.writableEnded) abortedRequests += 1;
          });
          return;
        }
        await writeSseAcrossUtf8CodePoint(
          response,
          { choices: [{ delta: { content: "你好🌏" } }] },
          "🌏",
        );
        llmUtf8SplitFrames += 1;
        writeSse(response, {
          choices: [],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        });
        writeSse(response, { choices: [{ delta: {}, finish_reason: "stop" }] });
        response.end("data: [DONE]\n\n");
        return;
      }

      if (requestUrl.pathname !== `${prefix}/proxy`) {
        unexpectedRequests += 1;
        json(response, 404, { error: "unknown smoke endpoint" });
        return;
      }

      const target = requestUrl.searchParams.get("target") ?? "";
      const kind = targetKind(target);
      if (!kind) {
        unexpectedRequests += 1;
        json(response, 403, { error: "target not allowlisted" });
        return;
      }
      const body = await readBody(request);
      calls.push({ kind, method: request.method, target, bytes: body.length });

      if (kind === "kie-create") {
        const parsed = JSON.parse(body.toString("utf8"));
        if (parsed.input?.prompt === "abort-me") {
          const timer = setTimeout(
            () =>
              json(response, 200, { code: 200, data: { taskId: "too-late" } }),
            10_000,
          );
          response.on("close", () => {
            clearTimeout(timer);
            if (!response.writableEnded) abortedRequests += 1;
          });
          return;
        }
        kieCreates += 1;
        json(response, 200, {
          code: 200,
          data: { taskId: `kie-smoke-task-${kieCreates}` },
        });
        return;
      }
      if (kind === "kie-status") {
        kiePolls += 1;
        const taskId = new URL(target).searchParams.get("taskId") ?? "missing";
        const taskPolls = (pollsByKieTask.get(taskId) ?? 0) + 1;
        pollsByKieTask.set(taskId, taskPolls);
        json(
          response,
          200,
          taskPolls === 1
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
        );
        return;
      }
      if (kind === "fal-initiate") {
        uploads += 1;
        const name = uploads % 2 === 1 ? "image" : "mask";
        json(response, 200, {
          upload_url: `https://upload.fixture/${name}`,
          file_url: `https://files.fixture/${name}.png`,
        });
        return;
      }
      if (kind === "fal-upload") {
        const png = [137, 80, 78, 71, 13, 10, 26, 10];
        if (
          request.method !== "PUT" ||
          png.some((byte, index) => body[index] !== byte)
        ) {
          json(response, 400, { error: "invalid synthetic PNG upload" });
          return;
        }
        response.writeHead(204, { "Access-Control-Allow-Origin": "*" });
        response.end();
        return;
      }
      if (kind === "fal-queue") {
        json(response, 200, {
          request_id: "fal-smoke",
          status_url:
            "https://queue.fixture/fal-ai/bria/eraser/requests/fal-smoke/status",
          response_url:
            "https://queue.fixture/fal-ai/bria/eraser/requests/fal-smoke",
        });
        return;
      }
      if (kind === "fal-status") {
        json(response, 200, {
          status: "COMPLETED",
          response_url:
            "https://queue.fixture/fal-ai/bria/eraser/requests/fal-smoke",
        });
        return;
      }
      json(response, 200, {
        image: { url: "https://result.fixture/fal-smoke.png" },
      });
    } catch (error) {
      unexpectedRequests += 1;
      json(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  });

  function snapshot() {
    return {
      totalCalls: calls.length,
      calls: calls.map(({ kind, method }) => ({ kind, method })),
      kiePolls,
      uploads,
      abortedRequests,
      llmUtf8SplitFrames,
      unexpectedRequests,
    };
  }

  await new Promise((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolvePromise);
  });
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("fixture server has no TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    nonce,
    snapshot,
    getEvidence: () => evidence,
    close: () =>
      new Promise((resolvePromise, reject) => {
        server.close((error) => (error ? reject(error) : resolvePromise()));
        server.closeAllConnections();
      }),
  };
}

async function main() {
  await mkdir(outputRoot, { recursive: true });
  const fixture = await createUxpSmokeFixtureServer({
    onEvidence: async (result) => {
      await writeFile(
        resolve(outputRoot, "result.json"),
        `${JSON.stringify(result, null, 2)}\n`,
        "utf8",
      );
      process.stdout.write("UXP smoke evidence received and persisted.\n");
    },
  });
  const session = {
    baseUrl: fixture.baseUrl,
    nonce: fixture.nonce,
    pid: process.pid,
    startedAt: new Date().toISOString(),
  };
  await writeFile(
    resolve(outputRoot, "session.json"),
    `${JSON.stringify(session, null, 2)}\n`,
    "utf8",
  );
  const buildStatus = await new Promise((resolvePromise, reject) => {
    const child = spawn(
      process.execPath,
      [resolve(projectRoot, "scripts/build-uxp-smoke.mjs")],
      { cwd: projectRoot, stdio: "inherit" },
    );
    child.once("error", reject);
    child.once("exit", (code) => resolvePromise(code));
  });
  if (buildStatus !== 0) {
    await fixture.close();
    throw new Error(`UXP smoke build failed with exit code ${buildStatus}`);
  }
  process.stdout.write(`UXP smoke server ready at ${fixture.baseUrl}\n`);
  process.stdout.write("Session metadata: .uxp-smoke/session.json\n");
  const shutdown = async () => {
    await fixture.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  await main();
}
