/**
 * "So when we first decided to create a mnemonic system the spec we
 * came up with was: take the seed from the mnemonic, hash it for the
 * spend key, hash it twice for the view key. Somewhere during the
 * simplewallet implementation we forgot about that, and just used the
 * mnemonic seed as the spendkey directly.
 *
 * This proved to be a blessing in disguise, though, as we'd not realised
 * that people might want to retrieve their seed. Using our original
 * design this wouldn't have been possible, as we didn't store the seed
 * in the wallet file.
 *
 * Much later on when we were creating MyMonero (a different group of
 * developers, I'm the only common link between the two) we decided that
 * a 13 word seed would be much easier for people to remember, but
 * because we wanted it to match simplewallet's implementation we made
 * sure that we followed the spec... as it was originally... before we
 * duffed the implementation."
 */
// Source: https://old.reddit.com/r/Monero/comments/3s80l2/why_mymonero_key_derivation_is_different_than_for/cwv5lzs/

// rpc create new wallet command handling code calls generate() method on wallet2 object instance
// 3653:       wal->generate(wallet_file, req.password, dummy_key, false, false);
//https://github.com/monero-project/monero/blob/48ad374b0d6d6e045128729534dc2508e6999afe/src/wallet/wallet_rpc_server.cpp#L3653

// wallet2.cpp generate method definition last few lines, notice it returns retval which is the result of m_account.generate():
/**
 *  crypto::secret_key retval = m_account.generate(recovery_param, recover, two_random);

  [ ... ommitted irrelevant wallet key file saving lines... ]
  return retval;
}
 */
// https://github.com/monero-project/monero/blob/48ad374b0d6d6e045128729534dc2508e6999afe/src/wallet/wallet2.cpp#L5683

// the account.generate() method is defined in account.cpp.
// Relevant lines show it calls the crypto.cpp generate_keys() method twice.
// 1. the first call uses a random number generator to make the spend private key
//    (and calls sc_reduce32 on it to make sure it is a valid ed25519 scalar)
// 2. then it hashes that spend private key with keccak to make the view private key
// 3. then it calls generate_keys() again on this hashed value to make the view private key
//   (to make sure via sc_reduce32 that the view private key is a valid ed25519 scalar)
//
// another side effect of this generate_keys function is that it creates the respective public keys from the private keys
/**
 *   crypto::secret_key first = generate_keys(m_keys.m_account_address.m_spend_public_key, m_keys.m_spend_secret_key, recovery_key, recover);

    // rng for generating second set of keys is hash of first rng.  means only one set of electrum-style words needed for recovery
    crypto::secret_key second;
    keccak((uint8_t *)&m_keys.m_spend_secret_key, sizeof(crypto::secret_key), (uint8_t *)&second, sizeof(crypto::secret_key));

    generate_keys(m_keys.m_account_address.m_view_public_key, m_keys.m_view_secret_key, second, two_random ? false : true);
    [ ... ommitted irrelevant timestamp lines... ]
     return first; [... returns first which is the spend private key ... ]
 */
// https://github.com/monero-project/monero/blob/48ad374b0d6d6e045128729534dc2508e6999afe/src/cryptonote_basic/account.cpp#L166-L195

// generate_keys() method definition shows it calls sc_reduce32 on the input key material to make sure it is a valid ed25519 scalar
// https://github.com/monero-project/monero/blob/master/src/crypto/crypto.cpp#L153

// side note: simplewallet cpp codepath is similar to the walletrpc server codepath shown above
// cryptonote_basic/account.cpp  generate() method returns first (also known as the spend private key) which becomes recovery_val:
// 4832 recovery_val = m_wallet->generate(m_wallet_file, std::move(rc.second).password(), recovery_key, recover, two_random, create_address_file);
// https://github.com/monero-project/monero/blob/48ad374b0d6d6e045128729534dc2508e6999afe/src/simplewallet/simplewallet.cpp#L4832

// simple wallet turns spend private key (recovery_val) into mnemonic words with this call:
// 4849   crypto::ElectrumWords::bytes_to_words(recovery_val, electrum_words, mnemonic_language);
// https://github.com/monero-project/monero/blob/48ad374b0d6d6e045128729534dc2508e6999afe/src/simplewallet/simplewallet.cpp#L4849

