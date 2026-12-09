/**
 * Matches the `module.rules` a next.config `webpack()` callback adds, like
 * webpack 5's RuleSet (lib/rules/RuleSetCompiler.js and
 * lib/NormalModuleFactory.js), and returns the loader chain they give a module.
 * vinext runs that chain with the same loader runner as `turbopack.rules`.
 */
import type { WebpackLoaderItem } from "./webpack-loader-runner.js";
import { isUnknownRecord as isRecord } from "../utils/record.js";

/** The module a rule set is matched against. */
export type WebpackRuleInput = {
  /** Absolute path of the module, without its query. */
  resourcePath: string;
  /** The request's query with its `?`, or "". */
  resourceQuery: string;
  /**
   * Paths of the modules that import it. A Vite module is shared by all its
   * importers, so an `issuer` condition holds when any importer matches.
   * Empty when unknown, which only `not` issuer conditions match.
   */
  issuers: readonly string[];
};

export type WebpackRuleMatch = {
  /** The loaders in webpack's order: post, normal, then pre (run right to left). */
  items: WebpackLoaderItem[];
  /** Whether a matched rule has a `resourceQuery` condition. */
  matchedResourceQuery: boolean;
};

// Rule keys vinext can match. A rule with any other condition key
// (`mimetype`, `descriptionData`, `dependency`, `issuerLayer`, `scheme`,
// `compiler`, …) never matches: those describe webpack internals vinext has
// no equivalent for, and skipping the rule leaves the module to Vite.
const SUPPORTED_RULE_KEYS = new Set([
  "test",
  "include",
  "exclude",
  "resource",
  "realResource",
  "resourceQuery",
  "issuer",
  "loader",
  "options",
  "use",
  "enforce",
  "rules",
  "oneOf",
  "type",
  "sideEffects",
  "parser",
  "generator",
  "resolve",
  "layer",
]);

/**
 * Loaders vinext replaces with its own handling, so they are dropped from a
 * chain: Next's babel/SWC loaders (Vite compiles scripts), the MDX loaders
 * (vinext's MDX plugin), next-intl's catalog loader and the value-injection
 * loader (both have their own plugins).
 */
export function isFrameworkWebpackLoader(loader: string): boolean {
  return (
    loader.includes("next-babel-loader") ||
    loader.includes("next-swc-loader") ||
    loader.startsWith("next/dist/build/webpack") ||
    loader.includes("@next/mdx") ||
    loader.includes("@mdx-js/loader") ||
    loader.includes("mdx-js-loader") ||
    loader === "next-intl/extractor/catalogLoader" ||
    /(?:^|[/\\])value-?injection-?loader\.[cm]?[jt]s$/i.test(loader)
  );
}

/** Whether any rule (or nested rule) has an `issuer` condition. */
export function webpackRulesUseIssuer(rules: readonly unknown[]): boolean {
  const visit = (rule: unknown): boolean => {
    if (Array.isArray(rule)) return rule.some(visit);
    if (!isRecord(rule)) return false;
    if (rule.issuer !== undefined) return true;
    return (
      (Array.isArray(rule.rules) && rule.rules.some(visit)) ||
      (Array.isArray(rule.oneOf) && rule.oneOf.some(visit))
    );
  };
  return rules.some(visit);
}

/** The loader chain the rules give a module, or null when no loader applies. */
export function matchWebpackRules(
  rules: readonly unknown[],
  input: WebpackRuleInput,
): WebpackRuleMatch | null {
  const groups = { pre: [] as WebpackLoaderItem[], normal: [] as WebpackLoaderItem[] };
  const post: WebpackLoaderItem[] = [];
  let matchedResourceQuery = false;

  // webpack's RuleSetCompiler `execRule`: a matching rule applies its own
  // effects, then every matching `rules` child, then the first matching
  // `oneOf` child.
  const execRule = (rule: unknown): boolean => {
    if (!isRecord(rule) || !matchesRuleConditions(rule, input)) return false;
    if (rule.resourceQuery !== undefined) matchedResourceQuery = true;
    const items = ruleLoaders(rule, input);
    const enforce = rule.enforce;
    const target = enforce === "pre" ? groups.pre : enforce === "post" ? post : groups.normal;
    target.push(...items);
    if (Array.isArray(rule.rules)) for (const child of rule.rules) execRule(child);
    if (Array.isArray(rule.oneOf)) {
      for (const child of rule.oneOf) if (execRule(child)) break;
    }
    return true;
  };
  for (const rule of rules) {
    if (Array.isArray(rule)) for (const child of rule) execRule(child);
    else execRule(rule);
  }

  // NormalModuleFactory: post loaders, then normal, then pre. Loaders run
  // right to left, so pre loaders run first.
  const items = [...post, ...groups.normal, ...groups.pre].filter(
    (item) => !isFrameworkWebpackLoader(item.loader),
  );
  return items.length === 0 ? null : { items, matchedResourceQuery };
}

