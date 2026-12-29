// `overlap-lib/sub` is aliased to `false` in next.config.mjs, which Turbopack
// matches exactly, ahead of the `overlap-lib` string alias, which doesn't match
// `overlap-lib/sub`. So this module never loads.
export const subValue = "from-overlap-sub";
