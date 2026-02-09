import {
  createPublicClient,
  createWalletClient,
  defineChain,
  encodeFunctionData,
  http,
  formatGwei,
  parseGwei,
  type Address,
  type Hex,
} from "./node_modules/viem";
import { privateKeyToAccount } from "./node_modules/viem/accounts";

// ── Load compiled contract artifact ──────────────────────────────────────────
const artifact = await Bun.file("out/GasBurner.sol/GasBurner.json").json();
const BURNER_ABI = artifact.abi;
const BURNER_BYTECODE: Hex = artifact.bytecode.object;

// ── Config from .env ──────────────────────────────────────────────────────────
const PRIVATE_KEY = process.env.PRIVATE_KEY as Hex;
const RPC_URL = process.env.RPC_URL!;
const GAS_PER_BLOCK = BigInt(process.env.GAS_PER_BLOCK || "100000000");
const GAS_PER_TX = BigInt(process.env.GAS_PER_TX || "10000000");
const BLOCK_TIME = Number(process.env.BLOCK_TIME || "2");
const PRIORITY_FEE = parseGwei(process.env.PRIORITY_FEE?.replace(/gwei$/i, "") || "1");
const NONCE_RESYNC_EVERY = Number(process.env.NONCE_RESYNC_EVERY || "10");
const MAX_DURATION = Number(process.env.MAX_DURATION || "60") * 1000; // ms
let BURNER_ADDRESS = (process.env.BURNER_ADDRESS || "") as Address;
const TXS_PER_BLOCK = Number(GAS_PER_BLOCK / GAS_PER_TX);

if (!PRIVATE_KEY) throw new Error("PRIVATE_KEY is required (set in .env)");
if (!RPC_URL) throw new Error("RPC_URL is required (set in .env)");

// ── Resolve chain from RPC ───────────────────────────────────────────────────
const account = privateKeyToAccount(PRIVATE_KEY);
const probe = createPublicClient({ transport: http(RPC_URL) });
const chainId = await probe.getChainId();

const chain = defineChain({
  id: chainId,
  name: `Chain ${chainId}`,
  nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  rpcUrls: { default: { http: [RPC_URL] } },
});

// ── Clients ──────────────────────────────────────────────────────────────────
const publicClient = createPublicClient({
  chain,
  transport: http(RPC_URL),
});

const walletClient = createWalletClient({
  account,
  chain,
  transport: http(RPC_URL),
});

// ── State ────────────────────────────────────────────────────────────────────
let iteration = 0;
let txSent = 0;
let txErrors = 0;
let totalGasUsed = 0n;
let nonce = 0;
let lastBlock = 0n;
let running = true;
const startTime = Date.now();
let initialBaseFee = 0n;
let finalBaseFee = 0n;

// ── Helpers ──────────────────────────────────────────────────────────────────
function ts(): string {
  return new Date().toLocaleTimeString("en-GB", { hour12: false });
}

function log(...args: unknown[]) {
  console.log(`[${ts()}]`, ...args);
}

function warn(...args: unknown[]) {
  console.error(`[${ts()}] WARN:`, ...args);
}

async function resyncNonce() {
  nonce = await publicClient.getTransactionCount({
    address: account.address,
    blockTag: "pending",
  });
  log(`nonce resynced → ${nonce}`);
}

