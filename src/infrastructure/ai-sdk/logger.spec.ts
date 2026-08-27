import { describe, expect, it, vi } from "vitest";

import { createRedactingLogger, sanitizeLogValue } from "./logger";

describe("UXP SDK redacting logger", () => {
  it("redacts credentials, signed URLs and base64 payloads", () => {
    const dataUri = `data:image/png;base64,${"A".repeat(300)}`;
    const sanitized = sanitizeLogValue({
      authorization: "Bearer secret",
      nested: {
        apiKey: "private-key",
        image: dataUri,
        resultUrl: "https://example.com/image.png?token=secret#fragment",
      },
    });

    expect(sanitized).toEqual({
      authorization: "[REDACTED]",
      nested: {
        apiKey: "[REDACTED]",
        image: "data:image/png;base64,[BASE64:300 chars]",
        resultUrl: "https://example.com/image.png?[REDACTED]",
      },
    });
  });

  it("sanitizes both the message and structured context", () => {
    const info = vi.fn();
    const logger = createRedactingLogger({
      info,
      warn: vi.fn(),
      error: vi.fn(),
    });

    logger.info("Authorization: Bearer top-secret", {
      providerId: "kie",
      context: { token: "top-secret" },
    });

    expect(info).toHaveBeenCalledWith("Authorization: Bearer [REDACTED]", {
      providerId: "kie",
      context: { token: "[REDACTED]" },
    });
  });
});
