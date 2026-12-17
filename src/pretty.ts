/**
 * Pretty: reformat a file the way its language is usually written.
 *
 * Prettier does the work, loaded only when the button is pressed (it is several hundred
 * kilobytes per language). It reprints the file from its syntax tree, so the meaning is
 * unchanged: a JSON number keeps every digit, where JSON.parse and stringify would round
 * a long one. What it cannot parse is left exactly as it was, and the error says where.
 *
 * Languages Prettier has no printer for (Python, Go, Rust, SQL, shell and the rest) have
 * no Pretty button: a formatter that guesses at them would break working code.
 */
import { extensionOf } from "./code.ts";

type Plan = { parser: string; plugins: ("babel" | "estree" | "typescript" | "postcss" | "html" | "markdown" | "yaml" | "graphql")[] };

/** What a file is formatted as, from its language id (src/code.ts) and its name. */
export function prettyPlan(language: string, name = ""): Plan | null {
  const extension = extensionOf(name);
  switch (language) {
    case "json":
      // A .json5 or .jsonc file may hold comments and trailing commas; both parsers keep comments.
      return { parser: extension === "json5" ? "json5" : "json", plugins: ["babel", "estree"] };
    case "javascript": return { parser: "babel", plugins: ["babel", "estree"] };
    case "typescript": return { parser: "typescript", plugins: ["typescript", "estree"] };
    case "css": return { parser: "css", plugins: ["postcss"] };
    case "scss": return { parser: extension === "less" ? "less" : "scss", plugins: ["postcss"] };
    case "yaml": return { parser: "yaml", plugins: ["yaml"] };
    case "graphql": return { parser: "graphql", plugins: ["graphql"] };
    case "markdown": return { parser: "markdown", plugins: ["markdown"] };
    case "xml":
      // The language covers HTML and XML. Only HTML has a printer: XML, SVG and a plist are
      // whitespace-sensitive in ways an HTML printer gets wrong.
      if (["html", "htm", "xhtml"].includes(extension)) return { parser: "html", plugins: ["html", "postcss", "babel", "estree"] };
      if (extension === "vue") return { parser: "vue", plugins: ["html", "postcss", "babel", "estree", "typescript"] };
      return null;
    default: return null;
  }
}

export const canPretty = (language: string, name = "") => prettyPlan(language, name) !== null;

/** A file past this is not formatted: the parse would stall the page. */
export const MAX_PRETTY_BYTES = 2 * 1024 * 1024;

export class PrettyError extends Error {}

const loaders = {
  babel: () => import("prettier/plugins/babel"),
  estree: () => import("prettier/plugins/estree"),
  typescript: () => import("prettier/plugins/typescript"),
  postcss: () => import("prettier/plugins/postcss"),
  html: () => import("prettier/plugins/html"),
  markdown: () => import("prettier/plugins/markdown"),
  yaml: () => import("prettier/plugins/yaml"),
  graphql: () => import("prettier/plugins/graphql"),
};

/**
 * Strict JSON, one key or item per line, two spaces deep: what JSON.stringify(value, null, 2)
 * prints, but written from the file's own tokens, so every number and string is kept as typed.
 * Null when the text is not strict JSON (comments, trailing commas): Prettier takes those.
 */
export function reindentJson(source: string): string | null {
  try { JSON.parse(source); } catch { return null; }
  const tokens = source.match(/"(?:[^"\\]|\\.)*"|[{}\[\],:]|[^\s{}\[\],:"]+/g) ?? [];
  let out = "";
  let depth = 0;
  const line = () => "\n" + "  ".repeat(depth);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i]!;
    if (token === "{" || token === "[") {
      const close = token === "{" ? "}" : "]";
      if (tokens[i + 1] === close) { out += token + close; i++; }
      else { depth++; out += token + line(); }
    } else if (token === "}" || token === "]") { depth--; out += line() + token; }
    else if (token === ",") out += "," + line();
    else if (token === ":") out += ": ";
    else out += token;
  }
  return out + "\n";
}

/** The file formatted. Throws PrettyError, with the first line of the parser's complaint, when it does not parse. */
export async function pretty(source: string, language: string, name = ""): Promise<string> {
  const plan = prettyPlan(language, name);
  if (!plan) throw new PrettyError("There is no formatter for this kind of file.");
  if (source.length > MAX_PRETTY_BYTES) throw new PrettyError("This file is too large to format here.");
  if (language === "json") {
    const strict = reindentJson(source);
    if (strict !== null) return strict;
  }
  const [prettier, ...plugins] = await Promise.all([import("prettier/standalone"), ...plan.plugins.map((plugin) => loaders[plugin]())]);
  try {
    return await prettier.format(source, {
      parser: plan.parser,
      plugins: plugins.map((plugin) => (plugin as { default?: unknown }).default ?? plugin) as never,
      printWidth: 100,
      // A JSON file is data: keep it valid JSON (no trailing commas, quoted keys left alone).
      ...(language === "json" ? { quoteProps: "preserve" as const, trailingComma: "none" as const } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message.split("\n")[0]! : "it could not be parsed";
    throw new PrettyError(`Could not format this file: ${message}`);
  }
}
