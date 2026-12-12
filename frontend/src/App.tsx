import { useMemo, useState } from "react";
import { VAULT_CONFIG } from "./config/vault";

type ActionMode = "lock" | "unlock";
type SectionFilter = "feed" | "lock" | "unlock";

interface FeedPost {
  id: string;
  mode: ActionMode;
  title: string;
  summary: string;
  txHash: string;
  meta: string;
}

const INITIAL_POSTS: FeedPost[] = [
  {
    id: "post-unlock-latest",
    mode: "unlock",
    title: "Retiro validado desde devx_vault",
    summary: "Se retiraron 10 DEVX2026 + 2.0 ADA del script y volvieron a la wallet en Preprod.",
    txHash: VAULT_CONFIG.sampleTxs.unlock,
    meta: "UTxO gastada: 8bc7f62b...#0 · Redeemer: Constr(0, []) · Index: 1",
  },
  {
    id: "post-lock-prev",
    mode: "lock",
    title: "Bloqueo confirmado en devx_vault",
    summary: "Se enviaron 10 DEVX2026 y 2.0 ADA hacia la dirección del validador Plutus V3.",
    txHash: VAULT_CONFIG.sampleTxs.lock,
    meta: "Script Hash: cd35457d... · Red: Preprod (Conway)",
  },
];

export default function App() {
  const [walletConnected, setWalletConnected] = useState(false);
  const [activeSection, setActiveSection] = useState<SectionFilter>("feed");
  const [mode, setMode] = useState<ActionMode>("lock");
  const [searchQuery, setSearchQuery] = useState("");
  const [lockAssetAmount, setLockAssetAmount] = useState("10");
  const [lockAdaAmount, setLockAdaAmount] = useState("2");
  const [selectedUtxo, setSelectedUtxo] = useState(`${VAULT_CONFIG.sampleTxs.lock}#0`);
  const [statusMessage, setStatusMessage] = useState(
    "Maqueta lista. Próximo paso: conectar CIP-30 (Eternl) y endpoints de Demeter.",
  );

  const visiblePosts = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return INITIAL_POSTS.filter((post) => {
      const matchesSection = activeSection === "feed" ? true : post.mode === activeSection;
      const matchesQuery =
        !q ||
        post.txHash.toLowerCase().includes(q) ||
        post.title.toLowerCase().includes(q) ||
        post.meta.toLowerCase().includes(q);
      return matchesSection && matchesQuery;
    });
  }, [activeSection, searchQuery]);

  const handleSelectSection = (next: SectionFilter) => {
    setActiveSection(next);
    if (next === "lock" || next === "unlock") setMode(next);
  };

  const handleToggleWallet = () => {
    const next = !walletConnected;
    setWalletConnected(next);
    setStatusMessage(
      next ? "Wallet CIP-30 conectada en Preprod (modo visual)." : "Wallet desconectada.",
    );
  };

  const handlePublishAction = () => {
    if (mode === "lock") {
      setStatusMessage(
        `Preparado LOCK: ${lockAssetAmount} ${VAULT_CONFIG.assetName} + ${lockAdaAmount} tADA hacia ${VAULT_CONFIG.scriptAddress.slice(0, 18)}...`,
      );
    } else {
      setStatusMessage(
        `Preparado UNLOCK para UTxO ${selectedUtxo} con redeemer ${VAULT_CONFIG.redeemerLabel} (${VAULT_CONFIG.redeemerCborHex}).`,
      );
    }
  };

  return (
    <div>
      <header className="topbar">
        <div className="brand-group">
          <div className="brand-logo" aria-hidden="true">R</div>
          <div className="brand-title">ramdev</div>
          <span className="wave-pill">{VAULT_CONFIG.network} · {VAULT_CONFIG.era}</span>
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

        <button className="btn btn-primary" onClick={handleToggleWallet}>
          {walletConnected ? "Eternl · Preprod" : "Conectar Wallet"}
        </button>
      </header>

      <main className="layout-3col">
        <aside className="col-stack">
          <section className="card card-wave-top">
            <h2 className="card-title">Tu Perfil Preprod</h2>
            <p className="muted mono" style={{ margin: "0 0 8px", wordBreak: "break-all" }}>
              {walletConnected
                ? "addr_test1qq45w0fuepyhmhzuenjspmgu5vse9d5dwhpa9k9zweadlhykspgghk03l68e7k0nxlhztu6mzzdmka67906x70u52ftqjqgl70"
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
                <span className="muted">{INITIAL_POSTS.length}</span>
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
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="lock-asset">Cantidad {VAULT_CONFIG.assetName}</label>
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
            ) : (
              <div className="field-grid">
                <div className="field">
                  <label htmlFor="unlock-utxo">UTxO bloqueada objetivo</label>
                  <input
                    id="unlock-utxo"
                    type="text"
                    value={selectedUtxo}
                    onChange={(e) => setSelectedUtxo(e.target.value)}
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
              <button type="button" className="btn btn-primary" onClick={handlePublishAction}>
                {mode === "lock" ? "Publicar Lock" : "Publicar Unlock"}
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
                    <div className="muted">devx_vault · Cardano {VAULT_CONFIG.network}</div>
                  </div>
                </div>
                <span className="badge-ok">Confirmado</span>
              </div>

              <p style={{ margin: "0 0 8px", fontSize: "0.92rem" }}>{post.summary}</p>

              <div className="kv-box mono">
                <div>Tx Hash: {post.txHash}</div>
                <div>{post.meta}</div>
              </div>

              <div className="post-actions">
                <span className="muted">Redeemer: {VAULT_CONFIG.redeemerLabel}</span>
                <a
                  className="scanner-link"
                  href={`${VAULT_CONFIG.cardanoscanBaseUrl}${post.txHash}`}
                  target="_blank"
                  rel="noreferrer"
                >
                  Ver en Cardanoscan ↗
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
                <strong>Script Hash:</strong>
                <br />
                {VAULT_CONFIG.scriptHash}
              </div>
              <div style={{ marginTop: 8 }}>
                <strong>Script Address:</strong>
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
              Doble CBOR aplicado en testigos Plutus V3 y ordenamiento canónico de entradas para el índice del redeemer.
            </p>
          </section>
        </aside>
      </main>
    </div>
  );
}