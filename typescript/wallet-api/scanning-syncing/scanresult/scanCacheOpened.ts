import {
  get_info,
  NodeUrl,
  signMessage,
  signTransaction,
  ViewPair,
  type FeeEstimateResponse,
  type Output,
  type SendRawTransactionResult,
} from "../../xmr3_common";
import {
  prepareInput,
  sumPayments,
  type Payment,
} from "../../send-functionality/inputSelection";
import {
  DEFAULT_FEE_PRIORITY,
  type FeePriority,
  type TransactionFeeOptions,
  type Input,
} from "../../send-functionality/transactionBuilding";
import { createWebworker, type WorkerSet } from "../backgroundWorker";
import type { CoordinatorCommand, CoordinatorCommands } from "./coordinatorCommand";
import { spendable } from "./scanResult";
import {
  getPathPrefix,
  readPrivateSpendKeyFromEnv,
  SCAN_SETTINGS_STORE_NAME_DEFAULT,
  SUB_ADDRESS_INDEX_DEFAULT_VALUE,
  walletSettingsPlusKeys,
} from "../../xmr3_common";
import { ScanSettingsOpened } from "../../scansettings/scanSettingsOpened";
import { ConnectionStatusOpened } from "../connectionStatusOpened";
import { refreshEnvIndexedDB } from "../../io/indexedDB";
import {
  ActionLogOpened,
  type ActionLogBackendKind,
  type ExtensionMessageBus,
} from "../../actionlog/actionLogOpened";
import type { ExtensionMessageByKind } from "../../tools/globals";
import type { LogSetting, PossibleLogs } from "../../io/logging";
import {
  findRange,
  lastRange,
  readCacheFileDefaultLocation,
  txFailed,
  type CacheChangedCallback,
  type CacheChangedCallbackParameters,
  type ScanCache,
  type Subaddress,
  type TxLog,
  type TxCacheWriteMessage,
} from "./scanCache";
import {
  alignScanStatsWithCache,
  isSelfSpent,
  processTxlogInputs,
  processTxlogPayments,
  txLogHoldsFunds,
  writeStatsFileDefaultLocation,
  type FoundTransaction,
  type PrePendingTx,
  type ScanStats,
} from "./scanStats";
import {
  readWriteConnectionStatusFile,
  type ConnectionStatus,
} from "../connectionStatus";

export type SlaveScanCache = boolean;
export type ScanCacheOpenedCreateParams = {
  primary_address: string;
  scan_settings_path?: string; // Default: SCAN_SETTINGS_STORE_NAME_DEFAULT = "ScanSettings.json"
  pathPrefix?: string;
  no_worker?: boolean;
  no_stats?: boolean;
  notify?: CacheChangedCallback;
  // the master wallet and its slaves share this object. the coordinator sets only write. a wallet with a worker sets only callCoordinator.
  cacheWriter?: { write?: (message: TxCacheWriteMessage) => Promise<number>; callCoordinator?: WorkerSet["callCoordinator"] };
  masterCacheChanged?: CacheChangedCallback;
  workerError?: (error: unknown) => void;
};

export type CreateTransactionParams = TransactionFeeOptions & {
  payments: Payment[];
  inputs?: Output[];
  no_fee_circuit_breaker?: boolean;
  invocationId?: string;
  metadata?: TxLog["metadata"];
};
const feePriorities: readonly FeePriority[] = ["unimportant", "normal", "elevated", "priority"];
const feeMultipliers = [1n, 5n, 25n, 1000n];

function feePerByteForPriority(estimate: FeeEstimateResponse, priority: FeePriority): bigint {
  const index = feePriorities.indexOf(priority);
  if (index < 0) throw new Error("invalid fee priority");
  if (!estimate.fees) return BigInt(estimate.fee) * feeMultipliers[index];
  const rate = estimate.fees[index];
  if (rate === undefined) throw new Error("node fee estimate does not include the requested priority");
  return BigInt(rate);
}

function checkFeeCircuitBreaker(estimate: FeeEstimateResponse, limit = 20_000_000_000): void {
  if (!Number.isSafeInteger(limit) || limit < 0) {
    throw new Error("invalid fee circuit breaker");
  }
  const fee = feePerByteForPriority(estimate, DEFAULT_FEE_PRIORITY) * 10_000n;
  if (fee > BigInt(limit)) {
    throw new Error(`fee too high: ${fee} atomic units per 10000 bytes exceeds the limit of ${limit}`);
  }
}

/** signed bytes and the TxLog row that owns them. */
export type SignedSend = { signedTx: string; txLogIndex: number };

export class ScanCacheOpened {
  /** how many decoys to sample per input (default 20, ring size is 11) */
  public decoySampleCount: number = 20;
  /**
   * when true, retry makeInput with higher sample counts on failure.
   *
   * PRIVACY WARNING: retrying contacts the node multiple times for the same
   * input, each time with a different set of candidate indices. this lets the
   * node correlate which output is the real spend across the retries.
   * only ever enable this on your own local trusted node, never on a remote
   * public node.
   *
   * defaults to false, on failure the original error propagates.
   */
  public decoyRetry: boolean = false;
  /** sample sizes to try when decoyRetry is enabled, in order */
  public readonly decoyRetrySizes: number[] = [20, 50, 100, 200, 500];

  public static async create(params: ScanCacheOpenedCreateParams) {
    // same dir as workers / connection status: next to ScanSettings.json
    const pathPrefix = getPathPrefix(
      params.scan_settings_path,
      params.pathPrefix,
    );
    const theCatchToBeOpened = await readCacheFileDefaultLocation(
      params.primary_address,
      pathPrefix,
    );

    if (!params.primary_address)
      throw new Error(
        `primary_address is required, potentially half filled out wallet setting in: ${
          params.scan_settings_path || SCAN_SETTINGS_STORE_NAME_DEFAULT
        }`,
      );

    // use ScanSettingsOpened instead of direct scanSettings calls
    const scanSettings = await ScanSettingsOpened.create(
      params.scan_settings_path,
      pathPrefix,
    );
    const walletSettings = scanSettings.getWallet(params.primary_address);
    if (!walletSettings)
      throw new Error(
        `wallet not found in settings. did you call openwallet with the right params?
      Either wrong file name supplied to params.scan_settings_path: ${params.scan_settings_path}
      Or wrong primary_address supplied params.primary_address: ${params.primary_address}`,
      );

    const walletWithSettings = {
      ...walletSettings,
      node_url: scanSettings.node_url,
      start_height: scanSettings.start_height,
    };
    // read secret_view_key and secret_spend_key from env
    const walletSettingsWithKeys =
      await walletSettingsPlusKeys(walletWithSettings);

    // create viewpair + ScanCacheOpened instance
    const scanCacheOpen = new ScanCacheOpened(
      scanSettings,
      await ViewPair.create(
        params.primary_address,
        walletSettingsWithKeys.secret_view_key,
        walletSettings.subaddress_index,
        scanSettings.node_url,
      ),
      walletSettings.wallet_route,
      walletSettings.wallet_name,
      walletSettings.wallet_slot,
      params.no_worker || false,
      params.masterCacheChanged || null,
      scanSettings.start_height,
      params.scan_settings_path,
      pathPrefix,
      params.workerError,
    );
    if (theCatchToBeOpened) scanCacheOpen._cache = theCatchToBeOpened;
    scanCacheOpen.cacheWriter = params.cacheWriter;
    // register before unpause can deliver the first scan update
    if (params.notify) scanCacheOpen.notify(params.notify);

    if (!params.no_worker && !walletSettings.halted) {
      // run webworker (respecting halted param + setting)
      // unpause will start scanning from this.wallet_scan_settings.start_height
      await scanCacheOpen.unpause();
    }
    scanCacheOpen._highest_subaddress_index =
      walletSettings.subaddress_index || SUB_ADDRESS_INDEX_DEFAULT_VALUE;
    if (!params.no_stats) {
      scanCacheOpen._stats = await alignScanStatsWithCache(
        scanCacheOpen._cache,
        scanCacheOpen.view_pair,
        params.primary_address,
        pathPrefix,
        walletSettings.subaddress_index,
        lastRange(scanCacheOpen._cache.scanned_ranges)?.end,
      );
    } else {
      scanCacheOpen._no_stats = params.no_stats; // true
    }
    return scanCacheOpen;
  }
  get start_height(): number | null {
    return this._start_height;
  }

