import { test, expect, beforeAll } from "bun:test";
import { mkdir, readdir, rm } from "node:fs/promises";
import {
  writeScanSettings,
  send_raw_transaction,
  openWallets,
  cacheFileDefaultLocation,
  readCacheFileDefaultLocation,
  readConnectionStatusDefaultLocation,
  type ScanSettings,
  type ManyScanCachesOpened,
  type ScanCache,
  type ReorgInfo,
  makeTestKeyPair,
  type Keypair,
} from "../../dist/xmr3";

const MONERONODE_DIR = "tests/moneronode";
const TEST_DATA_DIR = "test-data/reorg_handling";
const REORG_DIR = TEST_DATA_DIR;
const MONEROD_PATH = `${MONERONODE_DIR}/monerod`;
const KEYPAIRS_PATH = `${MONERONODE_DIR}/keypairs.json`;
const SCAN_SETTINGS_PATH = `${REORG_DIR}/ScanSettings.json`;
const RPC_PORT = 18081;
const NODE_URL = `http://127.0.0.1:${RPC_PORT}`;

async function setupMoneroNode(): Promise<void> {
  if (await Bun.file(MONEROD_PATH).exists()) return;

  await mkdir(MONERONODE_DIR, { recursive: true });

  console.log("Downloading hashes.txt...");
  const hashesResp = await fetch("https://getmonero.org/downloads/hashes.txt");
  if (!hashesResp.ok)
    throw new Error(`Failed to download hashes.txt: ${hashesResp.statusText}`);
  const hashesText = await hashesResp.text();
  await Bun.write(`${MONERONODE_DIR}/hashes.txt`, hashesText);

  try {
    const gpgKeyResp = await fetch(
      "https://raw.githubusercontent.com/monero-project/monero/master/utils/gpg_keys/binaryfate.asc",
    );
    if (gpgKeyResp.ok) {
      await Bun.write(`${MONERONODE_DIR}/binaryfate.asc`, gpgKeyResp);
      const imp = Bun.spawn(
        ["gpg", "--import", `${MONERONODE_DIR}/binaryfate.asc`],
        { stdout: "pipe", stderr: "pipe" },
      );
      await imp.exited;
      const ver = Bun.spawn(
        ["gpg", "--verify", `${MONERONODE_DIR}/hashes.txt`],
        { stdout: "pipe", stderr: "pipe" },
      );
      await ver.exited;
    }
  } catch {
    console.warn("GPG verification unavailable, skipping");
  }

  console.log("Downloading monero CLI binaries...");
  const binResp = await fetch("https://downloads.getmonero.org/cli/linux64");
  if (!binResp.ok) throw new Error(`Download failed: ${binResp.statusText}`);

  const disposition = binResp.headers.get("content-disposition");
  const tarballName =
    disposition?.match(/filename="?(.+?)"?$/)?.[1] ??
    binResp.url.split("/").pop() ??
    "monero-linux.tar.bz2";
  const tarballPath = `${MONERONODE_DIR}/${tarballName}`;

  const contentLength = binResp.headers.get("content-length");
  const total = contentLength ? Number(contentLength) : 0;
  let downloaded = 0;
  let lastLog = 0;
  if (!binResp.body) throw new Error("download response has no body");
  const reader = binResp.body.getReader();
  const writer = Bun.file(tarballPath).writer();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    downloaded += value.length;
    writer.write(value);
    if (total && Date.now() - lastLog > 2000) {
      lastLog = Date.now();
      const pct = ((downloaded / total) * 100).toFixed(1);
      console.log(
        `  ${(downloaded / 1024 / 1024).toFixed(1)}MB / ${(total / 1024 / 1024).toFixed(1)}MB (${pct}%)`,
      );
    } else if (!total && Date.now() - lastLog > 5000) {
      lastLog = Date.now();
      console.log(`  ${(downloaded / 1024 / 1024).toFixed(1)}MB downloaded`);
    }
  }
  writer.end();

  const tarballData = await Bun.file(tarballPath).arrayBuffer();
  const hashBuf = await crypto.subtle.digest("SHA-256", tarballData);
  const hashHex = Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  const hashLines = hashesText.split("\n").filter((l) => l.trim().length > 0);
  if (!hashLines.some((l) => l.startsWith(hashHex))) {
    await Bun.spawn(["rm", tarballPath]).exited;
    throw new Error(
      "sha256 verification failed, downloaded binary may be tampered or corrupted",
    );
  }

  console.log("SHA256 verification passed. Extracting...");
  const extractDir = `${MONERONODE_DIR}/extracted`;
  await mkdir(extractDir, { recursive: true });
  const tar = Bun.spawn(["tar", "-xf", tarballPath, "-C", extractDir], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if ((await tar.exited) !== 0) {
    const err = await new Response(tar.stderr).text();
    throw new Error(`Extraction failed: ${err}`);
  }

  const entries = await readdir(extractDir);
  const subdir = entries.find((e) => e.startsWith("monero-"));
  if (!subdir)
    throw new Error("Unexpected tarball structure: no monero- directory found");
  await Bun.spawn(["mv", `${extractDir}/${subdir}/monerod`, MONEROD_PATH])
    .exited;

  await Bun.spawn(["rm", "-rf", extractDir]).exited;
  await Bun.spawn(["rm", tarballPath]).exited;
}

