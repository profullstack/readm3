import { describe, expect, test } from "bun:test";
import { Zip } from "../extract.ts";
import { buildWorkbook, chartsFor, chooseTables, findTables, wantsWorkbook, workbookAnswer } from "../workbook.ts";

const EARNERS = `why no file: canyou-parse-this-csv-header-too-and-makea-xsl-file withc-aharts-grpahs?

[ top earners · 24h ]
Operators by recorded earnings: what their nodes actually kept, after the 5% fee. Each job counted once, an operator is their nickname.

#\tOperator\tNodes\tPaid jobs\tEarned
1\tnode hh7aScRG\t1\t86,715\t$82.38
2\tseed.example.com\t1\t33,315\t$31.70
3\tnode iQH7mH9v\t1\t20,370\t$19.35
`;

describe("wantsWorkbook", () => {
  test("a request to make one, however it is typed", () => {
    for (const yes of [EARNERS, "make an xlsx with charts", "Export this as Excel", "turn it into a spreadsheet", "can you graph this and make it a pie chart", "I need this in excel"]) expect(wantsWorkbook(yes)).toBe(true);
  });
  test("not a question about one, a stylesheet, or a column that happens to be called Graph", () => {
    for (const no of ["What does the chart show?", "How do I make a chart component?", "make an XSL stylesheet", "Summarize the decisions", "make a graphql schema", "make this shorter\nGraph\tExcel\n1\t2"]) expect(wantsWorkbook(no)).toBe(false);
  });
});

describe("findTables", () => {
  test("a table pasted from a web page: its title, header and types", () => {
    const [table, ...more] = findTables(EARNERS);
    expect(more).toEqual([]);
    expect(table!.title).toBe("top earners · 24h");
    expect(table!.columns).toEqual([{ name: "#", type: "number" }, { name: "Operator", type: "text" }, { name: "Nodes", type: "number" }, { name: "Paid jobs", type: "number" }, { name: "Earned", type: "number" }]);
    expect(table!.rows).toHaveLength(3);
  });
  test("Markdown, CSV and columns lined up with spaces", () => {
    expect(findTables("## Costs\n\n| Item | Price |\n| --- | ---: |\n| a \\| b | 3 |\n\nafter")[0]).toMatchObject({ title: "Costs", rows: [["a | b", "3"]] });
    expect(findTables('make xlsx:\nname,qty\n"Smith, J",2\nLee,3')[0]).toMatchObject({ columns: [{ name: "name" }, { name: "qty" }], rows: [["Smith, J", "2"], ["Lee", "3"]] });
    expect(findTables("name    qty\nap ple    2\npear    3")[0]!.rows).toEqual([["ap ple", "2"], ["pear", "3"]]);
  });
  test("prose has none", () => {
    expect(findTables("Hello, world.\nThis is fine, thanks.\nBye, now.\n")).toEqual([]);
  });
});

test("the pasted table wins, then a file named in the question, then the last turn, then every file", () => {
  const files = [{ path: "a/one.csv", text: "x,y\na,1\nb,2" }, { path: "two.csv", text: "x,y\nc,1\nd,2" }, { path: "code.ts", text: "a\tb\nc\td" }];
  const titles = (question: string, history: { question: string; answer: string }[] = []) => chooseTables(question, files, history).map((table) => table.title);
  expect(titles(EARNERS)).toEqual(["top earners · 24h"]);
  expect(titles("chart two.csv")).toEqual(["two"]);
  expect(titles("make a chart of that", [{ question: EARNERS, answer: "ok" }])).toEqual(["top earners · 24h"]);
  expect(titles("make an xlsx")).toEqual(["one", "two"]);
});

describe("chartsFor", () => {
  test("each measure by the naming column; not the rank or a column that never changes", () => {
    expect(chartsFor(findTables(EARNERS)[0]!).map((chart) => [chart.kind, chart.title])).toEqual([["bar", "Paid jobs by Operator"], ["bar", "Earned by Operator"]]);
  });
  test("dates draw a line; a negative pie is drawn as bars", () => {
    const [table] = findTables("day,delta\n2026-01-01,4\n2026-01-02,-3\n2026-01-03,5");
    expect(chartsFor(table!)[0]!.kind).toBe("line");
    expect(chartsFor(table!, "pie")[0]!.kind).toBe("bar");
  });
});

describe("the file", () => {
  test("typed cells under a header, two charts pointing at them", async () => {
    const { answer, file } = workbookAnswer(chooseTables(EARNERS, []), EARNERS);
    expect(file.name).toBe("top-earners-24h.xlsx");
    expect(answer).toContain("Charts: Paid jobs by Operator; Earned by Operator.");
    const zip = new Zip(new Uint8Array(Buffer.from(file.data, "base64")));
    const sheet = (await zip.text("xl/worksheets/sheet1.xml"))!;
    expect(sheet).toContain("Paid jobs</t>");
    expect(sheet).toMatch(/<c r="D2" s="1"><v>86715<\/v>/);
    expect(sheet).toMatch(/<c r="E2" s="\d+"><v>82.38<\/v>/);
    expect(zip.names().filter((name) => name.startsWith("xl/charts/"))).toHaveLength(2);
    expect(await zip.text("xl/charts/chart2.xml")).toContain("$E$2:$E$4");
  });
  test("codes, long ids and formulas stay text; percentages and markup are safe", async () => {
    const { bytes } = buildWorkbook([
      { title: "a/b:<c>", columns: [{ name: "zip", type: "number" }, { name: "f", type: "text" }, { name: "share", type: "number" }], rows: [["00420", "=1+1", "5%"], ["12345678901234567", "a<b&\u0001c", "7.5%"]] },
      { title: "A b <C>", columns: [{ name: "x", type: "text" }, { name: "y", type: "text" }], rows: [["1", "2"]] },
    ]);
    const zip = new Zip(new Uint8Array(bytes));
    const sheet = (await zip.text("xl/worksheets/sheet1.xml"))!;
    for (const text of [">00420<", ">=1+1<", ">12345678901234567<", ">a&lt;b&amp;c<", "<v>0.05</v>"]) expect(sheet).toContain(text);
    expect(sheet).not.toContain("<f>");
    expect(await zip.text("xl/workbook.xml")).toContain('name="A b &lt;C&gt; 2"');
  });
});
