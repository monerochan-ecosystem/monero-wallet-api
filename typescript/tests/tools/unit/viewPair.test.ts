import { expect, mock, spyOn, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { parseAddress, scanTransaction as scan, ViewPair } from "../../../dist/xmr3";
import { readEnvIndexedDB, readEnvIndexedDBLine } from "../../../wallet-api/io/indexedDB";
import { writeEnvLineToDotEnv, writeEnvLineToDotEnvRefresh } from "../../../wallet-api/keypairs-seeds/writeKeypairs";

const fixture = await Bun.file("tests/tools/unit/scan-fixture.json").json();

test("a signed transaction is scanned without opening a wallet", async () => {
  const result = await scan({ tx_as_hex: fixture.tx_as_hex, primary_address: fixture.primary_address, view_key: fixture.secret_view_key });
  expect(result.tx_hash).toBe(fixture.expected.tx_hash);
  expect(result.outputs.some((output) => output.amount === fixture.expected.amount && output.payment_id === fixture.expected.payment_id)).toBe(true);

  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  const payment_id = Number(fixture.expected.payment_id);
  const invoice_amount = BigInt(fixture.expected.amount);
  const payment = view.scanTransaction({ tx_as_hex: fixture.tx_as_hex, payment_id, invoice_amount });
  expect(payment).toEqual({
    ...result,
    payment_id,
    outputs: result.outputs.filter(output => output.payment_id === String(payment_id)),
    received_amount: invoice_amount,
    invoice_amount_matches: true,
  });
  expect(view.scanTransaction({ tx_as_hex: fixture.tx_as_hex, payment_id, invoice_amount: invoice_amount - 1n }))
    .toMatchObject({ received_amount: invoice_amount, invoice_amount_matches: false });
  expect(view.scanTransaction({ tx_as_hex: fixture.tx_as_hex, payment_id: payment_id + 1, invoice_amount }))
    .toMatchObject({ outputs: [], received_amount: 0n, invoice_amount_matches: false });
  expect(view.scanTransaction({ tx_as_hex: fixture.tx_as_hex, payment_id })).not.toHaveProperty("invoice_amount_matches");
  expect(view.scanTransaction({ tx_as_hex: fixture.tx_as_hex })).toEqual(result);
});

test("a mismatched view key does not scan a transaction", async () => {
  await expect(scan({ tx_as_hex: fixture.tx_as_hex, primary_address: fixture.primary_address, view_key: "01".repeat(32) })).rejects.toThrow();
});

test("one ViewPair scans again after a malformed transaction", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  const first = view.scanTransaction({ tx_as_hex: fixture.tx_as_hex });
  expect(() => view.scanTransaction({ tx_as_hex: "00" })).toThrow("invalid transaction");
  expect(view.scanTransaction({ tx_as_hex: fixture.tx_as_hex })).toEqual(first);
});

test("a hex string as long as the largest valid transaction reaches the parser", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  // 149,400 bytes is the largest valid transaction since hard fork v8.
  expect(() => view.scanTransaction({ tx_as_hex: "00".repeat(149_400) })).toThrow("invalid transaction:");
});

// fixture.coinbase was mined on regtest at height 1 to the fixture address. it unlocks at block 61.
test("a coinbase transaction throws because it is timelocked", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  expect(() => view.scanTransaction({ tx_as_hex: fixture.coinbase.tx_as_hex, payment_id: 1001 })).toThrow("timelocked transaction");
  await expect(scan({ tx_as_hex: fixture.coinbase.tx_as_hex, primary_address: fixture.primary_address, view_key: fixture.secret_view_key })).rejects.toThrow("timelocked transaction");
});

test("allow_timelock returns the outputs of a timelocked coinbase transaction", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  const result = view.scanTransaction({ tx_as_hex: fixture.coinbase.tx_as_hex, allow_timelock: true });
  expect(result.tx_hash).toBe(fixture.coinbase.expected.tx_hash);
  expect(result.unlock_time).toBe(fixture.coinbase.expected.unlock_time);
  expect(result.outputs).toEqual([expect.objectContaining({ amount: fixture.coinbase.expected.amount, subaddress_index: null })]);
  expect(await scan({ tx_as_hex: fixture.coinbase.tx_as_hex, primary_address: fixture.primary_address, view_key: fixture.secret_view_key, allow_timelock: true })).toEqual(result);
});

test("register accepts the primary address and the first subaddress of another account", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  const first = view.scanTransaction({ tx_as_hex: fixture.tx_as_hex });
  expect(() => view.registerScanSubaddresses([[0, 0], [1, 0]])).not.toThrow();
  expect(view.scanTransaction({ tx_as_hex: fixture.tx_as_hex })).toEqual(first);
});

for (const minor of [0.5, -1, NaN, 0x100000000]) {
  test(`makeSubaddress rejects ${minor} before calling WASM`, () => {
    const makeSubaddress = mock(() => {});
    const view = Object.assign(Object.create(ViewPair.prototype), {
      tinywasi: { instance: { exports: { make_subaddress: makeSubaddress } } },
    }) as ViewPair;
    expect(() => view.makeSubaddress(minor)).toThrow("subaddress indices must");
    expect(makeSubaddress).not.toHaveBeenCalled();
  });
}

