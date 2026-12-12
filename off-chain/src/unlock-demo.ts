import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";
import {
  MeshWallet,
  deserializeAddress,
  stringToHex,
  type IFetcher,
  type ISubmitter,
  type Protocol,
  type TxInfo,
  type UTxO,
} from "@meshsdk/core";
import {
  Address,
  CostModel,
  Costmdls,
  HexBlob,
  PlutusData,
  PlutusLanguageVersion,
  PlutusV3Script,
  Redeemers,
  Transaction,
  TransactionBody,
  TransactionInput,
  TransactionOutput,
  TransactionWitnessSet,
  Value,
  deserializeTxHash,
  hashScriptData,
} from "@meshsdk/core-cst";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, "../../.env") });
dotenv.config({ path: path.resolve(__dirname, "../.env.local"), override: true });

const DEMETER_BASE_URL =
  process.env.DEMETER_BASE_URL ||
  "https://cardano-preprod.blockfrost-m1.dmtr.host/api/v0";
const DEFAULT_POLICY_ID = "5bbc139a152e27bebdf4a49fc80fa881d21cf7382f652edc66589a31";
const TARGET_LOCK_TX_HASH =
  "8bc7f62b4f670e5c4cbad16c0a091c60c0e17b96f8bc10ed1e8fb511ce62d0fa";
const REDEEMER_CONSTR_0_CBOR_HEX = "d87980";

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

function summarizeSubmitError(rawText: string): string {
  try {
    const outer = JSON.parse(rawText) as { message?: string };
    if (!outer.message) return rawText;
    const inner = JSON.parse(outer.message) as {
      contents?: {
        contents?: {
          contents?: {
            era?: string;
            error?: string[];
          };
        };
      };
    };
    const errInfo = inner.contents?.contents?.contents;
    if (errInfo?.error && Array.isArray(errInfo.error)) {
      const compactErrors = errInfo.error.map((e) => {
        if (e.startsWith("ConwayUtxowFailure (ScriptIntegrityHashMismatch")) {
          const supplied = e.match(/supplied: SJust \(SafeHash \\"([^"]+)\\"/)?.[1];
          const expected = e.match(/expected: SJust \(SafeHash \\"([^"]+)\\"/)?.[1];
          return `ScriptIntegrityHashMismatch (supplied=${supplied ?? "?"}, expected=${expected ?? "?"})`;
        }
        return e;
      });
      return `[${errInfo.era ?? "Conway"}] ${compactErrors.join(" | ")}`;
    }
    return outer.message.slice(0, 1000);
  } catch {
    return rawText.slice(0, 1000);
  }
}

function encodeCborLength(majorType: number, len: number): string {
  const mt = majorType << 5;
  if (len < 24) {
    return (mt | len).toString(16).padStart(2, "0");
  }
  if (len <= 0xff) {
    return (mt | 24).toString(16).padStart(2, "0") + len.toString(16).padStart(2, "0");
  }
  if (len <= 0xffff) {
    return (mt | 25).toString(16).padStart(2, "0") + len.toString(16).padStart(4, "0");
  }
  return (mt | 26).toString(16).padStart(2, "0") + len.toString(16).padStart(8, "0");
}

function applyCborEncoding(scriptHex: string): string {
  const clean = scriptHex.replace(/^0x/i, "").trim();
  return encodeCborLength(2, clean.length / 2) + clean;
}

function encodeCborUint(value: bigint | number): string {
  const n = BigInt(value);
  if (n < 24n) {
    return Number(n).toString(16).padStart(2, "0");
  }
  if (n <= 0xffn) {
    return "18" + Number(n).toString(16).padStart(2, "0");
  }
  if (n <= 0xffffn) {
    return "19" + Number(n).toString(16).padStart(4, "0");
  }
  if (n <= 0xffffffffn) {
    return "1a" + Number(n).toString(16).padStart(8, "0");
  }
  return "1b" + n.toString(16).padStart(16, "0");
}

