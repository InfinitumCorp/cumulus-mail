import test from "node:test";
import assert from "node:assert/strict";
import {
  cellKey,
  display,
  evaluateFormula,
  evaluateSheet,
  MAX_CELLS,
  MAX_CELL_TEXT,
  newSheet,
  refLabel,
  sanitizeSheets,
  withCell,
} from "./sheets.ts";

const value = (source: string, cells: Record<string, string> = {}) => display(evaluateFormula(source, cells));

test("cell keys normalize and refuse the impossible", () => {
  assert.equal(cellKey(" a12 "), "A12");
  assert.equal(cellKey("Z200"), "Z200");
  assert.equal(cellKey("Z201"), null);
  assert.equal(cellKey("A0"), null);
  assert.equal(cellKey("AA1"), null);
  assert.equal(refLabel(0, 0), "A1");
  assert.equal(refLabel(25, 199), "Z200");
});

test("arithmetic, precedence and parentheses", () => {
  assert.equal(value("=1+2*3"), "7");
  assert.equal(value("=(1+2)*3"), "9");
  assert.equal(value("=-25"), "-25");
  assert.equal(value("=-2*3"), "-6");
  assert.equal(value("=2*-3"), "-6");
  assert.equal(value("=10/4"), "2.5");
  assert.equal(value("=0.1+0.2"), "0.3");
  assert.equal(value("=7-10"), "-3");
});

test("division by zero is an error, not infinity", () => {
  assert.equal(value("=1/0"), "#DIV/0!");
  assert.equal(value("=1/(2-2)"), "#DIV/0!");
});

test("cell references read numbers, text and empty cells", () => {
  const cells = { A1: "2", A2: "hello", A3: "" };
  assert.equal(value("=A1*5", cells), "10");
  assert.equal(value("=A1&A2", cells), "2hello");
  assert.equal(value("=B7+1", cells), "1");
  assert.equal(value("=A2*2", cells), "#VALUE!");
});

test("ranges aggregate over a rectangle", () => {
  const cells = { A1: "1", A2: "2", A3: "3", B1: "10", B2: "x", B3: "20" };
  assert.equal(value("=SUM(A1:A3)", cells), "6");
  assert.equal(value("=SUM(A1:B3)", cells), "36");
  assert.equal(value("=AVERAGE(A1:A3)", cells), "2");
  assert.equal(value("=MIN(A1:B3)", cells), "1");
  assert.equal(value("=MAX(A1:B3)", cells), "20");
  assert.equal(value("=COUNT(A1:B3)", cells), "5");
  assert.equal(value("=SUM(B1:B1)", cells), "10");
});

test("functions combine with arithmetic and nest", () => {
  const cells = { A1: "4", A2: "6" };
  assert.equal(value("=SUM(A1:A2)/2", cells), "5");
  assert.equal(value("=ROUND(2.345,1)"), "2.3");
  assert.equal(value("=ROUND(2.5)"), "3");
  assert.equal(value("=ABS(-3)+MAX(A1,A2)", cells), "9");
  assert.equal(value("=SUM(A1:A2,10)", cells), "20");
  assert.equal(value("=SUM(A1:A2)+SUM(1,2,3)", cells), "16");
});

test("comparisons and IF", () => {
  const cells = { A1: "50" };
  assert.equal(value('=IF(A1>40,"big","small")', cells), "big");
  assert.equal(value('=IF(A1<40,"big","small")', cells), "small");
  assert.equal(value("=IF(A1<40,1)", cells), "FALSE");
  assert.equal(value("=1<2"), "TRUE");
  assert.equal(value("=2<>2"), "FALSE");
  assert.equal(value('="a"&"b"'), "ab");
  assert.equal(value('=IF(1=1,"yes"&"!","no")'), "yes!");
});

test("the branch IF does not take stays unevaluated", () => {
  assert.equal(value('=IF(TRUE,"ok",1/0)'), "ok");
});

test("unknown names and unreadable formulas are refused", () => {
  assert.equal(value("=FOO(1)"), "#NAME?");
  assert.equal(value("=1+"), "#NAME?");
  assert.equal(value("=(1+2"), "#NAME?");
  assert.equal(value("=A1 B1"), "#NAME?");
});

test("cycles are detected, direct and indirect", () => {
  const direct = { A1: "=A1+1" };
  assert.equal(evaluateSheet(direct).A1, "#CYCLE!");
  const indirect = { A1: "=B1", B1: "=A1" };
  const shown = evaluateSheet(indirect);
  assert.equal(shown.A1, "#CYCLE!");
  assert.equal(shown.B1, "#CYCLE!");
  // The single-formula entry point must not recurse forever either.
  assert.equal(value("=A1", indirect), "#CYCLE!");
});

test("a whole sheet evaluates once, formulas reading formulas", () => {
  const cells = { A1: "2", A2: "3", A3: "=SUM(A1:A2)", A4: "=A3*2", B1: "text" };
  const shown = evaluateSheet(cells);
  assert.equal(shown.A3, "5");
  assert.equal(shown.A4, "10");
  assert.equal(shown.B1, "text");
});

test("edits store clean cells and drop empty ones", () => {
  const sheet = newSheet("Budget", new Date("2026-11-01T00:00:00Z"));
  assert.equal(sheet.title, "Budget");
  const withValue = withCell(sheet, "A1", " 42 ", new Date("2026-11-29T00:00:00Z"));
  assert.equal(withValue.cells.A1, " 42 ");
  const cleared = withCell(withValue, "A1", "   ");
  assert.deepEqual(cleared.cells, {});
  const long = withCell(sheet, "B2", "x".repeat(600));
  assert.equal(long.cells.B2!.length, MAX_CELL_TEXT);
});

test("a stored payload is sanitized: keys normalized, caps kept", () => {
  const sheet = newSheet("Keep");
  const cells: Record<string, string> = { a1: "1" };
  for (let index = 0; index < MAX_CELLS + 10; index += 1) cells[`B${index + 1}`] = "x";
  const payload = [
    { ...sheet, cells },
    { id: "sheet-nope", cells: {} },
    { id: "sheet-0123456789abcdef01234567", title: "Second", cells: { ZZ9: "no", C5: "yes" } },
  ];
  const clean = sanitizeSheets(payload);
  assert.equal(clean.length, 2);
  assert.ok(Object.keys(clean[0]!.cells).length <= MAX_CELLS);
  assert.ok("A1" in clean[0]!.cells);
  assert.deepEqual(Object.keys(clean[1]!.cells), ["C5"]);
});

test("a formula over a chain of cells that each read the one before twice is evaluated once per cell", () => {
  const cells: Record<string, string> = { A1: "1" };
  for (let row = 2; row <= 40; row += 1) cells[`A${row}`] = `=A${row - 1}+A${row - 1}`;
  const started = Date.now();
  assert.equal(evaluateFormula("=A40", cells), 2 ** 39);
  assert.equal(evaluateSheet(cells).A40, String(2 ** 39));
  // Unmemoized this was 2^39 evaluations; 24 rows already took 16 s.
  assert.ok(Date.now() - started < 1_000);
  assert.equal(display(evaluateFormula("=A1", { A1: "=A2", A2: "=A1" })), "#CYCLE!");
});
