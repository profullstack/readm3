import { test } from "node:test";
import assert from "node:assert/strict";
import { CsvSession } from "../src/csv-session.ts";

const put = (session: CsvSession, row: number, col: number, text: string) => session.edit([{ sheet: "", row, col, text }]);

test("a CSV nobody changed comes back byte for byte", () => {
  for (const source of ["a,b\n1,2\n", "a,b\r\n1,2", "\uFEFFa;b\n1;2\n", "a,b\n\n\"x\",\"y \"\"z\"\"\"\n\n", "a,b\n\"two\nlines\",2\n", "a\tb\n00420\t=A1\n", "a,b\nx\"y,2\n1,2,3,\n", "", "one"]) {
    const session = new CsvSession(source);
    assert.equal(session.text(), source, JSON.stringify(source));
    put(session, 1, 1, "changed");
    put(session, 9, 3, "far");
    session.undo();
    session.undo();
    assert.equal(session.text(), source, `undone ${JSON.stringify(source)}`);
  }
});

test("only the line edited is rewritten, quoted when it has to be", () => {
  const session = new CsvSession("name,city\r\n\"Ada\",\"London\"\r\nGrace,\"Arlington, VA\"\r\n");
  put(session, 3, 1, "Grace \"H\"");
  assert.equal(session.text(), "name,city\r\n\"Ada\",\"London\"\r\n\"Grace \"\"H\"\"\",\"Arlington, VA\"\r\n");
  put(session, 3, 2, "00420");
  assert.equal(session.input({ sheet: "", row: 3, col: 2 }), "00420");
  assert.match(session.text(), /,00420\r\n$/);
});

test("rows and columns are added by typing past the end, and leave nothing when cleared", () => {
  const session = new CsvSession("a,b,c\n1,2,3");
  put(session, 3, 1, "4");
  assert.equal(session.text(), "a,b,c\n1,2,3\n4,,\n");
  put(session, 3, 1, "");
  assert.equal(session.text(), "a,b,c\n1,2,3");
  put(session, 2, 4, "x");
  assert.equal(session.text(), "a,b,c\n1,2,3,x");
  put(session, 2, 4, "");
  assert.equal(session.text(), "a,b,c\n1,2,3");
  put(session, 2, 3, "");
  assert.equal(session.text(), "a,b,c\n1,2,");
});

test("the rows a table counts are found among blank lines", () => {
  assert.deepEqual(new CsvSession("a,b\n\n1,2\n\n3,4\n").filledRows(), [1, 3, 5]);
});