function createDemeterClient(apiKey: string): IFetcher & ISubmitter {
  const getJson = async <T>(endpoint: string): Promise<T> => {
    const res = await fetch(`${DEMETER_BASE_URL}${endpoint}`, {
      headers: { "dmtr-api-key": apiKey },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Demeter ${endpoint} devolvio HTTP ${res.status}: ${text}`);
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
      return getJson<Protocol>("/epochs/latest/parameters");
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
        throw new Error(
          `Error al enviar TX a Demeter (HTTP ${res.status}): ${summarizeSubmitError(bodyText)}`,
        );
      }
      try {
        return JSON.parse(bodyText);
      } catch {
        return bodyText.replace(/^"|"$/g, "").trim();
      }
    },
  };
}

function buildCostmdlsV3(protocol: Protocol): Costmdls {
  const costmdls = new Costmdls();
  const protoAny = protocol as unknown as {
    cost_models?: Record<string, Record<string, number> | number[]>;
    costModels?: Record<string, Record<string, number> | number[]>;
  };

  const modelsContainer = protoAny.cost_models ?? protoAny.costModels;
  const rawV3 =
    modelsContainer?.PlutusV3 ??
    modelsContainer?.plutus_v3 ??
    modelsContainer?.PlutusV3CostModel;

  if (Array.isArray(rawV3)) {
    costmdls.insert(new CostModel(PlutusLanguageVersion.V3, rawV3.map(Number)));
    return costmdls;
  }

  if (rawV3 && typeof rawV3 === "object") {
    const orderedKeys = Object.keys(rawV3).sort((a, b) => Number(a) - Number(b));
    const values = orderedKeys.map((k) => Number(rawV3[k]));
    costmdls.insert(new CostModel(PlutusLanguageVersion.V3, values));
    return costmdls;
  }

  throw new Error(
    `No se encontraron costModels.PlutusV3 en los parametros de protocolo. Claves disponibles: ${Object.keys(modelsContainer ?? {}).join(", ") || "ninguna"}`,
  );
}

function getLovelace(utxo: UTxO): bigint {
  const item = utxo.output.amount.find((a) => a.unit === "lovelace");
  return BigInt(item?.quantity ?? "0");
}

function isAdaOnlyUtxo(utxo: UTxO): boolean {
  return utxo.output.amount.every((a) => a.unit === "lovelace");
}

function compareTxInputs(
  a: { txHash: string; outputIndex: number },
  b: { txHash: string; outputIndex: number },
): number {
  const bufA = Buffer.from(a.txHash.toLowerCase(), "hex");
  const bufB = Buffer.from(b.txHash.toLowerCase(), "hex");
  const cmpHash = Buffer.compare(bufA, bufB);
  if (cmpHash !== 0) return cmpHash;
  return a.outputIndex - b.outputIndex;
}

function buildConwayRedeemersMapHex(
  tag: number,
  index: bigint,
  dataHex: string,
  mem: bigint,
  steps: bigint,
): string {
  const keyTuple =
    encodeCborLength(4, 2) + encodeCborUint(tag) + encodeCborUint(index);
  const exUnitsTuple =
    encodeCborLength(4, 2) + encodeCborUint(mem) + encodeCborUint(steps);
  const valTuple =
    encodeCborLength(4, 2) + dataHex.replace(/^0x/i, "") + exUnitsTuple;

  return encodeCborLength(5, 1) + keyTuple + valTuple;
}

function buildCoreValue(lovelace: bigint, allAmounts: BlockfrostAmountItem[]): Value {
  const assetsMap = new Map<string, bigint>();
  for (const amt of allAmounts) {
    if (amt.unit !== "lovelace") {
      const prev = assetsMap.get(amt.unit) ?? 0n;
      assetsMap.set(amt.unit, prev + BigInt(amt.quantity));
    }
  }

  const ValueCtor = Value as unknown as {
    fromCore?: (core: Record<string, unknown>) => Value;
  };

  if (typeof ValueCtor.fromCore === "function" && assetsMap.size > 0) {
    try {
      const v = ValueCtor.fromCore({
        coins: lovelace,
        assets: assetsMap,
      });
      if (v.multiasset?.()) {
        return v;
      }
    } catch {
      // fallback a Value simple
    }
  }

  return new Value(lovelace);
}

function buildBodyViaFromCore(
  inputs: TransactionInput[],
  outputs: TransactionOutput[],
  collaterals: TransactionInput[],
  estimatedFee: bigint,
  ownerPkh: string,
  scriptDataHash: ReturnType<typeof hashScriptData>,
): TransactionBody {
  const BodyCtor = TransactionBody as unknown as {
    fromCore?: (core: Record<string, unknown>) => TransactionBody;
  };

  const collateralCore = collaterals.map((c) => c.toCore());

  if (typeof BodyCtor.fromCore === "function") {
    return BodyCtor.fromCore({
      inputs: inputs.map((i) => i.toCore()),
      outputs: outputs.map((o) => o.toCore()),
      fee: estimatedFee,
      collaterals: collateralCore,
      collateral: collateralCore,
      collateralInputs: collateralCore,
      requiredExtraSignatures: [ownerPkh],
      scriptIntegrityHash: scriptDataHash ? scriptDataHash.toString() : undefined,
    });
  }

  const fallbackBody = new TransactionBody(inputs, outputs, estimatedFee);
  fallbackBody.setCollateral(collaterals);
  fallbackBody.setRequiredSigners([HexBlob(ownerPkh)]);
  if (scriptDataHash) {
    fallbackBody.setScriptDataHash(scriptDataHash);
  }
  return fallbackBody;
}

function buildWitnessesDoubleCbor(
  compiledCodeHex: string,
  redeemersMapHex: string,
): TransactionWitnessSet {
  const scriptWithSecondCbor = applyCborEncoding(compiledCodeHex);
  const plutusV3ArrayCbor = encodeCborLength(4, 1) + scriptWithSecondCbor;
  const witnessMapHex =
    encodeCborLength(5, 2) +
    "05" +
    redeemersMapHex +
    "07" +
    plutusV3ArrayCbor;
  return TransactionWitnessSet.fromCbor(HexBlob(witnessMapHex));
}

function computeScriptDataHashV3(
  costmdls: Costmdls,
  redeemers: Redeemers,
): ReturnType<typeof hashScriptData> {
  const hashFn = hashScriptData as unknown as (
    costModels: Costmdls,
    redeemers: Redeemers,
    datums?: PlutusData[],
  ) => ReturnType<typeof hashScriptData>;

  try {
    return hashFn(costmdls, redeemers, []);
  } catch {
    return hashScriptData(costmdls, redeemers);
  }
}

async function main() {
  const apiKey = process.env.DEMETER_API_KEY || process.env.BLOCKFROST_API_KEY;
  const rawMnemonic = process.env.MNEMONIC || process.env.WALLET_MNEMONIC;
  const mnemonicWords = rawMnemonic ? rawMnemonic.trim().split(new RegExp("\\s+")) : [];

  if (!apiKey || mnemonicWords.length < 12) {
    throw new Error("Faltan DEMETER_API_KEY o MNEMONIC en .env.local o ../.env");
  }

  const blueprintPath = path.resolve(__dirname, "../../on-chain/plutus.json");
  const blueprint = JSON.parse(fs.readFileSync(blueprintPath, "utf8"));
  const validator = blueprint.validators.find(
    (v: { title: string }) =>
      v.title === "devx_vault.devx_vault.spend" ||
      (v.title.includes("devx_vault") && v.title.endsWith(".spend")),
  );

  if (!validator) {
    throw new Error("No se encontro el validador spend de devx_vault en plutus.json");
  }

  const plutusScript = PlutusV3Script.fromCbor(HexBlob(validator.compiledCode));
  const scriptHash = plutusScript.hash().toString();
  console.log("PlutusV3Script hash:", scriptHash);

  const demeter = createDemeterClient(apiKey);
  const wallet = new MeshWallet({
    networkId: 0,
    fetcher: demeter,
    submitter: demeter,
    key: { type: "mnemonic", words: mnemonicWords },
  });

  await wallet.init();

  const changeAddress = await wallet.getChangeAddress();
  console.log("Change address:", changeAddress);
  const { pubKeyHash: ownerPkh } = deserializeAddress(changeAddress);

  const policyId = process.env.DEVX_POLICY_ID || DEFAULT_POLICY_ID;
  const assetNameHex = process.env.DEVX_ASSET_NAME_HEX || stringToHex("DEVX2026");
  const assetUnit = `${policyId}${assetNameHex}`;

  const protocol = await demeter.fetchProtocolParameters();
  const walletUtxos = await demeter.fetchAddressUTxOs(changeAddress);

  const resumenUtxos = walletUtxos.map((u) => {
    const lovelace = getLovelace(u);
    return `${u.input.txHash.slice(0, 8)}...#${u.input.outputIndex} (${Number(lovelace) / 1_000_000} tADA, assets: ${u.output.amount.length})`;
  });
  console.log("UTxOs en wallet:", resumenUtxos.length ? resumenUtxos : "ninguna");

  const txUtxos = await demeter.fetchUTxOs(TARGET_LOCK_TX_HASH);
  const targetScriptUtxo = txUtxos.find((u) =>
    u.output.amount.some((a) => a.unit === assetUnit),
  );

  if (!targetScriptUtxo) {
    throw new Error(`No se encontro ninguna UTxO en ${TARGET_LOCK_TX_HASH} con ${assetUnit}`);
  }

  console.log(
    "UTxO bloqueada encontrada:",
    `${targetScriptUtxo.input.txHash}#${targetScriptUtxo.input.outputIndex}`,
  );

  const collateralUtxo = walletUtxos.find(
    (u) => isAdaOnlyUtxo(u) && getLovelace(u) >= 2_000_000n,
  );
  if (!collateralUtxo) {
    throw new Error(
      `Tu wallet (${changeAddress}) no tiene una UTxO solo de tADA (>= 2 tADA) para colateral.`,
    );
  }

  const totalInAda = getLovelace(targetScriptUtxo) + getLovelace(collateralUtxo);
  const estimatedFee = 1_000_000n;
  const returnAda = totalInAda - estimatedFee;

  if (returnAda <= 0n) {
    throw new Error("Saldo insuficiente para cubrir la comision estimada.");
  }

  const sortedInputRefs = [
    targetScriptUtxo.input,
    collateralUtxo.input,
  ].sort(compareTxInputs);

  const spendRedeemerIndex = BigInt(
    sortedInputRefs.findIndex(
      (inp) =>
        inp.txHash.toLowerCase() === targetScriptUtxo.input.txHash.toLowerCase() &&
        inp.outputIndex === targetScriptUtxo.input.outputIndex,
    ),
  );
  console.log("Spend redeemer index:", spendRedeemerIndex.toString());

  const outValue = buildCoreValue(returnAda, [
    ...targetScriptUtxo.output.amount,
    ...collateralUtxo.output.amount,
  ]);

  const inputs = sortedInputRefs.map(
    (inp) =>
      new TransactionInput(
        deserializeTxHash(inp.txHash),
        BigInt(inp.outputIndex),
      ),
  );

  const outputs = [
    new TransactionOutput(Address.fromBech32(changeAddress), outValue),
  ];

  const collaterals = [
    new TransactionInput(
      deserializeTxHash(collateralUtxo.input.txHash),
      BigInt(collateralUtxo.input.outputIndex),
    ),
  ];

  const redeemersMapHex = buildConwayRedeemersMapHex(
    0,
    spendRedeemerIndex,
    REDEEMER_CONSTR_0_CBOR_HEX,
    1_000_000n,
    500_000_000n,
  );

  const RedeemersCtor = Redeemers as unknown as {
    fromCbor?: (hex: ReturnType<typeof HexBlob>) => Redeemers;
  };

  if (typeof RedeemersCtor.fromCbor !== "function") {
    throw new Error("Redeemers.fromCbor no esta disponible en @meshsdk/core-cst");
  }

  const redeemers = RedeemersCtor.fromCbor(HexBlob(redeemersMapHex));
  const costmdls = buildCostmdlsV3(protocol);
  const scriptDataHash = computeScriptDataHashV3(costmdls, redeemers);

  const body = buildBodyViaFromCore(
    inputs,
    outputs,
    collaterals,
    estimatedFee,
    ownerPkh,
    scriptDataHash,
  );

  const witnesses = buildWitnessesDoubleCbor(
    validator.compiledCode,
    redeemersMapHex,
  );

  const unsignedTx = new Transaction(body, witnesses);
  const unsignedTxHex = unsignedTx.toCbor().toString();

  const signedTx = await wallet.signTx(unsignedTxHex, true);
  const txHash = await demeter.submitTx(signedTx);

  console.log("Retiro ejecutado desde devx_vault!");
  console.log("UTxO gastada:", `${targetScriptUtxo.input.txHash}#${targetScriptUtxo.input.outputIndex}`);
  console.log("Tx Hash:", txHash);
  console.log("Cardanoscan: https://preprod.cardanoscan.io/transaction/" + txHash);
}

main().catch((err) => {
  console.error("Error en unlock-demo:", err);
  process.exit(1);
});