import { truncateBase64ForLog } from "../shared/utils";
import type { CancelCheck, GenPayload } from "../core/types";

const API_BASE_URL = "https://grsai.dakka.com.cn";
const POLL_INTERVAL = 2000; // 2秒轮询间隔
const MAX_POLL_ATTEMPTS = 180; // 最多轮询180次（约6分钟）

/* eslint-disable @typescript-eslint/no-explicit-any */
export class GrsaiApi {
  static extractImageUrls(results: any): string[] {
    if (!Array.isArray(results) || results.length === 0) {
      throw new Error("Task succeeded but no results");
    }

    const imageUrls = results
      .filter((result: any) => result && result.url)
      .map((result: any) => result.url);

    if (imageUrls.length === 0) {
      throw new Error("Task succeeded but no image URLs");
    }

    return imageUrls;
  }

  /** Submit a draw task (webHook -1) then poll for results. */
  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for Grsai provider");
    }

    console.log("[Grsai] Sending request...");
    console.log(
      "[Grsai] Request Payload:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );

    const response = await fetch(`${API_BASE_URL}/v1/draw/nano-banana`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        ...payload,
        webHook: "-1",
        shutProgress: true,
      }),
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
    console.log("[Grsai] Submit response:", JSON.stringify(data));

    if (data.code !== 0 || !data.data?.id) {
      throw new Error(`Submit task failed: ${data.msg || "Unknown error"}`);
    }

    const taskId = data.data.id;
    console.log(`[Grsai] Task submitted, id: ${taskId}`);

    return await this.pollTaskResult(taskId, apiKey, isCancelled);
  }

  static async pollTaskResult(
    taskId: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    console.log(`[Grsai] Polling task: ${taskId}`);

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
      if (isCancelled && isCancelled()) {
        console.log(`[Grsai] Task cancelled, stopping poll`);
        throw new Error("Task cancelled by user");
      }

      await this.sleep(POLL_INTERVAL);

      if (isCancelled && isCancelled()) {
        console.log(`[Grsai] Task cancelled after sleep, stopping poll`);
        throw new Error("Task cancelled by user");
      }

      const response = await fetch(`${API_BASE_URL}/v1/draw/result`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ id: taskId }),
      });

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

      if (data.code === -22) {
        throw new Error("Task not found");
      }

      const taskData = data.data;
      const status = taskData?.status;
      const progress = taskData?.progress || 0;

      console.log(
        `[Grsai] Poll attempt ${attempt + 1}: status=${status}, progress=${progress}%`,
      );

      if (status === "succeeded") {
        const imageUrls = this.extractImageUrls(taskData?.results);
        console.log(`[Grsai] Task completed, got ${imageUrls.length} image(s)`);
        return imageUrls;
      }

      if (status === "failed") {
        const failReason = taskData?.failure_reason || "unknown";
        const errorDetail = taskData?.error || "";
        throw new Error(
          `Generation failed: ${failReason}${errorDetail ? ` - ${errorDetail}` : ""}`,
        );
      }
    }

    throw new Error("Task timeout: exceeded maximum poll attempts");
  }

  /** Completions endpoint (GPT Image 1.5 etc.). */
  static async sendCompletionsRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for Grsai provider");
    }

    console.log("[Grsai] Sending completions request...");
    console.log(
      "[Grsai] Request Payload:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );

    const response = await fetch(`${API_BASE_URL}/v1/draw/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        ...payload,
        webHook: "-1",
        shutProgress: true,
      }),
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
    console.log("[Grsai] Completions submit response:", JSON.stringify(data));

    if (data.code !== 0 || !data.data?.id) {
      throw new Error(`Submit task failed: ${data.msg || "Unknown error"}`);
    }

    const taskId = data.data.id;
    console.log(`[Grsai] Completions task submitted, id: ${taskId}`);

    return await this.pollTaskResult(taskId, apiKey, isCancelled);
  }

  /** Generate endpoint (GPT Image 2, async JSON). */
  static async sendGenerateRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for Grsai provider");
    }

    if (isCancelled && isCancelled()) {
      throw new Error("Task cancelled by user");
    }

    console.log("[Grsai] Sending generate request...");
    console.log(
      "[Grsai] Request Payload:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );

    const response = await fetch(`${API_BASE_URL}/v1/api/generate`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        ...payload,
        replyType: "async",
      }),
    });

    if (isCancelled && isCancelled()) {
      throw new Error("Task cancelled by user");
    }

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
    console.log("[Grsai] Generate response:", JSON.stringify(data));

    const status = data?.status;
    if (!data?.id) {
      throw new Error(data?.error || "Generate request did not return task id");
    }

    if (status === "violation" || status === "failed") {
      throw new Error(data?.error || `Generation failed: ${status}`);
    }

    if (status !== "running" && status !== "succeeded") {
      throw new Error(
        `Unexpected generate response status: ${status || "unknown"}`,
      );
    }

    if (status === "succeeded") {
      const imageUrls = this.extractImageUrls(data.results);
      console.log(
        `[Grsai] Generate completed immediately, got ${imageUrls.length} image(s)`,
      );
      return imageUrls;
    }

    console.log(`[Grsai] Generate task submitted, id: ${data.id}`);
    return await this.pollGenerateResult(data.id, apiKey, isCancelled);
  }

  static async pollGenerateResult(
    taskId: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    console.log(`[Grsai] Polling generate task: ${taskId}`);

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
      if (isCancelled && isCancelled()) {
        console.log("[Grsai] Generate task cancelled, stopping poll");
        throw new Error("Task cancelled by user");
      }

      await this.sleep(POLL_INTERVAL);

      if (isCancelled && isCancelled()) {
        console.log("[Grsai] Generate task cancelled after sleep, stopping poll");
        throw new Error("Task cancelled by user");
      }

      const response = await fetch(
        `${API_BASE_URL}/v1/api/result?id=${encodeURIComponent(taskId)}`,
        {
          method: "GET",
          headers: {
            Authorization: `Bearer ${apiKey}`,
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
      const status = data?.status;
      const progress = data?.progress || 0;

      console.log(
        `[Grsai] Generate poll attempt ${attempt + 1}: status=${status}, progress=${progress}%`,
      );

      if (status === "succeeded") {
        const imageUrls = this.extractImageUrls(data.results);
        console.log(
          `[Grsai] Generate task completed, got ${imageUrls.length} image(s)`,
        );
        return imageUrls;
      }

      if (status === "violation" || status === "failed") {
        throw new Error(data?.error || `Generation failed: ${status}`);
      }
    }

    throw new Error("Task timeout: exceeded maximum poll attempts");
  }

  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