  get subaddress_index(): number {
    if (
      typeof this._highest_subaddress_index === "undefined" ||
      this._highest_subaddress_index === null
    )
      return SUB_ADDRESS_INDEX_DEFAULT_VALUE;
    return this._highest_subaddress_index;
  }
  get current_height(): number | null {
    // progress on the range that covers start_height (start can jump;
    // lastRange would pick a different segment and be wrong)
    const current_range = findRange(
      this._cache.scanned_ranges,
      this._start_height || 0,
    );
    return current_range == null ? null : current_range.end;
  }
  get current_top_range_height(): number | null {
    if (typeof this._stats === "undefined" || this._stats === null)
      return this.current_height;
    return this._stats.height;
  }

  public async changeStartHeight(start_height: number | null) {
    await this.stopWorker();

    await this._scanSettings.setStartHeight(start_height);
    this._start_height = start_height;
    await this.unpause();
  }

  get cache(): ScanCache {
    return this._cache;
  }
  get prepending_txs(): PrePendingTx[] {
    const txs = [];
    for (const txlog of this._cache.tx_logs || []) {
      if (!txlog || txFailed(txlog) || !txLogHoldsFunds(txlog)) continue;
      const { inputSum, alreadyRecognizedAsSpend } = processTxlogInputs(
        txlog,
        this._cache,
      );
      if (alreadyRecognizedAsSpend) continue;

      const outWardPaymentSum = processTxlogPayments(txlog, this._cache);
      const self_spent = isSelfSpent(txlog.payments[0].address, this._cache);
      const destination_address = txlog.payments[0].address;
      const inputs = [];
      for (const inputId of txlog.inputs_index) {
        const input = this._cache.outputs[inputId];
        inputs.push(input);
      }
      const typical_fee = 1000000000n; // 0.001 XMR

      const amount = -outWardPaymentSum - typical_fee;

      const prepending_tx: PrePendingTx = {
        amount,
        txlog,
        inputSum,
        outWardPaymentSum,
        self_spent,
        destination_address,
        inputs,
      };
      txs.push(prepending_tx);
    }
    return txs;
  }
  get transactions(): FoundTransaction[] {
    if (typeof this._stats === "undefined" || this._stats === null) return [];
    const transactions: FoundTransaction[] = [];
    for (const tx of this._stats?.ordered_transactions) {
      transactions.push(this._stats.found_transactions[tx]);
    }
    return transactions;
  }
  get primary_address(): string {
    return this.view_pair.primary_address;
  }
  get node_url(): string {
    return this.view_pair.node_url;
  }
  private set node_url(nu: string) {
    this.view_pair.node_url = nu;
  }
  get merchant_confirmations(): number | null | undefined {
    return this._scanSettings.merchant_confirmations;
  }
  get cpu_worker_count(): number | undefined {
    return this._scanSettings.cpu_worker_count;
  }
  get logs(): LogSetting | undefined {
    return this._scanSettings.logs;
  }
  get logs_include(): PossibleLogs[] | undefined {
    return this._scanSettings.logs_include;
  }
  get logs_exclude(): PossibleLogs[] | undefined {
    return this._scanSettings.logs_exclude;
  }
  public async changeNodeUrlAndStartHeight(
    node_url?: string,
    start_height?: number | null,
  ) {
    // stop first so a live worker cannot write the old file over the new url.
    try {
      await this.stopWorker();
    } catch {
      // stop can fail. still write the new url.
    }
    if (node_url !== undefined || start_height !== undefined) {
      await this._scanSettings.setNodeUrlAndStartHeight(node_url, start_height);
      if (node_url !== undefined) this.node_url = node_url;
      if (start_height !== undefined) this._start_height = start_height;
    }
    await this.unpause();
  }
  public async changeNodeUrl(node_url: string) {
    await this.stopWorker();

    await this._scanSettings.setNodeUrl(node_url);
    this.node_url = node_url;
    await this.unpause();
  }
  public async setMerchantConfirmations(merchant_confirmations: number | null) {
    await this._scanSettings.setMerchantConfirmations(merchant_confirmations);
  }
  public async setCpuWorkerCount(cpu_worker_count: number | undefined) {
    await this.stopWorker();
    await this._scanSettings.setCpuWorkerCount(cpu_worker_count);
    await this.unpause();
  }
  public async setLogSettings(
    logs?: LogSetting | null,
    logs_include?: PossibleLogs[] | null,
    logs_exclude?: PossibleLogs[] | null,
  ) {
    await this.stopWorker();
    await this._scanSettings.setLogSettings(logs, logs_include, logs_exclude);
    await this.unpause();
  }
  public async setWalletName(name?: string) {
    await this._scanSettings.setWalletName(
      this.view_pair.primary_address,
      name,
    );
  }
  public async retry() {
    await this.stopWorker();
    //  scansettings  so external changes (e.g. from a sidebar frontend instance) are picked up
    await this._scanSettings.reload();
    const walletStillExists = this._scanSettings.walletExists(
      this.primary_address,
    );

    if (walletStillExists) {
      // if there is no scan settings file,
      // the retry loop is stopped.
      // the wallet reset happens through deleting all the scan setting + cache files
      // we want any background retry loops to stop in this case

      //TODO ? write connection status retry
      await this.unpause();
    }
    return walletStillExists;
  }
  /** submits signed bytes directly. use sendSignedTransaction for a tracked send. */
  public async sendTransaction(
    signedTx: string,
  ): Promise<SendRawTransactionResult> {
    const node = await NodeUrl.create(this.node_url);
    return await node.sendRawTransaction(signedTx);
  }
  /** signs with the wallet spend key. use makeSignTransaction to reserve inputs and save the bytes. */
  public async signTransaction(unsignedTx: string) {
    const privateSpendKey = readPrivateSpendKeyFromEnv(
      this._cache.primary_address,
    );
    if (!privateSpendKey) throw new Error("privateSpendKey not found in env");
    return await signTransaction(unsignedTx, privateSpendKey);
  }
  public async signMessage(message: string) {
    const primary_address = this.primary_address;
    const spend_key = readPrivateSpendKeyFromEnv(primary_address);
    if (!spend_key) throw new Error("wallet has no private spend key");
    return signMessage({ primary_address, spend_key, message });
  }
  public async getFeeEstimate(fee_circuit_breaker?: number) {
    const node = await NodeUrl.create(this.node_url);
    const feeEstimate = await node.getFeeEstimate();
    checkFeeCircuitBreaker(feeEstimate, fee_circuit_breaker);
    return feeEstimate;
  }
  /** estimates the fee and selects inputs. the caller must reserve them before a tracked send. */
  public async calculateFeeAndSelectInputs(
    params: CreateTransactionParams,
  ): Promise<{
    selectedInputs: Output[];
    feeEstimate: {
      status: string;
      fee: number;
      quantization_mask: number;
      fees?: number[] | undefined;
    };
  }> {
    const sum = sumPayments(params.payments);
    const node = await NodeUrl.create(this.node_url);
    // 1. get fee estimate
    const feeEstimate = await node.getFeeEstimate();
    const feePerByte = feePerByteForPriority(feeEstimate, params.fee_priority ?? DEFAULT_FEE_PRIORITY);
    if (!params.no_fee_circuit_breaker) {
      checkFeeCircuitBreaker(feeEstimate, params.fee_circuit_breaker);
    }
    // 3. select inputs TODO: log inputs indices
    const selectedInputs = params.inputs || this.selectInputs(sum, feePerByte);
    if (!selectedInputs.length) throw new Error("not enough funds");
    return { selectedInputs, feeEstimate };
  }
  /** prepares decoys and builds an unsigned payment. the caller manages input reservations. */
  public async makeTransactionFromSelectedInputs(
    payments: Payment[],
    selectedInputs: Output[],
    feeEstimate: FeeEstimateResponse,
    fee_priority: FeePriority = DEFAULT_FEE_PRIORITY,
  ) {
    // 4. get output distribution
    const node = await NodeUrl.create(this.node_url);

    const distibution = await node.getOutputDistribution();
    const inputs: Input[] = [];

    for (const input of selectedInputs) {
      // 5. sample decoys & get outs from node: here is where a privacy compromising event could happen
      const sizesToTry = this.decoyRetry
        ? this.decoyRetrySizes
        : [this.decoySampleCount];

      let madeInput: Input | undefined;

      for (const size of sizesToTry) {
        if (madeInput) break;
        try {
          const prepared = prepareInput(node, distibution, input, size);
          const wasmInput = node.makeInput(
            prepared.input,
            prepared.sample.candidates,
            await prepared.outsResponse,
          );
          madeInput = wasmInput;
        } catch (e) {
          if (size === sizesToTry[sizesToTry.length - 1]) throw e;
          // fall through to next size
        }
      }

      if (!madeInput) throw new Error("failed to make input");
      inputs.push(madeInput);
    }

    // 7. make transaction: combine inputs, payments + fee info
    const unsignedTx = this.view_pair.makeTransaction({
      inputs,
      payments,
      fee_response: feeEstimate,
      fee_priority,
    });
    return unsignedTx;
  }
  /** prepares decoys and builds an unsigned sweep. the caller manages input reservations. */
  public async makeSweepTransactionFromSelectedInputs(
    destination_address: string,
    selectedInputs: Output[],
    feeEstimate: FeeEstimateResponse,
    fee_priority: FeePriority = DEFAULT_FEE_PRIORITY,
  ) {
    // 4. get output distribution
    const node = await NodeUrl.create(this.node_url);

    const distibution = await node.getOutputDistribution();
    const inputs: Input[] = [];

    for (const input of selectedInputs) {
      // 5. sample decoys & get outs from node: here is where a privacy compromising event could happen
      const sizesToTry = this.decoyRetry
        ? this.decoyRetrySizes
        : [this.decoySampleCount];

      let madeInput: Input | undefined;

      for (const size of sizesToTry) {
        if (madeInput) break;
        try {
          const prepared = prepareInput(node, distibution, input, size);
          const wasmInput = node.makeInput(
            prepared.input,
            prepared.sample.candidates,
            await prepared.outsResponse,
          );
          madeInput = wasmInput;
        } catch (e) {
          if (size === sizesToTry[sizesToTry.length - 1]) throw e;
          // fall through to next size
        }
      }

      if (!madeInput) throw new Error("failed to make input");
      inputs.push(madeInput);
    }

    // 7. make transaction: combine inputs, payments + fee info
    const unsignedTx = this.view_pair.makeSweepTransaction({
      inputs,
      payments: [
        {
          address: destination_address,
          amount: "0",
        },
      ],
      fee_response: feeEstimate,
      fee_priority,
    });
    return unsignedTx;
  }
  /**
   * selects inputs and builds an unsigned payment. the caller manages input reservations.
   */
  public async makeTransaction(params: CreateTransactionParams) {
    const { selectedInputs, feeEstimate } =
      await this.calculateFeeAndSelectInputs(params);
    return await this.makeTransactionFromSelectedInputs(
      params.payments,
      selectedInputs,
      feeEstimate,
      params.fee_priority,
    );
  }
  /**
   * builds an unsigned sweep for a separate signer. the caller manages input reservations.
   * @param inputs outputs to sweep. use spendableInputs() to find them.
   */
  public async sweepToExternalWallet(
    destination_address: string,
    inputs: Output[],
    fee_priority?: FeePriority,
    fee_circuit_breaker?: number,
  ) {
    const feeEstimate = await this.getFeeEstimate(fee_circuit_breaker);
    return await this.makeSweepTransactionFromSelectedInputs(
      destination_address,
      inputs,
      feeEstimate,
      fee_priority,
    );
  }
  get daemon_height() {
    return this._cache.daemon_height;
  }
  get amount() {
    if (this.no_stats) throw new Error("instance has no_stats option active");
    return this._stats?.total_spendable_amount || 0n;
  }
  get pending_amount() {
    if (this.no_stats) throw new Error("instance has no_stats option active");
    return this._stats?.total_pending_amount || 0n;
  }
  get subaddresses() {
    if (this.no_stats) throw new Error("instance has no_stats option active");

    return Object.values(this._stats?.subaddresses || {});
  }
  get tx_logs() {
    return this._cache.tx_logs || [];
  }
  // an outer wallet sends the command to the coordinator through the worker of the master wallet.
  // the wallet of the coordinator has no worker. this returns undefined there, and the method body runs.
  private callCoordinator<K extends keyof CoordinatorCommands>(
    kind: K,
    params: CoordinatorCommands[K],
    beforeBroadcast?: () => void,
  ) {
    return (this.cacheWriter?.callCoordinator ?? this.worker?.callCoordinator)?.({
      kind, params, primary_address: this.primary_address,
      decoySampleCount: this.decoySampleCount,
      decoyRetry: this.decoyRetry,
      decoyRetrySizes: this.decoyRetrySizes,
    } as CoordinatorCommand<K>, beforeBroadcast);
  }

