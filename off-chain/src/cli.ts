import { getBundledAlwaysTrue, hasBundledBlueprint } from "./contract.js";
import { createAlwaysTrueContractFromEnv, loadEnv } from "./node.js";

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled. Run npm run build first.");
    return;
  }

  const { spend, mint } = getBundledAlwaysTrue();
  console.log("Bundled on-chain blueprint:");
  console.log(`  always_true.spend: ${spend.length} hex chars`);
  console.log(`  always_true.mint : ${mint.length} hex chars`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log("Environment ready.");
    console.log("Run a transaction:");
    console.log("  npx tsx src/cli.ts lock <lovelace>");
    console.log("  npx tsx src/cli.ts unlock <lockTxHash>");
  } else {
    console.log("To submit transactions, configure ../.env:");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

async function requireEnv() {
  if (!hasBundledBlueprint()) {
    throw new Error("No blueprint bundled. Run npm run build first.");
  }
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(`Missing required configuration: ${env.missing.join(", ")}.`);
  }
  return env.env;
}

async function lock(lovelace: string): Promise<void> {
  const env = await requireEnv();
  const { contract, wallet, provider } = await createAlwaysTrueContractFromEnv({ env });

  const unsignedTx = await contract.lockAda(lovelace);
  const signedTx = await wallet.signTx(unsignedTx, true);
  const txHash = await provider.submitTx(signedTx);

  console.log(`Locked ${lovelace} lovelace at ${contract.getScriptAddress()}.`);
  console.log(`  tx: ${txHash}`);
  console.log("Once confirmed on chain, unlock it with:");
  console.log(`  npx tsx src/cli.ts unlock ${txHash}`);
}

async function unlock(lockTxHash: string): Promise<void> {
  const env = await requireEnv();
  const { contract, wallet, provider } = await createAlwaysTrueContractFromEnv({ env });

  const scriptUtxo = await contract.getLockedUtxo(lockTxHash);
  if (!scriptUtxo) {
    throw new Error(`No locked UTxO found for tx ${lockTxHash}.`);
  }

  const unsignedTx = await contract.unlockUtxo(scriptUtxo);
  const signedTx = await wallet.signTx(unsignedTx, true);
  const txHash = await provider.submitTx(signedTx);

  console.log("Unlocked funds back to your wallet.");
  console.log(`  tx: ${txHash}`);
}

async function main(): Promise<void> {
  const [command, ...args] = process.argv.slice(2);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      break;
    case "lock":
      if (args.length < 1) {
        throw new Error("usage: lock <lovelace>");
      }
      await lock(args[0]!);
      break;
    case "unlock":
      if (args.length < 1) {
        throw new Error("usage: unlock <lockTxHash>");
      }
      await unlock(args[0]!);
      break;
    default:
      throw new Error(`Unknown command "${command}". Use: status | lock | unlock`);
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});