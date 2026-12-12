import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  MeshTxBuilder,
  MeshWallet,
  deserializeAddress,
  mConStr0,
  resolvePlutusScriptAddress,
  stringToHex,
  type IFetcher,
  type ISubmitter,
  type PlutusScript,
  type Protocol,
  type TxInfo,
  type UTxO,
} from "@meshsdk/core";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../.env.local"), override: true });

const DEMETER_BASE_URL = "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0";
const DEFAULT_POLICY_ID = "5bbc139a152e27bebdf4a49fc80fa881d21cf7382f652edc66589a31";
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

interface BlockfrostTxUtxosResponse {
  hash: string;
  outputs: {
    address: string;
    amount: BlockfrostAmountItem[];
    output_index: number;
    data_hash: string | null;
    inline_datum: string | null;
    reference_script_hash: string | null;
  }[];
}

function createDemeterClient(apiKey: string): IFetcher & ISubmitter {
  const getJson = async <T>(endpoint: string): Promise<T> => {
    const res = await fetch(`${DEMETER_BASE_URL}${endpoint}`, {
      headers: { "dmtr-api-key": apiKey },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Demeter ${endpoint} devolvió HTTP ${res.status}: ${text}`);
    }
    return JSON.parse(text) as T;
  };

  const fetchAddressUTxOs = async (address: string, asset?: string): Promise<UTxO[]> => {
    const suffix = asset ? `/${encodeURIComponent(asset)}` : "";
    const data = await getJson<BlockfrostUtxoItem[]>(
      `/addresses/${address}/utxos${suffix}`,
    );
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
  };

  return {
    fetchAddressUTxOs,
    fetchUTxOs: async (hash: string, outputIndex?: number): Promise<UTxO[]> => {
      const txUtxos = await getJson<BlockfrostTxUtxosResponse>(`/txs/${hash}/utxos`);
      const mapped: UTxO[] = txUtxos.outputs.map((out) => ({
        input: { txHash: txUtxos.hash, outputIndex: out.output_index },
        output: {
          address: out.address,
          amount: out.amount.map((a) => ({ unit: a.unit, quantity: a.quantity })),
          dataHash: out.data_hash ?? undefined,
          plutusData: out.inline_datum ?? undefined,
          scriptHash: out.reference_script_hash ?? undefined,
        },
      }));
      if (typeof outputIndex === "number") {
        return mapped.filter((u) => u.input.outputIndex === outputIndex);
      }
      return mapped;
    },
    fetchProtocolParameters: async (): Promise<Protocol> => {
      return getJson<Protocol>(`/epochs/latest/parameters`);
    },
    fetchTxInfo: async (txHash: string): Promise<TxInfo> => {
      return getJson<TxInfo>(`/txs/${txHash}`);
    },
    fetchCollectionAssets: async () => {
      throw new Error("fetchCollectionAssets no implementado en Demeter client");
    },
    fetchAssetAddresses: async () => {
      throw new Error("fetchAssetAddresses no implementado en Demeter client");
    },
    fetchAssetMetadata: async () => {
      throw new Error("fetchAssetMetadata no implementado en Demeter client");
    },
    fetchAccountInfo: async () => {
      throw new Error("fetchAccountInfo no implementado en Demeter client");
    },
    fetchHandleAddress: async () => {
      throw new Error("fetchHandleAddress no implementado en Demeter client");
    },
    fetchHandlesByAddress: async () => {
      throw new Error("fetchHandlesByAddress no implementado en Demeter client");
    },
    submitTx: async (tx: string): Promise<string> => {
      const txBytes = Buffer.from(tx, "hex");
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
    },
  };
}

async function main() {
  const apiKey = process.env.DEMETER_API_KEY || process.env.BLOCKFROST_API_KEY;
  const rawMnemonic = process.env.MNEMONIC || process.env.WALLET_MNEMONIC;
  const mnemonicWords = rawMnemonic?.trim().split(/\s+/);

  if (!apiKey || !mnemonicWords || mnemonicWords.length < 12) {
    throw new Error("Faltan DEMETER_API_KEY o MNEMONIC en .env.local o ../.env");
  }

  const blueprintPath = path.resolve(__dirname, "../../on-chain/plutus.json");
  const blueprint = JSON.parse(fs.readFileSync(blueprintPath, "utf8"));

  const validator = blueprint.validators.find(
    (v: { title: string }) =>
      v.title.includes("devx_vault") && v.title.endsWith(".spend"),
  );

  if (!validator) {
    throw new Error("No se encontró el validador spend de devx_vault en plutus.json");
  }

  const script: PlutusScript = {
    code: validator.compiledCode,
    version: "V3",
  };

  const demeter = createDemeterClient(apiKey);
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: demeter,
    submitter: demeter,
    key: {
      type: "mnemonic",
      words: mnemonicWords,
    },
  });

  await wallet.init();

  const changeAddress = await wallet.getChangeAddress();
  const { pubKeyHash: ownerPkh } = deserializeAddress(changeAddress);
  const scriptAddress = resolvePlutusScriptAddress(script, 0);

  const policyId = process.env.DEVX_POLICY_ID || DEFAULT_POLICY_ID;
  const assetNameHex =
    process.env.DEVX_ASSET_NAME_HEX || stringToHex("DEVX2026");
  const amountToLock = process.env.LOCK_AMOUNT || "10";
  const assetUnit = `${policyId}${assetNameHex}`;

  const datum = mConStr0([ownerPkh]);

  console.log("Address:", changeAddress);
  console.log("Script Address:", scriptAddress);

  const utxos = await demeter.fetchAddressUTxOs(changeAddress);
  console.log("UTXOs encontrados:", utxos.length);

  if (!utxos || utxos.length === 0) {
    throw new Error(
      `La wallet en Preprod no tiene UTxOs disponibles en ${changeAddress}. Esperá a que lleguen los tADA/DEVX2026 y reintentá.`,
    );
  }

  const txBuilder = new MeshTxBuilder({
    fetcher: demeter,
    submitter: demeter,
    verbose: false,
  });

  const unsignedTx = await txBuilder
    .txOut(scriptAddress, [
      { unit: "lovelace", quantity: MIN_LOVELACE_WITH_TOKEN },
      { unit: assetUnit, quantity: amountToLock },
    ])
    .txOutInlineDatumValue(datum)
    .changeAddress(changeAddress)
    .selectUtxosFrom(utxos)
    .complete();

  const signedTx = await wallet.signTx(unsignedTx, true);
  const txHash = await demeter.submitTx(signedTx);

  console.log("Tokens bloqueados en devx_vault!");
  console.log("Owner PKH:", ownerPkh);
  console.log("Tx Hash:", txHash);
  console.log(`Cardanoscan: https://preprod.cardanoscan.io/transaction/${txHash}`);
}

main().catch((err) => {
  console.error("Error en vault-demo:", err);
  process.exit(1);
});