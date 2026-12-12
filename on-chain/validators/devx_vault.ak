use aiken/collection/list
use aiken/crypto.{VerificationKeyHash}
use cardano/transaction.{Transaction}

pub type VaultDatum {
  owner: VerificationKeyHash,
}

pub type VaultAction {
  Withdraw
}

validator devx_vault {
  spend(
    datum: Option<VaultDatum>,
    redeemer: VaultAction,
    _own_ref: Data,
    self: Transaction,
  ) {
    expect Some(vault_datum) = datum
   let Withdraw = redeemer
   list.has(self.extra_signatories, vault_datum.owner)
  }

  else(_) {
    fail
  }
}