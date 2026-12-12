import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  BlockfrostProvider,
  ForgeScript,
  MeshTxBuilder,
  MeshWallet,
  resolveScriptHash,
  stringToHex,
  type UTxO,
} from "@meshsdk/core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../.env.local"), override: true });

const DEMETER_BASE_URL = "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0";

interface BlockfrostAmountItem {
  unit: string;
  quantity: string;
}

interface BlockfrostUtxoItem {
  address: string;
  tx_hash: string;
  output_index: number;
  amount: BlockfrostAmountItem[];
  data_hash: string | null;
  inline_datum: string | null;
  reference_script_hash: string | null;
}

async function fetchDemeterUtxos(address: string, apiKey: string): Promise<UTxO[]> {
  const res = await fetch(`${DEMETER_BASE_URL}/addresses/${address}/utxos`, {
    headers: {
      "dmtr-api-key": apiKey,
    },
  });

  const data = (await res.json()) as BlockfrostUtxoItem[];

  if (!res.ok) {
    throw new Error(
      `Demeter respondió con HTTP ${res.status}: ${JSON.stringify(data)}`,
    );
  }

  return data.map((item) => ({
    input: {
      txHash: item.tx_hash,
      outputIndex: item.output_index,
    },
    output: {
      address: item.address,
      amount: item.amount.map((a) => ({
        unit: a.unit,
        quantity: a.quantity,
      })),
      dataHash: item.data_hash ?? undefined,
      plutusData: item.inline_datum ?? undefined,
      scriptHash: item.reference_script_hash ?? undefined,
    },
  }));
}

async function submitDemeterTx(signedTx: string, apiKey: string): Promise<string> {
  const txBytes = Buffer.from(signedTx, "hex");
  const res = await fetch(`${DEMETER_BASE_URL}/tx/submit`, {
    method: "POST",
    headers: {
      "dmtr-api-key": apiKey,
      "Content-Type": "application/cbor",
    },
    body: txBytes,
  });

  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Error al enviar TX a Demeter (HTTP ${res.status}): ${bodyText}`);
  }

  try {
    return JSON.parse(bodyText);
  } catch {
    return bodyText.replace(/^"|"$/g, "").trim();
  }
}

async function main() {
  const apiKey = process.env.DEMETER_API_KEY || process.env.BLOCKFROST_API_KEY;
  const rawMnemonic = process.env.MNEMONIC || process.env.WALLET_MNEMONIC;
  const mnemonicWords = rawMnemonic?.trim().split(/\s+/);

  if (!apiKey || !mnemonicWords || mnemonicWords.length < 12) {
    throw new Error("Faltan DEMETER_API_KEY o MNEMONIC en .env.local o ../.env");
  }

  const provider = new BlockfrostProvider(DEMETER_BASE_URL);

  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: provider,
    submitter: provider,
    key: {
      type: "mnemonic",
      words: mnemonicWords,
    },
  });

  await wallet.init();

  const signerAddress = await wallet.getChangeAddress();
  console.log("DIRECCION FIRMADA POR MESH:", signerAddress);

  const utxos = await fetchDemeterUtxos(signerAddress, apiKey);
  console.log("UTXOS ENCONTRADOS:", utxos.length);

  if (utxos.length === 0) {
    console.log(
      `\nEsta dirección aún no tiene UTxOs en Preprod. Enviá tADA a:\n${signerAddress}\ny volvé a ejecutar: npx tsx src/mint-demo.ts`,
    );
    return;
  }

  const forgingScript = ForgeScript.withOneSignature(signerAddress);
  const policyId = resolveScriptHash(forgingScript);
  const tokenName = "DEVX2026";
  const tokenNameHex = stringToHex(tokenName);

  const txBuilder = new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    verbose: true,
  });

  const unsignedTx = await txBuilder
    .mint("100", policyId, tokenNameHex)
    .mintingScript(forgingScript)
    .metadataValue(674, {
      msg: ["Cardano DevX Preprod Mint"],
    })
    .changeAddress(signerAddress)
    .selectUtxosFrom(utxos)
    .complete();

  const signedTx = await wallet.signTx(unsignedTx, true);
  const txHash = await submitDemeterTx(signedTx, apiKey);

  console.log(`Acuñados 100 ${tokenName} (Policy ID: ${policyId})`);
  console.log(`Tx Hash: ${txHash}`);
  console.log(
    `Cardanoscan: https://preprod.cardanoscan.io/transaction/${txHash}`,
  );
}

main().catch((err) => {
  console.error("Error en mint-demo:", err);
  process.exit(1);
});