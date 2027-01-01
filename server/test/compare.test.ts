import { test, expect } from "bun:test";
import { FREE_STORAGE_BYTES, GiB, STORAGE_MICROS_PER_GIB_MONTH } from "../../src/blob-store.ts";
import { COMPARED_AS_OF, ROWS, examples, readm3Monthly, storageComparison } from "../../site/compare.ts";

test("readm3's row is the price the server bills", () => {
  expect(FREE_STORAGE_BYTES / GiB).toBe(5);
  expect(STORAGE_MICROS_PER_GIB_MONTH).toBe(50_000);
  expect(readm3Monthly(5)).toBe(0);
  expect(readm3Monthly(105)).toBeCloseTo(5, 10);
  expect(ROWS[0].price).toContain("$0.05 per GB a month past the free 5 GB");
});

test("the section names every provider, the date and a source for each", () => {
  const html = storageComparison();
  for (const name of ["readm3", "Dropbox", "Box", "Amazon S3"]) expect(html).toContain(`<th scope="row">${name}</th>`);
  expect(html).toContain(`as of ${COMPARED_AS_OF}`);
  expect(html).toContain("OAuth 2.1");
  expect(html).toContain("3 copies on the c0mpute network");
  for (const row of ROWS.slice(1)) expect(html).toContain(`href="${row.source}"`);
  expect(examples().find((e) => e.gb === 100)?.readm3).toBe("$4.75");
});

test("the home page and /pricing carry the comparison", async () => {
  const build = await Bun.file(new URL("../../site/build.ts", import.meta.url)).text();
  expect(build).toContain("main: [hero, storageComparison(),");
  expect(build).toContain("main: `${PRICING_SLOT}\\n${storageComparison()}`");
});
