/**
 * Shared number formatting for user-facing Telegram text.
 *
 * The same counters appear in the pinned panel, the reply keyboard and the
 * `/status` message, so all three must format them identically.
 */

/** Compact token count for tight places (e.g. 157234 -> "157K", 1500000 -> "1.5M"). */
export function formatTokenCount(count: number): string {
  if (count >= 1000000) {
    return `${(count / 1000000).toFixed(1)}M`;
  }

  if (count >= 1000) {
    return `${Math.round(count / 1000)}K`;
  }

  return count.toString();
}

/** Exact token count with digit grouping (e.g. 157234 -> "157,234"). */
export function formatTokenTotal(count: number): string {
  return Math.round(count).toLocaleString("en-US");
}

/**
 * Cost in USD, with enough decimals to keep small amounts readable
 * (e.g. 0.0000004 -> "$0.0000004", 0.0433 -> "$0.0433", 2 -> "$2").
 */
export function formatCost(cost: number): string {
  if (cost <= 0) {
    return "$0.00";
  }

  const decimals = cost >= 1 ? 2 : cost >= 0.01 ? 3 : cost >= 0.001 ? 4 : 5;
  const normalized = cost.toFixed(decimals).replace(/(\.\d*?[1-9])0+$/u, "$1");

  return `$${normalized.replace(/\.0+$/u, "")}`;
}
