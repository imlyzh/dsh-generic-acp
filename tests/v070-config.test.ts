import { describe, expect, it } from "vitest";
import { getBuiltinPreset } from "../src/config/presets.js";
import { AcpConfigError, validateServerList } from "../src/config/schema.js";

describe("native image generation configuration", () => {
  const server = { id: "test", label: "Test ACP", command: "test-acp", customizationProfile: "agy-minimal" };

  it("defaults to disabled", () => {
    expect(validateServerList([server])[0]?.enableNativeImageGeneration).toBe(false);
  });

  it("preserves explicit opt-in", () => {
    const [config] = validateServerList([{ ...server, enableNativeImageGeneration: true }]);
    expect(config?.enableNativeImageGeneration).toBe(true);
  });

  it.each(["true", 1, null, {}])("rejects non-boolean value %j", (value) => {
    expect(() => validateServerList([{ ...server, enableNativeImageGeneration: value }])).toThrow(AcpConfigError);
  });

  it("sets the effective context window and safe preset defaults", () => {
    expect(getBuiltinPreset("antigravity")?.template).toMatchObject({
      defaultContextWindow: 786432,
      sanitizeToolSchemas: true,
      enableNativeImageGeneration: false,
    });
  });
});
