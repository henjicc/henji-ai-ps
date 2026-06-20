import { truncateBase64ForLog } from "../shared/utils";
import type { CancelCheck, GenPayload } from "../core/types";

const UPLOAD_BASE_URL = "https://kieai.redpandaai.co";
const API_BASE_URL = "https://api.kie.ai";
const POLL_INTERVAL_INITIAL = 2000; // 前30秒每2秒
const POLL_INTERVAL_LATER = 5000; // 之后每5秒
const INITIAL_POLL_DURATION = 30000; // 30秒
const MAX_POLL_ATTEMPTS = 120; // 最多轮询120次（约10分钟）

/* eslint-disable @typescript-eslint/no-explicit-any */
export class KieApi {
  static throwIfCancelled(isCancelled?: CancelCheck, stage?: string): void {
    if (isCancelled && isCancelled()) {
      console.log(`[KIE] Task cancelled${stage ? ` during ${stage}` : ""}`);
      throw new Error("Task cancelled by user");
    }
  }

  /** Upload one base64 image, returning its download URL. */
  static async uploadBase64(base64Data: string, apiKey: string): Promise<string> {
    console.log(`[KIE] Uploading base64 image...`);

    const pureBase64 = base64Data.replace(/^data:image\/\w+;base64,/, "");

    const response = await fetch(`${UPLOAD_BASE_URL}/api/file-base64-upload`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        base64Data: pureBase64,
        uploadPath: "ps-plugin",
        fileName: `image_${Date.now()}.png`,
      }),
    });

    if (!response.ok) {
      let errorMsg = `Upload failed: ${response.status}`;
      try {
        const errText = await response.text();
        errorMsg += `: ${errText}`;
      } catch {
        /* ignore */
      }
      throw new Error(errorMsg);
    }

    const data: any = await response.json();
    console.log("[KIE] Upload response:", JSON.stringify(data));

    if (!data.success || !data.data?.downloadUrl) {
      throw new Error(
        `Upload failed: No downloadUrl in response. Response: ${JSON.stringify(data)}`,
      );
    }

    console.log(`[KIE] Upload successful: ${data.data.downloadUrl}`);
    return data.data.downloadUrl;
  }

  static async uploadImages(
    base64Images: string[],
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    const uploadedUrls: string[] = [];

    for (let i = 0; i < base64Images.length; i++) {
      this.throwIfCancelled(isCancelled, "image upload");
      console.log(`[KIE] Uploading image ${i + 1}/${base64Images.length}...`);
      const url = await this.uploadBase64(base64Images[i], apiKey);
      this.throwIfCancelled(isCancelled, "image upload");
      uploadedUrls.push(url);
    }

    return uploadedUrls;
  }

  static async createTask(payload: GenPayload, apiKey: string): Promise<string> {
    console.log(`[KIE] Creating task...`);
    console.log(
      "[KIE] Request Payload:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );

    const response = await fetch(`${API_BASE_URL}/api/v1/jobs/createTask`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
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
    console.log("[KIE] Create Task Response:", JSON.stringify(data));

    if (data.code !== 200 || !data.data?.taskId) {
      throw new Error(`Create task failed: ${data.msg || "Unknown error"}`);
    }

    return data.data.taskId;
  }

  static async pollTaskResult(
    taskId: string,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    console.log(`[KIE] Polling task: ${taskId}`);
    const startTime = Date.now();

    for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt++) {
      this.throwIfCancelled(isCancelled, "task polling");

      const elapsed = Date.now() - startTime;
      const interval =
        elapsed < INITIAL_POLL_DURATION
          ? POLL_INTERVAL_INITIAL
          : POLL_INTERVAL_LATER;

      await this.sleep(interval);
      this.throwIfCancelled(isCancelled, "task polling");

      const response = await fetch(
        `${API_BASE_URL}/api/v1/jobs/recordInfo?taskId=${encodeURIComponent(taskId)}`,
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
      const state = data.data?.state;
      console.log(`[KIE] Poll attempt ${attempt + 1}: state = ${state}`);

      if (state === "success") {
        const resultJson = data.data?.resultJson;
        if (!resultJson) {
          throw new Error("Task succeeded but no resultJson");
        }

        const result = JSON.parse(resultJson);
        if (!result.resultUrls || result.resultUrls.length === 0) {
          throw new Error("Task succeeded but no result URLs");
        }

        console.log(
          `[KIE] Task completed, got ${result.resultUrls.length} image(s)`,
        );
        return result.resultUrls;
      }

      if (state === "fail") {
        const failMsg = data.data?.failMsg || "Unknown error";
        throw new Error(`Generation failed: ${failMsg}`);
      }
    }

    throw new Error("Task timeout: exceeded maximum poll attempts");
  }

  /** Full flow: upload referenced images, create task, poll result. */
  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) {
      throw new Error("API Key is missing for KIE provider");
    }

    const imagesToUpload: string[] = Array.isArray(payload._imagesToUpload)
      ? payload._imagesToUpload
      : [];
    const targetField: string = payload._uploadTargetField || "image_input";
    delete payload._imagesToUpload;
    delete payload._uploadTargetField;

    if (imagesToUpload.length > 0) {
      this.throwIfCancelled(isCancelled, "image upload");
      console.log(
        `[KIE] Uploading ${imagesToUpload.length} reference image(s)...`,
      );
      const uploadedUrls = await this.uploadImages(
        imagesToUpload,
        apiKey,
        isCancelled,
      );

      payload.input[targetField] = uploadedUrls;
    }

    this.throwIfCancelled(isCancelled, "task submission");
    const taskId = await this.createTask(payload, apiKey);

    return await this.pollTaskResult(taskId, apiKey, isCancelled);
  }

  static sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
