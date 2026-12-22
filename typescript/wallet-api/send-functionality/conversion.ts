export function truncateDecimalString(str: string, decimals = 3): string {
  if (!str.includes(".")) return str;

  const [integer, fraction = ""] = str.split(".");
  const truncatedFraction = fraction.slice(0, decimals);
  return truncatedFraction ? `${integer}.${truncatedFraction}` : integer!;
}

export function restoreCacheAmounts(value: unknown): void {
  if (value === null || typeof value !== "object") return;
  const object = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(object)) {
    // application metadata keeps its json values, including fields called amount.
    if (key === "metadata") continue;
    if (
      key === "amount" || key === "pending_amount" || key === "total_amount" ||
      key === "total_pending_amount" || key === "primary_address_received_amount" ||
      key === "primary_address_pending_amount"
    ) object[key] = BigInt(entry as string | number | boolean);
    else restoreCacheAmounts(entry);
  }
}

export function convertBigIntAmount(amount: bigint): string {
  if (amount < 0) amount *= -1n;
  let display_amount = "";
  // to go from atomic units to display amount,
  // we move from the end to the beginning and insert a dot 12 digits in
  // https://www.getmonero.org/resources/moneropedia/atomic-units.html
  let afterDot = amount.toString().padStart(12, "0").slice(-12);
  let beforeDot = amount.toString().padStart(12, "0").slice(0, -12);
  if (!beforeDot || beforeDot.startsWith("0")) beforeDot = "0";
  display_amount = beforeDot + ".";
  display_amount += afterDot;
  // remove trailing zeros
  while (display_amount[display_amount.length - 1] === "0") {
    display_amount = display_amount.slice(0, -1);
  }
  const last_char = display_amount.at(-1);
  if (last_char === ".") display_amount = display_amount.slice(0, -1);
  // trailing . or , should be removed
  return display_amount;
}
function parseDecimalXmrToAtomic(amount_double: string): bigint {
  // accept both dot and comma
  const normalized = amount_double.replaceAll(",", ".");
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(normalized)) {
    throw new Error(`invalid amount: ${amount_double}`);
  }
  const [beforeDot = "", afterDot = ""] = normalized.split(".");
  return BigInt(beforeDot || "0") * 1000000000000n + BigInt(afterDot.padEnd(12, "0").slice(0, 12));
}

export function convertAmountBigInt(amount_double: string): bigint {
  try {
    return parseDecimalXmrToAtomic(amount_double);
  } catch {
    // in case the input is not a valid number,
    // the amount stays zero. Keeps the UI easy for copy and paste
    return 0n;
  }
}

export function convertAmountBigIntThrows(amount_double: string): bigint {
  return parseDecimalXmrToAtomic(amount_double);
}
