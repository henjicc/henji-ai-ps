import { truncateBase64ForLog, base64ToArrayBuffer } from "../shared/utils";
import { prepareOpaqueJpegBase64Image } from "../shared/utils/image";
import type { CancelCheck, GenPayload } from "../core/types";

// fal.ai queue API (recommended over the blocking `fal.run` sync endpoint —
// see docs/model-adaptation/供应商/Fal.md): submit -> poll status_url -> fetch
// response_url once COMPLETED. Generic helpers here are shared by any future
// fal-backed edit/generate model, not just the erase one.
const QUEUE_BASE_URL = "https://queue.fal.run";

// fal CDN two-step upload: initiate a signed URL, then PUT the file bytes.
const STORAGE_INITIATE_URL =
  "https://rest.alpha.fal.ai/storage/upload/initiate?storage_type=fal-cdn-v3";

const POLL_INTERVAL_INITIAL = 2000; // 前30秒每2秒
const POLL_INTERVAL_LATER = 5000; // 之后每5秒
const INITIAL_POLL_DURATION = 30000; // 30秒

/* eslint-disable @typescript-eslint/no-explicit-any */
export class FalApi {
  static throwIfCancelled(isCancelled?: CancelCheck, stage?: string): void {
    if (isCancelled && isCancelled()) {
      console.log(`[fal] Task cancelled${stage ? ` during ${stage}` : ""}`);
      throw new Error("Task cancelled by user");
    }
  }

  private static authHeaders(apiKey: string): Record<string, string> {
    // fal uses "Key", not "Bearer" (see the local Fal adaptation docs).
    return { Authorization: `Key ${apiKey}` };
  }

  private static async describeError(
    res: Response,
    fallback: string,
    parsedBody?: any,
  ): Promise<string> {
    try {
      const data = parsedBody ?? (await res.json());
      const detail = data?.detail?.[0]?.msg || data?.detail || data?.message;
      if (detail) return `${fallback} ${res.status}: ${detail}`;
    } catch {
      /* response wasn't JSON; fall through to the generic message */
    }
    return `${fallback} ${res.status}`;
  }

  /** Upload one base64 (data URL) image to fal's storage, returning its public URL. */
  static async uploadBase64(
    base64Data: string,
    apiKey: string,
  ): Promise<string> {
    const match = /^data:([^;]+);base64,(.*)$/.exec(base64Data);
    const contentType = match?.[1] || "image/png";
    const pureBase64 = match ? match[2] : base64Data;
    const ext = contentType.split("/")[1] || "png";

    console.log(`[fal] Uploading ${contentType} image...`);

    const initiateRes = await fetch(STORAGE_INITIATE_URL, {
      method: "POST",
      headers: {
        ...this.authHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        content_type: contentType,
        file_name: `image_${Date.now()}.${ext}`,
      }),
    });
    if (!initiateRes.ok) {
      throw new Error(
        await this.describeError(initiateRes, "fal upload initiate failed"),
      );
    }

