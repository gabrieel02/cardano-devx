import {
  IFetcher,
  ISubmitter,
  MeshTxBuilder,
  NetworkInput,
  resolveScriptHash,
  serializePlutusScript,
  UTxO,
} from "@meshsdk/core";
import { bundledBlueprint } from "./blueprint.generated.js";

export const LANGUAGE_VERSION = "V3" as const;

export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

export type WalletLike = {
  getChangeAddress: () => Promise<string>;
  getUtxos: () => Promise<UTxO[]>;
  getCollateral?: () => Promise<UTxO[]>;
  signTx: (unsignedTx: string, partialSign?: boolean) => Promise<string>;
};

export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(`Validator "${suffix}" not found in blueprint. Available: ${known}`);
  }
  return validator.compiledCode;
}

export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

export function getBundledAlwaysTrue() {
  if (bundledBlueprint === null) {
    throw new Error("No blueprint bundled. Run npm run build.");
  }
  return {
    spend: findValidator(bundledBlueprint, "always_true.spend"),
    mint: findValidator(bundledBlueprint, "always_true.mint"),
  };
}

function resolveNetworkId(network: NetworkInput): 0 | 1 {
  if (typeof network === "string") {
    return network === "mainnet" ? 1 : 0;
  }
  return network.networkId === 1 ? 1 : 0;
}

export class AlwaysTrueContract {
  private readonly provider?: IFetcher & ISubmitter;
  private readonly wallet?: WalletLike;
  private readonly network: NetworkInput;
  private readonly spendCode: string;

  constructor(input: {
    provider?: IFetcher & ISubmitter;
    wallet?: WalletLike;
    network: NetworkInput;
  }) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.network = input.network;
    this.spendCode = getBundledAlwaysTrue().spend;
  }

  private createBuilder(): MeshTxBuilder {
    const builder = new MeshTxBuilder({
      fetcher: this.provider,
      submitter: this.provider,
    });
    if (typeof this.network === "string") {
      if (this.network === "preview") builder.setNetwork("preview");
      else if (this.network === "preprod") builder.setNetwork("preprod");
      else if (this.network === "mainnet") builder.setNetwork("mainnet");
    }
    return builder;
  }

  getScriptAddress(): string {
    const networkId = resolveNetworkId(this.network);
    return serializePlutusScript(
      { code: this.spendCode, version: LANGUAGE_VERSION },
      undefined,
      networkId,
    ).address;
  }

  getScriptHash(): string {
    return resolveScriptHash(this.spendCode, LANGUAGE_VERSION);
  }

  async lockAda(lovelace: string): Promise<string> {
    if (!this.wallet) {
      throw new Error("Wallet is required to build lockAda transaction.");
    }
    const changeAddress = await this.wallet.getChangeAddress();
    const utxos = await this.wallet.getUtxos();
    const tx = this.createBuilder();

    tx.txOut(this.getScriptAddress(), [{ unit: "lovelace", quantity: lovelace }])
      .txOutInlineDatumValue([])
      .changeAddress(changeAddress)
      .selectUtxosFrom(utxos);

    return tx.complete();
  }

  async getLockedUtxo(txHash: string): Promise<UTxO | undefined> {
    if (!this.provider) {
      throw new Error("Provider is required to fetch UTxOs.");
    }
    const utxos = await this.provider.fetchUTxOs(txHash);
    const scriptAddress = this.getScriptAddress();
    return utxos.find((u) => u.output.address === scriptAddress);
  }

  async unlockUtxo(scriptUtxo: UTxO): Promise<string> {
    if (!this.wallet) {
      throw new Error("Wallet is required to build unlockUtxo transaction.");
    }
    const changeAddress = await this.wallet.getChangeAddress();
    const utxos = await this.wallet.getUtxos();
    const collateralUtxos = this.wallet.getCollateral
      ? await this.wallet.getCollateral()
      : [];
    const fallbackCollateral = utxos.find(
      (u) =>
        u.output.amount.length === 1 &&
        u.output.amount[0]?.unit === "lovelace" &&
        Number(u.output.amount[0]?.quantity ?? 0) >= 5_000_000,
    );
    const collateral = collateralUtxos[0] ?? fallbackCollateral;
    if (!collateral) {
      throw new Error(
        "No collateral UTxO found in wallet. Ensure at least one pure tADA UTxO (>= 5 tADA) exists.",
      );
    }

    const tx = this.createBuilder();
    tx.spendingPlutusScriptV3()
      .txIn(
        scriptUtxo.input.txHash,
        scriptUtxo.input.outputIndex,
        scriptUtxo.output.amount,
        scriptUtxo.output.address,
      )
      .txInInlineDatumPresent()
      .txInRedeemerValue([])
      .txInScript(this.spendCode)
      .txInCollateral(
        collateral.input.txHash,
        collateral.input.outputIndex,
        collateral.output.amount,
        collateral.output.address,
      )
      .changeAddress(changeAddress)
      .selectUtxosFrom(utxos);

    return tx.complete();
  }
}