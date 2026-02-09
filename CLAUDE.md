# Gas Spammer — Development Notes

## Architecture

- `spam.ts` — Bun + viem script, the main entry point
- `src/GasBurner.sol` — Solidity contract (solc 0.8.20), compiled bytecode is embedded in `spam.ts`
- `.env` — config loaded automatically by Bun (no dotenv needed)

## Key design decisions

### Two concurrent loops (sender + reporter)
A single loop that sends a tx AND fetches block data will miss blocks — the combined RPC latency exceeds the block time. Decoupling them into independent loops (sender on a `BLOCK_TIME` timer, reporter polling every 500ms) ensures every block gets a tx.

### No receipt waiting
`writeContract` returns a tx hash without waiting for inclusion. The sender fires and increments the local nonce immediately. This keeps the mempool always loaded with the next tx.

### Local nonce management
Nonce is tracked locally (increment after send) with periodic resync from the chain every `NONCE_RESYNC_EVERY` iterations. On send errors, an immediate resync is triggered.

### Gas pricing
`maxFeePerGas = lastBaseFee * 2 + priorityFee` — the reporter updates `lastBaseFee` from each new block. The 2x multiplier ensures inclusion even as the base fee climbs.

### Contract uses `view`
`burn()` is marked `view` to enforce no SSTORE at the compiler level. All gas goes to keccak256 computation. The tx gas limit is the sole control knob — the contract burns whatever gas it's given minus a 1000-gas safety buffer.

## Gotchas

- `forge create` requires `--broadcast` flag or it does a dry run only
- `cast send --priority-gas-price` must not exceed `--gas-price` — compute max fee as `baseFee * 2 + priority`
- Anvil's default base fee is very low (~1M wei); set `PRIORITY_FEE` accordingly or the priority fee will exceed the max fee
- Match `GAS_PER_BLOCK` to the chain's block gas limit (use `anvil --gas-limit` for local testing) otherwise blocks won't be 100% full
- When the contract bytecode changes, re-run `forge build` and update `BURNER_BYTECODE` in `spam.ts`
