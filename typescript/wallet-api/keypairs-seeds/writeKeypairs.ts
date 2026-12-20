// write testnet keys .env.local
// write stagenet keys .env
// write mainnet keys to stdout can > redirect to the place of your desires
// (but you really shouldnt, use a seedphrase instead)

import { atomicWrite } from "../io/atomicWrite";
import { makeSpendKey, makeSpendKeyFromSeed, makeViewKey } from "./keypairs";

export const stagenet_pk_path = ".env";
export const testnet_pk_path = ".env.local";
export const regtest_pk_path = ".env.local";

// writes "vkPRIMARY_KEY=<view_key> \n skPRIMARY_KEY=<spend_key>" to .env for stagenet
export async function writeStagenetSpendViewKeysToDotEnv(spend_key?: string) {
  spend_key = spend_key || (await makeSpendKey());
  let view_pair = await makeViewKey(spend_key);
  let primary_address = view_pair.stagenet_primary;
  await writeEnvLineToDotEnvRefresh(
    `vk${primary_address}`,
    view_pair.view_key,
    stagenet_pk_path,
  );
  await writeEnvLineToDotEnvRefresh(
    `sk${primary_address}`,
    spend_key,
    stagenet_pk_path,
  );

  return primary_address;
}
// writes "vkPRIMARY_KEY=<view_key> \n skPRIMARY_KEY=<spend_key>" to .env.local for regtest
export async function writeRegtestSpendViewKeysToDotEnvTestLocal(
  spend_key?: string,
) {
  spend_key = spend_key || (await makeSpendKey());
  let view_pair = await makeViewKey(spend_key);
  let primary_address = view_pair.mainnet_primary; // regtest uses mainet style addresses
  await writeEnvLineToDotEnvRefresh(
    `vk${primary_address}`,
    view_pair.view_key,
    regtest_pk_path,
  );
  await writeEnvLineToDotEnvRefresh(
    `sk${primary_address}`,
    spend_key,
    regtest_pk_path,
  );

  return primary_address;
}

// writes "vkPRIMARY_KEY=<view_key> \n skPRIMARY_KEY=<spend_key>" to .env.local for testnet
export async function writeTestnetSpendViewKeysToDotEnvLocal(
  spend_key?: string,
) {
  spend_key = spend_key || (await makeSpendKey());
  let view_pair = await makeViewKey(spend_key);
  let primary_address = view_pair.testnet_primary;
  await writeEnvLineToDotEnvRefresh(
    `vk${primary_address}`,
    view_pair.view_key,
    testnet_pk_path,
  );
  await writeEnvLineToDotEnvRefresh(
    `sk${primary_address}`,
    spend_key,
    testnet_pk_path,
  );

  return primary_address;
}

// writes "vkPRIMARY_KEY=<view_key> \n skPRIMARY_KEY=<spend_key>" to .env
// use seedphrase package to get wallet secret from seed + passphrase: getWalletSecret function
export async function writeWalletSecretsToDotEnv(wallet_secret: Uint8Array) {
  let spend_key = await makeSpendKeyFromSeed(wallet_secret.toHex());
  let view_pair = await makeViewKey(spend_key);
  let primary_address = view_pair.mainnet_primary;
  await writeEnvLineToDotEnvRefresh(`vk${primary_address}`, view_pair.view_key);
  await writeEnvLineToDotEnvRefresh(`sk${primary_address}`, spend_key);

  return primary_address;
}
export async function writeViewKeyToDotEnv(
  primary_address: string,
  view_key: string,
) {
  return await writeEnvLineToDotEnvRefresh(`vk${primary_address}`, view_key);
}
// this should be used in a web backend that does (non custodial) scanning
// to add new view / spend keys, received from the users without a restart.
export async function writeEnvLineToDotEnvRefresh(
  key: string,
  value: string,
  path: string = ".env",
) {
  await writeEnvLineToDotEnv(key, value, path);
  Bun.env[key.trim()] = value.trim();
}

export function parseEnvValue(raw: string): string {
  const v = raw.trim();
  if (v.length >= 2 && (v[0] === "'" || v[0] === '"' || v[0] === "`") && v.at(-1) === v[0]) {
    const inner = v.slice(1, -1).replaceAll("\\$", "$");
    return v[0] === '"' ? inner.replaceAll("\\r", "\r").replaceAll("\\n", "\n") : inner;
  }
  return v;
}

function formatEnvValue(value: string): string {
  const v = value.trim();
  const hasNewline = /[\r\n]/.test(v);
  let formatted: string;
  if (!hasNewline && !/[#$"'`]/.test(v)) {
    formatted = v;
  } else {
    const escaped = v.replaceAll("$", "\\$");
    if (escaped.endsWith("\\")) {
      throw new Error("env value cannot end with backslash when quoting is required");
    }
    if (!hasNewline && !v.includes("'")) {
      formatted = `'${escaped}'`;
    } else if (!hasNewline && !v.includes("`")) {
      formatted = `\`${escaped}\``;
    } else if (!v.includes('"') && !/\\[rn\r\n]/.test(v)) {
      formatted = `"${escaped.replaceAll("\r", "\\r").replaceAll("\n", "\\n")}"`;
    } else {
      throw new Error("env value cannot be safely represented in .env");
    }
  }
  if (parseEnvValue(formatted) !== v) {
    throw new Error("env value failed round-trip verification");
  }
  return formatted;
}

// assuming Bun.file + Bun.write are filled in or available natively,
// this is also used by io/indexedDB.ts
export async function writeEnvLineToDotEnv(
  key: string,
  value: string,
  path: string = ".env",
) {
  // this file should be treated as ephemeral
  // private spendkeys + viewkeys are deterministically derived from seedphrase and password
  // specific to indexedDB, browser extentension use case: Bun.env = .env contents
  //
  // we have to go through indexedDB just so the background worker has access to this.
  // (after waking up from an alarm or onmessage event)
  const trimmedKey = key.trim();
  if (!trimmedKey || /[\s=]/.test(trimmedKey)) {
    throw new Error("invalid env key");
  }
  const prefix = `${trimmedKey}=`;
  const entry = `${trimmedKey}=${formatEnvValue(value)}`;
  const file = Bun.file(path);
  const content = await file
    .text()
    .catch(() => {})
    .then((c) => c || "");
  const lines = content.split(/\r?\n/);

  const idx = lines.findIndex((line) => line.trimStart().startsWith(prefix));
  const updatedLines =
    idx === -1
      ? [...lines.filter((line) => line.length > 0), entry]
      : lines.with(idx, entry);

  await atomicWrite(path, updatedLines.join("\n"));
}

export const STAGENET_FRESH_WALLET_HEIGHT_DEFAULT = 2014841; // current height of stagenet dec 18 2025,
export const REGTEST_FRESH_WALLET_HEIGHT_DEFAULT = 1;
