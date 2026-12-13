import { useEffect, useMemo, useState } from "react";
import { AlwaysTrueContract, type WalletLike } from "cardano-devx-off-chain";
import {
  Address,
  HexBlob,
  PlutusV3Script,
  Transaction,
  TransactionUnspentOutput,
} from "@meshsdk/core-cst";
import { VAULT_CONFIG } from "./config/vault";

type ActionMode = "lock" | "unlock";
type SectionFilter = "feed" | "lock" | "unlock";

interface MeshAmount {
  unit: string;
  quantity: string;
}

interface MeshUTxO {
  input: {
    txHash: string;
    outputIndex: number;
  };
  output: {
    address: string;
    amount: MeshAmount[];
    dataHash?: string;
    plutusData?: string;
    scriptHash?: string;
  };
}

interface MeshFetcher {
  fetchAddressUTxOs: (address: string, asset?: string) => Promise<MeshUTxO[]>;
  fetchUTxOs: (hash: string, outputIndex?: number) => Promise<MeshUTxO[]>;
  fetchProtocolParameters: (epoch?: number) => Promise<unknown>;
  fetchCostModels?: (epoch?: number) => Promise<unknown>;
  registerOverrideUtxo?: (utxo: MeshUTxO) => void;
}

interface MeshSubmitter {
  submitTx: (tx: string) => Promise<string>;
}

interface Cip30Api {
  getChangeAddress: () => Promise<string>;
  getUsedAddresses: () => Promise<string[]>;
  getUtxos: () => Promise<string[] | undefined>;
  getCollateral?: () => Promise<string[] | undefined>;
  signTx: (tx: string, partialSign: boolean) => Promise<string>;
  submitTx: (tx: string) => Promise<string>;
}

interface Cip30WalletProvider {
  name?: string;
  enable: () => Promise<Cip30Api>;
}

interface FeedPost {
  id: string;
  mode: ActionMode;
  title: string;
  summary: string;
  txHash: string;
  meta: string;
  isLive?: boolean;
}

interface KoiosUtxoRow {
  tx_hash: string;
  tx_index: number;
  address: string;
  value: string;
  datum_hash: string | null;
  inline_datum?: { bytes?: string; value?: unknown } | null;
  reference_script?: { hash?: string } | null;
  is_spent?: boolean;
  asset_list?: Array<{
    policy_id: string;
    asset_name: string;
    quantity: string;
  }>;
}

const INITIAL_POSTS: FeedPost[] = [
  {
    id: "post-unlock-latest",
    mode: "unlock",
    title: "Retiro validado desde devx_vault",
    summary:
      "Se retiraron 10 DEVX2026 + 2.0 ADA del script y volvieron a la wallet en Preprod.",
    txHash: VAULT_CONFIG.sampleTxs.unlock,
    meta: "UTxO gastada: 8bc7f62b...#0 · Redeemer: Constr(0, []) · Index: 1",
  },
  {
    id: "post-lock-prev",
    mode: "lock",
    title: "Bloqueo confirmado en devx_vault",
    summary:
      "Se enviaron 10 DEVX2026 y 2.0 ADA hacia la dirección del validador Plutus V3.",
    txHash: VAULT_CONFIG.sampleTxs.lock,
    meta: "Script Hash: 629b415e... · Red: Preprod (Conway)",
  },
];

const SELECTED_UTXO_STORAGE_KEY = "ramdev:selectedUtxo";

