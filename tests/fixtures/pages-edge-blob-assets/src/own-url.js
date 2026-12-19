// A module with a `URL` binding of its own: `new URL(..., import.meta.url)`
// here calls that class, not the global constructor, and is left as written.
class URL {
  constructor(...args) {
    this.args = args;
  }
}

export const ownUrlArgumentCount = new URL("./text-file.txt", import.meta.url).args.length;