async function waitForNode(timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const resp = await fetch(`${NODE_URL}/json_rpc`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: "0", method: "get_info" }),
      });
      if (resp.ok) {
        const data = await resp.json();
        if (data.result?.height !== undefined) return;
      }
    } catch {}
    await Bun.sleep(500);
  }
  throw new Error("Node did not become ready within timeout");
}

async function startNode(): Promise<Bun.Subprocess> {
  return Bun.spawn(
    [
      MONEROD_PATH,
      "--regtest",
      "--offline",
      "--fixed-difficulty",
      "1",
      "--rpc-bind-ip",
      "127.0.0.1",
      "--rpc-bind-port",
      String(RPC_PORT),
      "--non-interactive",
    ],
    { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
}

async function stopNode(proc: Bun.Subprocess): Promise<void> {
  proc.kill(9);
  await proc.exited;
}

async function setupKeypairFixtures(): Promise<void> {
  if (!(await Bun.file(KEYPAIRS_PATH).exists())) {
    const keypairs: Keypair[] = [];
    for (let i = 0; i < 10; i++) {
      console.log(`Generating keypair ${i + 1}/10...`);
      keypairs.push(await makeTestKeyPair());
    }
    await Bun.write(KEYPAIRS_PATH, JSON.stringify(keypairs, null, 2));
  }

  const keypairs = JSON.parse(
    await Bun.file(KEYPAIRS_PATH).text(),
  ) as Keypair[];
  for (const kp of keypairs) {
    Bun.env[`sk${kp.view_key.mainnet_primary}`] = kp.spend_key;
    Bun.env[`vk${kp.view_key.mainnet_primary}`] = kp.view_key.view_key;
  }

  const scanSettings: ScanSettings = {
    wallets: keypairs.map((kp) => ({
      primary_address: kp.view_key.mainnet_primary,
    })),
    node_url: NODE_URL,
    start_height: 0,
  };
  await writeScanSettings(scanSettings, SCAN_SETTINGS_PATH);
}

async function generateBlocks(address: string, count: number): Promise<void> {
  const resp = await fetch(`${NODE_URL}/json_rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: "0",
      method: "generateblocks",
      params: { amount_of_blocks: count, wallet_address: address },
    }),
  });
  if (!resp.ok)
    throw new Error(`generateblocks RPC failed: ${resp.statusText}`);
  const result = await resp.json();
  if (result.error)
    throw new Error(`generateblocks error: ${JSON.stringify(result.error)}`);
}

async function killLeftoverMonerod(): Promise<void> {
  await Bun.$`pgrep monerod && kill -9 $(pgrep monerod) 2>/dev/null; echo "monerod processes remaining: $(pgrep monerod | wc -l)"`;
}

async function cleanupReorgDir(): Promise<void> {
  await rm(REORG_DIR, { force: true, recursive: true }).catch(() => {});
  await mkdir(REORG_DIR, { recursive: true });
}

beforeAll(
  async () => {
    await killLeftoverMonerod();
    await setupMoneroNode();
    await setupKeypairFixtures();
  },
  { timeout: 600000 },
);

// no afterAll cleanup,files stay on disk for debugging

// test(
//   "start monero regtest node and verify RPC responds",
//   async () => {
//     const proc = await startNode();
//     try {
//       await waitForNode();
//       const info = await get_info(NODE_URL);
//       expect(info.height).toBe(1);
//       expect(info.status).toBe("OK");
//     } finally {
//       await stopNode(proc);
//     }
//   },
//   { timeout: 60000 },
// );

// test(
//   "stop and restart monero regtest node",
//   async () => {
//     const proc1 = await startNode();
//     try {
//       await waitForNode();
//       const info1 = await get_info(NODE_URL);
//       expect(info1.height).toBe(1);
//       expect(info1.status).toBe("OK");
//     } finally {
//       await stopNode(proc1);
//     }

//     const proc2 = await startNode();
//     try {
//       await waitForNode();
//       const info2 = await get_info(NODE_URL);
//       expect(info2.height).toBe(1);
//       expect(info2.status).toBe("OK");
//     } finally {
//       await stopNode(proc2);
//     }
//   },
//   { timeout: 60000 },
// );

// test(
//   "mine 1000 blocks then restart with fresh chain",
//   async () => {
//     const keypairs = JSON.parse(
//       await Bun.file(KEYPAIRS_PATH).text(),
//     ) as Keypair[];
//     const address = keypairs[0].view_key.mainnet_primary;

//     const proc = await startNode();
//     try {
//       await waitForNode();
//       await generateBlocks(address, 1000);
//       const info = await get_info(NODE_URL);
//       expect(info.height).toBe(1001);
//       expect(info.status).toBe("OK");
//     } finally {
//       await stopNode(proc);
//     }
//     const proc2 = await startNode();
//     try {
//       await waitForNode();
//       const info2 = await get_info(NODE_URL);
//       expect(info2.height).toBe(1);
//       expect(info2.status).toBe("OK");
//     } finally {
//       await stopNode(proc2);
//     }
//   },
//   { timeout: 120000 },
// );

test(
  "a: pop blocks mid-session, cache stays intact with reorged outputs and reorg_info",
  async () => {
    await cleanupReorgDir();
    const kp = JSON.parse(await Bun.file(KEYPAIRS_PATH).text()) as Keypair[];
    const address = kp[0].view_key.mainnet_primary;

    const proc = await startNode();
    let wallets: ManyScanCachesOpened | undefined;
    try {
      await waitForNode();

      await writeScanSettings(
        {
          wallets: kp.map((k) => ({
            primary_address: k.view_key.mainnet_primary,
          })),
          node_url: NODE_URL,
          logs: "file",
          logs_include: [
            "processScanResult",
            "workToBeDoneForBatch",
            "makeWorkItemsFromBlocksBuffer",
            "logBufStatus",
            "coordinatorMainMultithreaded",
            "scheduleWorkOnCpuPorts",
            "blocksBufferFetchLoop",
            "handleCpuboundScan",
            "CPU_PORT_HANDLER",
          ],
          start_height: null,
        },
        SCAN_SETTINGS_PATH,
      );

      let resolveReorg: () => void;
      const reorgPromise = new Promise<void>((resolve) => {
        resolveReorg = resolve;
      });

      let resolveSynced: () => void;
      const syncedPromise = new Promise<void>((resolve) => {
        resolveSynced = resolve;
      });

      wallets = await openWallets({
        scan_settings_path: SCAN_SETTINGS_PATH,
        pathPrefix: `${REORG_DIR}/`,
        no_stats: true,
        notifyMasterChanged: async (params) => {
          if (
            params.newCache.primary_address === address &&
            params.newCache.reorg_info
          ) {
            resolveReorg();
            return;
          }
          if (params.newCache.primary_address !== address) return;
          const last = params.newCache.scanned_ranges.at(-1);
          if (last && last.end >= 5) {
            resolveSynced();
          }
        },
      });

      await generateBlocks(address, 5);
      await syncedPromise;

      await fetch(`${NODE_URL}/pop_blocks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nblocks: 2 }),
      });
      await generateBlocks(kp[1].view_key.mainnet_primary, 3);

      await reorgPromise;

      const cachePath = cacheFileDefaultLocation(address, `${REORG_DIR}/`);
      const cacheJson = JSON.parse(
        await Bun.file(cachePath).text(),
      ) as ScanCache;
      expect(cacheJson.reorg_info).toBeDefined();
      if (!cacheJson.reorg_info) throw new Error("reorg_info missing");
      expect(cacheJson.reorg_info.split_heights[0]).toBeDefined();
      expect(typeof cacheJson.reorg_info.split_heights[0].block_height).toBe(
        "number",
      );

      const connStatus =
        await readConnectionStatusDefaultLocation(SCAN_SETTINGS_PATH);
      expect(connStatus).toBeDefined();
      if (!connStatus) throw new Error("connection status missing");
      expect(connStatus.last_packet.status).toBe("OK");
    } finally {
      if (wallets) await wallets.stopWorker();
      await stopNode(proc);
    }
  },
  { timeout: 120000 },
);

