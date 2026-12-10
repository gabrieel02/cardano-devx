import { describe, expect, it } from "vitest";
import { hasBundledBlueprint } from "./contract.js";
import { createAlwaysTrueContractFromEnv, loadEnv } from "./node.js";

const envResult = loadEnv();
const canRun = envResult.ok && hasBundledBlueprint();

describe("AlwaysTrue integration test", () => {
  it.runIf(canRun)(
    "builds lockAda tx and resolves script address from live env",
    async () => {
      if (!envResult.ok) return;
      const { contract, wallet } = await createAlwaysTrueContractFromEnv({
        env: envResult.env,
      });

      const address = await wallet.getChangeAddress();
      expect(address.startsWith("addr_test")).toBe(true);

      const scriptAddress = contract.getScriptAddress();
      expect(scriptAddress.startsWith("addr_test")).toBe(true);

      const unsignedTx = await contract.lockAda("2000000");
      expect(typeof unsignedTx).toBe("string");
      expect(unsignedTx.length).toBeGreaterThan(0);
    },
    60_000,
  );
});