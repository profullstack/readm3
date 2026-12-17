import { test } from "node:test";
import assert from "node:assert/strict";
import { canPretty, pretty, prettyPlan, PrettyError } from "../src/pretty.ts";
import { languageForName } from "../src/code.ts";

test("Pretty formats JSON without changing a value", async () => {
  const out = await pretty('{"name":"readm3","big":12345678901234567890,"list":[1,2,{"a":null}],"e":1e21}', "json", "data.json");
  assert.equal(out, '{\n  "name": "readm3",\n  "big": 12345678901234567890,\n  "list": [\n    1,\n    2,\n    {\n      "a": null\n    }\n  ],\n  "e": 1e21\n}\n');
  assert.equal(await pretty('{"a":{},"b":[],"c":"x, {y}: [z] \\" q"}', "json"), '{\n  "a": {},\n  "b": [],\n  "c": "x, {y}: [z] \\" q"\n}\n');
  // Comments and trailing commas are not strict JSON: Prettier keeps them.
  assert.match(await pretty('{// why\n"a":1,}', "json", "settings.jsonc"), /\/\/ why\n\s*"a": 1/);
  // What it prints is still the same JSON.
  assert.deepEqual(JSON.parse(out).list, [1, 2, { a: null }]);
});

test("a web app manifest is JSON: highlighted and formatted as such", async () => {
  assert.equal(languageForName("manifest.webmanifest")?.id, "json");
  assert.equal(await pretty('{"name":"App","icons":[]}', "json", "manifest.webmanifest"), '{\n  "name": "App",\n  "icons": []\n}\n');
});

test("Pretty formats the languages it has a printer for", async () => {
  assert.equal(await pretty("const a={b:1,c:[1,2]};function f(x){return x+1}", "javascript", "a.js"), "const a = { b: 1, c: [1, 2] };\nfunction f(x) {\n  return x + 1;\n}\n");
  assert.equal(await pretty("interface A{b:string;c?:number}", "typescript", "a.ts"), "interface A {\n  b: string;\n  c?: number;\n}\n");
  assert.equal(await pretty("a{color:red;margin:0}", "css", "a.css"), "a {\n  color: red;\n  margin: 0;\n}\n");
  assert.equal(await pretty("a:   1\nb:\n    - x\n    - y\n", "yaml", "a.yml"), "a: 1\nb:\n  - x\n  - y\n");
  assert.equal(await pretty("<div><p>hi</p></div>", "xml", "a.html"), "<div><p>hi</p></div>\n");
  assert.equal(await pretty("# Title\n\n\n* one\n* two\n", "markdown", "a.md"), "# Title\n\n- one\n- two\n");
});

test("a file that does not parse is refused with where, and nothing is returned", async () => {
  await assert.rejects(pretty('{"a": }', "json", "bad.json"), (error: unknown) => error instanceof PrettyError && /Could not format this file/.test(error.message));
});

test("only kinds with a real printer get the button", () => {
  for (const [language, name] of [["json", "a.json"], ["javascript", "a.mjs"], ["typescript", "a.tsx"], ["css", "a.css"], ["scss", "a.scss"], ["yaml", "a.yaml"], ["graphql", "a.graphql"], ["xml", "a.html"], ["xml", "a.vue"]] as const)
    assert.equal(canPretty(language, name), true, name);
  for (const [language, name] of [["xml", "a.svg"], ["xml", "a.xml"], ["python", "a.py"], ["go", "a.go"], ["sql", "a.sql"], ["bash", "a.sh"], ["plaintext", "a.txt"]] as const)
    assert.equal(canPretty(language, name), false, name);
  assert.equal(prettyPlan("json", "tsconfig.json5")?.parser, "json5");
});