function readStoredUtxo(): string {
  try {
    return window.localStorage.getItem(SELECTED_UTXO_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function storeUtxo(value: string): void {
  try {
    window.localStorage.setItem(SELECTED_UTXO_STORAGE_KEY, value);
  } catch {
    // localStorage no disponible
  }
}

function getEternlProvider(): Cip30WalletProvider | undefined {
  const win = window as unknown as {
    cardano?: { eternl?: Cip30WalletProvider };
  };
  return win.cardano?.eternl;
}

function getViteDemeterKey(): string | undefined {
  const meta = import.meta as unknown as {
    env?: Record<string, string | undefined>;
  };
  return meta.env?.VITE_DEMETER_API_KEY?.trim() || undefined;
}

function hexToBytes(hexStr: string): Uint8Array {
  const cleanHex = hexStr.replace(/^0x/i, "").replace(/\s+/g, "").trim();
  if (!cleanHex || cleanHex.length % 2 !== 0) {
    throw new Error("CBOR hexadecimal inválido o de longitud impar.");
  }
  const matched = cleanHex.match(/.{1,2}/g) ?? [];
  return new Uint8Array(matched.map((byte) => parseInt(byte, 16)));
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function concatBytes(parts: Uint8Array[]): Uint8Array {
  const total = parts.reduce((acc, p) => acc + p.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/*  Mini lector CBOR: ensamblado de TX firmada                         */
/* ------------------------------------------------------------------ */

interface CborHead {
  major: number;
  arg: number;
  next: number;
  indefinite: boolean;
}

function cborReadHead(b: Uint8Array, offset: number): CborHead {
  const ib = b[offset];
  if (ib === undefined) throw new Error("CBOR truncado.");
  const major = ib >> 5;
  const ai = ib & 0x1f;
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let p = offset + 1;
  let arg = 0;
  let indefinite = false;

  if (ai < 24) {
    arg = ai;
  } else if (ai === 24) {
    arg = b[p] ?? 0;
    p += 1;
  } else if (ai === 25) {
    arg = dv.getUint16(p);
    p += 2;
  } else if (ai === 26) {
    arg = dv.getUint32(p);
    p += 4;
  } else if (ai === 27) {
    arg = Number(dv.getBigUint64(p));
    p += 8;
  } else if (ai === 31) {
    indefinite = true;
  } else {
    throw new Error("CBOR inválido (información adicional reservada).");
  }

  return { major, arg, next: p, indefinite };
}

function cborSkip(b: Uint8Array, offset: number): number {
  const h = cborReadHead(b, offset);

  if (h.major === 0 || h.major === 1 || h.major === 7) {
    return h.next;
  }

  if (h.major === 2 || h.major === 3) {
    if (!h.indefinite) return h.next + h.arg;
    let p = h.next;
    while (b[p] !== 0xff) p = cborSkip(b, p);
    return p + 1;
  }

  if (h.major === 4) {
    let p = h.next;
    if (h.indefinite) {
      while (b[p] !== 0xff) p = cborSkip(b, p);
      return p + 1;
    }
    for (let i = 0; i < h.arg; i++) p = cborSkip(b, p);
    return p;
  }

  if (h.major === 5) {
    let p = h.next;
    if (h.indefinite) {
      while (b[p] !== 0xff) {
        p = cborSkip(b, p);
        p = cborSkip(b, p);
      }
      return p + 1;
    }
    for (let i = 0; i < h.arg; i++) {
      p = cborSkip(b, p);
      p = cborSkip(b, p);
    }
    return p;
  }

  return cborSkip(b, h.next);
}

interface MapEntry {
  key: string;
  raw: Uint8Array;
}

function parseCborMapEntries(b: Uint8Array): MapEntry[] {
  const h = cborReadHead(b, 0);
  if (h.major !== 5) {
    throw new Error("Se esperaba un mapa CBOR.");
  }
  const entries: MapEntry[] = [];
  let p = h.next;
  const count = h.indefinite ? Number.POSITIVE_INFINITY : h.arg;
  for (let i = 0; i < count; i++) {
    if (h.indefinite && b[p] === 0xff) break;
    const keyEnd = cborSkip(b, p);
    const valEnd = cborSkip(b, keyEnd);
    entries.push({
      key: bytesToHex(b.slice(p, keyEnd)),
      raw: b.slice(p, valEnd),
    });
    p = valEnd;
  }
  return entries;
}

function encodeMapHeader(count: number): Uint8Array {
  if (count < 24) return Uint8Array.of(0xa0 | count);
  if (count <= 0xff) return Uint8Array.of(0xb8, count);
  return Uint8Array.of(0xb9, (count >> 8) & 0xff, count & 0xff);
}

const WALLET_OWNED_WITNESS_KEYS = new Set(["00", "02"]);

function mergeWitnessSets(original: Uint8Array, fromWallet: Uint8Array): Uint8Array {
  const a = parseCborMapEntries(original);
  const b = parseCborMapEntries(fromWallet);
  const originalKeys = new Set(a.map((e) => e.key));

  const keptOriginal = a.filter(
    (e) => !(WALLET_OWNED_WITNESS_KEYS.has(e.key) && b.some((w) => w.key === e.key)),
  );
  const fromWalletToAdd = b.filter(
    (e) => WALLET_OWNED_WITNESS_KEYS.has(e.key) || !originalKeys.has(e.key),
  );

  const all = [...keptOriginal, ...fromWalletToAdd];
  return concatBytes([encodeMapHeader(all.length), ...all.map((e) => e.raw)]);
}

function assembleSignedTx(unsignedTxHex: string, signedHex: string): string {
  const unsigned = hexToBytes(unsignedTxHex);
  const signed = hexToBytes(signedHex);

  if (signed[0] === 0x84) {
    return bytesToHex(signed);
  }

  if (unsigned[0] !== 0x84) {
    throw new Error(
      "La transacción sin firmar no tiene el formato esperado (array de 4).",
    );
  }

  const bodyStart = 1;
  const bodyEnd = cborSkip(unsigned, bodyStart);
  const wsEnd = cborSkip(unsigned, bodyEnd);

  const body = unsigned.slice(bodyStart, bodyEnd);
  const originalWitnessSet = unsigned.slice(bodyEnd, wsEnd);
  const rest = unsigned.slice(wsEnd);

  const mergedWitnessSet = mergeWitnessSets(originalWitnessSet, signed);

  return bytesToHex(
    concatBytes([Uint8Array.of(0x84), body, mergedWitnessSet, rest]),
  );
}

/* ------------------------------------------------------------------ */
/*  Verificación previa de la TX de unlock                            */
/* ------------------------------------------------------------------ */

function scriptHashFromAddress(bech32Address: string): string | undefined {
  try {
    const addr = Address.fromBech32(bech32Address as never) as unknown as {
      toBytes: () => string;
    };
    const hex = String(addr.toBytes());
    const addrType = parseInt(hex.slice(0, 1), 16);
    if (![1, 3, 5, 7].includes(addrType)) return undefined;
    return hex.slice(2, 58);
  } catch {
    return undefined;
  }
}

function skipSetTag(b: Uint8Array, offset: number): number {
  if (b[offset] === 0xd9 && b[offset + 1] === 0x01 && b[offset + 2] === 0x02) {
    return offset + 3;
  }
  return offset;
}

const DOUBLE_CBOR_HINT =
  "El script dentro del witness no tiene la doble capa de CBOR que exige el ledger.";

function inspectUnlockTx(unsignedTxHex: string, utxoAddress: string): string[] {
  const problems: string[] = [];

  let tx: Uint8Array;
  try {
    tx = hexToBytes(unsignedTxHex);
  } catch {
    return ["la TX construida no es un hexadecimal válido"];
  }
  if (tx[0] !== 0x84) {
    return ["la TX construida no tiene formato de array de 4 elementos"];
  }

  try {
    const bodyEnd = cborSkip(tx, 1);
    const wsEnd = cborSkip(tx, bodyEnd);

    const bodyKeys = new Set(
      parseCborMapEntries(tx.slice(1, bodyEnd)).map((e) => e.key),
    );
    if (!bodyKeys.has("0b")) problems.push("el body no tiene script_data_hash");
    if (!bodyKeys.has("0d")) problems.push("el body no tiene colateral");

    const wsEntries = parseCborMapEntries(tx.slice(bodyEnd, wsEnd));
    if (!wsEntries.some((e) => e.key === "05"))
      problems.push("faltan los redeemers en los witnesses");

    const v3Entry = wsEntries.find((e) => e.key === "07");
    if (!v3Entry) {
      problems.push("la TX no incluye ningún script PlutusV3 en los witnesses");
      return problems;
    }

    const expectedHash = scriptHashFromAddress(utxoAddress);
    if (!expectedHash) {
      problems.push("la UTxO objetivo no está en una dirección de script");
    }

    const arr = v3Entry.raw.slice(1);
    let p = skipSetTag(arr, 0);
    const head = cborReadHead(arr, p);
    if (head.major !== 4) {
      problems.push("los scripts PlutusV3 del witness tienen un formato inesperado");
      return problems;
    }
    p = head.next;
    const count = head.indefinite ? Number.POSITIVE_INFINITY : head.arg;

    for (let i = 0; i < count; i++) {
      if (head.indefinite && arr[p] === 0xff) break;
      const end = cborSkip(arr, p);
      const item = arr.slice(p, end);
      p = end;

      const ih = cborReadHead(item, 0);
      if (ih.major !== 2 || ih.indefinite) {
        problems.push("un script del witness no es un byte string");
        continue;
      }
      const content = item.slice(ih.next, ih.next + ih.arg);

      let wellFormed = false;
      try {
        wellFormed =
          content.length > 0 &&
          content[0] >> 5 === 2 &&
          cborSkip(content, 0) === content.length;
      } catch {
        wellFormed = false;
      }

      if (!wellFormed) {
        problems.push(
          `script malformado (MalformedScriptWitnesses). ${DOUBLE_CBOR_HINT}`,
        );
        continue;
      }

      if (expectedHash) {
        try {
          const witnessHash = String(
            PlutusV3Script.fromCbor(HexBlob(bytesToHex(item))).hash(),
          );
          if (witnessHash.toLowerCase() !== expectedHash.toLowerCase()) {
            problems.push(
              `el hash del script del witness (${witnessHash.slice(0, 12)}...) no coincide con el de la dirección donde está bloqueada la UTxO (${expectedHash.slice(0, 12)}...).`,
            );
          }
        } catch {
          // No se pudo calcular el hash localmente
        }
      }
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    problems.push(`no se pudo inspeccionar la TX: ${msg}`);
  }

  return problems;
}

/* ------------------------------------------------------------------ */
/*  Parámetros de protocolo y cost models (formato Mesh)               */
/* ------------------------------------------------------------------ */

type RawParams = Record<string, unknown>;

function pickRaw(raw: RawParams, ...keys: string[]): unknown {
  for (const k of keys) {
    const v = raw[k];
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

function toFiniteNumber(v: unknown): number | undefined {
  if (typeof v === "number" || typeof v === "string" || typeof v === "bigint") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function requireNum(raw: RawParams, label: string, ...keys: string[]): number {
  const n = toFiniteNumber(pickRaw(raw, ...keys));
  if (n === undefined) {
    throw new Error(
      `Parámetro de protocolo faltante o inválido: ${label} (se buscó: ${keys.join(", ")}).`,
    );
  }
  return n;
}

function optNum(raw: RawParams, ...keys: string[]): number {
  return toFiniteNumber(pickRaw(raw, ...keys)) ?? 0;
}

function normalizeProtocolParameters(rawInput: unknown): Record<string, unknown> {
  const raw = (rawInput ?? {}) as RawParams;

  const maxTxExMem = requireNum(
    raw,
    "max_tx_ex_mem",
    "max_tx_ex_mem",
    "maxTxExMem",
  );
  const maxTxExSteps = requireNum(
    raw,
    "max_tx_ex_steps",
    "max_tx_ex_steps",
    "maxTxExSteps",
  );

  return {
    epoch: optNum(raw, "epoch_no", "epoch"),
    minFeeA: requireNum(raw, "min_fee_a", "min_fee_a", "minFeeA"),
    minFeeB: requireNum(raw, "min_fee_b", "min_fee_b", "minFeeB"),
    maxBlockSize: optNum(raw, "max_block_size", "maxBlockSize"),
    maxTxSize: requireNum(raw, "max_tx_size", "max_tx_size", "maxTxSize"),
    maxBlockHeaderSize: optNum(
      raw,
      "max_bh_size",
      "max_block_header_size",
      "maxBlockHeaderSize",
    ),
    keyDeposit: optNum(raw, "key_deposit", "keyDeposit"),
    poolDeposit: optNum(raw, "pool_deposit", "poolDeposit"),
    decentralisation: optNum(
      raw,
      "decentralisation",
      "decentralisation_param",
      "decentralisationParam",
    ),
    minPoolCost: String(pickRaw(raw, "min_pool_cost", "minPoolCost") ?? "0"),
    priceMem: requireNum(raw, "price_mem", "price_mem", "priceMem"),
    priceStep: requireNum(raw, "price_step", "price_step", "priceStep"),
    maxTxExMem: String(maxTxExMem),
    maxTxExSteps: String(maxTxExSteps),
    maxBlockExMem: String(optNum(raw, "max_block_ex_mem", "maxBlockExMem")),
    maxBlockExSteps: String(optNum(raw, "max_block_ex_steps", "maxBlockExSteps")),
    maxValSize: requireNum(raw, "max_val_size", "max_val_size", "maxValSize"),
    collateralPercent: requireNum(
      raw,
      "collateral_percent",
      "collateral_percent",
      "collateralPercent",
    ),
    maxCollateralInputs: requireNum(
      raw,
      "max_collateral_inputs",
      "max_collateral_inputs",
      "maxCollateralInputs",
    ),
    coinsPerUtxoSize: requireNum(
      raw,
      "coins_per_utxo_size",
      "coins_per_utxo_size",
      "coinsPerUtxoSize",
    ),
    minFeeRefScriptCostPerByte:
      toFiniteNumber(
        pickRaw(raw, "min_fee_ref_script_cost_per_byte", "minFeeRefScriptCostPerByte"),
      ) ?? 15,
  };
}

function toNumberList(v: unknown): number[] | undefined {
  let list: unknown[] | undefined;
  if (Array.isArray(v)) {
    list = v;
  } else if (v && typeof v === "object") {
    list = Object.values(v as Record<string, unknown>);
  }
  if (!list) return undefined;
  const nums = list.map((x) => Number(x));
  if (nums.some((n) => !Number.isFinite(n))) return undefined;
  return nums;
}

function extractCostModels(rawInput: unknown): Record<string, number[]> | undefined {
  try {
    const raw = (rawInput ?? {}) as RawParams;
    const container = (pickRaw(raw, "cost_models_raw", "cost_models", "costModels") ??
      {}) as Record<string, unknown>;

    const result: Record<string, number[]> = {};
    for (const name of ["PlutusV1", "PlutusV2", "PlutusV3"]) {
      const candidate =
        container[name] ??
        container[name.toLowerCase()] ??
        container[name.replace("Plutus", "plutus_")] ??
        container[name.replace("Plutus", "Plutus:")];
      const list = toNumberList(candidate);
      if (list && list.length > 0) result[name] = list;
    }

    return result.PlutusV3 ? result : undefined;
  } catch {
    return undefined;
  }
}

async function verifyNetworkParams(provider: MeshFetcher): Promise<string> {
  try {
    const protocol = (await provider.fetchProtocolParameters()) as Record<
      string,
      unknown
    >;
    const maxMem = String(protocol.maxTxExMem ?? "?");
    const maxSteps = String(protocol.maxTxExSteps ?? "?");
    let v3Info = "cost models: no disponible";
    if (provider.fetchCostModels) {
      const models = (await provider.fetchCostModels()) as
        | Record<string, number[]>
        | undefined;
      v3Info = `PlutusV3: ${models?.PlutusV3?.length ?? 0} valores`;
    }
    const summary = `Red OK (maxTxExMem=${maxMem}, maxTxExSteps=${maxSteps}, ${v3Info})`;
    console.info("[ramdev] Parámetros de red:", summary);
    return summary;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[ramdev] Parámetros de red no verificados:", msg);
    return `Parámetros de red no verificados: ${msg}`;
  }
}

/* ------------------------------------------------------------------ */

function decodeBech32OrHexAddress(rawAddress: string): string {
  if (!rawAddress) return "";
  if (rawAddress.startsWith("addr")) {
    return rawAddress;
  }
  const bytes = hexToBytes(rawAddress);
  return Address.fromBytes(bytes as never).toBech32();
}

function parseCip30Utxos(cborHexList: string[] | undefined): MeshUTxO[] {
  if (!cborHexList || cborHexList.length === 0) return [];
  const parsed: MeshUTxO[] = [];

  for (const hex of cborHexList) {
    try {
      const unspent = TransactionUnspentOutput.fromCbor(hex as never);
      const [txIn, txOut] = unspent.toCore() as unknown as [
        { txId: string; index: number },
        {
          address: string;
          value: {
            coins: bigint | number | string;
            assets?: Map<string, bigint | number | string>;
          };
          datumHash?: string;
          inlineDatum?: string;
          scriptRef?: { hash?: () => string };
        },
      ];

      const resolvedAddr =
        typeof txOut.address === "string" && txOut.address.trim().length > 0
          ? decodeBech32OrHexAddress(txOut.address.trim())
          : "";
      if (!resolvedAddr) continue;

      const amounts: MeshAmount[] = [
        { unit: "lovelace", quantity: String(txOut.value.coins ?? 0) },
      ];

      if (txOut.value.assets) {
        for (const [unit, qty] of txOut.value.assets.entries()) {
          amounts.push({ unit, quantity: String(qty) });
        }
      }

      parsed.push({
        input: {
          txHash: String(txIn.txId),
          outputIndex: Number(txIn.index),
        },
        output: {
          address: resolvedAddr,
          amount: amounts,
          dataHash: txOut.datumHash ? String(txOut.datumHash) : undefined,
          plutusData: txOut.inlineDatum ? String(txOut.inlineDatum) : undefined,
          scriptHash: txOut.scriptRef?.hash?.(),
        },
      });
    } catch {
      // Ignora entradas CBOR no compatibles
    }
  }

  return parsed;
}

function mapKoiosRowToMeshUtxo(row: KoiosUtxoRow): MeshUTxO | undefined {
  const resolvedAddress =
    typeof row.address === "string" && row.address.trim().length > 0
      ? row.address.trim()
      : "";
  if (!resolvedAddress) return undefined;

  const amount: MeshAmount[] = [{ unit: "lovelace", quantity: String(row.value) }];
  for (const asset of row.asset_list ?? []) {
    amount.push({
      unit: `${asset.policy_id}${asset.asset_name}`,
      quantity: String(asset.quantity),
    });
  }

  return {
    input: { txHash: row.tx_hash, outputIndex: Number(row.tx_index) },
    output: {
      address: resolvedAddress,
      amount,
      dataHash: row.datum_hash ?? undefined,
      plutusData: row.inline_datum?.bytes,
      scriptHash: row.reference_script?.hash,
    },
  };
}

async function fetchUtxoFromKoiosPreprod(
  txHash: string,
  outputIndex: number,
): Promise<MeshUTxO | undefined> {
  try {
    const ref = `${txHash}#${outputIndex}`;
    const res = await fetch("/koios-preprod/utxo_info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ _utxo_refs: [ref] }),
    });

    if (!res.ok) return undefined;

    const rows = (await res.json()) as KoiosUtxoRow[];
    const row = rows.find(
      (r) =>
        r.tx_hash.toLowerCase() === txHash.toLowerCase() &&
        Number(r.tx_index) === outputIndex,
    );
    return row ? mapKoiosRowToMeshUtxo(row) : undefined;
  } catch {
    return undefined;
  }
}

async function submitTxToKoiosPreprod(signedTxHex: string): Promise<string> {
  const bytes = hexToBytes(signedTxHex);
  const res = await fetch("/koios-preprod/submittx", {
    method: "POST",
    headers: {
      "Content-Type": "application/cbor",
    },
    body: bytes as unknown as BodyInit,
  });
  const bodyText = await res.text();
  if (!res.ok) {
    throw new Error(`Koios /submittx devolvió HTTP ${res.status}: ${bodyText}`);
  }
  return bodyText.replace(/^"|"$/g, "").trim();
}

function createKoiosFallbackFetcher(): MeshFetcher {
  const overrideUtxos = new Map<string, MeshUTxO>();

  const getEpochParams = async (epoch?: number): Promise<Record<string, unknown>> => {
    let targetEpoch: number | undefined;

    if (typeof epoch === "number" && Number.isFinite(epoch)) {
      targetEpoch = epoch;
    } else {
      try {
        const tipRes = await fetch("/koios-preprod/tip");
        if (tipRes.ok) {
          const tipData = (await tipRes.json()) as Array<{
            epoch_no?: number | string;
            epoch?: number | string;
          }>;
          const rawEpoch = tipData[0]?.epoch_no ?? tipData[0]?.epoch;
          const parsed = Number(rawEpoch);
          if (Number.isFinite(parsed) && parsed > 0) {
            targetEpoch = parsed;
          }
        }
      } catch {
        targetEpoch = undefined;
      }
    }

    const query =
      typeof targetEpoch === "number" ? `?_epoch_no=${targetEpoch}` : "";
    const res = await fetch(`/koios-preprod/epoch_params${query}`);
    if (!res.ok) {
      throw new Error(`Koios epoch_params devolvió HTTP ${res.status}`);
    }
    const paramsList = (await res.json()) as Array<Record<string, unknown>>;
    const first = paramsList[0];
    if (!first) {
      throw new Error("Koios epoch_params devolvió una lista vacía.");
    }
    return first;
  };

  return {
    registerOverrideUtxo: (utxo: MeshUTxO) => {
      overrideUtxos.set(
        `${utxo.input.txHash.toLowerCase()}#${utxo.input.outputIndex}`,
        utxo,
      );
    },
    fetchAddressUTxOs: async (address: string, asset?: string) => {
      const res = await fetch("/koios-preprod/address_info", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ _addresses: [address] }),
      });
      const addrInfos = res.ok
        ? ((await res.json()) as Array<{ utxo_set?: KoiosUtxoRow[] }>)
        : [];
      const utxos = (addrInfos[0]?.utxo_set ?? [])
        .map(mapKoiosRowToMeshUtxo)
        .filter((u): u is MeshUTxO => Boolean(u));

      for (const cached of overrideUtxos.values()) {
        if (
          cached.output.address.toLowerCase() === address.toLowerCase() &&
          !utxos.some(
            (u) =>
              u.input.txHash.toLowerCase() === cached.input.txHash.toLowerCase() &&
              u.input.outputIndex === cached.input.outputIndex,
          )
        ) {
          utxos.push(cached);
        }
      }

      if (!asset) return utxos;
      return utxos.filter((u) => u.output.amount.some((a) => a.unit === asset));
    },
    fetchUTxOs: async (hash: string, outputIndex?: number): Promise<MeshUTxO[]> => {
      const res = await fetch("/koios-preprod/tx_utxos", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ _tx_hashes: [hash] }),
      });
      const txs = res.ok
        ? ((await res.json()) as Array<{
            tx_hash: string;
            outputs?: KoiosUtxoRow[];
          }>)
        : [];
      const outputs = (txs[0]?.outputs ?? [])
        .map(mapKoiosRowToMeshUtxo)
        .filter((u): u is MeshUTxO => Boolean(u));

      for (const cached of overrideUtxos.values()) {
        if (
          cached.input.txHash.toLowerCase() === hash.toLowerCase() &&
          !outputs.some((u) => u.input.outputIndex === cached.input.outputIndex)
        ) {
          outputs.push(cached);
        }
      }

      if (typeof outputIndex === "number") {
        return outputs.filter((u) => u.input.outputIndex === outputIndex);
      }
      return outputs;
    },
    fetchProtocolParameters: async (epoch?: number) => {
      return normalizeProtocolParameters(await getEpochParams(epoch));
    },
    fetchCostModels: async (epoch?: number) => {
      return extractCostModels(await getEpochParams(epoch));
    },
  };
}

function extractTxHashFallback(unsignedTxHex: string): string {
  try {
    const tx = Transaction.fromCbor(unsignedTxHex as never);
    const bodyHash = (
      tx as unknown as { body?: () => { hash?: () => string } }
    )
      .body?.()
      ?.hash?.();
    if (bodyHash) return String(bodyHash);
  } catch {
    // se informa abajo
  }
  throw new Error(
    "La red no devolvió el hash de la TX y no se pudo calcular localmente. Revisá Cardanoscan antes de reintentar.",
  );
}

function createBrowserFetcher(apiKey: string): MeshFetcher & MeshSubmitter {
  const baseUrl = VAULT_CONFIG.demeterDefaultUrl;
  const headers: Record<string, string> = { "dmtr-api-key": apiKey };
  const overrideUtxos = new Map<string, MeshUTxO>();

  const getJson = async <T,>(endpoint: string): Promise<T> => {
    const res = await fetch(`${baseUrl}${endpoint}`, { headers });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Demeter ${endpoint} devolvió HTTP ${res.status}: ${text}`);
    }
    return JSON.parse(text) as T;
  };

  return {
    registerOverrideUtxo: (utxo: MeshUTxO) => {
      overrideUtxos.set(
        `${utxo.input.txHash.toLowerCase()}#${utxo.input.outputIndex}`,
        utxo,
      );
    },
    fetchAddressUTxOs: async (address: string, asset?: string) => {
      const suffix = asset ? `/${encodeURIComponent(asset)}` : "";
      const data = await getJson<
        {
          address: string;
          tx_hash: string;
          output_index: number;
          amount: MeshAmount[];
          data_hash: string | null;
          inline_datum: string | null;
          reference_script_hash: string | null;
        }[]
      >(`/addresses/${address}/utxos${suffix}`);

      const utxos = data
        .filter(
          (item) =>
            typeof item.address === "string" && item.address.trim().length > 0,
        )
        .map((item) => ({
          input: { txHash: item.tx_hash, outputIndex: item.output_index },
          output: {
            address: item.address.trim(),
            amount: item.amount,
            dataHash: item.data_hash ?? undefined,
            plutusData: item.inline_datum ?? undefined,
            scriptHash: item.reference_script_hash ?? undefined,
          },
        }));

      for (const cached of overrideUtxos.values()) {
        if (
          cached.output.address.toLowerCase() === address.toLowerCase() &&
          !utxos.some(
            (u) =>
              u.input.txHash.toLowerCase() === cached.input.txHash.toLowerCase() &&
              u.input.outputIndex === cached.input.outputIndex,
          )
        ) {
          utxos.push(cached);
        }
      }

      return utxos;
    },
    fetchUTxOs: async (hash: string, outputIndex?: number): Promise<MeshUTxO[]> => {
      const txUtxos = await getJson<{
        hash: string;
        outputs: {
          address: string;
          amount: MeshAmount[];
          output_index: number;
          data_hash: string | null;
          inline_datum: string | null;
          reference_script_hash: string | null;
        }[];
      }>(`/txs/${hash}/utxos`);

      const mapped: MeshUTxO[] = txUtxos.outputs
        .filter(
          (out) =>
            typeof out.address === "string" && out.address.trim().length > 0,
        )
        .map((out) => ({
          input: { txHash: txUtxos.hash, outputIndex: out.output_index },
          output: {
            address: out.address.trim(),
            amount: out.amount,
            dataHash: out.data_hash ?? undefined,
            plutusData: out.inline_datum ?? undefined,
            scriptHash: out.reference_script_hash ?? undefined,
          },
        }));

      for (const cached of overrideUtxos.values()) {
        if (
          cached.input.txHash.toLowerCase() === hash.toLowerCase() &&
          !mapped.some((u) => u.input.outputIndex === cached.input.outputIndex)
        ) {
          mapped.push(cached);
        }
      }

      if (typeof outputIndex === "number") {
        return mapped.filter((u) => u.input.outputIndex === outputIndex);
      }
      return mapped;
    },
    fetchProtocolParameters: async () => {
      return normalizeProtocolParameters(
        await getJson<Record<string, unknown>>("/epochs/latest/parameters"),
      );
    },
    fetchCostModels: async () => {
      return extractCostModels(
        await getJson<Record<string, unknown>>("/epochs/latest/parameters"),
      );
    },
    submitTx: async (tx: string) => {
      const bytes = hexToBytes(tx);
      const res = await fetch(`${baseUrl}/tx/submit`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/cbor",
        },
        body: bytes as unknown as BodyInit,
      });
      const bodyText = await res.text();
      if (!res.ok) {
        throw new Error(`Error al enviar TX (HTTP ${res.status}): ${bodyText}`);
      }
      return bodyText.replace(/^"|"$/g, "").trim();
    },
  };
}

