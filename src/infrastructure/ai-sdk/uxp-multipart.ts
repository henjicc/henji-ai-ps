type Part = { name: string; value: string | Blob; filename?: string };
const pendingForms = new WeakMap<FormData, Part[]>();
const adaptedPrototypes = new WeakSet<object>();

/** SDK uploaders use browser Blob parts. Patch only hosts which reject that
 * standard API, and serialize these forms in our transport before native fetch.
 * SDK 0.4.1 has no injectable FormData factory; this stays inside the plugin JS realm. */
export function installUxpMultipartCompatibility(): void {
  const prototype = FormData.prototype;
  if (adaptedPrototypes.has(prototype)) return;
  try {
    new FormData().append(
      "probe",
      new Blob([new Uint8Array([0])]),
      "probe.bin",
    );
    return;
  } catch (error) {
    if (
      !(error instanceof Error) ||
      !/file.*type|blob|support/i.test(error.message)
    )
      throw error;
  }
  const append = prototype.append;
  prototype.append = function (
    name: string,
    value: string | Blob,
    filename?: string,
  ) {
    if (typeof value !== "string" && !(value instanceof Blob)) {
      return Reflect.apply(
        append,
        this,
        filename === undefined ? [name, value] : [name, value, filename],
      );
    }
    const parts = pendingForms.get(this) ?? [];
    if (!pendingForms.has(this)) pendingForms.set(this, parts);
    if (typeof value === "string") Reflect.apply(append, this, [name, value]);
    parts.push({ name, value, filename });
  };
  adaptedPrototypes.add(prototype);
}

function utf8(value: string): Uint8Array {
  const encoded = encodeURIComponent(value);
  const bytes: number[] = [];
  for (let i = 0; i < encoded.length; i++) {
    if (encoded[i] === "%") {
      bytes.push(parseInt(encoded.slice(i + 1, i + 3), 16));
      i += 2;
    } else bytes.push(encoded.charCodeAt(i));
  }
  return new Uint8Array(bytes);
}

function quote(value: string): string {
  return value.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
}

export async function prepareUxpMultipart(
  init?: RequestInit,
): Promise<RequestInit | undefined> {
  if (!init?.body || typeof init.body !== "object") return init;
  const parts = pendingForms.get(init.body as FormData);
  if (!parts?.some((part) => part.value instanceof Blob)) return init;
  const boundary = `----henji-uxp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const chunks: Uint8Array[] = [];
  for (const part of parts) {
    if (init.signal?.aborted) throw new Error("Multipart upload cancelled");
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${quote(part.name)}"`;
    if (typeof part.value === "string") {
      chunks.push(utf8(`${header}\r\n\r\n${part.value}\r\n`));
    } else {
      header += `; filename="${quote(part.filename ?? "blob")}"`;
      const mime = part.value.type || "application/octet-stream";
      if (/[\r\n]/.test(mime)) throw new Error("Invalid multipart MIME type");
      chunks.push(utf8(`${header}\r\nContent-Type: ${mime}\r\n\r\n`));
      chunks.push(new Uint8Array(await part.value.arrayBuffer()), utf8("\r\n"));
    }
  }
  chunks.push(utf8(`--${boundary}--\r\n`));
  const body = new Uint8Array(
    chunks.reduce((size, chunk) => size + chunk.length, 0),
  );
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  const headers = new Headers(init.headers);
  headers.set("Content-Type", `multipart/form-data; boundary=${boundary}`);
  headers.delete("Content-Length");
  if (init.signal?.aborted) throw new Error("Multipart upload cancelled");
  return { ...init, headers, body: body.buffer };
}