  // only the wallet of the coordinator can save. it queues the save with the scan loop and waits for the disk.
  private async writeTxCache(
    message: Omit<TxCacheWriteMessage, "primary_address">,
  ): Promise<number> {
    const payload = { ...message, primary_address: this.primary_address };
    const write = this.cacheWriter?.write;
    if (write) return write(payload);
    throw new Error("scanner is not running; transaction cache writes require the coordinator");
  }
  // the coordinator reserves inputs before the node request starts
  private async beginInFlightSend(args: {
    payments: Payment[];
    inputs: Output[];
    feeEstimate: FeeEstimateResponse;
    invocationId?: string;
    metadata?: TxLog["metadata"];
  }) {
    return this.writeTxCache({
      txLog: {
        feeEstimate: args.feeEstimate,
        payments: args.payments,
        node_url: this.node_url,
        inputs_index: args.inputs.map((input) => String(input.index_on_blockchain)),
        last_broadcast_at: null,
        height: this.current_height!,
        timestamp: Date.now(),
        invocationId: args.invocationId,
        metadata: args.metadata,
      },
    });
  }
  // an attempted broadcast keeps its reservation until release or an on-chain spend.
  private async finishInFlightSend(args: {
    txLogIndex: number;
    sendResult?: SendRawTransactionResult;
    signedTx?: string;
    error?: string;
  }) {
    const ok = args.sendResult?.status === "OK" && args.error === undefined;
    await this.writeTxCache({
      txLogIndex: args.txLogIndex,
      txLog: {
        ...(args.signedTx ? { signed_tx: args.signedTx } : {}),
        ...(args.sendResult ? { sendResult: args.sendResult } : {}),
        error: ok ? undefined : args.error || args.sendResult?.reason || "send failed",
      },
    });
  }
  /**
   * reserves inputs and saves the signed bytes to the TxLog before it returns.
   * pass the result to sendSignedTransaction on this wallet to record the broadcast.
   */
  public async makeSignTransaction(params: CreateTransactionParams): Promise<SignedSend> {
    const command = this.callCoordinator("makeSignTransaction", params);
    if (command) return command;
    let maybeInputs: Output[] = [];
    let maybeFeeEstimate: FeeEstimateResponse | undefined;
    let txLogIndex: number | undefined;
    let maybeSignedTx: string | undefined;
    try {
      const { selectedInputs, feeEstimate } =
        await this.calculateFeeAndSelectInputs(params);
      maybeInputs = selectedInputs;
      maybeFeeEstimate = feeEstimate;
      txLogIndex = await this.beginInFlightSend({
        payments: params.payments,
        inputs: selectedInputs,
        feeEstimate,
        invocationId: params.invocationId,
        metadata: params.metadata,
      });
      const unsignedTx = await this.makeTransactionFromSelectedInputs(
        params.payments,
        selectedInputs,
        feeEstimate,
        params.fee_priority,
      );
      const signedTx = await this.signTransaction(unsignedTx);
      maybeSignedTx = signedTx;
      await this.writeTxCache({ txLogIndex, txLog: { signed_tx: signedTx } });
      return { signedTx, txLogIndex };
    } catch (e) {
      if (txLogIndex !== undefined) {
        await this.finishInFlightSend({
          txLogIndex,
          signedTx: maybeSignedTx,
          error: String(e || "unknown error"),
        });
        throw e;
      }
      await this.writeTxCache({ txLog: {
        sendResult: undefined,
        error: String(e || "unknown error"),
        feeEstimate: maybeFeeEstimate,
        payments: params.payments,
        node_url: this.node_url,
        inputs_index: maybeInputs.map((input) => String(input.index_on_blockchain)),
        height: this.current_height!,
        timestamp: Date.now(),
        invocationId: params.invocationId,
        metadata: params.metadata,
        signed_tx: maybeSignedTx,
      } });
      throw e;
    }
  }

