import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  BlockfrostProvider,
  MeshTxBuilder,
  MeshWallet,
  stringToHex,
  type UTxO,
} from "@meshsdk/core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../.env.local"), override: true });

const DEMETER_BASE_URL = "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0";
const POLICY_ID =
  process.env.DEVX_POLICY_ID ||
  "5bbc139a152e27bebdf4a49fc80fa881d21cf7382f652edc66589a31";
const TOKEN_NAME_HEX = stringToHex("DEVX2026");
const ASSET_UNIT = `${POLICY_ID}${TOKEN_NAME_HEX}`;

const DESTINO_ADDRESS =
  process.env.DESTINO_ADDRESS ||
  "addr_test1qp7q3dfnrqhmc48d2esvjya2znwxlr50dtux9gk4klnr924xhen8u0vhp5z4ze0xk9zkgjk27zyjta576p78ld3mqg6s5fcamm";
const AMOUNT_TO_SEND = process.env.AMOUNT_TO_SEND || "25";
const MIN_LOVELACE_WITH_TOKEN = "2000000";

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
    headers: { "dmtr-api-key": apiKey },
  });
  const data = (await res.json()) as BlockfrostUtxoItem[];
  if (!res.ok) {
    throw new Error(`Demeter HTTP ${res.status}: ${JSON.stringify(data)}`);
  }
  return data.map((item) => ({
    input: { txHash: item.tx_hash, outputIndex: item.output_index },
    output: {
      address: item.address,
      amount: item.amount.map((a) => ({ unit: a.unit, quantity: a.quantity })),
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
    throw new Error(`Error al enviar TX (HTTP ${res.status}): ${bodyText}`);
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
    key: { type: "mnemonic", words: mnemonicWords },
  });

  await wallet.init();

  const senderAddress = await wallet.getChangeAddress();
  const utxos = await fetchDemeterUtxos(senderAddress, apiKey);

  if (utxos.length === 0) {
    throw new Error("No hay UTxOs disponibles en la wallet emisora.");
  }

  const txBuilder = new MeshTxBuilder({
    fetcher: provider,
    submitter: provider,
    verbose: true,
  });

  const unsignedTx = await txBuilder
    .txOut(DESTINO_ADDRESS, [
      { unit: "lovelace", quantity: MIN_LOVELACE_WITH_TOKEN },
      { unit: ASSET_UNIT, quantity: AMOUNT_TO_SEND },
    ])
    .changeAddress(senderAddress)
    .selectUtxosFrom(utxos)
    .complete();

  const signedTx = await wallet.signTx(unsignedTx, true);
  const txHash = await submitDemeterTx(signedTx, apiKey);

  console.log(`Transferidos ${AMOUNT_TO_SEND} DEVX2026 a ${DESTINO_ADDRESS}`);
  console.log(`Tx Hash: ${txHash}`);
  console.log(`Cardanoscan: https://preprod.cardanoscan.io/transaction/${txHash}`);
}

main().catch((err) => {
  console.error("Error en transfer-devx:", err);
  process.exit(1);
});