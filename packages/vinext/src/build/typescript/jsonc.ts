/**
 * A small JSON-with-comments reader and editor for `tsconfig.json`.
 *
 * `next build` rewrites the user's tsconfig with `comment-json`
 * (packages/next/src/lib/typescript/writeConfigurationDefaults.ts), which
 * keeps the user's comments. vinext does not ship that package, so it parses
 * the file into a tree with source offsets and applies the changes as text
 * edits: comments, formatting and untouched values stay as the user wrote
 * them.
 */

export type JsoncValue =
  | null
  | boolean
  | number
  | string
  | JsoncValue[]
  | { [key: string]: JsoncValue };

type JsoncNode =
  | { kind: "object"; start: number; end: number; properties: JsoncProperty[] }
  | { kind: "array"; start: number; end: number; elements: JsoncNode[] }
  | { kind: "value"; start: number; end: number; value: null | boolean | number | string };

type JsoncProperty = { key: string; keyStart: number; value: JsoncNode };

type TextEdit = { start: number; end: number; text: string };

class JsoncParser {
  private pos = 0;

  constructor(private readonly text: string) {}

  parseDocument(): JsoncNode {
    const node = this.parseValue();
    this.skipTrivia();
    if (this.pos < this.text.length)
      this.fail("Unexpected content after the end of the JSON value");
    return node;
  }

  private fail(message: string): never {
    let line = 1;
    let column = 1;
    for (let i = 0; i < this.pos && i < this.text.length; i++) {
      if (this.text[i] === "\n") {
        line++;
        column = 1;
      } else {
        column++;
      }
    }
    const error = new SyntaxError(`${message} (${line}:${column})`);
    throw error;
  }

  private skipTrivia(): void {
    const text = this.text;
    while (this.pos < text.length) {
      const char = text[this.pos];
      if (char === " " || char === "\t" || char === "\n" || char === "\r" || char === "﻿") {
        this.pos++;
      } else if (char === "/" && text[this.pos + 1] === "/") {
        const newline = text.indexOf("\n", this.pos);
        this.pos = newline === -1 ? text.length : newline + 1;
      } else if (char === "/" && text[this.pos + 1] === "*") {
        const close = text.indexOf("*/", this.pos + 2);
        if (close === -1) this.fail("Unterminated comment");
        this.pos = close + 2;
      } else {
        return;
      }
    }
  }

  private parseValue(): JsoncNode {
    this.skipTrivia();
    const char = this.text[this.pos];
    if (char === "{") return this.parseObject();
    if (char === "[") return this.parseArray();
    if (char === '"') {
      const start = this.pos;
      const value = this.parseString();
      return { kind: "value", start, end: this.pos, value };
    }
    const start = this.pos;
    const match = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(
      this.text.slice(this.pos, this.pos + 64),
    );
    if (!match) this.fail("Unexpected token");
    this.pos += match[0].length;
    const raw = match[0];
    const value =
      raw === "true" ? true : raw === "false" ? false : raw === "null" ? null : Number(raw);
    return { kind: "value", start, end: this.pos, value };
  }

  private parseString(): string {
    const start = this.pos;
    this.pos++;
    while (this.pos < this.text.length) {
      const char = this.text[this.pos];
      if (char === "\\") {
        this.pos += 2;
      } else if (char === '"') {
        this.pos++;
        return JSON.parse(this.text.slice(start, this.pos)) as string;
      } else if (char === "\n") {
        break;
      } else {
        this.pos++;
      }
    }
    this.pos = start;
    this.fail("Unterminated string");
  }

  private parseObject(): JsoncNode {
    const start = this.pos;
    this.pos++;
    const properties: JsoncProperty[] = [];
    for (;;) {
      this.skipTrivia();
      if (this.text[this.pos] === "}") break;
      if (this.text[this.pos] !== '"') this.fail("Expected a property name");
      const keyStart = this.pos;
      const key = this.parseString();
      this.skipTrivia();
      if (this.text[this.pos] !== ":") this.fail("Expected ':'");
      this.pos++;
      properties.push({ key, keyStart, value: this.parseValue() });
      this.skipTrivia();
      if (this.text[this.pos] === ",") {
        this.pos++;
        continue;
      }
      if (this.text[this.pos] !== "}") this.fail("Expected ',' or '}'");
    }
    this.pos++;
    return { kind: "object", start, end: this.pos, properties };
  }