  /**
   * records the attempt before it calls beforeBroadcast or submits the saved bytes.
   * saves the node result on the same row. an accepted send can return cache_error
   * if the wallet could not save the result.
   */
  public async sendSignedTransaction(
    signed: SignedSend,
    invocationId?: string,
    beforeBroadcast?: () => void,
  ): Promise<SendRawTransactionResult & { cache_error?: string }> {
    const command = this.callCoordinator("sendSignedTransaction", { signed, invocationId }, beforeBroadcast);
    if (command) return command;
    const { txLogIndex, signedTx } = signed;
    const row = this._cache.tx_logs?.[txLogIndex];
    if (!row || row.signed_tx !== signedTx || (invocationId !== undefined && row.invocationId !== invocationId))
      throw new Error("signed transaction does not match this wallet and invocation");
    await this.renewTransactionLock(txLogIndex, true);
    let sendResult: SendRawTransactionResult | undefined;
    try {
      await beforeBroadcast?.();
      sendResult = await this.sendTransaction(signedTx);
      if (sendResult.status !== "OK")
        throw new Error("send raw transaction rpc returned error");
      await this.finishInFlightSend({ txLogIndex, sendResult });
      return sendResult;
    } catch (e) {
      if (sendResult?.status === "OK") {
        return { ...sendResult, cache_error: e instanceof Error ? e.message : String(e) };
      }
      await this.finishInFlightSend({
        txLogIndex,
        sendResult,
        error: String(e || "unknown error"),
      });
      throw e;
    }
  }

  /** builds, signs, saves, and broadcasts a tracked payment. */
  public async makeSignSendTransaction(params: CreateTransactionParams) {
    const command = this.callCoordinator("makeSignSendTransaction", params);
    if (command) return command;
    return this.sendSignedTransaction(
      await this.makeSignTransaction(params),
      params.invocationId,
    );
  }

  private outputsForIndexes(indexes: string[]): Output[] {
    const byId = new Map(
      this.spendableInputs().map((output) => [
        String(output.index_on_blockchain),
        output,
      ]),
    );
    const selected: Output[] = [];
    for (const id of indexes) {
      const output = byId.get(id);
      if (!output) throw new Error(`input not spendable: ${id}`);
      selected.push(output);
    }
    if (!selected.length) throw new Error("no inputs selected");
    return selected;
  }

  /** sends a tracked payment with automatic selection or specific output indexes. */
  public async makeSignSend(params: TransactionFeeOptions & {
    payments: Payment[];
    input_indexes: string[];
    metadata?: TxLog["metadata"];
  }) {
    const command = this.callCoordinator("makeSignSend", params);
    if (command) return command;
    const { input_indexes, ...transaction } = params;
    return this.makeSignSendTransaction({
      ...transaction,
      inputs: input_indexes.length ? this.outputsForIndexes(input_indexes) : undefined,
    });
  }

  /** builds and sends a tracked sweep. saves its signed bytes before broadcast. */
  public async sweepSignSend(params: TransactionFeeOptions & {
    address: string;
    input_indexes: string[];
    metadata?: TxLog["metadata"];
  }) {
    const command = this.callCoordinator("sweepSignSend", params);
    if (command) return command;
    const inputs = params.input_indexes.length
      ? this.outputsForIndexes(params.input_indexes)
      : this.spendableInputs();
    if (!inputs.length) throw new Error("no inputs selected");
    const feeEstimate = await this.getFeeEstimate(params.fee_circuit_breaker);
    const payments: Payment[] = [{ address: params.address, amount: "0" }];
    const txLogIndex = await this.beginInFlightSend({
      payments,
      inputs,
      feeEstimate,
      metadata: params.metadata,
    });
    let signedTx: string;
    try {
      const unsignedTx = await this.makeSweepTransactionFromSelectedInputs(
        params.address,
        inputs,
        feeEstimate,
        params.fee_priority,
      );
      signedTx = await this.signTransaction(unsignedTx);
      await this.writeTxCache({ txLogIndex, txLog: { signed_tx: signedTx } });
    } catch (e) {
      await this.finishInFlightSend({ txLogIndex, error: String(e) });
      throw e;
    }
    return this.sendSignedTransaction({ txLogIndex, signedTx });
  }