function matchesRuleConditions(rule: Record<string, unknown>, input: WebpackRuleInput): boolean {
  for (const key of Object.keys(rule)) {
    if (!SUPPORTED_RULE_KEYS.has(key)) return false;
  }
  const { resourcePath, resourceQuery } = input;
  if (rule.test !== undefined && !matchesCondition(rule.test, resourcePath)) return false;
  if (rule.include !== undefined && !matchesCondition(rule.include, resourcePath)) return false;
  if (rule.exclude !== undefined && matchesCondition(rule.exclude, resourcePath)) return false;
  if (rule.resource !== undefined && !matchesCondition(rule.resource, resourcePath)) return false;
  if (rule.realResource !== undefined && !matchesCondition(rule.realResource, resourcePath)) {
    return false;
  }
  if (rule.resourceQuery !== undefined && !matchesCondition(rule.resourceQuery, resourceQuery)) {
    return false;
  }
  if (rule.issuer !== undefined) {
    const issuers = input.issuers.length > 0 ? input.issuers : [""];
    if (!issuers.some((issuer) => matchesCondition(rule.issuer, issuer))) return false;
  }
  return true;
}

// webpack's condition: a string is a path prefix, a RegExp is tested, a
// function is called, an array matches when any entry does, and an object
// needs all of its `and`/`or`/`not` parts. An empty object is not a condition.
function matchesCondition(condition: unknown, value: string): boolean {
  if (typeof condition === "string") return value.startsWith(condition);
  if (condition instanceof RegExp) {
    condition.lastIndex = 0;
    return condition.test(value);
  }
  if (typeof condition === "function") return Boolean(condition(value));
  if (Array.isArray(condition)) return condition.some((child) => matchesCondition(child, value));
  if (!isRecord(condition)) return false;
  // A resource condition object (`resource: { test, include, exclude }`).
  const keys = Object.keys(condition);
  if (keys.length === 0) return false;
  for (const key of keys) {
    const part = condition[key];
    switch (key) {
      case "and":
        if (!Array.isArray(part) || !part.every((child) => matchesCondition(child, value))) {
          return false;
        }
        break;
      case "or":
        if (!Array.isArray(part) || !part.some((child) => matchesCondition(child, value))) {
          return false;
        }
        break;
      case "not":
        if (matchesCondition(part, value)) return false;
        break;
      case "test":
      case "include":
        if (!matchesCondition(part, value)) return false;
        break;
      case "exclude":
        if (matchesCondition(part, value)) return false;
        break;
      default:
        return false;
    }
  }
  return true;
}

/** A rule's own loaders (`loader`/`options` and `use`), in order. */
function ruleLoaders(rule: Record<string, unknown>, input: WebpackRuleInput): WebpackLoaderItem[] {
  const items: WebpackLoaderItem[] = [];
  if (typeof rule.loader === "string") {
    items.push(loaderItem(rule.loader, rule.options));
  }
  let ruleUse = rule.use;
  // `use` can be a function of the module (webpack's UseEffectRulePlugin).
  if (typeof ruleUse === "function") {
    ruleUse = ruleUse({
      resource: input.resourcePath + input.resourceQuery,
      realResource: input.resourcePath,
      resourceQuery: input.resourceQuery,
      issuer: input.issuers[0] ?? "",
      compiler: "",
    });
  }
  for (const entry of Array.isArray(ruleUse) ? ruleUse : ruleUse === undefined ? [] : [ruleUse]) {
    if (typeof entry === "string") items.push(loaderItem(entry, undefined));
    else if (isRecord(entry) && typeof entry.loader === "string") {
      items.push(loaderItem(entry.loader, entry.options));
    }
  }
  return items;
}

// A loader string can carry its options as a query (`loader?{"a":1}` or
// `loader?a=1`), like webpack's `use: "loader?options"`.
function loaderItem(loader: string, options: unknown): WebpackLoaderItem {
  const queryIndex = loader.indexOf("?");
  if (queryIndex === -1 || options !== undefined) {
    return { loader, options: isRecord(options) ? options : {} };
  }
  const query = loader.slice(queryIndex + 1);
  let parsed: Record<string, unknown> = {};
  // webpack's `getOptions` parses a `{...}` query as JSON and throws
  // "Cannot parse string options" when it isn't; anything else is a query
  // string (Next.js 16.4.6 packages/next/src/compiled/webpack/bundle5.js).
  if (query.startsWith("{") && query.endsWith("}")) {
    let value: unknown;
    try {
      value = JSON.parse(query);
    } catch (error) {
      throw new Error(
        `Cannot parse string options of loader "${loader}": ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    if (isRecord(value)) parsed = value;
  } else {
    parsed = Object.fromEntries(new URLSearchParams(query));
  }
  return { loader: loader.slice(0, queryIndex), options: parsed };
}
