import type { CancelCheck, GenPayload } from "../core/types";
import { truncateBase64ForLog } from "../shared/utils";

const ENDPOINT = "https://ark.cn-beijing.volces.com/api/v3/images/generations";

type JsonRecord = Record<string, unknown>;

export class VolcengineApi {
  static async sendRequest(
    payload: GenPayload,
    apiKey: string,
    isCancelled?: CancelCheck,
  ): Promise<string[]> {
    if (!apiKey) throw new Error("API Key is missing for Volcengine provider");
    if (isCancelled?.()) throw new Error("Task cancelled by user");

    console.log(
      "[Volcengine] Request:",
      JSON.stringify(truncateBase64ForLog(payload)),
    );
    const response = await fetch(ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    const data = (await response.json().catch(() => null)) as JsonRecord | null;
    if (isCancelled?.()) throw new Error("Task cancelled by user");
    if (!response.ok || !data) {
      const error = data?.error as JsonRecord | undefined;
      throw new Error(
        `Volcengine request failed ${response.status}: ${String(error?.message || data?.message || "Unknown error")}`,
      );
    }

    const items = Array.isArray(data.data) ? (data.data as JsonRecord[]) : [];
    const urls = items
      .map((item) => item.url)
      .filter((url): url is string => typeof url === "string");
    if (urls.length > 0) return urls;

    const base64Images = items
      .map((item) => item.b64_json)
      .filter((image): image is string => typeof image === "string")
      .map((image) => `data:image/png;base64,${image}`);
    if (base64Images.length > 0) return base64Images;
    throw new Error("Volcengine response missing images");
  }
}