test(
  "b: reorg after tx between wallets shows removed outputs and reverted spends",
  async () => {
    await cleanupReorgDir();
    const kp = JSON.parse(await Bun.file(KEYPAIRS_PATH).text()) as Keypair[];
    const address0 = kp[0].view_key.mainnet_primary;
    const address1 = kp[1].view_key.mainnet_primary;

    const proc = await startNode();
    let wallets: ManyScanCachesOpened | undefined;
    try {
      await waitForNode();

      const TOTAL_BLOCKS = 1000;
      const TX_BLOCKS = 1;
      const POP_BLOCKS = 10;

      await writeScanSettings(
        {
          wallets: [
            { primary_address: address0 },
            { primary_address: address1 },
          ],
          node_url: NODE_URL,
          start_height: 0,
          logs: "file",
          logs_include: [
            "processScanResult",
            "workToBeDoneForBatch",
            "makeWorkItemsFromBlocksBuffer",
            "logBufStatus",
            "coordinatorMainMultithreaded",
            "scheduleWorkOnCpuPorts",
            "blocksBufferFetchLoop",
            "handleCpuboundScan",
            "CPU_PORT_HANDLER",
          ],
        },
        SCAN_SETTINGS_PATH,
      );

      let syncedCalled = false;
      let resolveSynced: () => void;
      const syncedPromise = new Promise<void>((resolve) => {
        resolveSynced = resolve;
      });

      let senderScannedTx = false;
      let receiverScannedTx = false;
      let resolvePostTxSync: () => void;
      const postTxSyncPromise = new Promise<void>((resolve) => {
        resolvePostTxSync = resolve;
      });

      let resolveReorg: () => void;
      const reorgPromise = new Promise<void>((resolve) => {
        resolveReorg = resolve;
      });
      let capturedReorgInfo: ReorgInfo | undefined;

      wallets = await openWallets({
        scan_settings_path: SCAN_SETTINGS_PATH,
        pathPrefix: `${REORG_DIR}/`,
        no_stats: true,
        notifyMasterChanged: async (params) => {
          const outputs = Object.values(params.newCache.outputs);
          // the sender must have recorded the spend
          if (params.newCache.primary_address === address0 &&
            outputs.some((output) => output.spent_in_tx_hash)) senderScannedTx = true;
          // the receiver must have recorded the payment
          if (params.newCache.primary_address === address1 &&
            outputs.length > 0) receiverScannedTx = true;
          // wait for both wallets before starting the reorg
          if (senderScannedTx && receiverScannedTx) resolvePostTxSync();
          if (params.newCache.primary_address !== address0) return;
          const last = params.newCache.scanned_ranges.at(-1);
          if (last && last.end >= TOTAL_BLOCKS && !syncedCalled) {
            syncedCalled = true;
            resolveSynced();
          }
          if (params.newCache.reorg_info) {
            capturedReorgInfo =
              capturedReorgInfo || structuredClone(params.newCache.reorg_info);
            resolveReorg();
          }
        },
      });

      await generateBlocks(address0, TOTAL_BLOCKS);
      await syncedPromise;

      if (!wallets) throw new Error("wallets not opened");

      // enable decoy retry (safe because we're on a local regtest node)
      wallets.wallets[0].decoyRetry = true;

      let unsignedTx: string;
      try {
        unsignedTx = await wallets.wallets[0].makeStandardTransaction(
          address1,
          "100000000000",
        );
      } catch (e) {
        throw new Error(
          `transaction construction failed (likely not enough decoys): ${e}`,
        );
      }
      const signedTx = await wallets.wallets[0].signTransaction(unsignedTx);
      const sendResult = await send_raw_transaction(NODE_URL, signedTx, true);
      expect(sendResult.status).toBe("OK");
      expect(sendResult.low_mixin).toBe(false);
      expect(sendResult.double_spend).toBe(false);
      expect(sendResult.fee_too_low).toBe(false);
      expect(sendResult.invalid_input).toBe(false);
      expect(sendResult.invalid_output).toBe(false);
      expect(sendResult.not_relayed).toBe(true);
      expect(sendResult.overspend).toBe(false);
      expect(sendResult.too_big).toBe(false);

      await generateBlocks(address0, TX_BLOCKS);
      await postTxSyncPromise;

      await fetch(`${NODE_URL}/pop_blocks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nblocks: POP_BLOCKS }),
      });
      await generateBlocks(address1, POP_BLOCKS);

      await reorgPromise;

      if (!capturedReorgInfo) throw new Error("reorg was not detected");
      expect(capturedReorgInfo.reverted_spends.length).toBeGreaterThan(0);

      // wait for slave wallet to be fed and cache written
      let cache1: ScanCache | undefined;
      for (let i = 0; i < 50; i++) {
        cache1 = JSON.parse(
          await Bun.file(
            cacheFileDefaultLocation(address1, `${REORG_DIR}/`),
          ).text(),
        ) as ScanCache;
        if (cache1.reorg_info) break;
        await Bun.sleep(100);
      }
      if (!cache1) throw new Error("slave cache was not written");
      if (!cache1.reorg_info)
        throw new Error("reorg_info missing on slave cache");
      expect(cache1.reorg_info.removed_outputs.length).toBeGreaterThan(0);

      const connStatus =
        await readConnectionStatusDefaultLocation(SCAN_SETTINGS_PATH);
      expect(connStatus).toBeDefined();
      if (!connStatus) throw new Error("connection status missing");
      expect(connStatus.last_packet.status).toBe("OK");
    } finally {
      if (wallets) await wallets.stopWorker();
      await stopNode(proc);
    }
  },
  { timeout: 60000 },
);

test(
  "c: reorg after restarting with a fresh chain shows catastrophic_reorg",
  async () => {
    await cleanupReorgDir();
    const kp = JSON.parse(await Bun.file(KEYPAIRS_PATH).text()) as Keypair[];
    const address = kp[0].view_key.mainnet_primary;

    const proc1 = await startNode();
    let wallets1: ManyScanCachesOpened | undefined;
    try {
      await waitForNode();

      await writeScanSettings(
        {
          wallets: kp.map((k) => ({
            primary_address: k.view_key.mainnet_primary,
          })),
          node_url: NODE_URL,
          logs: "file",
          logs_include: [
            "processScanResult",
            "workToBeDoneForBatch",
            "makeWorkItemsFromBlocksBuffer",
            "logBufStatus",
            "coordinatorMainMultithreaded",
            "scheduleWorkOnCpuPorts",
            "blocksBufferFetchLoop",
            "handleCpuboundScan",
            "CPU_PORT_HANDLER",
          ],
          start_height: null,
        },
        SCAN_SETTINGS_PATH,
      );

      let resolveSynced: () => void;
      const syncedPromise = new Promise<void>((resolve) => {
        resolveSynced = resolve;
      });

      wallets1 = await openWallets({
        scan_settings_path: SCAN_SETTINGS_PATH,
        pathPrefix: `${REORG_DIR}/`,
        no_stats: true,
        notifyMasterChanged: async (params) => {
          const last = params.newCache.scanned_ranges.at(-1);
          if (last && last.end >= 300) {
            resolveSynced();
          }
        },
      });

      await generateBlocks(address, 300);
      await syncedPromise;
    } finally {
      if (wallets1) await wallets1.stopWorker();
      await stopNode(proc1);
    }

    const proc2 = await startNode();
    let wallets2: ManyScanCachesOpened | undefined;
    try {
      await waitForNode();
      await generateBlocks(address, 5);

      let resolveError: () => void;
      const errorPromise = new Promise<void>((resolve) => {
        resolveError = resolve;
      });

      wallets2 = await openWallets({
        scan_settings_path: SCAN_SETTINGS_PATH,
        pathPrefix: `${REORG_DIR}/`,
        no_stats: true,
        workerError: () => {
          resolveError();
        },
      });

      await errorPromise;

      const connStatus =
        await readConnectionStatusDefaultLocation(SCAN_SETTINGS_PATH);
      expect(connStatus?.last_packet.status).toBe("catastrophic_reorg");
    } finally {
      if (wallets2) await wallets2.stopWorker();
      await stopNode(proc2);
    }
  },
  { timeout: 30000 },
);

test(
  "d: separately scanned wallets resume after a shared reorg",
  async () => {
    const dir = "test-data/reorg-separate-wallets";
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    const pathPrefix = `${dir}/`;
    const settingsPath = `${pathPrefix}ScanSettings.json`;
    const keypairs = await Bun.file(KEYPAIRS_PATH).json() as Keypair[];
    const firstAddress = keypairs[0].view_key.mainnet_primary;
    const secondAddress = keypairs[1].view_key.mainnet_primary;
    const proc = await startNode();
    let wallets: ManyScanCachesOpened | undefined;
    let scanError: unknown;

    async function open(startHeight: number, activeWallets: ScanSettings["wallets"]) {
      scanError = undefined;
      await writeScanSettings({
        start_height: startHeight,
        node_url: NODE_URL,
        wallets: activeWallets,
      }, settingsPath);
      wallets = await openWallets({
        scan_settings_path: settingsPath,
        pathPrefix,
        no_stats: true,
        workerError: (error) => { scanError = error; },
      });
    }

    async function waitForCache(address: string, height: number): Promise<ScanCache> {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        if (scanError) throw scanError;
        const cache = await readCacheFileDefaultLocation(address, pathPrefix);
        if (cache?.scanned_ranges.some((range) => range.end >= height)) return cache;
        await Bun.sleep(50);
      }
      throw new Error(`Wallet cache did not reach height ${height}`);
    }

    async function stopWallets() {
      await wallets?.stopWorker();
      wallets = undefined;
    }

    try {
      await waitForNode();
      await generateBlocks(firstAddress, 30);
      await open(0, [{ primary_address: firstAddress }]);
      const firstBefore = await waitForCache(firstAddress, 30);
      expect(firstBefore.scanned_ranges.map(({ start, end }) => [start, end])).toEqual([[0, 30]]);
      await stopWallets();

      const pop = await fetch(`${NODE_URL}/pop_blocks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ nblocks: 5 }),
      });
      expect(pop.ok).toBe(true);
      await generateBlocks(secondAddress, 6);
      await open(28, [
        { primary_address: secondAddress },
        { primary_address: firstAddress, halted: true },
      ]);
      const secondBefore = await waitForCache(secondAddress, 31);
      expect(secondBefore.scanned_ranges.map(({ start, end }) => [start, end])).toEqual([[28, 31]]);
      expect(Object.keys(secondBefore.outputs)).toHaveLength(4);
      await stopWallets();

      await open(28, [
        { primary_address: secondAddress },
        { primary_address: firstAddress },
      ]);
      const firstAfter = await waitForCache(firstAddress, 31);
      const secondAfter = await readCacheFileDefaultLocation(secondAddress, pathPrefix);
      expect(firstAfter.scanned_ranges.map(({ start, end }) => [start, end])).toEqual([[0, 31]]);
      expect(firstAfter.scanned_ranges[0].block_hashes[0].block_hash).toBe(
        secondBefore.scanned_ranges[0].block_hashes[0].block_hash,
      );
      expect(firstAfter.reorg_info?.split_heights.length).toBeGreaterThan(0);
      expect(secondAfter?.scanned_ranges).toEqual(secondBefore.scanned_ranges);
      expect(secondAfter?.outputs).toEqual(secondBefore.outputs);
      expect(secondAfter?.reorg_info).toEqual(secondBefore.reorg_info);
    } finally {
      await stopWallets();
      await stopNode(proc);
    }
  },
  { timeout: 60000 },
);
