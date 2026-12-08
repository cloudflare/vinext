/**
 * XXH3-64 (seed 0, default secret), for the few places vinext must produce the
 * same hash Turbopack does. Turbopack hashes with `xxhash-rust`'s `Xxh3Default`
 * (turbopack/crates/turbo-tasks-hash/src/xxh3_hash64.rs); Node's `crypto` has
 * no xxh3, and this avoids a dependency for a hash of a few short strings.
 *
 * A straight port of the reference algorithm (xxhash.h, `XXH3_64bits`) on
 * BigInt. It is not fast, so don't use it on large or hot inputs.
 */

const MASK64 = (1n << 64n) - 1n;

const PRIME32_1 = 0x9e3779b1n;
const PRIME32_2 = 0x85ebca77n;
const PRIME32_3 = 0xc2b2ae3dn;
const PRIME64_1 = 0x9e3779b185ebca87n;
const PRIME64_2 = 0xc2b2ae3d27d4eb4fn;
const PRIME64_3 = 0x165667b19e3779f9n;
const PRIME64_4 = 0x85ebca77c2b2ae63n;
const PRIME64_5 = 0x27d4eb2f165667c5n;
const PRIME_MX1 = 0x165667919e3779f9n;
const PRIME_MX2 = 0x9fb21c651e98df25n;

// `XXH3_kSecret`, the 192-byte default secret.
const SECRET = hexBytes(
  "b8fe6c3923a44bbe7c01812cf721ad1cded46de9839097db7240a4a4b7b3671f" +
    "cb79e64eccc0e578825ad07dccff7221b8084674f743248ee03590e6813a264c" +
    "3c2852bb91c300cb88d0658b1b532ea371644897a20df94e3819ef46a9deacd8" +
    "a8fa763fe39c343ff9dcbbc7c70b4f1d8a51e04bcdb45931c89f7ec9d9787364" +
    "eac5ac8334d3ebc3c581a0fffa1363eb170ddd51b7f0da49d316552629d4689e" +
    "2b16be587d47a1fc8ff8b8d17ad031ce45cb3a8f95160428afd7fbcabb4b407e",
);
const SECRET_SIZE = SECRET.length;
const STRIPE_LEN = 64;
const MIDSIZE_MAX = 240;

function hexBytes(hex: string): Uint8Array {
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}

function read32(bytes: Uint8Array, offset: number): bigint {
  return BigInt(
    (bytes[offset] |
      (bytes[offset + 1] << 8) |
      (bytes[offset + 2] << 16) |
      (bytes[offset + 3] << 24)) >>>
      0,
  );
}

function read64(bytes: Uint8Array, offset: number): bigint {
  return read32(bytes, offset) | (read32(bytes, offset + 4) << 32n);
}

function mul64(a: bigint, b: bigint): bigint {
  return (a * b) & MASK64;
}

function mul128Fold64(a: bigint, b: bigint): bigint {
  const product = a * b;
  return (product & MASK64) ^ (product >> 64n);
}

function rotl64(value: bigint, bits: bigint): bigint {
  return ((value << bits) | (value >> (64n - bits))) & MASK64;
}

function swap64(value: bigint): bigint {
  let swapped = 0n;
  for (let i = 0n; i < 64n; i += 8n) swapped = (swapped << 8n) | ((value >> i) & 0xffn);
  return swapped;
}

function xxh64Avalanche(hash: bigint): bigint {
  hash ^= hash >> 33n;
  hash = mul64(hash, PRIME64_2);
  hash ^= hash >> 29n;
  hash = mul64(hash, PRIME64_3);
  return hash ^ (hash >> 32n);
}

function avalanche(hash: bigint): bigint {
  hash ^= hash >> 37n;
  hash = mul64(hash, PRIME_MX1);
  return hash ^ (hash >> 32n);
}

function rrmxmx(hash: bigint, length: number): bigint {
  hash ^= rotl64(hash, 49n) ^ rotl64(hash, 24n);
  hash = mul64(hash, PRIME_MX2);
  hash ^= (hash >> 35n) + BigInt(length);
  hash = mul64(hash, PRIME_MX2);
  return hash ^ (hash >> 28n);
}

function mix16B(input: Uint8Array, inputOffset: number, secretOffset: number): bigint {
  return mul128Fold64(
    read64(input, inputOffset) ^ read64(SECRET, secretOffset),
    read64(input, inputOffset + 8) ^ read64(SECRET, secretOffset + 8),
  );
}

function hash0To16(input: Uint8Array): bigint {
  const length = input.length;
  if (length > 8) {
    const bitflip1 = read64(SECRET, 24) ^ read64(SECRET, 32);
    const bitflip2 = read64(SECRET, 40) ^ read64(SECRET, 48);
    const low = read64(input, 0) ^ bitflip1;
    const high = read64(input, length - 8) ^ bitflip2;
    const acc = (BigInt(length) + swap64(low) + high + mul128Fold64(low, high)) & MASK64;
    return avalanche(acc);
  }
  if (length >= 4) {
    const input1 = read32(input, 0);
    const input2 = read32(input, length - 4);
    const bitflip = read64(SECRET, 8) ^ read64(SECRET, 16);
    return rrmxmx((input2 + (input1 << 32n)) ^ bitflip, length);
  }
  if (length > 0) {
    const combined =
      (BigInt(input[0]) << 16n) |
      (BigInt(input[length >> 1]) << 24n) |
      BigInt(input[length - 1]) |
      (BigInt(length) << 8n);
    const bitflip = read32(SECRET, 0) ^ read32(SECRET, 4);
    return xxh64Avalanche(combined ^ bitflip);
  }
  return xxh64Avalanche(read64(SECRET, 56) ^ read64(SECRET, 64));
}

