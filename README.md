# cardano-devx

Proyecto off-chain en **Cardano (Preprod)** desarrollado con **TypeScript** y **MeshJS v3**, integrado con **Demeter** y blueprint CIP-57.

## Estructura del proyecto

- `blueprint/plutus.json`: Blueprint CIP-57 del validador Plutus V3.
- `off-chain/`: Codigo en TypeScript con contratos, CLI y pruebas con Vitest.
- `spec/`: Especificacion funcional del protocolo.
- `frontend/`: Interfaz web conectada a billetera mediante CIP-30 (Eternl).

## Instalacion y pruebas

1. Entrar a la carpeta `off-chain` e instalar dependencias:

```bash
cd off-chain
npm install