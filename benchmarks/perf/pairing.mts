export const DEFAULT_PAIRED_ROUNDS = 6;

/**
 * The order base and head run in for one paired round. Rounds alternate AB/BA,
 * and odd shards start head-first, so the order stays balanced when several
 * machines each run a few rounds of the same comparison.
 */
export function pairedRevisionOrder(round: number, shard = 0): Array<"base" | "head"> {
  return (round + shard) % 2 === 0 ? ["base", "head"] : ["head", "base"];
}