import { ed25519 } from "@noble/curves/ed25519.js";
import { bytesToHex, concatBytes, equalBytes, hexToBytes, numberToBytesBE } from "@noble/curves/utils.js";
import { sha512 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { getMoneroWasmBytes } from "../wasm-processing/wasmLoader";
import { WasmProcessor } from "../wasm-processing/wasmProcessor";
export type SpendKey = string;
const base58Alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

// spend public key bytes of a mainnet, testnet or stagenet primary address.
// monero base58 turns each 11 chars into 8 bytes. the last 7 chars are 5 bytes.
function spendPublicKey(primary_address: string) {
  if (typeof primary_address !== "string" || primary_address.length !== 95) throw new Error("invalid primary address");
  const bytes = new Uint8Array(69);
  for (let block = 0; block < 9; block++) {
    let value = 0n;
    for (const character of primary_address.slice(block * 11, block * 11 + 11)) {
      const digit = base58Alphabet.indexOf(character);
      if (digit < 0) throw new Error("invalid primary address");
      value = value * 58n + BigInt(digit);
    }
    // numberToBytesBE throws when the block value does not fit.
    bytes.set(numberToBytesBE(value, block < 8 ? 8 : 5), block * 8);
  }
  if (![18, 53, 24].includes(bytes[0]) || !equalBytes(keccak_256(bytes.subarray(0, 65)).subarray(0, 4), bytes.subarray(65)))
    throw new Error("invalid primary address");
  return bytes.subarray(1, 33);
}

export async function signMessage({ primary_address, spend_key, message }: { primary_address: string; spend_key: SpendKey; message: string }): Promise<string> {
  if (typeof message !== "string") throw new TypeError("message must be a string");
  const { BASE, Fn } = ed25519.Point;
  const secret = hexToBytes(spend_key);
  const scalar = Fn.fromBytes(secret);
  // multiply throws for 0 and for scalars >= l.
  const publicKey = BASE.multiply(scalar).toBytes();
  if (!equalBytes(publicKey, spendPublicKey(primary_address))) throw new Error("spend key does not match primary address");
  // noble's sign only takes a seed, but a monero spend key is already the scalar, so these are the rfc 8032 sign steps.
  // the tag keeps the nonce apart from standard ed25519 over the same key bytes. a shared nonce would leak the spend key.
  const bytes = new TextEncoder().encode(message);
  const prefix = sha512(concatBytes(new TextEncoder().encode("monero-wallet-api/signMessage/nonce/v1"), secret));
  const r = Fn.create(bytesToBigInt(sha512(concatBytes(prefix, bytes))));
  const R = BASE.multiply(r).toBytes();
  const k = Fn.create(bytesToBigInt(sha512(concatBytes(R, publicKey, bytes))));
  return bytesToHex(concatBytes(R, Fn.toBytes(Fn.add(r, Fn.mul(k, scalar)))));
}

export async function verifyMessage({ primary_address, message, signature }: { primary_address: string; message: string; signature: string }): Promise<boolean> {
  try {
    return typeof message === "string" && ed25519.verify(hexToBytes(signature), new TextEncoder().encode(message), spendPublicKey(primary_address), { zip215: false });
  } catch { return false; }
}

export type Keypair = {
  spend_key: SpendKey;
  view_key: ViewPairJson;
};
/**
 *  use this function to generate a keypair for testing
 * @returns spendkey and viewkey (contains primary address, for mainnet, testnet,stagenet)
 */
export async function makeTestKeyPair(): Promise<Keypair> {
  const spend_key = await makeSpendKey();
  const view_key = await makeViewKey(spend_key);
  return { spend_key, view_key };
}
/**
 *  use this function to generate a spend key for testing
 *  use the spend key to generate a view key with the makeViewKey function
 * @returns SpendKey
 */
export async function makeSpendKey(): Promise<SpendKey> {
  const wasmProcessor = await WasmProcessor.init(await getMoneroWasmBytes());

  let result: SpendKey | undefined = undefined;
  wasmProcessor.readFromWasmMemory = (ptr, len) => {
    result = String(wasmProcessor.readString(ptr, len));
  };
  //@ts-ignore
  wasmProcessor.tinywasi.instance.exports.make_spendkey();
  if (!result) {
    throw new Error("Failed to make spend key");
  }
  return result as SpendKey;
}
export async function makeSpendKeyFromSeed(
  wallet_secret: string,
): Promise<SpendKey> {
  if (wallet_secret.length !== 128) {
    throw new Error(
      `Invalid wallet secret length: ${wallet_secret.length}.
       Expected 128 hex characters (64 bytes).`,
    );
  }
  const wasmProcessor = await WasmProcessor.init(await getMoneroWasmBytes());
  wasmProcessor.writeToWasmMemory = (ptr, len) => {
    wasmProcessor.writeString(ptr, len, wallet_secret);
  };
  let result: SpendKey | undefined = undefined;
  wasmProcessor.readFromWasmMemory = (ptr, len) => {
    result = String(wasmProcessor.readString(ptr, len));
  };
  //@ts-ignore
  wasmProcessor.tinywasi.instance.exports.make_spendkey_from_seed(
    wallet_secret.length,
  );
  if (!result) {
    throw new Error("Failed to obtain spend_key from seed.");
  }
  return result as SpendKey;
}

export type ViewPairJson = {
  view_key: string;
  mainnet_primary: string;
  stagenet_primary: string;
  testnet_primary: string;
};
/**
 * spend private key is hashed with keccak to make the view private key
 * this is according to the convention in the monero code base,
 * read the comment at the top of the file for more details & link to source
 * @param spend_private_key the spendkey the viewkey will be derived from
 * @returns the viewkey that was derive from the spendkey
 */
export async function makeViewKey(
  spend_private_key: string,
): Promise<ViewPairJson> {
  if (spend_private_key.length !== 64) {
    throw new Error(
      `Invalid spendkey length: ${spend_private_key.length}.
       Expected 64 hex characters (32 bytes).`,
    );
  }
  const wasmProcessor = await WasmProcessor.init(await getMoneroWasmBytes());
  wasmProcessor.writeToWasmMemory = (ptr, len) => {
    wasmProcessor.writeString(ptr, len, spend_private_key);
  };
  let result: ViewPairJson | undefined = undefined;
  wasmProcessor.readFromWasmMemory = (ptr, len) => {
    result = JSON.parse(wasmProcessor.readString(ptr, len));
  };
  //@ts-ignore
  wasmProcessor.tinywasi.instance.exports.make_viewkey(
    spend_private_key.length,
  );
  if (!result) {
    throw new Error("Failed to obtain view key from spend key.");
  }
  return result as ViewPairJson;
}
/**
 * entropy is hashed with keccak to make the view private key
 * this is according to the convention in the monero code base,
 * read the comment at the top of the file for more details & link to source
 * @param entropy the spendkey the viewkey will be derived from
 * @returns the viewkey that was derived from entropy as hex
 */
export async function vk_from_entropy(entropy: Uint8Array): Promise<string> {
  if (entropy.length !== 32) {
    throw new Error(
      `Invalid entropy length: ${entropy.length}.
       Expected 32 bytes array.`,
    );
  }
  const wasmProcessor = await WasmProcessor.init(await getMoneroWasmBytes());
  wasmProcessor.writeToWasmMemory = (ptr, len) => {
    wasmProcessor.writeArray(ptr, len, entropy);
  };
  let result: String | undefined = undefined;
  wasmProcessor.readFromWasmMemory = (ptr, len) => {
    result = wasmProcessor.readString(ptr, len);
  };
  //@ts-ignore
  wasmProcessor.tinywasi.instance.exports.vk_from_entropy(entropy.length);
  if (!result) {
    throw new Error("Failed to obtain view key from entropy.");
  }
  return result as string;
}
/**
 *
 * unlike crypto-ops.c sc_reduce32, this is not unrolled
 * we run this once at wallet creation, no timing side channel expected,
 * goal is to be as clear as possible.
 *
 * crypto-ops.c source: https://github.com/monero-project/monero/blob/master/src/crypto/crypto-ops.c#L2432-L2544
 * @param input - random 32 bytes used as seed, private key
 * @returns - reduced 32 bytes that are a valid ed25519 scalar
 */
function sc_reduce32(input: Uint8Array): Uint8Array {
  if (input.length !== 32) throw new Error("Input must be 32 bytes");
  const x = bytesToBigInt(input);
  const l = 2n ** 252n + 27742317777372353535851937790883648493n;
  const reduced = x % l;
  return bigIntToBytes(reduced);
}
// l source: https://datatracker.ietf.org/doc/html/rfc8032#section-5.1

/**
 * This function turns a list of bytes into one big number.
 * It uses a loop to add up each byte after moving it to the right spot.
 * Each byte is like a digit in a number where positions grow by 256 each time.
 * Shifting left by 8 bits per position multiplies by 256 to place it correctly.
 * This builds the full number step by step without mistakes.
 */
function bytesToBigInt(bytes: Uint8Array): bigint {
  return bytes.reduce(
    (acc, byte, i) => acc + (BigInt(byte) << BigInt(i * 8)),
    0n,
  );
}
/**
 * The function starts with 0 as the total.
 * It takes the first byte and adds it as is.
 * For the next byte, it moves it left by 8 bits before adding.
 * This move makes room for the previous byte below it.
 * Each further byte shifts more to stack on top.
 */

// Other direction:

/**
 * This function breaks a big number into a list of small bytes.
 * It creates a list of fixed size and fills each spot with one byte from the number.
 * Shifting right brings the right part down to grab it.
 * Masking keeps only that one byte and ignores the rest.
 * It does this for each position to get the full list.
 */
function bigIntToBytes(value: bigint, length: number = 32): Uint8Array {
  return Uint8Array.from({ length }, (_, i) =>
    Number((value >> BigInt(i * 8)) & 0xffn),
  );
}
/**
 * The function makes an empty list of the given length.
 * For the first spot, it takes the lowest byte.
 * It shifts the number right by 0 bits at start.
 * Masking with 255 grabs just 8 bits.
 * For the next spot, it shifts right by 8 bits first.
 */
function testBigIntUint8Conversion(
  originalBigInt: bigint,
  length: number = 32,
): boolean {
  const bytes = bigIntToBytes(originalBigInt, length);
  const reconstructedBigInt = bytesToBigInt(bytes);
  console.log("Original BigInt:", originalBigInt);
  console.log("Bytes:", bytes);
  console.log("Reconstructed BigInt:", reconstructedBigInt);
  return originalBigInt === reconstructedBigInt;
}

// usage
// const testValue = 123456789012345678901234567890n; // A BigInt fitting < 32 bytes
// console.log("Test result:", testBigIntUint8Conversion(testValue)); // Should log true

function testScReduce32(): boolean {
  const secret_key = new Uint8Array(32);
  crypto.getRandomValues(secret_key);
  const reduced = sc_reduce32(secret_key);
  const reducedBigInt = bytesToBigInt(reduced);
  const l = 2n ** 252n + 27742317777372353535851937790883648493n;
  const isValid =
    reducedBigInt >= 0n && reducedBigInt < l && reduced.length === 32;
  console.log("Random input:", secret_key);
  console.log("Reduced output:", reduced);
  console.log("Reduced as BigInt:", reducedBigInt);
  console.log("Is valid Ed25519 scalar:", isValid);

  // non random example (do not use not cryptographically secure values in production. use crypto.getRandomValues for real keys)
  const deadbeef = new Uint8Array(32).fill(0xde);
  const reducedDeadbeef = sc_reduce32(deadbeef);
  const reducedDeadbeefBigInt = bytesToBigInt(reducedDeadbeef);
  const isValidDeadbeef =
    reducedDeadbeefBigInt >= 0n &&
    reducedDeadbeefBigInt < l &&
    reducedDeadbeef.length === 32;
  console.log("Deadbeef input:", deadbeef);
  console.log("Reduced deadbeef output:", reducedDeadbeef);
  console.log("Reduced deadbeef as BigInt:", reducedDeadbeefBigInt);
  console.log("Is valid Ed25519 scalar (deadbeef):", isValidDeadbeef);

  return isValid && isValidDeadbeef;
}

// usage
// console.log("Test result:", testScReduce32()); // Should log true
