import type { CancelCheck, GenPayload } from "../core/types";
import { truncateBase64ForLog } from "../shared/utils";

const ENDPOINT =
  "https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation";

type JsonRecord = Record<string, unknown>;

export class BailianApi {
  private static collectImages(value: unknown, urls: string[]): void {
    if (typeof value === "string") {
      if (/^https?:\/\//.test(value) || value.startsWith("data:image/"))
        urls.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => this.collectImages(item, urls));
      return;
    }
    if (!value || typeof value !== "object") return;
    const record = value as JsonRecord;
    if ("image" in record) this.collectImages(record.image, urls);
    if ("url" in record) this.collectImages(record.url, urls);
    if ("content" in record) this.collectImages(record.content, urls);
    if ("choices" in record) this.collectImages(record.choices, urls);
    if ("message" in record) this.collectImages(record.message, urls);
  }

  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) throw new Error("API Key is missing for Bailian provider");
    if (isCancelled?.()) throw new Error("Task cancelled by user");

    console.log(
      "[Bailian] Request:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-DashScope-OssResourceResolve": "enable",
      },
      body: JSON.stringify(payload),
    });
    const data = (await response.json().catch(() => null)) as JsonRecord | null;
    if (isCancelled?.()) throw new Error("Task cancelled by user");
    if (!response.ok || !data) {
      throw new Error(
        `Bailian request failed ${response.status}: ${String(data?.message || "Unknown error")}`,
      );
    }
    if (typeof data.code === "string") {
      throw new Error(
        `Bailian generation failed: ${String(data.message || data.code)}`,
      );
    }

    const urls: string[] = [];
    this.collectImages(data.output, urls);
    if (urls.length === 0) throw new Error("Bailian response missing images");
    return [...new Set(urls)];
  }
}