test("direct WASM returns the primary address for [0, 0]", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  let output: string | undefined;
  let error: { error: string } | undefined;
  view.readFromWasmMemory = (ptr, len) => { output = view.readString(ptr, len); };
  view.readErrorFromWasmMemory = (ptr, len) => {
    error = JSON.parse(view.readString(ptr, len));
  };
  const makeSubaddress = view.tinywasi.instance!.exports.make_subaddress as CallableFunction;
  expect(() => makeSubaddress(0, 0)).not.toThrow();
  expect(output).toBe(fixture.primary_address);
  expect(error).toBeUndefined();
});

test("makeSubaddress returns the primary address for zero and a subaddress for other indices", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  expect(view.makeSubaddress(0)).toBe(fixture.primary_address);
  const subaddress = view.makeSubaddress(1);
  expect(subaddress).toHaveLength(95);
  expect(subaddress).not.toBe(fixture.primary_address);
  expect(view.makeSubaddress(0xffffffff)).toHaveLength(95);
});

test("zero returns the primary address when ViewPair was given an integrated address", async () => {
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  const integrated = view.makeIntegratedAddress(1001);
  expect(integrated).toHaveLength(106);
  const fromIntegrated = await ViewPair.create(integrated, fixture.secret_view_key);
  expect(fromIntegrated.makeSubaddress(0)).toBe(fixture.primary_address);
});

test("multi-byte UTF-8 inputs and mismatched WASM byte lengths fail cleanly", async () => {
  const multi = "€".repeat(40);
  expect(await parseAddress("")).toEqual({ error: "invalid address" });
  expect(await parseAddress("4" + "\x00".repeat(94))).toEqual({ error: "invalid address" });
  expect(await parseAddress(multi)).toEqual({ error: "invalid address" });
  expect(await parseAddress("äöü🔥".repeat(25))).toEqual({ error: "invalid address" });
  await expect(ViewPair.create(multi, "0".repeat(64))).rejects.toThrow(RangeError);
  const view = await ViewPair.create(fixture.primary_address, fixture.secret_view_key);
  expect(() => view.writeArray(0, 4, new Uint8Array(5))).toThrow(RangeError);
  view.writeToWasmMemory = (ptr, len) => view.writeArray(ptr, len, new Uint8Array([0xff, 0xfe]));
  expect(() => (view.tinywasi.instance.exports as any).parse_address(2)).toThrow();
});

test("dotenv writer matches exact keys and round-trips special characters in Bun and IndexedDB", async () => {
  const folder = "test-data/env-lines";
  await rm(folder, { recursive: true, force: true });
  await mkdir(folder, { recursive: true });
  const envPath = `${folder}/test.env`;
  const expected: Record<string, string> = {
    FOO: "3",
    FOOBAR: "2",
    PASSPHRASE: "alpha=beta=gamma==",
    LEADING: "=abc",
    HASH_DOLLAR: 'my#pass$word$$1=2"q',
    SINGLE_Q: "it's #1 $test",
    BOTH_Q: "it's \"both\" #1 $test",
    BS_DOLLAR: "a\\$b",
    SINGLE_Q_BS_N: "it's\\nsecret",
    BT_AND_SQ: "it's `code` #1 $x",
    NEWLINE: "line1\nline2",
    CR_LINE: "line1\rline2",
    EMPTY: "",
  };
  await writeEnvLineToDotEnv("FOO", "1", envPath);
  for (const [k, v] of Object.entries(expected)) await writeEnvLineToDotEnv(k, v, envPath);
  const beforeInvalid = await Bun.file(envPath).text();
  await expect(writeEnvLineToDotEnv("BAD_QUOTES", 'a"b`c\'d', envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("BAD_BS", "foo#bar\\", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("BAD_DQ_BS_N", "it's `code`\\n1", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("BAD_BS_NL", "a\\\nb", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("BAD_DQ_BS_R", "it's `code`\\r1", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("BAD_BS_CR", "a\\\rb", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("", "val", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("A=B", "val", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("A B", "val", envPath)).rejects.toThrow();
  await expect(writeEnvLineToDotEnv("A\nB", "val", envPath)).rejects.toThrow();
  Bun.env.KEEP_EXISTING = "safe";
  try {
    await expect(writeEnvLineToDotEnvRefresh("KEEP_EXISTING", 'a"b`c\'d', envPath)).rejects.toThrow();
    expect(Bun.env.KEEP_EXISTING).toBe("safe");
  } finally {
    delete Bun.env.KEEP_EXISTING;
  }
  const written = await Bun.file(envPath).text();
  expect(written).toBe(beforeInvalid);
  const keys = Object.keys(expected);
  const bunRes = Bun.spawnSync([
    process.execPath, `--env-file=${envPath}`, "-e",
    `console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(keys)}.map(k => [k, Bun.env[k]]))))`,
  ]);
  expect(bunRes.exitCode).toBe(0);
  expect(JSON.parse(bunRes.stdout.toString())).toEqual(expected);
  const fileSpy = spyOn(Bun, "file").mockImplementation((path: any) => {
    if (String(path) === ".env") return { text: async () => `# comment=ignored\n${written}` } as any;
    throw new Error(`unexpected Bun.file path: ${path}`);
  });
  try {
    expect(await readEnvIndexedDB()).toEqual(expected);
    for (const [k, v] of Object.entries(expected)) expect(await readEnvIndexedDBLine(k)).toBe(v);
    expect(await readEnvIndexedDBLine("MISSING_KEY")).toBe("");
  } finally { fileSpy.mockRestore(); }
});
