import { truncateBase64ForLog } from "../shared/utils";
import type { CancelCheck, GenPayload } from "../core/types";

const BASE_URL = "https://api-inference.modelscope.cn";
const POLL_INTERVAL = 3000; // 3秒轮询间隔
const MAX_POLL_ATTEMPTS = 60; // 最多轮询60次（3分钟）

/* eslint-disable @typescript-eslint/no-explicit-any */
export class ModelScopeApi {
  static throwIfCancelled(isCancelled?: CancelCheck, stage?: string): void {
    if (isCancelled && isCancelled()) {
      console.log(`[ModelScope] Task cancelled${stage ? ` during ${stage}` : ""}`);
      throw new Error("Task cancelled by user");
    }
  }

  /** Submit a generation task and poll until image URLs are ready. */
  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for ModelScope provider");
    }

    this.throwIfCancelled(isCancelled, "request submission");

    const preparedPayload = this.stripDataUrlPrefixes(payload);

    console.log(`[ModelScope] Sending request...`);
    console.log(
      "[ModelScope] Request Payload:",
      JSON.stringify(truncateBase64ForLog(preparedPayload)),
    );

    const response = await fetch(`${BASE_URL}/v1/images/generations`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-ModelScope-Async-Mode": "true",
      },
      body: JSON.stringify(preparedPayload),
    });

    if (!response.ok) {
      let errorMsg = `API Error ${response.status}`;
      try {
        const errText = await response.text();
        errorMsg += `: ${errText}`;
      } catch {
        /* ignore */
      }
      throw new Error(errorMsg);
    }

    const data: any = await response.json();
    console.log("[ModelScope] Initial Response:", JSON.stringify(data));

    const taskId = data.task_id;
    if (!taskId) {
      if (data.output_images && data.output_images.length > 0) {
        return data.output_images;
      }
      throw new Error("No task_id in response");
    }

    return await this.pollTaskResult(taskId, apiKey, isCancelled);
  }

  static async pollTaskResult(
    taskId: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    console.log(`[ModelScope] Polling task: ${taskId}`);

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
      this.throwIfCancelled(isCancelled, "task polling");
      await this.sleep(POLL_INTERVAL);
      this.throwIfCancelled(isCancelled, "task polling");

      const response = await fetch(`${BASE_URL}/v1/tasks/${taskId}`, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "X-ModelScope-Task-Type": "image_generation",
        },
      });

      if (!response.ok) {
        let errorMsg = `Task poll error ${response.status}`;
        try {
          const errText = await response.text();
          errorMsg += `: ${errText}`;
        } catch {
          /* ignore */
        }
        throw new Error(errorMsg);
      }

      const data: any = await response.json();
      console.log(`[ModelScope] Poll attempt ${attempt + 1}: ${data.task_status}`);

      if (data.task_status === "SUCCEED") {
        if (data.output_images && data.output_images.length > 0) {
          console.log(
            `[ModelScope] Task completed, got ${data.output_images.length} images`,
          );
          return data.output_images;
        }
        throw new Error("Task succeeded but no images returned");
      } else if (data.task_status === "FAILED") {
        const errorInfo = data.error || "Unknown error";
        throw new Error(`Image generation failed: ${errorInfo}`);
      }
    }

    throw new Error("Task timeout: exceeded maximum poll attempts");
  }

  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Strip `data:image/...;base64,` prefixes from all image_url entries.
   * ModelScope API expects raw base64 strings, not data URLs.
   */
  private static stripDataUrlPrefixes(payload: GenPayload): GenPayload {
    const imageUrl = payload.image_url;
    if (!Array.isArray(imageUrl) || imageUrl.length === 0) {
      return payload;
    }
    const stripped = imageUrl.map((img: string) =>
      img.replace(/^data:image\/\w+;base64,/, ""),
    );
    return { ...payload, image_url: stripped };
  }
}
