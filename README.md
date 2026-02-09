# Gas Spammer

Fills EVM blocks with configurable gas using pure computation (keccak256 loops, no storage writes). Useful for observing EIP-1559 base fee dynamics under sustained load.

## How it works

1. Deploys a `GasBurner` contract that runs a `keccak256` loop until `gasleft()` drops below a safety buffer
2. Sends one burn transaction per block, using the tx gas limit as the control knob
3. Two concurrent loops: a **sender** on a timer (never misses a block) and a **reporter** that polls block stats
4. Reports per-block gas usage, base fee (wei + gwei), and transaction count

## Prerequisites

- [Bun](https://bun.sh)
- [Foundry](https://book.getfoundry.sh/getting-started/installation) (for contract compilation)

## Setup

```bash
bun install
forge build
```

## Configuration

Copy `.env.example` to `.env` and fill in the required values:

```bash
cp .env.example .env
```

| Variable | Required | Default | Description |
|---|---|---|---|
| `PRIVATE_KEY` | yes | | Sender private key (hex, 0x-prefixed) |
| `RPC_URL` | yes | | Target RPC endpoint |
| `GAS_PER_BLOCK` | no | `16000000` | Gas to burn per block |
| `BLOCK_TIME` | no | `2` | Chain block time in seconds |
| `BURNER_ADDRESS` | no | | Pre-deployed GasBurner address; deploys new if empty |
| `PRIORITY_FEE` | no | `1gwei` | EIP-1559 priority fee |
| `NONCE_RESYNC_EVERY` | no | `10` | Resync nonce from chain every N iterations |

## Usage

```bash
bun run spam.ts
```

### Local testing with Anvil

```bash
# Terminal 1 — start local chain (match gas limit to GAS_PER_BLOCK)
anvil --block-time 2 --gas-limit 16000000

# Terminal 2 — run spammer with default anvil key
PRIVATE_KEY=<USE_ANVIL_DEFAULT_KEY> \
RPC_URL=http://localhost:8545 \
bun run spam.ts
```

### Example output

```
[12:29:13] gas-spammer starting
[12:29:13] ────────────────────────────────────────
[12:29:13] chain-id   : 31337
[12:29:13] sender     : 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
[12:29:13] balance    : 10000 ETH
[12:29:13] block limit: 16000000
[12:29:13] ────────────────────────────────────────
[12:29:13]   → sent tx #1  nonce=0  maxFee=1.000000014gwei
[12:29:15]   block #5  gasUsed=15999374 / 16000000 (99%)  baseFee=8wei (0.000000008gwei)  txs=1
[12:29:15]   → sent tx #2  nonce=1  maxFee=1.000000016gwei
[12:29:17]   block #6  gasUsed=15999374 / 16000000 (99%)  baseFee=9wei (0.000000009gwei)  txs=1
```

When blocks are consistently full, the base fee increases ~12.5% per block per EIP-1559.

## Contract

`src/GasBurner.sol` — a single `burn(uint256 seed)` view function that hashes in a loop until gas runs out:

```solidity
function burn(uint256 seed) external view {
    uint256 buffer = 1000;
    bytes32 h = keccak256(abi.encode(seed));
    while (gasleft() > buffer) {
        h = keccak256(abi.encode(h));
    }
}
```

Marked `view` so no SSTORE opcodes are used — all gas goes to computation.
