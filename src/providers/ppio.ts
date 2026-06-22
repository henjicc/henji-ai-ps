import { truncateBase64ForLog } from "../shared/utils";
import type { CancelCheck, GenPayload } from "../core/types";

const ASYNC_TASK_ENDPOINT = "https://api.ppinfra.com/v3/async/task-result";
const POLL_INTERVAL_INITIAL = 2000; // 前30秒每2秒
const POLL_INTERVAL_LATER = 5000; // 之后每5秒
const INITIAL_POLL_DURATION = 30000; // 30秒

/* eslint-disable @typescript-eslint/no-explicit-any */
export class PpioApi {
  /** Send a prepared payload to PPIO and return image URLs. */
  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    endpoint: string,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for PPIO provider");
    }
    if (!endpoint) {
      throw new Error("API Endpoint is missing for PPIO provider");
    }

    console.log(`Sending request to PPIO (${endpoint})...`);
    console.log(
      "[PPIO] Request Payload:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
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
    console.log("[PPIO] Response Data:", JSON.stringify(data));

    if (data.task_id) {
      if (data.output && data.output.image_url) {
        return Array.isArray(data.output.image_url)
          ? data.output.image_url
          : [data.output.image_url];
      }
    }

    if (data.output && data.output.image_url) {
      return Array.isArray(data.output.image_url)
        ? data.output.image_url
        : [data.output.image_url];
    }

    if (data.images && Array.isArray(data.images)) {
      return data.images;
    }

    if (data.image_urls) {
      return Array.isArray(data.image_urls)
        ? data.image_urls
        : [data.image_urls];
    }

    throw new Error("Unknown response format from PPIO");
  }

  /** Poll an async task until it resolves to image URLs. */
  static async pollTaskResult(
    taskId: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    console.log(`[PPIO] Polling task: ${taskId}`);
    const startTime = Date.now();

    let attempt = 0;
    while (true) {
      if (isCancelled?.()) {
        throw new Error("Generation cancelled");
      }

      const elapsed = Date.now() - startTime;
      const interval =
        elapsed < INITIAL_POLL_DURATION
          ? POLL_INTERVAL_INITIAL
          : POLL_INTERVAL_LATER;

      await this.sleep(interval);
      attempt++;

      if (isCancelled?.()) {
        throw new Error("Generation cancelled");
      }

      const response = await fetch(
        `${ASYNC_TASK_ENDPOINT}?task_id=${encodeURIComponent(taskId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
          },
        },
      );

      if (!response.ok) {
        let errorMsg = `Poll error ${response.status}`;
        try {
          const errText = await response.text();
          errorMsg += `: ${errText}`;
        } catch {
          /* ignore */
        }
        throw new Error(errorMsg);
      }

      const data: any = await response.json();
      const status = data.task?.status;
      console.log(`[PPIO] Poll attempt ${attempt + 1}: status = ${status}`);

      if (status === "TASK_STATUS_SUCCEED") {
        if (data.images && data.images.length > 0) {
          const urls = data.images.map((img: any) => img.image_url);
          console.log(`[PPIO] Task completed, got ${urls.length} image(s)`);
          return urls;
        }
        throw new Error("Task succeeded but no images in response");
      }

      if (status === "TASK_STATUS_FAILED") {
        const reason = data.task?.reason || "Unknown error";
        throw new Error(`Generation failed: ${reason}`);
      }
    }
  }

  /** Submit an async request and wait for the polled result. */
  static async sendAsyncRequest(
    payload: GenPayload,
    apiKey: string,
    endpoint: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for PPIO provider");
    }
    if (!endpoint) {
      throw new Error("API Endpoint is missing for PPIO provider");
    }

    console.log(`[PPIO] Sending async request to ${endpoint}...`);
    console.log(
      "[PPIO] Request Payload:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );

    const response = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(payload),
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
    console.log("[PPIO] Response Data:", JSON.stringify(data));

    if (!data.task_id) {
      throw new Error("No task_id in response");
    }

    return await this.pollTaskResult(data.task_id, apiKey, isCancelled);
  }

  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