// ── Graceful shutdown ────────────────────────────────────────────────────────
function shutdown() {
  running = false;
  const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
  console.log();
  log("────────────────────────────────────────");
  log("shutting down");
  log(`  ran for    : ${elapsed}s`);
  log(`  iterations : ${iteration}`);
  log(`  tx sent    : ${txSent}`);
  log(`  tx errors  : ${txErrors}`);
  log(`  total gas  : ${totalGasUsed}`);
  log("────────────────────────────────────────");
  log("gas price (base fee):");
  log(`  initial    : ${initialBaseFee}wei (${formatGwei(initialBaseFee)}gwei)`);
  log(`  final      : ${finalBaseFee}wei (${formatGwei(finalBaseFee)}gwei)`);
  if (initialBaseFee > 0n) {
    const deltaAbs = finalBaseFee - initialBaseFee;
    const deltaPct = Number((deltaAbs * 10000n) / initialBaseFee) / 100;
    const sign = deltaAbs >= 0n ? "+" : "";
    log(`  delta      : ${sign}${deltaAbs}wei (${sign}${deltaPct.toFixed(2)}%)`);
  }
  log("────────────────────────────────────────");
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// ── Preflight ────────────────────────────────────────────────────────────────
log("gas-spammer starting");
log("────────────────────────────────────────");

log(`chain-id   : ${chainId} (${chain.name})`);

log(`sender     : ${account.address}`);

const balance = await publicClient.getBalance({ address: account.address });
log(`balance    : ${formatGwei(balance / 1_000_000_000n)} ETH`);

const latestBlock = await publicClient.getBlock();
const blockGasLimit = latestBlock.gasLimit;
log(`block limit: ${blockGasLimit}`);
if (GAS_PER_BLOCK > blockGasLimit) {
  warn(`GAS_PER_BLOCK (${GAS_PER_BLOCK}) exceeds block gas limit (${blockGasLimit})`);
}

log(`target gas : ${GAS_PER_BLOCK} per block (${TXS_PER_BLOCK} x ${GAS_PER_TX} per tx)`);
log(`block time : ${BLOCK_TIME}s`);
log(`priority   : ${formatGwei(PRIORITY_FEE)}gwei`);
log("────────────────────────────────────────");

// ── Deploy GasBurner if needed ───────────────────────────────────────────────
if (!BURNER_ADDRESS) {
  log("deploying GasBurner…");
  const deployHash = await walletClient.deployContract({
    abi: BURNER_ABI,
    bytecode: BURNER_BYTECODE,
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: deployHash });
  BURNER_ADDRESS = receipt.contractAddress!;
  log(`GasBurner deployed at ${BURNER_ADDRESS}`);
} else {
  log(`using existing GasBurner at ${BURNER_ADDRESS}`);
}

// ── Init ─────────────────────────────────────────────────────────────────────
await resyncNonce();
lastBlock = await publicClient.getBlockNumber();

log(`max duration: ${MAX_DURATION / 1000}s`);
log("────────────────────────────────────────");
log("spamming started (Ctrl-C to stop)");
log("");

// ── Main loop ────────────────────────────────────────────────────────────────
// Two concurrent loops with block-reactive coordination:
// 1) SENDER: primes a pipeline of 2 batches, then sends a new batch each time
//    a block is produced. This keeps txs always queued in the mempool.
// 2) REPORTER: polls for new blocks, logs stats, and signals the sender.

let lastBaseFee = 1_000_000_000n;
const PIPELINE_DEPTH = 2; // batches to keep ahead of the chain tip

// ── Block-reactive coordination ─────────────────────────────────────────────
let batchesNeeded = 0;
let batchResolve: (() => void) | null = null;

function requestBatches(count: number) {
  batchesNeeded += count;
  if (batchResolve) {
    const resolve = batchResolve;
    batchResolve = null;
    resolve();
  }
}

function waitForBatchRequest(): Promise<void> {
  if (batchesNeeded > 0) return Promise.resolve();
  return new Promise<void>((resolve) => {
    batchResolve = resolve;
    // Fallback: don't stall if block detection is delayed
    setTimeout(resolve, BLOCK_TIME * 1500);
  });
}

// ── Send a single batch of TXS_PER_BLOCK transactions ──────────────────────
async function sendBatch() {
  iteration++;
  const maxFee = lastBaseFee * 2n + PRIORITY_FEE;
  let batchSent = 0;
  let batchErrors = 0;

  const startNonce = nonce;
  nonce += TXS_PER_BLOCK; // optimistically reserve nonces

  const promises = Array.from({ length: TXS_PER_BLOCK }, (_, i) => {
    const seed = BigInt(iteration * TXS_PER_BLOCK + i);
    const data = encodeFunctionData({
      abi: BURNER_ABI,
      functionName: "burn",
      args: [seed],
    });

    return walletClient
      .sendTransaction({
        to: BURNER_ADDRESS,
        data,
        gas: GAS_PER_TX,
        maxFeePerGas: maxFee,
        maxPriorityFeePerGas: PRIORITY_FEE,
        nonce: startNonce + i,
      })
      .then(() => {
        batchSent++;
      })
      .catch((err: any) => {
        batchErrors++;
        if (batchErrors === 1) {
          warn(`batch #${iteration} error: ${err.details || err.shortMessage || err.message}`);
        }
      });
  });

  await Promise.all(promises);
  txSent += batchSent;
  txErrors += batchErrors;

  log(`  → batch #${iteration}  sent=${batchSent}/${TXS_PER_BLOCK}  nonce=${startNonce}..${startNonce + TXS_PER_BLOCK - 1}  maxFee=${formatGwei(maxFee)}gwei`);

  if (batchErrors > 0 || iteration % NONCE_RESYNC_EVERY === 0) {
    await resyncNonce();
  }
}

// ── Sender loop (block-reactive with pipeline) ─────────────────────────────
async function senderLoop() {
  // Prime the pipeline: send PIPELINE_DEPTH batches so txs are always queued
  log(`priming pipeline (${PIPELINE_DEPTH} batches)…`);
  for (let i = 0; i < PIPELINE_DEPTH && running; i++) {
    await sendBatch();
  }

  // Steady state: send a new batch for each block produced
  while (running) {
    await waitForBatchRequest();
    while (batchesNeeded > 0 && running) {
      batchesNeeded--;
      await sendBatch();
    }
  }
}

// ── Reporter loop (polls for new blocks, signals sender) ────────────────────
async function reporterLoop() {
  while (running) {
    try {
      const currentBlock = await publicClient.getBlockNumber();
      if (currentBlock > lastBlock) {
        const blockNums: bigint[] = [];
        for (let blk = lastBlock + 1n; blk <= currentBlock; blk++) {
          blockNums.push(blk);
        }

        const results = await Promise.allSettled(
          blockNums.map((blk) => publicClient.getBlock({ blockNumber: blk }))
        );

        for (let i = 0; i < results.length; i++) {
          const result = results[i]!;
          if (result.status !== "fulfilled") continue;
          const block = result.value;
          const blk = blockNums[i]!;
          const gasUsed = block.gasUsed;
          const gasLimit = block.gasLimit;
          const baseFee = block.baseFeePerGas ?? 0n;
          const numTxs = block.transactions.length;
          const pct = gasLimit > 0n ? (gasUsed * 100n) / gasLimit : 0n;

          // Update cached base fee for the sender
          if (baseFee > 0n) {
            lastBaseFee = baseFee;
            if (initialBaseFee === 0n) initialBaseFee = baseFee;
            finalBaseFee = baseFee;
          }
          totalGasUsed += gasUsed;

          log(
            `  block #${blk}  gasUsed=${gasUsed} / ${gasLimit} (${pct}%)  baseFee=${baseFee}wei (${formatGwei(baseFee)}gwei)  txs=${numTxs}`
          );
        }
        lastBlock = currentBlock;

        // Signal sender: one batch needed per block produced
        requestBatches(blockNums.length);
      }
    } catch {
      // ignore transient RPC errors
    }
    await Bun.sleep(500);
  }
}

// Seed lastBaseFee from current head
const headBlock = await publicClient.getBlock({ blockTag: "latest" });
lastBaseFee = headBlock.baseFeePerGas ?? 1_000_000_000n;

// Auto-shutdown after MAX_DURATION
setTimeout(() => {
  log(`max duration reached (${MAX_DURATION / 1000}s)`);
  shutdown();
}, MAX_DURATION);

// Run both loops concurrently
senderLoop();
reporterLoop();
