import type {
  CredentialStore,
  Logger,
  MediaBinary,
  MediaReader,
  RuntimeContext,
  Transport,
} from "@henjicc/ai-sdk/runtime";

import { createRedactingLogger, type UxpLogSink } from "./logger";
import {
  installUxpMultipartCompatibility,
  prepareUxpMultipart,
} from "./uxp-multipart";
import { uxp } from "../../globals";

export type UxpFetch = (url: string, init?: RequestInit) => Promise<Response>;

export type GenerationCredentialReader = (
  providerId: string,
) => Promise<string | null | undefined> | string | null | undefined;

export type EncodedMediaReader = (ref: string) => Promise<MediaBinary>;

export interface UxpRuntimeDependencies {
  fetcher: UxpFetch;
  readGenerationCredential: GenerationCredentialReader;
  readEncodedMedia: EncodedMediaReader;
  logSink?: UxpLogSink;
}

export interface ScopedCredentialReader {
  read: GenerationCredentialReader;
  clear(): void;
}

export function createScopedCredentialReader(
  readCredential: GenerationCredentialReader,
): ScopedCredentialReader {
  const cache = new Map<string, Promise<string | null | undefined>>();
  let generation = 0;

  return {
    read(providerId) {
      const cached = cache.get(providerId);
      if (cached) return cached;
      const readGeneration = generation;
      const pending = Promise.resolve()
        .then(() => readCredential(providerId))
        .catch((error) => {
          if (generation === readGeneration && cache.get(providerId) === pending) {
            cache.delete(providerId);
          }
          throw error;
        });
      cache.set(providerId, pending);
      return pending;
    },
    clear() {
      generation += 1;
      cache.clear();
    },
  };
}

export function createUxpTransport(fetcher: UxpFetch): Transport {
  if (uxp?.host?.name?.toLowerCase() === "photoshop")
    installUxpMultipartCompatibility();
  return {
    async fetch(url, init) {
      return fetcher(url, await prepareUxpMultipart(init));
    },
  };
}

export function createGenerationCredentialStore(
  readCredential: GenerationCredentialReader,
): CredentialStore {
  return {
    async get(scope, providerId) {
      if (scope !== "generation") return undefined;
      return (await readCredential(providerId)) ?? undefined;
    },
  };
}

function hasPngSignature(bytes: Uint8Array): boolean {
  const signature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  return signature.every((byte, index) => bytes[index] === byte);
}

function hasJpegSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8;
}

export function validateEncodedMedia(media: MediaBinary): MediaBinary {
  if (!(media.bytes instanceof Uint8Array) || media.bytes.length === 0) {
    throw new Error("SDK media reader must return non-empty Uint8Array bytes");
  }
  if (!media.filename.trim()) {
    throw new Error("SDK media reader must return a filename");
  }
  if (!media.mimeType.includes("/")) {
    throw new Error("SDK media reader must return a valid MIME type");
  }
  if (media.mimeType === "image/png" && !hasPngSignature(media.bytes)) {
    throw new Error("SDK media reader received non-PNG bytes as image/png");
  }
  if (media.mimeType === "image/jpeg" && !hasJpegSignature(media.bytes)) {
    throw new Error("SDK media reader received non-JPEG bytes as image/jpeg");
  }
  return media;
}

export function createEncodedMediaReader(
  readEncodedMedia: EncodedMediaReader,
): MediaReader {
  return {
    async read(ref) {
      if (!ref.trim()) throw new Error("SDK media reference must not be empty");
      return validateEncodedMedia(await readEncodedMedia(ref));
    },
  };
}

export function ensureAbortSignalThrowIfAborted(): void {
  if (
    typeof AbortSignal !== "undefined" &&
    typeof AbortSignal.prototype.throwIfAborted !== "function"
  ) {
    AbortSignal.prototype.throwIfAborted = function throwIfAborted() {
      if (this.aborted) {
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
    };
  }
}

export function createUxpRuntimeContext(
  dependencies: UxpRuntimeDependencies,
): RuntimeContext {
  ensureAbortSignalThrowIfAborted();
  const logger: Logger | undefined = dependencies.logSink
    ? createRedactingLogger(dependencies.logSink)
    : undefined;

  return {
    transport: createUxpTransport(dependencies.fetcher),
    credentials: createGenerationCredentialStore(
      dependencies.readGenerationCredential,
    ),
    media: createEncodedMediaReader(dependencies.readEncodedMedia),
    logger,
  };
}
