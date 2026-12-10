import { describe, expect, it } from "vitest";
import {
  AlwaysTrueContract,
  getBundledAlwaysTrue,
  hasBundledBlueprint,
} from "./contract.js";

const bundled = hasBundledBlueprint();

describe("AlwaysTrue off-chain", () => {
  it.runIf(bundled)("bundles always_true validators from blueprint", () => {
    const { spend, mint } = getBundledAlwaysTrue();
    expect(spend.length).toBeGreaterThan(0);
    expect(mint.length).toBeGreaterThan(0);
  });

  it.runIf(bundled)("derives script address on preview", () => {
    const contract = new AlwaysTrueContract({
      provider: undefined as never,
      wallet: undefined as never,
      network: "preview",
    });
    expect(contract.getScriptAddress().startsWith("addr_test")).toBe(true);
    expect(contract.getScriptHash()).toMatch(/^[0-9a-f]{56}$/);
  });
});