    const initiateData: any = await initiateRes.json();
    const uploadUrl = initiateData.upload_url;
    const fileUrl = initiateData.file_url;
    if (!uploadUrl || !fileUrl) {
      throw new Error(
        "fal storage initiate response missing upload_url/file_url",
      );
    }

    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: base64ToArrayBuffer(pureBase64),
    });
    if (!putRes.ok) {
      throw new Error(await this.describeError(putRes, "fal upload failed"));
    }

    console.log(`[fal] Upload successful: ${fileUrl}`);
    return fileUrl;
  }

  /** Submit a request to fal's queue for the given model id (e.g. "fal-ai/flux-pro/v1/erase"). */
  static async submitQueue(
    modelId: string,
    input: GenPayload,
    apiKey: string,
  ): Promise<{ status_url: string; response_url: string }> {
    console.log(`[fal] Submitting to queue: ${modelId}`);
    console.log("[fal] Input:", JSON.stringify(truncateBase64ForLog(input)));

    const res = await fetch(`${QUEUE_BASE_URL}/${modelId}`, {
      method: "POST",
      headers: {
        ...this.authHeaders(apiKey),
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      throw new Error(await this.describeError(res, "fal submit failed"));
    }

    const data: any = await res.json();
    if (!data.status_url || !data.response_url) {
      throw new Error(
        "fal queue submit response missing status_url/response_url",
      );
    }
    return data;
  }

  /** Poll a queued request until COMPLETED, returning the model's unwrapped response object. */
  static async pollQueue(
    statusUrl: string,
    responseUrl: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<any> {
    console.log(`[fal] Polling: ${statusUrl}`);
    const startTime = Date.now();
    let attempt = 0;

    while (true) {
      this.throwIfCancelled(isCancelled, "queue polling");

      const elapsed = Date.now() - startTime;
      const interval =
        elapsed < INITIAL_POLL_DURATION
          ? POLL_INTERVAL_INITIAL
          : POLL_INTERVAL_LATER;
      await this.sleep(interval);
      this.throwIfCancelled(isCancelled, "queue polling");
      attempt++;

      const statusRes = await fetch(statusUrl, {
        headers: this.authHeaders(apiKey),
      });
      if (!statusRes.ok) {
        throw new Error(await this.describeError(statusRes, "fal poll error"));
      }
      const statusData: any = await statusRes.json();
      const status = statusData.status;
      console.log(`[fal] Poll attempt ${attempt}: status = ${status}`);

      if (status === "COMPLETED") {
        const resultRes = await fetch(responseUrl, {
          headers: this.authHeaders(apiKey),
        });
        const resultData: any = await resultRes.json().catch(() => null);
        if (!resultRes.ok) {
          throw new Error(
            await this.describeError(
              resultRes,
              "fal generation failed",
              resultData,
            ),
          );
        }
        return resultData?.response ?? resultData;
      }

      if (status === "FAILED" || status === "CANCELLED") {
        throw new Error(
          `fal generation failed: ${statusData.error || statusData.detail || status}`,
        );
      }
    }
  }

  private static extractImageUrls(response: any): string[] {
    if (Array.isArray(response?.images)) {
      const urls = response.images.map((img: any) => img?.url).filter(Boolean);
      if (urls.length > 0) return urls;
    }
    if (response?.image?.url) return [response.image.url];
    if (typeof response?.image_url === "string") return [response.image_url];
    if (typeof response?.url === "string") return [response.url];
    throw new Error("Unknown response format from fal");
  }

  /** Submit + poll a queue model, returning extracted result image URLs. */
  static async runQueueModel(
    modelId: string,
    input: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for fal provider");
    }

    const imagesToUpload: string[] = Array.isArray(input._imagesToUpload)
      ? input._imagesToUpload
      : [];
    const targetField: string = input._uploadTargetField || "image_urls";
    const imagePreprocessor = input._imagePreprocessor;
    delete input._imagesToUpload;
    delete input._uploadTargetField;
    delete input._imagePreprocessor;

    if (imagesToUpload.length > 0) {
      const uploadedUrls: string[] = [];
      for (const image of imagesToUpload) {
        this.throwIfCancelled(isCancelled, "image upload");
        const preparedImage =
          imagePreprocessor === "opaque-jpeg-384-2048" &&
          !/^https?:\/\//.test(image)
            ? await prepareOpaqueJpegBase64Image(image)
            : image;
        uploadedUrls.push(
          /^https?:\/\//.test(preparedImage)
            ? preparedImage
            : await this.uploadBase64(preparedImage, apiKey),
        );
      }
      input[targetField] =
        targetField === "image_url" ? uploadedUrls[0] : uploadedUrls;
    }

    this.throwIfCancelled(isCancelled, "task submission");
    const { status_url, response_url } = await this.submitQueue(
      modelId,
      input,
      apiKey,
    );

    const response = await this.pollQueue(
      status_url,
      response_url,
      apiKey,
      isCancelled,
    );
    return this.extractImageUrls(response);
  }

  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