export default function App() {
  const [cip30Api, setCip30Api] = useState<Cip30Api | null>(null);
  const [walletAddress, setWalletAddress] = useState<string>("");
  const [walletConnected, setWalletConnected] = useState(false);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [activeSection, setActiveSection] = useState<SectionFilter>("feed");
  const [mode, setMode] = useState<ActionMode>("lock");
  const [searchQuery, setSearchQuery] = useState("");
  const [lockAssetAmount, setLockAssetAmount] = useState("10");
  const [lockAdaAmount, setLockAdaAmount] = useState("2");
  const [selectedUtxo, setSelectedUtxo] = useState<string>(() => {
    const saved = readStoredUtxo().trim();
    return saved || `${VAULT_CONFIG.sampleTxs.lock}#0`;
  });
  const [posts, setPosts] = useState<FeedPost[]>(INITIAL_POSTS);
  const [statusMessage, setStatusMessage] = useState(
    "Listo en Preprod. Conectá Eternl (CIP-30) para bloquear o retirar.",
  );

  const demeterApiKey = getViteDemeterKey();

  // La dirección configurada debe ser la del validador incluido en el Blueprint.
  const vaultScriptAddress = useMemo(() => VAULT_CONFIG.scriptAddress, []);
  const vaultScriptHash = useMemo(
    () => scriptHashFromAddress(VAULT_CONFIG.scriptAddress) ?? "Hash no disponible",
    [],
  );

  useEffect(() => {
    console.info("[ramdev] Vault Plutus V3 configurado:", {
      scriptHash: vaultScriptHash,
      scriptAddress: vaultScriptAddress,
    });
  }, [vaultScriptHash, vaultScriptAddress]);

  const visiblePosts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return posts.filter((post) => {
      const matchesSection =
        activeSection === "feed" ? true : post.mode === activeSection;
      const matchesQuery =
        !q ||
        post.txHash.toLowerCase().includes(q) ||
        post.title.toLowerCase().includes(q) ||
        post.meta.toLowerCase().includes(q);
      return matchesSection && matchesQuery;
    });
  }, [activeSection, posts, searchQuery]);

  const handleSelectSection = (next: SectionFilter) => {
    setActiveSection(next);
    if (next === "lock" || next === "unlock") setMode(next);
  };

  const handleUpdateSelectedUtxo = (value: string) => {
    setSelectedUtxo(value);
    storeUtxo(value);
  };

  const handleToggleWallet = async () => {
    if (walletConnected) {
      setCip30Api(null);
      setWalletAddress("");
      setWalletConnected(false);
      setStatusMessage("Wallet CIP-30 desconectada.");
      return;
    }

    const eternl = getEternlProvider();
    if (!eternl?.enable) {
      setStatusMessage(
        "No se detectó Eternl en el navegador. Verificá la extensión en Preprod.",
      );
      return;
    }

    try {
      setIsSubmitting(true);
      const api = await eternl.enable();
      const rawChange = await api.getChangeAddress();
      const used = await api.getUsedAddresses().catch(() => []);
      const resolvedAddr = decodeBech32OrHexAddress(rawChange || used[0] || "");

      setCip30Api(api);
      setWalletAddress(resolvedAddr);
      setWalletConnected(true);
      const provider: MeshFetcher = demeterApiKey
        ? createBrowserFetcher(demeterApiKey)
        : createKoiosFallbackFetcher();
      const paramSummary = await verifyNetworkParams(provider);
      setStatusMessage(
        `Eternl conectada en Preprod: ${resolvedAddr.slice(0, 22)}... · ${paramSummary}`,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(`Error al conectar Eternl: ${msg}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  const buildWalletLike = (api: Cip30Api): WalletLike =>
    ({
      getChangeAddress: async () => {
        const addr = await api.getChangeAddress();
        return decodeBech32OrHexAddress(addr);
      },
      getUtxos: async () => {
        const raw = await api.getUtxos();
        return parseCip30Utxos(raw);
      },
      getCollateral: async () => {
        if (!api.getCollateral) return [];
        const raw = await api.getCollateral();
        return parseCip30Utxos(raw);
      },
      signTx: async (unsignedTx: string, partialSign = true) => {
        return api.signTx(unsignedTx, partialSign);
      },
    }) as unknown as WalletLike;

  const submitSignedTx = async (
    api: Cip30Api,
    unsignedTx: string,
    signedTx: string,
  ): Promise<string> => {
    const cleanSigned = signedTx.replace(/^0x/i, "").replace(/\s+/g, "").trim();
    const cleanUnsigned = unsignedTx
      .replace(/^0x/i, "")
      .replace(/\s+/g, "")
      .trim();

    const fullTx = assembleSignedTx(cleanUnsigned, cleanSigned);

    try {
      return await api.submitTx(fullTx);
    } catch (cipErr) {
      const cipMsg = cipErr instanceof Error ? cipErr.message : String(cipErr);

      if (demeterApiKey) {
        try {
          const provider = createBrowserFetcher(demeterApiKey);
          return await provider.submitTx(fullTx);
        } catch (demeterErr) {
          const demeterMsg =
            demeterErr instanceof Error ? demeterErr.message : String(demeterErr);
          throw new Error(`CIP-30: ${cipMsg} | Demeter: ${demeterMsg}`);
        }
      }

      try {
        return await submitTxToKoiosPreprod(fullTx);
      } catch (koiosErr) {
        const koiosMsg =
          koiosErr instanceof Error ? koiosErr.message : String(koiosErr);
        throw new Error(`CIP-30: ${cipMsg} | Koios: ${koiosMsg}`);
      }
    }
  };

  const handlePublishAction = async () => {
    if (!cip30Api || !walletConnected) {
      setStatusMessage(
        "Conectá Eternl primero para firmar y enviar la transacción en Preprod.",
      );
      return;
    }

    const adaNum = Number(lockAdaAmount);
    if (mode === "lock" && (!Number.isFinite(adaNum) || adaNum < 1)) {
      setStatusMessage(
        "Ingresá una cantidad válida de tADA (mínimo 1 tADA).",
      );
      return;
    }

    try {
      setIsSubmitting(true);
      const baseFetcher: MeshFetcher = demeterApiKey
        ? createBrowserFetcher(demeterApiKey)
        : createKoiosFallbackFetcher();
      const provider: MeshFetcher & MeshSubmitter = {
        ...baseFetcher,
        submitTx: async (txHex: string) => {
          if (demeterApiKey) {
            return createBrowserFetcher(demeterApiKey).submitTx(txHex);
          }
          return submitTxToKoiosPreprod(txHex);
        },
      };
      const walletLike = buildWalletLike(cip30Api);

      const contract = new AlwaysTrueContract({
        provider: provider as never,
        wallet: walletLike,
        network: "preprod",
      });

      if (mode === "lock") {
        const lovelace = BigInt(Math.round(adaNum * 1_000_000)).toString();
        // Lock siempre usa el mismo validator obtenido del Blueprint off-chain.
        const contractAddress = contract.getScriptAddress();
        const contractHash = contract.getScriptHash();
        if (contractAddress !== VAULT_CONFIG.scriptAddress) {
          throw new Error(
            `La dirección configurada no coincide con el Blueprint. Config: ${VAULT_CONFIG.scriptAddress} · Blueprint: ${contractAddress}`,
          );
        }

        setStatusMessage(`Construyendo LOCK con el validator ${contractHash.slice(0, 12)}...`);
        const unsignedTx = await contract.lockAda(lovelace);
        const signedTx = await cip30Api.signTx(unsignedTx, true);
        const txHash = await submitSignedTx(cip30Api, unsignedTx, signedTx);
        const computedHash = txHash || extractTxHashFallback(unsignedTx);

        const nextUtxoRef = `${computedHash}#0`;
        const newPost: FeedPost = {
          id: `live-lock-${Date.now()}`,
          mode: "lock",
          title: "Bloqueo enviado en devx_vault",
          summary: `Se bloquearon ${adaNum} tADA en la dirección del validador del Blueprint.`,
          txHash: computedHash,
          meta: `UTxO nueva: ${computedHash.slice(0, 12)}...#0 · Script Hash: ${contractHash.slice(0, 12)}... · Red: Preprod`,
          isLive: true,
        };

        setPosts((prev) => [newPost, ...prev]);
        handleUpdateSelectedUtxo(nextUtxoRef);
        setStatusMessage(`LOCK enviado: ${computedHash} · UTxO cargada en Unlock: ${nextUtxoRef}`);
      } else {
        const trimmedUtxo = selectedUtxo.trim();
        const match = /^([0-9a-fA-F]{64})#(\d+)$/.exec(trimmedUtxo);
        if (!match) {
          setStatusMessage(
            "Formato de UTxO inválido. Usá <txHash de 64 hex>#<outputIndex>.",
          );
          return;
        }

        const txHashTarget = match[1];
        const outputIndex = Number(match[2]);

        setStatusMessage(
          `Buscando UTxO ${txHashTarget.slice(0, 10)}...#${outputIndex}...`,
        );
        const foundList = await provider.fetchUTxOs(txHashTarget, outputIndex);
        let targetUtxo: MeshUTxO | undefined = foundList[0];

        if (!targetUtxo) {
          targetUtxo = await fetchUtxoFromKoiosPreprod(txHashTarget, outputIndex);
        }

        if (!targetUtxo) {
          const walletUtxos = parseCip30Utxos(await cip30Api.getUtxos());
          targetUtxo = walletUtxos.find(
            (u) =>
              u.input.txHash.toLowerCase() === txHashTarget.toLowerCase() &&
              u.input.outputIndex === outputIndex,
          );
        }

        if (!targetUtxo?.output?.address) {
          throw new Error(
            `No se pudo recuperar una UTxO activa con dirección válida para ${txHashTarget}#${outputIndex} (verificá que no haya sido gastada previamente en Preprod).`,
          );
        }

        // No inventar/reemplazar el datum: el redeemer y el datum son datos distintos.
        if (!targetUtxo.output.plutusData) {
          throw new Error(
            targetUtxo.output.dataHash
              ? "La UTxO tiene datum hash pero no se pudo recuperar su datum original. No se va a sustituir por el redeemer. Recuperá el datum original antes de retirar."
              : "La UTxO no tiene inline datum. Este validator requiere el inline datum creado por lockAda().",
          );
        }

        const expectedVaultAddress = contract.getScriptAddress();
        const expectedVaultHash = contract.getScriptHash();
        const actualUtxoHash = scriptHashFromAddress(targetUtxo.output.address);

        if (targetUtxo.output.address !== expectedVaultAddress) {
          throw new Error(
            `La UTxO no pertenece a este Vault. Dirección UTxO: ${targetUtxo.output.address} · Dirección Blueprint: ${expectedVaultAddress}`,
          );
        }
        if (!actualUtxoHash || actualUtxoHash.toLowerCase() !== expectedVaultHash.toLowerCase()) {
          throw new Error(
            `Hash de validator incompatible. UTxO: ${actualUtxoHash ?? "desconocido"} · Blueprint: ${expectedVaultHash}. No se firmará la transacción.`,
          );
        }

        provider.registerOverrideUtxo?.(targetUtxo);
        console.info("[ramdev] Unlock con validator del Blueprint:", {
          expectedVaultHash,
          utxoAddress: targetUtxo.output.address,
          inlineDatum: targetUtxo.output.plutusData,
        });

        setStatusMessage(
          `Construyendo retiro con el validator correcto ${expectedVaultHash.slice(0, 12)}...`,
        );
        const unsignedTx = await contract.unlockUtxo(targetUtxo as never);

        const problems = inspectUnlockTx(unsignedTx, targetUtxo.output.address);
        if (problems.length > 0) {
          throw new Error(
            `Inspección previa de TX fallida: ${problems.join(" | ")}`,
          );
        }

        const signedTx = await cip30Api.signTx(unsignedTx, true);
        const submittedHash = await submitSignedTx(cip30Api, unsignedTx, signedTx);
        const finalHash = submittedHash || extractTxHashFallback(unsignedTx);

        const newPost: FeedPost = {
          id: `live-unlock-${Date.now()}`,
          mode: "unlock",
          title: "Retiro enviado desde devx_vault",
          summary: `Se retiró la UTxO ${txHashTarget.slice(0, 10)}...#${outputIndex} hacia tu wallet en Preprod.`,
          txHash: finalHash,
          meta: `UTxO objetivo: ${txHashTarget.slice(0, 10)}...#${outputIndex} · Redeemer: ${VAULT_CONFIG.redeemerLabel}`,
          isLive: true,
        };

        setPosts((prev) => [newPost, ...prev]);
        setStatusMessage(`UNLOCK enviado: ${finalHash}`);
      }
    } catch (err) {
      console.error("[ramdev] Error completo:", err);
      const msg = err instanceof Error ? err.message : String(err);
      setStatusMessage(`Error en TX: ${msg}`);
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div>
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-logo" aria-hidden="true">
            R
          </div>
          <div className="brand-title">ramdev</div>
          <span className="wave-pill">
            {VAULT_CONFIG.network} · {VAULT_CONFIG.era}
          </span>
        </div>

        <div className="search-box">
          <input
            className="search-input mono"
            type="text"
            placeholder="Buscar tx hash, UTxO o estado..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </div>

        <button
          className="btn btn-primary"
          onClick={handleToggleWallet}
          disabled={isSubmitting}
        >
          {walletConnected ? "Eternl · Preprod" : "Conectar Wallet"}
        </button>
      </header>

      <main className="layout-3col">
        <aside className="col-stack">
          <section className="card card-wave-top">
            <h2 className="card-title">Tu Perfil Preprod</h2>
            <p
              className="muted mono"
              style={{ margin: "0 0 8px", wordBreak: "break-all" }}
            >
              {walletConnected && walletAddress
                ? walletAddress
                : "Sin wallet conectada aún"}
            </p>
            <div className="kv-box mono">
              <div>Token: {VAULT_CONFIG.assetName}</div>
              <div>Red: Cardano {VAULT_CONFIG.network}</div>
            </div>

            <nav className="nav-list" aria-label="Secciones del Vault">
              <button
                className={`nav-item ${activeSection === "feed" ? "active" : ""}`}
                onClick={() => handleSelectSection("feed")}
              >
                <span>Muro del Vault</span>
                <span className="muted">{posts.length}</span>
              </button>
              <button
                className={`nav-item ${activeSection === "lock" ? "active" : ""}`}
                onClick={() => handleSelectSection("lock")}
              >
                <span>Bloquear (Lock)</span>
                <span className="wave-pill">TX</span>
              </button>
              <button
                className={`nav-item ${activeSection === "unlock" ? "active" : ""}`}
                onClick={() => handleSelectSection("unlock")}
              >
                <span>Retirar (Unlock)</span>
                <span className="wave-pill">V3</span>
              </button>
            </nav>
          </section>
        </aside>

        <section className="col-stack">
          <div className="card card-wave-top">
            <h2 className="card-title">
              {mode === "lock"
                ? "¿Qué querés bloquear en devx_vault?"
                : "¿Qué UTxO querés retirar de devx_vault?"}
            </h2>

            <div className="composer-tabs">
              <button
                type="button"
                className={`tab-btn ${mode === "lock" ? "active" : ""}`}
                onClick={() => setMode("lock")}
              >
                Lock Tokens
              </button>
              <button
                type="button"
                className={`tab-btn ${mode === "unlock" ? "active" : ""}`}
                onClick={() => setMode("unlock")}
              >
                Unlock Tokens
              </button>
            </div>

            {mode === "lock" ? (
              <>
                <div className="field-grid">
                  <div className="field">
                    <label htmlFor="lock-asset">
                      Cantidad {VAULT_CONFIG.assetName}
                    </label>
                    <input
                      id="lock-asset"
                      type="text"
                      value={lockAssetAmount}
                      onChange={(e) => setLockAssetAmount(e.target.value)}
                    />
                  </div>
                  <div className="field">
                    <label htmlFor="lock-ada">Acompañar con tADA</label>
                    <input
                      id="lock-ada"
                      type="text"
                      value={lockAdaAmount}
                      onChange={(e) => setLockAdaAmount(e.target.value)}
                    />
                  </div>
                </div>

                <div className="field" style={{ marginTop: 10 }}>
                  <label>Destino del bloqueo</label>
                  <input type="text" readOnly value={`Vault Blueprint V3 · ${vaultScriptAddress.slice(0, 30)}...`} />
                  <small className="muted">El bloqueo y el retiro usan el mismo validator del Blueprint.</small>
                </div>
              </>
            ) : (
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="unlock-utxo">UTxO bloqueada objetivo</label>
                  <input
                    id="unlock-utxo"
                    type="text"
                    value={selectedUtxo}
                    onChange={(e) => handleUpdateSelectedUtxo(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label htmlFor="unlock-redeemer">Redeemer Plutus V3</label>
                  <input
                    id="unlock-redeemer"
                    type="text"
                    readOnly
                    value={`${VAULT_CONFIG.redeemerLabel} (${VAULT_CONFIG.redeemerCborHex})`}
                  />
                </div>
              </div>
            )}

            <div className="composer-footer">
              <span className="muted">{statusMessage}</span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handlePublishAction}
                disabled={isSubmitting}
              >
                {isSubmitting
                  ? "Procesando..."
                  : mode === "lock"
                    ? "Publicar Lock"
                    : "Publicar Unlock"}
              </button>
            </div>
          </div>

          {visiblePosts.map((post) => (
            <article key={post.id} className="card">
              <div className="post-header">
                <div className="post-author-row">
                  <div className="avatar-wave">RD</div>
                  <div>
                    <div style={{ fontWeight: 700 }}>{post.title}</div>
                    <div className="muted">
                      devx_vault · Cardano {VAULT_CONFIG.network}
                    </div>
                  </div>
                </div>
                <span className="badge-ok">
                  {post.isLive ? "Enviado" : "Confirmado"}
                </span>
              </div>

              <p style={{ margin: "0 0 8px", fontSize: "0.92rem" }}>
                {post.summary}
              </p>

              <div className="kv-box mono">
                <div>Tx Hash: {post.txHash}</div>
                <div>{post.meta}</div>
              </div>

              <div className="post-actions">
                <span className="muted">
                  Redeemer: {VAULT_CONFIG.redeemerLabel}
                </span>
                <a
                  className="scanner-link"
                  href={`${VAULT_CONFIG.cardanoscanBaseUrl}${post.txHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Ver en Cardanoscan
                </a>
              </div>
            </article>
          ))}
        </section>

        <aside className="col-stack right-col">
          <section className="card card-wave-top">
            <h2 className="card-title">Ficha del Validador</h2>
            <div className="kv-box mono">
              <div>
                <strong>Script Hash (Blueprint V3):</strong>
                <br />
                {vaultScriptHash}
              </div>
              <div style={{ marginTop: 8 }}>
                <strong>Script Address (Blueprint V3):</strong>
                <br />
                {vaultScriptAddress}
              </div>
              <div style={{ marginTop: 8 }}>
                <strong>Script Address (Vault):</strong>
                <br />
                {VAULT_CONFIG.scriptAddress}
              </div>
              <div style={{ marginTop: 8 }}>
                <strong>Policy ID:</strong>
                <br />
                {VAULT_CONFIG.policyId}
              </div>
            </div>
            <p className="muted" style={{ margin: 0 }}>
              El Lock y el Unlock utilizan el mismo validator Plutus V3 obtenido del Blueprint. La aplicación verifica el hash antes de solicitar la firma.
            </p>
          </section>
        </aside>
      </main>
    </div>
  );
}