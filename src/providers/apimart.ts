import type { CancelCheck, GenPayload } from "../core/types";
import {
  getProviderNodeCandidates,
  resolveProviderBaseUrl,
} from "../infrastructure/network/provider-node-selector";
import { base64ToArrayBuffer, truncateBase64ForLog } from "../shared/utils";

const POLL_INTERVAL_INITIAL = 2000;
const POLL_INTERVAL_LATER = 5000;
const INITIAL_POLL_DURATION = 30000;

type JsonRecord = Record<string, unknown>;

export class ApiMartApi {
  private static preferredBaseUrl: string | null = null;

  private static throwIfCancelled(
    isCancelled?: CancelCheck,
    stage?: string,
  ): void {
    if (isCancelled?.()) {
      throw new Error(
        `Task cancelled by user${stage ? ` during ${stage}` : ""}`,
      );
    }
  }

  private static async orderedBaseUrls(): Promise<readonly string[]> {
    const candidates = getProviderNodeCandidates("apimart");
    const preferredBaseUrl =
      this.preferredBaseUrl || (await resolveProviderBaseUrl("apimart"));
    return [
      preferredBaseUrl,
      ...candidates.filter((url) => url !== preferredBaseUrl),
    ];
  }

  private static async request(
    path: string,
    init: RequestInit,
  ): Promise<{ response: Response; baseUrl: string }> {
    let lastNetworkError: unknown;

    for (const baseUrl of await this.orderedBaseUrls()) {
      try {
        const response = await fetch(`${baseUrl}${path}`, init);
        this.preferredBaseUrl = baseUrl;
        return { response, baseUrl };
      } catch (error) {
        lastNetworkError = error;
      }
    }

    throw lastNetworkError instanceof Error
      ? lastNetworkError
      : new Error("APIMart network request failed");
  }

  private static async describeError(
    response: Response,
    fallback: string,
  ): Promise<string> {
    try {
      const data = (await response.json()) as JsonRecord;
      const nestedError = data.error as JsonRecord | undefined;
      const message = nestedError?.message || data.message;
      if (typeof message === "string")
        return `${fallback} ${response.status}: ${message}`;
    } catch {
      // Fall through to the generic status message.
    }
    return `${fallback} ${response.status}`;
  }

  static async uploadBase64(
    base64Data: string,
    apiKey: string,
  ): Promise<string> {
    const match = /^data:([^;]+);base64,(.*)$/.exec(base64Data);
    const contentType = match?.[1] || "image/png";
    const pureBase64 = match?.[2] || base64Data;
    const extension = contentType.split("/")[1] || "png";
    const formData = new FormData();
    formData.append(
      "file",
      new Blob([base64ToArrayBuffer(pureBase64)], { type: contentType }),
      `image_${Date.now()}.${extension}`,
    );

    const { response } = await this.request("/v1/uploads/images", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}` },
      body: formData,
    });
    if (!response.ok) {
      throw new Error(
        await this.describeError(response, "APIMart image upload failed"),
      );
    }

    const data = (await response.json()) as JsonRecord;
    if (typeof data.url !== "string") {
      throw new Error("APIMart image upload response missing url");
    }
    return data.url;
  }

  private static async prepareImages(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<void> {
    const images = Array.isArray(payload._imagesToUpload)
      ? (payload._imagesToUpload as string[])
      : [];
    const targetField =
      typeof payload._uploadTargetField === "string"
        ? payload._uploadTargetField
        : "image_urls";
    delete payload._imagesToUpload;
    delete payload._uploadTargetField;

    if (images.length === 0) return;
    const urls: string[] = [];
    for (const image of images) {
      this.throwIfCancelled(isCancelled, "image upload");
      urls.push(
        /^https?:\/\//.test(image)
          ? image
          : await this.uploadBase64(image, apiKey),
      );
    }
    payload[targetField] = urls;
  }

  private static extractTaskId(data: JsonRecord): string | null {
    const nested = data.data as JsonRecord | undefined;
    const firstItem = Array.isArray(data.data)
      ? (data.data[0] as JsonRecord | undefined)
      : undefined;
    const value =
      data.task_id ||
      data.taskId ||
      nested?.task_id ||
      nested?.taskId ||
      nested?.id ||
      firstItem?.task_id ||
      firstItem?.taskId ||
      firstItem?.id;
    return typeof value === "string" ? value : null;
  }

  private static collectImageUrls(value: unknown, urls: string[]): void {
    if (typeof value === "string") {
      if (/^https?:\/\//.test(value)) urls.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => this.collectImageUrls(item, urls));
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as JsonRecord;
    if ("url" in record) this.collectImageUrls(record.url, urls);
    if ("images" in record) this.collectImageUrls(record.images, urls);
    if ("image_urls" in record) this.collectImageUrls(record.image_urls, urls);
    if ("grid_image_url" in record)
      this.collectImageUrls(record.grid_image_url, urls);
  }

  private static async pollTask(
    taskId: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    const startedAt = Date.now();

    while (true) {
      this.throwIfCancelled(isCancelled, "task polling");
      const interval =
        Date.now() - startedAt < INITIAL_POLL_DURATION
          ? POLL_INTERVAL_INITIAL
          : POLL_INTERVAL_LATER;
      await new Promise((resolve) => setTimeout(resolve, interval));
      this.throwIfCancelled(isCancelled, "task polling");

      const { response } = await this.request(
        `/v1/tasks/${encodeURIComponent(taskId)}?language=zh`,
        { headers: { Authorization: `Bearer ${apiKey}` } },
      );
      if (!response.ok) {
        throw new Error(
          await this.describeError(response, "APIMart task query failed"),
        );
      }

      const body = (await response.json()) as JsonRecord;
      const data = (body.data || body) as JsonRecord;
      const status = String(data.status || "").toLowerCase();
      if (status === "completed" || status === "success") {
        const urls: string[] = [];
        this.collectImageUrls(data.result || data, urls);
        if (urls.length === 0)
          throw new Error("APIMart task completed without images");
        return [...new Set(urls)];
      }
      if (["failed", "cancelled", "failure"].includes(status)) {
        const error = data.error as JsonRecord | undefined;
        throw new Error(
          `APIMart generation failed: ${String(error?.message || data.message || status)}`,
        );
      }
    }
  }

  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
    path = "/v1/images/generations",
  ): Promise<string[]> {
    if (!apiKey) throw new Error("API Key is missing for APIMart provider");
    await this.prepareImages(payload, apiKey, isCancelled);
    this.throwIfCancelled(isCancelled, "task submission");

    const requestId = `ps-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    console.log(
      "[APIMart] Request:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );
    const { response } = await this.request(path, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "Idempotency-Key": requestId,
        "X-APIMart-Response-Version": "2026-07-27",
      },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      throw new Error(
        await this.describeError(response, "APIMart submit failed"),
      );
    }

    const data = (await response.json()) as JsonRecord;
    const taskId = this.extractTaskId(data);
    if (!taskId) throw new Error("APIMart submit response missing task id");
    return this.pollTask(taskId, apiKey, isCancelled);
  }
}
