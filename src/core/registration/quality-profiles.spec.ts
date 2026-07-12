import { describe, expect, it } from "vitest";
import {
  REGISTRATION_QUALITY_PROFILES,
  resolveRegistrationQuality,
} from "./quality-profiles";

describe("registration quality profiles", () => {
  it("increases sampling and refinement budgets by quality", () => {
    const fast = REGISTRATION_QUALITY_PROFILES.fast;
    const precise = REGISTRATION_QUALITY_PROFILES.precise;
    const extreme = REGISTRATION_QUALITY_PROFILES.extreme;

    expect(fast.frameMaxEdge).toBeLessThan(precise.frameMaxEdge);
    expect(precise.frameMaxEdge).toBeLessThan(extreme.frameMaxEdge);
    expect(fast.featureMaxEdge).toBeLessThan(precise.featureMaxEdge);
    expect(precise.featureMaxEdge).toBeLessThan(extreme.featureMaxEdge);
    expect(fast.refinementSchedule.translationSteps.length).toBeLessThan(
      precise.refinementSchedule.translationSteps.length,
    );
    expect(precise.refinementSchedule.translationSteps.length).toBeLessThan(
      extreme.refinementSchedule.translationSteps.length,
    );
    expect(extreme.refinementSchedule.translationOnlyFromLevel).toBe(6);
  });

  it("uses precise as the safe default for missing or invalid values", () => {
    expect(resolveRegistrationQuality(undefined).quality).toBe("precise");
    expect(resolveRegistrationQuality("invalid").quality).toBe("precise");
    expect(resolveRegistrationQuality("fast").quality).toBe("fast");
    expect(resolveRegistrationQuality("extreme").quality).toBe("extreme");
  });
});