function hash17To128(input: Uint8Array): bigint {
  const length = input.length;
  let acc = mul64(BigInt(length), PRIME64_1);
  if (length > 32) {
    if (length > 64) {
      if (length > 96) {
        acc += mix16B(input, 48, 96);
        acc += mix16B(input, length - 64, 112);
      }
      acc += mix16B(input, 32, 64);
      acc += mix16B(input, length - 48, 80);
    }
    acc += mix16B(input, 16, 32);
    acc += mix16B(input, length - 32, 48);
  }
  acc += mix16B(input, 0, 0);
  acc += mix16B(input, length - 16, 16);
  return avalanche(acc & MASK64);
}

function hash129To240(input: Uint8Array): bigint {
  const length = input.length;
  let acc = mul64(BigInt(length), PRIME64_1);
  const rounds = Math.floor(length / 16);
  for (let i = 0; i < 8; i++) acc += mix16B(input, 16 * i, 16 * i);
  acc = avalanche(acc & MASK64);
  // XXH3_MIDSIZE_STARTOFFSET = 3, XXH3_MIDSIZE_LASTOFFSET = 17.
  for (let i = 8; i < rounds; i++) acc += mix16B(input, 16 * i, 16 * (i - 8) + 3);
  acc += mix16B(input, length - 16, 136 - 17);
  return avalanche(acc & MASK64);
}

function accumulate512(
  acc: bigint[],
  input: Uint8Array,
  inputOffset: number,
  secretOffset: number,
) {
  for (let i = 0; i < 8; i++) {
    const dataValue = read64(input, inputOffset + 8 * i);
    const dataKey = dataValue ^ read64(SECRET, secretOffset + 8 * i);
    acc[i ^ 1] = (acc[i ^ 1] + dataValue) & MASK64;
    acc[i] = (acc[i] + (dataKey & 0xffffffffn) * (dataKey >> 32n)) & MASK64;
  }
}

function scramble(acc: bigint[], secretOffset: number) {
  for (let i = 0; i < 8; i++) {
    let value = acc[i];
    value ^= value >> 47n;
    value ^= read64(SECRET, secretOffset + 8 * i);
    acc[i] = mul64(value, PRIME32_1);
  }
}

function hashLong(input: Uint8Array): bigint {
  const length = input.length;
  const acc = [
    PRIME32_3,
    PRIME64_1,
    PRIME64_2,
    PRIME64_3,
    PRIME64_4,
    PRIME32_2,
    PRIME64_5,
    PRIME32_1,
  ];
  const stripesPerBlock = (SECRET_SIZE - STRIPE_LEN) / 8;
  const blockLength = STRIPE_LEN * stripesPerBlock;
  const blocks = Math.floor((length - 1) / blockLength);
  for (let block = 0; block < blocks; block++) {
    for (let stripe = 0; stripe < stripesPerBlock; stripe++) {
      accumulate512(acc, input, block * blockLength + stripe * STRIPE_LEN, stripe * 8);
    }
    scramble(acc, SECRET_SIZE - STRIPE_LEN);
  }
  const lastStripes = Math.floor((length - 1 - blockLength * blocks) / STRIPE_LEN);
  for (let stripe = 0; stripe < lastStripes; stripe++) {
    accumulate512(acc, input, blocks * blockLength + stripe * STRIPE_LEN, stripe * 8);
  }
  // XXH_SECRET_LASTACC_START = 7.
  accumulate512(acc, input, length - STRIPE_LEN, SECRET_SIZE - STRIPE_LEN - 7);

  // XXH_SECRET_MERGEACCS_START = 11.
  let result = mul64(BigInt(length), PRIME64_1);
  for (let i = 0; i < 4; i++) {
    result += mul128Fold64(
      acc[2 * i] ^ read64(SECRET, 11 + 16 * i),
      acc[2 * i + 1] ^ read64(SECRET, 11 + 16 * i + 8),
    );
  }
  return avalanche(result & MASK64);
}

/** XXH3-64 of `input` with seed 0 and the default secret. */
export function xxh3Hash64(input: Uint8Array): bigint {
  const length = input.length;
  if (length <= 16) return hash0To16(input);
  if (length <= 128) return hash17To128(input);
  if (length <= MIDSIZE_MAX) return hash129To240(input);
  return hashLong(input);
}

/**
 * Turbopack's `encode_hex(hash_xxh3_hash64(value))` for a string: its
 * `DeterministicHash` writes the UTF-8 length as a little-endian u64 before the
 * bytes (turbo-tasks-hash/src/deterministic_hash.rs), and `encode_hex` pads the
 * hash to 16 hex digits.
 */
export function turbopackStringHashHex(value: string): string {
  const bytes = new TextEncoder().encode(value);
  const input = new Uint8Array(8 + bytes.length);
  new DataView(input.buffer).setBigUint64(0, BigInt(bytes.length), true);
  input.set(bytes, 8);
  return xxh3Hash64(input).toString(16).padStart(16, "0");
}
