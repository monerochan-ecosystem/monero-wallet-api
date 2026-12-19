import "./io/indexedDB";

export type {
  CacheChangedCallback,
  CacheChangedCallbackParameters,
} from "./scanning-syncing/scanresult/scanCache";
export { NodeUrl } from "./node-interaction/nodeUrl";
export { ViewPair } from "./viewpair/ViewPair";
export {
  ScanCacheOpened,
  ManyScanCachesOpened,
  type SignedSend,
} from "./scanning-syncing/scanresult/scanCacheOpened";

export * from "./node-interaction/binaryEndpoints";
export * from "./node-interaction/jsonEndpoints";
export * from "./io/readDir";
export * from "./io/atomicWrite";
export * from "./io/sleep";
export {
  LOGGING_FUNCTIONS,
  type PossibleLogs,
  type LogSetting,
} from "./io/logging";

export {
  signTransaction,
  parseAddress,
  type FeePriority,
  type TransactionFeeOptions,
  type ParsedAddress,
  type ParseAddressError,
} from "./send-functionality/transactionBuilding";
export { computeKeyImage } from "./scanning-syncing/scanresult/computeKeyImage";
export * from "./multisig/multisig";
export * from "./multisig/DistributedKeyGenerator";
export * from "./multisig/escrow";
export * from "./multisig/MultiSigTxSigner";

export {
  createWebworker,
  makeWebworkerScript,
  setWorkerUrl,
  getWorkerUrl,
  startWebworkerReady,
  type WorkerSet,
} from "./scanning-syncing/backgroundWorker";

export { spendable } from "./scanning-syncing/scanresult/scanResult";
export { handleCpuboundScan } from "./scanning-syncing/worker-mains/cpubound-main";
export {
  setWasmUrls,
  getWasmUrls,
  getMoneroWasmBytes,
  getDkgWasmBytes,
  resetWasmLoaderForTests,
  type WasmUrls,
} from "./wasm-processing/wasmLoader";

export { openWallets, openWallet } from "./scanning-syncing/openWallet";
export * from "./scanning-syncing/blocksbuffer/blocksBufferFetchLoop";
export * from "./scanning-syncing/blocksbuffer/blocksbufferCoordination";
export * from "./scanning-syncing/connectionStatus";
export { ConnectionStatusOpened } from "./scanning-syncing/connectionStatusOpened";
export { ActiveInvocations } from "./actionlog/actionLogTypes";
export {
  ActionLogOpened,
  type ActionLogOpenedCreateOptions,
  type ActionLogBackendKind,
  type ActionLogEvent,
  type ActionLogEventType,
  type ActionLogStage,
  Invocation,
  type InvocationDisplayStatus,
  type InvocationState,
  type ToolPermission,
  type ToolNotice,
  type ToolUiCopy,
  type ToolWorkerContext,
} from "./actionlog/actionLogOpened";
export * from "./scansettings/scanSettings";
export { ScanSettingsOpened } from "./scansettings/scanSettingsOpened";
export * from "./scanning-syncing/scanresult/scanResult";
export * from "./scanning-syncing/scanresult/scanStats";
export * from "./scanning-syncing/scanresult/scanCache";
export * from "./scanning-syncing/scanresult/scanCoordination";
export * from "./scanning-syncing/scanresult/scanLoop";
export * from "./keypairs-seeds/writeKeypairs";
export * from "./keypairs-seeds/keypairs";
export * from "./send-functionality/conversion";
export * from "./send-functionality/inputSelection";
export * from "./tools/monero-tools";
import { verifyMessage } from "./keypairs-seeds/keypairs";
import { authorizeMessage } from "./tools/calls/003";
import { tools as contentTools } from "./tools/monero-tools";
import { execute_route } from "./tools/calls/001-route";

// the server route needs wallet code. keep it out of the content-script entry.
export const tools = {
  ...contentTools,
  "003": {
    ...contentTools["003"],
    counterparty: {
      ...contentTools["003"].counterparty,
      async verify(proof: { origin: string; challenge: string; primary_address: string; signature: string }) {
        try { return await verifyMessage({ ...proof, message: authorizeMessage(proof) }); }
        catch { return false; }
      },
    },
  },
  "001": {
    ...contentTools["001"],
    counterparty: { ...contentTools["001"].counterparty, execute_route },
  },
};
export type {
  ToolArm,
  ToolContentZone,
  ToolCounterpartyZone,
  ToolWorkerZone,
  ToolInvocationForValidate,
} from "./tools/globals";
export { sendToBackground } from "./tools/globals";
export { scanTransaction, type ScannedTransaction } from "./viewpair/transactionParsing";
export {
  openTrackers,
  type Trackers,
  TransactionTracker,
  type OpenTrackersOptions,
  type NewTrackerResult,
  type TransactionTrackerState,
  type TrackedTransaction,
} from "./node-interaction/openTrackers";
