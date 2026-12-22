import type { GetFeeEstimateResult, Output } from "../xmr3_common";
import { getMoneroWasmBytes } from "../wasm-processing/wasmLoader";
import { WasmProcessor } from "../wasm-processing/wasmProcessor";
export type Input = string;
export type UnsignedTransaction = string;
export type SignedTransaction = string;
export function makeInput<T extends WasmProcessor>(
  processor: T,
  outputToBeSpent: Output,
  candidates: number[],
  get_outs_Response: Uint8Array,
): Input {
  const makeInputArgs = JSON.stringify({
    serialized_input: outputToBeSpent.serialized,
    candidates,
  });
  processor.writeToWasmMemory = (ptr, len) => {
    processor.writeString(ptr, len, makeInputArgs);
    processor.writeToWasmMemory = (ptr, len) => {
      processor.writeArray(ptr, len, get_outs_Response);
    };
  };
  let result: { input: number[] } | null = null;
  processor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(processor.readString(ptr, len));
  };
  //@ts-ignore
  processor.tinywasi.instance.exports.make_input(
    makeInputArgs.length,
    get_outs_Response.length,
  );
  if (!result) {
    throw new Error(
      "Failed to make Input (combine output with sampled and verified unlocked decoys)",
    );
  }
  return result["input"] as Input;
}
export type SampledDecoys = {
  candidates: number[];
};
export function sampleDecoys<T extends WasmProcessor>(
  processor: T,
  outputToBeSpentIndex: number,
  distribution: number[],
  candidatesLength: number, // how many decoy candidates to sample
) {
  const sampleDecoyArgs = JSON.stringify({
    output_being_spent_index: outputToBeSpentIndex,
    distribution,
    candidates_len: candidatesLength,
  });
  processor.writeToWasmMemory = (ptr, len) => {
    processor.writeString(ptr, len, sampleDecoyArgs);
  };
  let result;
  processor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(processor.readString(ptr, len));
  };
  //@ts-ignore
  processor.tinywasi.instance.exports.sample_decoys(sampleDecoyArgs.length);
  if (!result) {
    throw new Error("Failed to sample decoys");
  }
  return result as SampledDecoys;
}

export type FeePriority = "unimportant" | "normal" | "elevated" | "priority";
export type TransactionFeeOptions = {
  fee_priority?: FeePriority;
  // limit in atomic units for the node's unimportant fee rate multiplied by 10000 bytes. defaults to 0.02 XMR.
  // an untrusted node can suggest a high fee rate to make the wallet overpay.
  fee_circuit_breaker?: number;
};
export const DEFAULT_FEE_PRIORITY = "unimportant";

export type MakeTransactionParams = {
  inputs: Input[];
  payments: {
    address: string;
    amount: string;
  }[];
  fee_response: GetFeeEstimateResult;
  fee_priority?: string;
  outgoing_view_key?: string;
  data?: number[][];
};
export type NotEnoughFundsError = {
  inputs: number;
  necessary_fee: number;
  outputs: number;
};

export type ErrorDetail = {
  NotEnoughFunds: NotEnoughFundsError;
};

export type SendError = {
  error: ErrorDetail;
  message: string;
};
export function makeSweepTransaction<T extends WasmProcessor>(
  processor: T,
  params: MakeTransactionParams,
): UnsignedTransaction {
  const jsonParams = JSON.stringify({ ...params, fee_priority: params.fee_priority ?? DEFAULT_FEE_PRIORITY });
  processor.writeToWasmMemory = (ptr, len) => {
    processor.writeString(ptr, len, jsonParams);
  };
  let result: { transaction: number[] } | null = null;
  let error: { error: string } | null = null;
  processor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(processor.readString(ptr, len));
  };
  processor.readErrorFromWasmMemory = (ptr, len) => {
    error = JSON.parse(processor.readString(ptr, len));
  };
  //@ts-ignore
  processor.tinywasi.instance.exports.make_external_sweep_transaction(
    jsonParams.length,
  );
  if (!result) {
    throw error;
  }
  return result["signable_transaction"] as UnsignedTransaction;
}
/**
 *  this function returns the unsigned transaction, throws {@link SendError}
 * @param processor
 * @param params
 * @returns
 */
export function makeTransaction<T extends WasmProcessor>(
  processor: T,
  params: MakeTransactionParams,
): UnsignedTransaction {
  const jsonParams = JSON.stringify({ ...params, fee_priority: params.fee_priority ?? DEFAULT_FEE_PRIORITY });
  processor.writeToWasmMemory = (ptr, len) => {
    processor.writeString(ptr, len, jsonParams);
  };
  let result: { transaction: number[] } | null = null;
  let error: { error: string } | null = null;
  processor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(processor.readString(ptr, len));
  };
  processor.readErrorFromWasmMemory = (ptr, len) => {
    error = JSON.parse(processor.readString(ptr, len));
  };
  //@ts-ignore
  processor.tinywasi.instance.exports.make_transaction(jsonParams.length);
  if (!result) {
    throw error;
  }
  return result["signable_transaction"] as UnsignedTransaction;
}

export async function signTransaction(
  tx: UnsignedTransaction,
  sender_spend_key: string,
): Promise<SignedTransaction> {
  const wasmProcessor = await WasmProcessor.init(await getMoneroWasmBytes());
  wasmProcessor.writeToWasmMemory = (ptr, len) => {
    wasmProcessor.writeString(ptr, len, tx);
    wasmProcessor.writeToWasmMemory = (ptr, len) => {
      wasmProcessor.writeString(ptr, len, sender_spend_key);
    };
  };
  let result: { signed_transaction: string } | null = null;
  wasmProcessor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(wasmProcessor.readString(ptr, len));
  };
  //@ts-ignore
  wasmProcessor.tinywasi.instance.exports.sign_transaction(
    tx.length,
    sender_spend_key.length,
  );
  if (!result) {
    throw new Error("Failed to sign transaction");
  }
  return result["signed_transaction"];
}
export type ParsedAddress = {
  address: string;
  kind: "primary" | "subaddress" | "integrated" | "featured";
  network: "mainnet" | "stagenet" | "testnet";
  payment_id?: string; // u64
};
export type ParseAddressError = {
  error: string;
};
export async function parseAddress(
  address: string,
): Promise<ParsedAddress | ParseAddressError> {
  if (!address || !/^[\x20-\x7e]+$/.test(address)) return { error: "invalid address" };
  const wasmProcessor = await WasmProcessor.init(await getMoneroWasmBytes());
  wasmProcessor.writeToWasmMemory = (ptr, len) => {
    wasmProcessor.writeString(ptr, len, address);
  };
  let result: ParsedAddress | null = null;
  wasmProcessor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(wasmProcessor.readString(ptr, len));
  };
  let error: ParseAddressError | null = null;
  wasmProcessor.readErrorFromWasmMemory = (ptr, len) => {
    error = JSON.parse(wasmProcessor.readString(ptr, len));
  };
  //@ts-ignore
  wasmProcessor.tinywasi.instance.exports.parse_address(address.length);
  if (!result) {
    if (!error) {
      throw new Error("Failed to parse address");
    }
    return error;
  }
  return result;
}