  /** saves a new attempt and checks input reservations before a broadcast or checkout handover. */
  public async renewTransactionLock(txLogIndex: number, clearFailure = false) {
    const command = this.callCoordinator("renewTransactionLock", { txLogIndex, clearFailure });
    if (command) return command;
    const signed = clearFailure ? undefined : this._cache.tx_logs?.[txLogIndex]?.signed_tx;
    await this.writeTxCache({ txLogIndex, broadcast: true,
      ...(clearFailure ? { txLog: { sendResult: undefined, error: undefined } } : {}),
      tx_hash: signed && this.view_pair.scanTransaction({ tx_as_hex: signed }).tx_hash,
    });
  }

  /** records checkout acceptance and keeps the reservation even if the payer node reports an error. */
  public async recordHandoverAcceptance(txLogIndex: number) {
    const command = this.callCoordinator("recordHandoverAcceptance", { txLogIndex });
    if (command) return command;
    await this.writeTxCache({ txLogIndex, txLog: { broadcast_accepted: true } });
  }

  /** releases the inputs reserved by a draft or an unsuccessful attempt. signed bytes can still be accepted. */
  public async releaseInputs(txLogIndex: number) {
    const command = this.callCoordinator("releaseInputs", { txLogIndex });
    if (command) return command;
    await this.writeTxCache({ txLogIndex, releaseInputs: true });
  }

  /** reserves the inputs again if available, then submits the same saved bytes. */
  public async rebroadcastTx(txLogIndex: number) {
    const command = this.callCoordinator("rebroadcastTx", { txLogIndex });
    if (command) return command;
    const txlog = this._cache.tx_logs?.[txLogIndex];
    if (!txlog?.signed_tx) throw new Error("no signed tx to rebroadcast");
    const inputs = txlog.inputs_index
      .map((id) => this._cache.outputs[id])
      .filter((output) => output);
    if (
      inputs.length &&
      inputs.every((output) => typeof output.spent_in_tx_hash === "string")
    )
      throw new Error("inputs already spent on chain");
    return this.sendSignedTransaction({ txLogIndex, signedTx: txlog.signed_tx }, txlog.invocationId);
  }

  get failed_txs() {
    const logs = this._cache.tx_logs || [];
    const rows: { index: number; txlog: TxLog; inputs: Output[] }[] = [];
    for (let index = 0; index < logs.length; index++) {
      const txlog = logs[index];
      if (!txlog || !txFailed(txlog)) continue;
      const inputs = txlog.inputs_index
        .map((id) => this._cache.outputs[id])
        .filter((output) => output);
      if (
        inputs.length &&
        inputs.every((output) => typeof output.spent_in_tx_hash === "string")
      )
        continue;
      if (txlog.hidden_on_send_plate && (
        !txLogHoldsFunds(txlog) || !inputs.some((input) =>
          this._cache.pending_spent_utxos?.[String(input.index_on_blockchain)] === index &&
          typeof input.spent_in_tx_hash !== "string" && typeof input.burned !== "number"
        )
      )) continue;
      rows.push({ index, txlog, inputs });
    }
    return rows;
  }

  /** hides the send notice and keeps its TxLog row and reservation. */
  public async dismissSendPlate(txLogIndex?: number) {
    const command = this.callCoordinator("dismissSendPlate", { txLogIndex });
    if (command) return command;
    await this.writeTxCache({ dismiss: true, txLogIndex });
  }
  /**
   * builds an unsigned payment to one address. the caller manages input reservations.
   */
  public makeStandardTransaction(
    destination_address: string,
    amount: string,
    fee_priority?: FeePriority,
    fee_circuit_breaker?: number,
  ) {
    return this.makeTransaction({
      payments: [{ address: destination_address, amount }],
      fee_priority,
      fee_circuit_breaker,
    });
  }
  /**
   * makeIntegratedAddress
   */
  public makeIntegratedAddress(paymentId: number) {
    return this.view_pair.makeIntegratedAddress(paymentId);
  }
  /**
   * This method makes a Subaddress for the Address of the Viewpair it was opened with.
   * The network (mainnet, stagenet, testnet) is the same as the one of the Viewpairaddress.
   * will increment minor by 1 on major 0 in "ScanSettings.json" subaddresses definition
   *
   * if there is an active scan going on, call this here on ScanCacheOpened, so the new subaddress will be scanned
   * (and not on a viewpair / scancacheopened instance that is not conducting the scan, aka where no_worker is true)
   *
   * @returns Adressstring
   */
  public async makeSubaddress(): Promise<Subaddress> {
    // reload scansettings so external changes (e.g. from a sidebar frontend instance) are picked up
    await this._scanSettings.reload();
    const walletSettings = this._scanSettings.getWallet(
      this.view_pair.primary_address,
    );
    if (!walletSettings)
      throw new Error(
        `wallet not found in settings. did you call openwallet with the right params?
      Either wrong file name supplied to params.scan_settings_path: ${this.scan_settings_path}
      Or wrong primary_address supplied params.primary_address: ${this.view_pair.primary_address}`,
      );
    const last_subaddress_index = walletSettings.subaddress_index || 0;
    const minor = last_subaddress_index + 1;
    const subaddress = this.view_pair.makeSubaddress(minor);
    this._highest_subaddress_index = minor;

    await this._scanSettings.setSubaddressIndex(
      this.view_pair.primary_address,
      minor,
    );
    const created_at_height = lastRange(this._cache.scanned_ranges)?.end || 0;
    const created_at_timestamp = new Date().getTime();

    const new_subaddress: Subaddress = {
      minor,
      address: subaddress,
      created_at_height,
      created_at_timestamp,
      not_yet_included: true,
    };
    if (!this._no_stats)
      this._stats = await writeStatsFileDefaultLocation({
        primary_address: this.primary_address,
        pathPrefix: getPathPrefix(this.scan_settings_path, this.pathPrefix),
        writeCallback: async (stats) => {
          stats.subaddresses[minor.toString()] = new_subaddress;
        },
      });
    return new_subaddress;
  }
  /**
   * notify
   *
   * ChangeReason = "added" | "ownspend" | "reorged" | "burned";
   */
  //TODO PAUSE NOTIFY listner and node status / connection error
  public notify(callback: CacheChangedCallback) {
    this.notifyListeners.push(callback);
    const id = this.notifyListeners.length - 1;
    return {
      remove: () => (this.notifyListeners[id] = null),
    };
  }
  public async pause() {
    await this.stopWorker();
    return await this._scanSettings.haltWallet(this.view_pair.primary_address);
  }
  // debug: dump coordinator + cpu worker heaps while they are live
  // in browser: use inspector directly, this is only useful for bun
  public async dumpWorkerHeaps(dir?: string) {
    if (!this.worker?.dumpHeaps) return [];
    return await this.worker.dumpHeaps(dir);
  }
  public async stopWorker() {
    if (this.worker) {
      const worker = this.worker;
      // clear ref first so concurrent stop/retry cannot double shutdown
      this.worker.cpuWorkers = [];
      this.worker.fetchWorker = undefined!;
      delete this.worker;
      // drain coordinator first, then hard kill workers
      try {
        // shutdown already races 5s. this race still returns if that promise never settles.
        await Promise.race([
          worker.shutdown(),
          new Promise<void>((resolve) => setTimeout(resolve, 5000)),
        ]);
      } catch {
        // still terminate below
      }
      try {
        worker.terminate();
      } catch {
      }
      if (this.cacheWriter && this.cacheWriter.callCoordinator === worker.callCoordinator) {
        this.cacheWriter.callCoordinator = undefined;
      }
    }
  }
  public async unpause() {
    // if worker does not exist yet, start it (if we are not slave / no_worker)

    if (!this.worker && !this.no_worker) {
      this.worker = await createWebworker(
        async (params) => await this.feed(params),
        this.scan_settings_path,
        this.pathPrefix,
        (params) => this._onWorkerError(params),
      );
      if (this.cacheWriter) this.cacheWriter.callCoordinator = this.worker?.callCoordinator;
    }
    return await this._scanSettings.unhaltWallet(
      this.view_pair.primary_address,
    );
  }
  private _onWorkerError = (error: unknown) => {
    const workerErrCB = this.workerError;
   this.stopWorker();
    readWriteConnectionStatusFile((cs) => {
      if (cs?.last_packet.status === "catastrophic_reorg") return;
      const connectionStatus: ConnectionStatus = {
        ...cs,
        last_packet: {
          status: "connection_failed",
          bytes_read: 0,
          node_url: this.node_url,
          timestamp: new Date().toISOString(),
        },
      };
      return connectionStatus;
    }, this.scan_settings_path).then(() => {
      if (workerErrCB) workerErrCB(error);
    });
  };
  /**
   * selectInputs returns array of inputs, whose sum is larger than amount
   * adds approximate fee for 10kb transaction to amount if feePerByte is supplied
   */
  public selectInputs(amount: bigint, feePerByte?: bigint) {
    if (feePerByte) amount += feePerByte * 10000n; // 10kb * feePerByte; for sweeping low amounts inputs[] supplied directly
    const oneInputIsEnough = this.selectOneInput(amount);
    if (oneInputIsEnough) return [oneInputIsEnough];
    return this.selectMultipleInputs(amount);
  }
  /**
   * selectOneInput larger than amount, (smallest one matching this amount)
   */
  public selectOneInput(amount: bigint): Output | undefined {
    return this.spendableInputs()
      .filter((output) => output.amount >= amount)
      .sort((a, b) => {
        if (b.amount > a.amount) return -1;
        if (b.amount < a.amount) return 1;
        return a.block_height - b.block_height;
      })[0];
  }
  /**
   * selectMultipleInputs larger than amount, sorted from largest to smallest until total reaches amount
   */
  public selectMultipleInputs(amount: bigint) {
    const selected = [];
    let total = 0n;

    for (const output of this.spendableInputs()) {
      selected.push(output);
      total += output.amount;
      if (total >= amount) return selected;
    }

    return [];
  }

