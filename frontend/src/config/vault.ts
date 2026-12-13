export interface VaultConfig {
  network: string;
  era: string;
  assetName: string;
  policyId: string;
  scriptAddress: string;
  demeterDefaultUrl: string;
  cardanoscanBaseUrl: string;
  redeemerLabel: string;
  redeemerCborHex: string;
  sampleTxs: {
    lock: string;
    unlock: string;
  };
}

export const VAULT_CONFIG: VaultConfig = {
  network: "Preprod",
  era: "Conway",
  assetName: "DEVX2026",
  policyId: "5bbc139a152e27bebdf47382f652edc66589a31",
  scriptAddress:
    "addr_test1wp3fks27eyl7a7pq43avlayy6x2v45ve4s5nptkf7j6p2rsn470c9",
  demeterDefaultUrl: "https://preprod.demeter.run/api/v1",
  cardanoscanBaseUrl: "https://preprod.cardanoscan.io/transaction/",
  redeemerLabel: "Constr(0, [])",
  redeemerCborHex: "d87980",
  sampleTxs: {
    lock: "546cc9cec1ef7273ed8352bd3d43ef1c9d8217c1000ca687a5da642210713025",
    unlock:
      "8bc7f62b00000000000000000000000000000000000000000000000000000000",
  },
};