  private parseArray(): JsoncNode {
    const start = this.pos;
    this.pos++;
    const elements: JsoncNode[] = [];
    for (;;) {
      this.skipTrivia();
      if (this.text[this.pos] === "]") break;
      elements.push(this.parseValue());
      this.skipTrivia();
      if (this.text[this.pos] === ",") {
        this.pos++;
        continue;
      }
      if (this.text[this.pos] !== "]") this.fail("Expected ',' or ']'");
    }
    this.pos++;
    return { kind: "array", start, end: this.pos, elements };
  }
}

function toValue(node: JsoncNode): JsoncValue {
  if (node.kind === "value") return node.value;
  if (node.kind === "array") return node.elements.map(toValue);
  const result: { [key: string]: JsoncValue } = {};
  // Like JSON.parse, a repeated key keeps its last value.
  for (const property of node.properties) result[property.key] = toValue(property.value);
  return result;
}

/** Parse a JSONC document (comments and trailing commas allowed). Throws a SyntaxError. */
export function parseJsonc(text: string): JsoncValue {
  return toValue(new JsoncParser(text).parseDocument());
}

function isPlainObject(value: unknown): value is { [key: string]: JsoncValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function lineIndentAt(text: string, offset: number): string {
  const lineStart = text.lastIndexOf("\n", offset - 1) + 1;
  return /^[ \t]*/.exec(text.slice(lineStart))![0];
}

function detectIndentUnit(text: string): string {
  const match = /\n([ \t]+)\S/.exec(text);
  return match ? match[1] : "  ";
}

/**
 * Rewrite `text` so the document holds `next`, which must be the parsed
 * document with values added or changed (never removed). Each change touches
 * only its own value: an added property goes after the object's last one, an
 * array that grew by appended items keeps its existing items, and any other
 * changed value is replaced.
 */
export function updateJsonc(text: string, next: JsoncValue): string {
  const root = new JsoncParser(text).parseDocument();
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const indentUnit = detectIndentUnit(text);
  const edits: TextEdit[] = [];

  const serialize = (value: JsoncValue, indent: string) =>
    JSON.stringify(value, null, indentUnit)
      .split("\n")
      .join(newline + indent);

  const visit = (node: JsoncNode, value: JsoncValue): void => {
    if (JSON.stringify(toValue(node)) === JSON.stringify(value)) return;

    if (node.kind === "object" && isPlainObject(value)) {
      const existing = new Map(node.properties.map((property) => [property.key, property]));
      const added: string[] = [];
      for (const [key, childValue] of Object.entries(value)) {
        const property = existing.get(key);
        if (property) visit(property.value, childValue);
        else added.push(key);
      }
      if (added.length === 0) return;
      const last = node.properties.at(-1);
      if (last) {
        const indent = lineIndentAt(text, last.keyStart);
        edits.push({
          start: last.value.end,
          end: last.value.end,
          text: added
            .map(
              (key) =>
                `,${newline}${indent}${JSON.stringify(key)}: ${serialize(value[key], indent)}`,
            )
            .join(""),
        });
      } else {
        const outer = lineIndentAt(text, node.start);
        const indent = outer + indentUnit;
        edits.push({
          start: node.start + 1,
          end: node.end - 1,
          text:
            added
              .map(
                (key) =>
                  `${newline}${indent}${JSON.stringify(key)}: ${serialize(value[key], indent)}`,
              )
              .join(",") +
            newline +
            outer,
        });
      }
      return;
    }

    if (node.kind === "array" && Array.isArray(value) && node.elements.length > 0) {
      const current = node.elements.map((element) => JSON.stringify(toValue(element)));
      const isAppend =
        value.length > current.length &&
        current.every((element, index) => element === JSON.stringify(value[index]));
      if (isAppend) {
        const last = node.elements.at(-1)!;
        const multiline = text.slice(node.start, node.elements[0].start).includes("\n");
        const indent = lineIndentAt(text, last.start);
        edits.push({
          start: last.end,
          end: last.end,
          text: value
            .slice(current.length)
            .map((item) =>
              multiline
                ? `,${newline}${indent}${serialize(item, indent)}`
                : `, ${serialize(item, indent)}`,
            )
            .join(""),
        });
        return;
      }
    }

    edits.push({
      start: node.start,
      end: node.end,
      text: serialize(value, lineIndentAt(text, node.start)),
    });
  };

  visit(root, next);

  let result = text;
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    result = result.slice(0, edit.start) + edit.text + result.slice(edit.end);
  }
  return result;
}