  /**
   * get spendableInputs
   */
  public spendableInputs() {
    return Object.values(this._cache.outputs)
      .filter((output) =>
        spendable(output, this._cache, this.current_height || 0),
      )
      .sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0));
  }
  /**
   * feed the ScanCacheOpened with new ScanCache as syncing happens
   * if primary_address does not match, do not feed
   * if masterCacheChanged is set, it will be called here
   * for all primary addresses
   */
  public async feed(params: CacheChangedCallbackParameters) {
    // same wallet must store the new cache before a listener reads transactions
    const sameWallet =
      this.view_pair.primary_address === params.newCache.primary_address;
    if (sameWallet) {
      this._cache = params.newCache;
      if (!this._no_stats) {
        const stats = await alignScanStatsWithCache(
          params.newCache,
          this.view_pair,
          this.primary_address,
          getPathPrefix(this.scan_settings_path, this.pathPrefix),
          this.subaddress_index,
          lastRange(params.newCache.scanned_ranges)?.end,
        );
        if (this._cache !== params.newCache) return;
        this._stats = stats;
      }
    }
    if (this.masterCacheChanged) await this.masterCacheChanged(params);
    if (!sameWallet) return;

    for (const listener of this.notifyListeners) {
      if (listener) listener(params);
    }
  }
  private _highest_subaddress_index: number | null = null;
  private _no_stats: boolean = false;
  public get no_stats(): boolean {
    return this._no_stats;
  }

  private _cache: ScanCache = {
    daemon_height: 0,
    outputs: {},
    own_key_images: {},
    scanned_ranges: [],
    primary_address: "",
  };
  private worker?: WorkerSet = undefined;
  private cacheWriter?: ScanCacheOpenedCreateParams["cacheWriter"];
  private last_eta_height: number | null = null;
  private last_eta_timestamp: number | null = null;

  private constructor(
    private _scanSettings: ScanSettingsOpened,
    public readonly view_pair: ViewPair,
    public readonly wallet_route: string | undefined,
    public readonly wallet_name: string | undefined,
    public readonly wallet_slot: number | undefined,
    public readonly no_worker: boolean,
    public readonly masterCacheChanged: CacheChangedCallback | null,
    private _start_height: number | null,
    private scan_settings_path?: string,
    private pathPrefix?: string,
    private workerError?: (error: unknown) => void,
  ) {}
  private _stats: ScanStats | null = null;
  private notifyListeners: (CacheChangedCallback | null)[] = [];
}
export type ManyScanCachesOpenedCreateOptions = {
  scan_settings_path?: string;
  pathPrefix?: string;
  no_worker?: boolean;
  notifyMasterChanged?: CacheChangedCallback;
  no_stats?: boolean;
  workerError?: (error: unknown) => void;
  autoRetry?: boolean;
  retryDelayMs?: number;
  connectionStatusIntervalMs?: number;
  onConnectionStatusChange?: ((status: ConnectionStatus | null) => void) | null;
  logs?: LogSetting;
  logs_include?: PossibleLogs[];
  logs_exclude?: PossibleLogs[];
  actionLogPath?: string;
  actionLogBackend?: ActionLogBackendKind;
  onActionLogChange?: (() => void) | null;
  extensionMessageBus?: ExtensionMessageBus;
};

export class ManyScanCachesOpened {
  get start_height(): number | null {
    if (this.wallets.length === 0) return this._scanSettings.start_height;
    return this.wallets[0]?.start_height;
  }
  // overall scan tip = lagging non-halted wallet (this.wallets is already non-halted)
  get current_height(): number | null {
    let min: number | null = null;
    for (const w of this.wallets) {
      const h = w.current_height;
      if (h == null) continue;
      if (min == null || h < min) min = h;
    }
    return min;
  }
  get node_url(): string {
    if (this.wallets.length === 0) return this._scanSettings.node_url ?? "";
    return this.wallets[0]?.node_url;
  }

