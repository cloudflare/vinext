// Babel's own root config lookup finds this beside the .babelrc that Next's
// loader picks. Top-level await keeps it from loading synchronously.
await Promise.resolve();

export default { plugins: [] };