  public async changeNodeUrlAndStartHeight(
    node_url?: string,
    start_height?: number | null,
  ) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      // the background owns the worker. it stops, then writes. do not write here first.
      await this.actionLogOpened.callExtensionBackground("worker.changeNodeUrlAndStartHeight", { node_url, start_height });
      return;
    }
    if (this.wallets.length === 0) {
      if (node_url !== undefined || start_height !== undefined) {
        await this._scanSettings.setNodeUrlAndStartHeight(node_url, start_height);
      }
      return;
    }
    await this.wallets[0].changeNodeUrlAndStartHeight(node_url, start_height);
  }
  public async retry() {
    if (this.wallets.length === 0) return;
    const masterWallet = this.wallets[0];
    return await masterWallet.retry();
  }
  public async stopWorker() {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.stopWorker", null);
      return;
    }
    if (this.wallets.length === 0) return;
    const masterWallet = this.wallets[0];
    return await masterWallet.stopWorker();
  }

  // debug: dump live coordinator + cpu worker heaps via master wallet workers
 // in browser: use inspector directly, this is only useful for bun
  public async dumpWorkerHeaps(dir?: string) {
    if (this.wallets.length === 0) return [];
    return await this.wallets[0].dumpWorkerHeaps(dir);
  }

  public async changeNodeUrl(node_url: string) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.setNodeUrl", { node_url });
      return;
    }
    if (this.wallets.length === 0) {
      await this._scanSettings.setNodeUrl(node_url);
      return;
    }
    await this.wallets[0].changeNodeUrl(node_url);
  }

  private walletByAddress(primary_address: string) {
    const wallet = this.wallets.find(
      (row) => row.primary_address === primary_address,
    );
    if (!wallet) throw new Error("wallet not found");
    return wallet;
  }

  // an outer wallet with the ui role sends the command to the background wallet over the bus.
  // the public result type of a send stays the same on both roles.
  public async makeSignSend(params: ExtensionMessageByKind["worker.makeSignSend"]) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      return this.actionLogOpened.callExtensionBackground("worker.makeSignSend", params);
    }
    return this.walletByAddress(params.primary_address).makeSignSend(params);
  }

  public async sweepSignSend(params: ExtensionMessageByKind["worker.sweepSignSend"]) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      return this.actionLogOpened.callExtensionBackground("worker.sweepSignSend", params);
    }
    return this.walletByAddress(params.primary_address).sweepSignSend(params);
  }

  public async rebroadcastTx(params: {
    primary_address: string;
    tx_log_index: number;
  }) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      return this.actionLogOpened.callExtensionBackground("worker.rebroadcastTx", params);
    }
    return this.walletByAddress(params.primary_address).rebroadcastTx(params.tx_log_index);
  }

  public async releaseInputs(params: { primary_address: string; tx_log_index: number }) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.releaseInputs", params);
      return;
    }
    return this.walletByAddress(params.primary_address).releaseInputs(params.tx_log_index);
  }

  public async dismissSendPlate(params: { primary_address: string; tx_log_index?: number }) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.dismissSendPlate", params);
      return;
    }
    return this.walletByAddress(params.primary_address).dismissSendPlate(params.tx_log_index);
  }

  get merchant_confirmations(): number | null | undefined {
    if (this.wallets.length === 0) return undefined;
    return this.wallets[0]?.merchant_confirmations;
  }
  get cpu_worker_count(): number | undefined {
    if (this.wallets.length === 0) return undefined;
    return this.wallets[0]?.cpu_worker_count;
  }
  get logs(): LogSetting | undefined {
    return this._scanSettings.logs;
  }
  get logs_include(): PossibleLogs[] | undefined {
    return this._scanSettings.logs_include;
  }
  get logs_exclude(): PossibleLogs[] | undefined {
    return this._scanSettings.logs_exclude;
  }
  get connectionStatus(): ConnectionStatus | null {
    return this.connectionStatusOpened.connectionStatus;
  }
  get daemonHeight(): number | undefined {
    return this.connectionStatusOpened.daemonHeight;
  }
  watchConnectionStatus(intervalMs?: number) {
    this.connectionStatusOpened.watch(intervalMs);
  }
  unwatchConnectionStatus() {
    this.connectionStatusOpened.unwatch();
  }
  public async setMerchantConfirmations(merchant_confirmations: number | null) {
    if (this.wallets.length === 0) return;
    return await this.wallets[0].setMerchantConfirmations(
      merchant_confirmations,
    );
  }
  public async setCpuWorkerCount(cpu_worker_count: number | undefined) {
    if (this.wallets.length === 0) return;
    return await this.wallets[0].setCpuWorkerCount(cpu_worker_count);
  }
  public async setLogSettings(
    logs?: LogSetting | null,
    logs_include?: string[] | null,
    logs_exclude?: string[] | null,
  ) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.setLogSettings", {
        logs,
        logs_include,
        logs_exclude,
      });
    }
    await this._scanSettings.setLogSettings(
      logs,
      logs_include as PossibleLogs[] | null,
      logs_exclude as PossibleLogs[] | null,
    );
    if (this.actionLogOpened.extensionMessageBus === "ui") return;
    for (const wallet of this.wallets) await wallet.stopWorker();
    for (const wallet of this.wallets) await wallet.unpause();
  }
  public async setWalletName(primary_address: string, name?: string) {
    await this._scanSettings.setWalletName(primary_address, name);
  }
  public async setWalletSlot(primary_address: string, slot?: number) {
    await this._scanSettings.setWalletSlot(primary_address, slot);
  }
  public async changeStartHeight(start_height: number | null) {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.setStartHeight", {
        start_height,
      });
      return;
    }
    if (this.wallets.length === 0) {
      await this._scanSettings.setStartHeight(start_height);
      return;
    }
    await this.wallets[0].changeStartHeight(start_height);
  }

  private static async _buildWallets(
    scanSettingsOpened: ScanSettingsOpened,
    options: ManyScanCachesOpenedCreateOptions,
  ): Promise<ScanCacheOpened[] | undefined> {
    const {
      scan_settings_path,
      pathPrefix,
      no_worker,
      no_stats,
      workerError,
      notifyMasterChanged,
    } = options;
    const nonHaltedWallets = scanSettingsOpened.wallets.filter(
      (wallet) => !wallet?.halted,
    );
    if (!nonHaltedWallets.length) return undefined;
    const openedWallets: ScanCacheOpened[] = [];
    const firstNonHaltedWallet = nonHaltedWallets[0];
    const cacheWriter: ScanCacheOpenedCreateParams["cacheWriter"] = no_worker ? undefined : {};

    if (nonHaltedWallets.length > 1) {
      const slaveWallets: ScanCacheOpened[] = [];
      for (const wallet of nonHaltedWallets.slice(1)) {
        if (!wallet || wallet.halted) continue;
        const slaveWallet = await ScanCacheOpened.create({
          ...wallet,
          no_worker: true, // slaves depend on master worker
          cacheWriter,
          notify: notifyMasterChanged,
          scan_settings_path,
          pathPrefix,
          no_stats,
        });
        slaveWallets.push(slaveWallet);
      }
      const masterWallet = await ScanCacheOpened.create({
        ...firstNonHaltedWallet,
        cacheWriter,
        notify: notifyMasterChanged,
        masterCacheChanged: async (params) => {
          for (const slave of slaveWallets) {
            await slave.feed(params);
          }
        },
        scan_settings_path,
        pathPrefix,
        no_stats,
        no_worker, // pass no_worker, if you want to manually feed()
        workerError,
      });
      openedWallets.push(masterWallet, ...slaveWallets);
    } else {
      const onlyWallet = await ScanCacheOpened.create({
        ...firstNonHaltedWallet,
        cacheWriter,
        notify: notifyMasterChanged,
        scan_settings_path,
        pathPrefix,
        no_stats,
        no_worker, // pass no_worker, if you want to manually feed()
        workerError,
      });
      openedWallets.push(onlyWallet);
    }

    return openedWallets;
  }

  public static async create(options: ManyScanCachesOpenedCreateOptions) {
    const {
      scan_settings_path,
      pathPrefix,
      onConnectionStatusChange,
      connectionStatusIntervalMs,
      autoRetry,
      retryDelayMs,
    } = options;
    const scanSettingsOpened = await ScanSettingsOpened.create(
      scan_settings_path,
      pathPrefix,
    );

    // persist log options into ScanSettings.json before workers start
    if (
      options.logs !== undefined ||
      options.logs_include !== undefined ||
      options.logs_exclude !== undefined
    ) {
      await scanSettingsOpened.setLogSettings(
        options.logs !== undefined ? options.logs : scanSettingsOpened.logs,
        options.logs_include !== undefined
          ? options.logs_include
          : scanSettingsOpened.logs_include,
        options.logs_exclude !== undefined
          ? options.logs_exclude
          : scanSettingsOpened.logs_exclude,
      );
    }

    // wrap workerError with auto-retry
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let instance: ManyScanCachesOpened | null = null;
    const clearRetryTimer = () => {
      clearTimeout(retryTimer);
      retryTimer = undefined;
    };
    const retryFn = async () => {
      clearRetryTimer();
      // no wallets means idle, do not rebuild or restart workers
      if (!instance || instance.wallets.length === 0) return;

      const node_url = instance.node_url;
      if (!node_url) return;

      // probe first; only restart workers when node is reachable
      const getinfo_result = await get_info(node_url)
        .then((r) => r?.status === "OK")
        .catch(() => false);
      if (!getinfo_result) {
        // still down: try again later without buildWallets thrash
        if (!retryTimer && instance.wallets.length > 0) {
          retryTimer = setTimeout(retryFn, retryDelayMs ?? 5000);
        }
        return;
      }

      await instance.buildWallets();
    };
    const newOptions = { ...options };
    const ui = newOptions.extensionMessageBus === "ui";
    if (ui) newOptions.no_worker = true;
    // browser worker (background.ts): push each cache change to the sidebar over the bus.
    // a scan result can arrive before the bus exists. those are kept and sent first.
    const beforeBus: CacheChangedCallbackParameters[] = [];
    let bus: ActionLogOpened | undefined;
    const pushToSidebar = (params: CacheChangedCallbackParameters) => {
      if (!bus) {
        beforeBus.push(params);
        return;
      }
      const payload = JSON.stringify(params, (_k, v) =>
        typeof v === "bigint" ? v.toString() : v,
      );
      bus.callExtensionSidebar("walletCacheChanged", payload);
    };
    if (!newOptions.notifyMasterChanged && !newOptions.no_worker && newOptions.extensionMessageBus) {
      newOptions.notifyMasterChanged = pushToSidebar;
    }
    let connectionFailedShown = false;
    if (autoRetry) {
      const originalError = options.workerError;
      newOptions.workerError = (err: unknown) => {
        originalError?.(err);
        const msg = err instanceof Error ? err.message : String(err);
        if (
          csOpened.connectionStatus?.last_packet?.status ===
          "catastrophic_reorg"
        ) {
          clearRetryTimer();
          instance?.stopWorker();
          throw new Error("catastrophic reorg, aborting ...");
        }
        if (
          msg.includes("connect") ||
          msg.includes("fetch") ||
          msg.includes("NetworkError")
        ) {
          if (!connectionFailedShown) {
            connectionFailedShown = true;
            console.error("unable to connect to node ... retrying ...");
          }
        }
        // only schedule retry when we still have wallets to scan
        if (!retryTimer && instance && instance.wallets.length > 0) {
          retryTimer = setTimeout(retryFn, retryDelayMs ?? 5000);
        }
      };
    }

    const wallets = ui ? [] : (await this._buildWallets(scanSettingsOpened, newOptions)) ?? [];

    const csOpened = new ConnectionStatusOpened(
      scan_settings_path || SCAN_SETTINGS_STORE_NAME_DEFAULT,
      autoRetry
        ? (status) => {
            if (status?.last_packet?.status === "OK" && connectionFailedShown) {
              connectionFailedShown = false;
              console.log("connection to node established");
            }
            if (onConnectionStatusChange) onConnectionStatusChange(status);
          }
        : (onConnectionStatusChange ?? null),
    );
    csOpened.watch(connectionStatusIntervalMs);

    const actionLogPath =
      newOptions.actionLogPath ??
      actionLogPathFromScanSettings(
        scan_settings_path || SCAN_SETTINGS_STORE_NAME_DEFAULT,
      );
    const actionLogOpened = await ActionLogOpened.create({
      path: actionLogPath,
      backend: newOptions.actionLogBackend,
      onChange: newOptions.onActionLogChange ?? null,
      extensionMessageBus: newOptions.extensionMessageBus,
    });
    bus = actionLogOpened;
    for (const params of beforeBus.splice(0)) pushToSidebar(params);

    instance = new ManyScanCachesOpened(
      wallets,
      csOpened,
      actionLogOpened,
      scanSettingsOpened,
      newOptions,
    );
    const opened = instance;
    await actionLogOpened.bindMco(opened, async (path) => {
      if (path && path !== scanSettingsOpened.scan_settings_path) return;
      try {
        await opened.reloadWalletsAfterStop();
      } catch {
        opened._wallets = [];
      }
    });

    return opened;
  }

  public async buildWallets() {
    if (this.actionLogOpened.extensionMessageBus === "ui") {
      await this.actionLogOpened.callExtensionBackground("worker.buildWallets", null);
      return;
    }
    await this.stopWorker();
    await this.reloadWalletsAfterStop();
  }

  // assumes stopWorker already ran (graceful shutdown + terminate)
  private async reloadWalletsAfterStop() {
    await refreshEnvIndexedDB();
    await this._scanSettings.reload();
    this._wallets = (await ManyScanCachesOpened._buildWallets(
      this._scanSettings,
      this._options,
    )) ?? [];
    if (this.actionLogOpened.extensionMessageBus === "background") {
      this.actionLogOpened.callExtensionSidebar("walletsChanged", {
        scan_settings_path: this._scanSettings.scan_settings_path,
      });
    }
  }

  public async addViewWallet(
    primary_address: string,
    view_key: string,
    fields?: {
      wallet_name?: string;
      wallet_slot?: number;
      wallet_route?: string;
      subaddress_index?: number;
      halted?: boolean;
    },
  ) {
    await this.stopWorker();
    await this._scanSettings.addViewWallet(primary_address, view_key, fields);
    await this.reloadWalletsAfterStop();
  }

  public async addSpendWallet(
    wallet_secret: Uint8Array,
    fields?: {
      wallet_name?: string;
      wallet_slot?: number;
      wallet_route?: string;
      subaddress_index?: number;
      halted?: boolean;
    },
  ) {
    await this.stopWorker();
    await this._scanSettings.addSpendWallet(wallet_secret, fields);
    await this.reloadWalletsAfterStop();
  }

  public async removeWallet(primary_address: string) {
    await this.stopWorker();
    await this._scanSettings.removeWallet(primary_address);
    await this.reloadWalletsAfterStop();
  }

  public async feed(params: CacheChangedCallbackParameters) {
    if (this.wallets.length === 0) return;
    await this.wallets[0].feed(params);
  }

  private _wallets: ScanCacheOpened[] = [];

  get wallets(): ScanCacheOpened[] {
    return this._wallets;
  }

  private constructor(
    wallets: ScanCacheOpened[],
    public readonly connectionStatusOpened: ConnectionStatusOpened,
    public readonly actionLogOpened: ActionLogOpened,
    private _scanSettings: ScanSettingsOpened,
    private _options: ManyScanCachesOpenedCreateOptions,
  ) {
    this._wallets = wallets;
  }
}

function actionLogPathFromScanSettings(scan_settings_path: string): string {
  const base = scan_settings_path.replace(/\.json$/i, "");
  if (globalThis.areWeInTheBrowser === true) return "actionlog";
  return `${base}-actionlog.sqlite`;
}
