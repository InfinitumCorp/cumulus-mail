import test from "node:test";
import assert from "node:assert/strict";
import {
  canAddSheet,
  cellKey,
  display,
  evaluateFormula,
  evaluateSheet,
  MAX_CELLS,
  MAX_SHEETS,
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

test("more functions: maths, text, logic", () => {
  const cells = { A1: "3", A2: "1", A3: "4", A4: "2", B1: " Cumulus  Suite ", B2: "" };
  assert.equal(value("=PRODUCT(A1:A4)", cells), "24");
  assert.equal(value("=MEDIAN(A1:A4)", cells), "2.5");
  assert.equal(value("=MEDIAN(A1:A3)", cells), "3");
  assert.equal(value("=COUNTA(A1:B2)", cells), "3");
  assert.equal(value("=COUNTBLANK(A1:B2)", cells), "1");
  assert.equal(value("=MOD(-7, 3)"), "2");
  assert.equal(value("=MOD(1, 0)"), "#DIV/0!");
  assert.equal(value("=POWER(2, 10)"), "1024");
  assert.equal(value("=SQRT(16)"), "4");
  assert.equal(value("=SQRT(-1)"), "#NUM!");
  assert.equal(value("=INT(-2.5)"), "-3");
  assert.equal(value("=ROUNDUP(2.01)"), "3");
  assert.equal(value("=ROUNDDOWN(-2.99, 1)"), "-2.9");
  assert.equal(value("=ROUNDUP(0.1+0.2, 1)"), "0.3");
  assert.equal(value("=AND(A1>2, A2=1)", cells), "TRUE");
  assert.equal(value("=OR(A1>5, A2>5)", cells), "FALSE");
  assert.equal(value("=NOT(A1>5)", cells), "TRUE");
  assert.equal(value('=CONCAT("x", A1, "-", A2)', cells), "x3-1");
  assert.equal(value("=LEN(B1)", cells), "16");
  assert.equal(value("=TRIM(B1)", cells), "Cumulus Suite");
  assert.equal(value("=UPPER(TRIM(B1))", cells), "CUMULUS SUITE");
  assert.equal(value("=LOWER(\"ABC\")"), "abc");
  assert.equal(value('=LEFT("Cumulus", 3)'), "Cum");
  assert.equal(value('=RIGHT("Cumulus")'), "s");
  assert.equal(value('=MID("Cumulus", 3, 3)'), "mul");
  assert.equal(value('=MID("Cumulus", 0, 3)'), "#VALUE!");
  assert.equal(value("=NOPE(1)"), "#NAME?");
});

test("IFERROR replaces an error, evaluates the fallback only when needed, and never hides a cycle", () => {
  assert.equal(value("=IFERROR(1/0, 7)"), "7");
  assert.equal(value('=IFERROR(4, NOPE())'), "4");
  assert.equal(value("=IFERROR(1/0)"), "");
  assert.equal(evaluateSheet({ A1: "=IFERROR(A1, 0)" }).A1, "#CYCLE!");
});

test("SUMIF, COUNTIF and AVERAGEIF take a value or a comparison", () => {
  const cells = { A1: "apple", A2: "pear", A3: "Apple", A4: "plum", B1: "10", B2: "20", B3: "30", B4: "40", C1: "5", C2: "15", C3: "x" };
  assert.equal(value('=SUMIF(A1:A4, "apple", B1:B4)', cells), "40");
  assert.equal(value('=COUNTIF(A1:A4, "<>apple")', cells), "2");
  assert.equal(value('=SUMIF(B1:B4, ">15")', cells), "90");
  assert.equal(value('=COUNTIF(B1:B4, ">=20")', cells), "3");
  assert.equal(value("=COUNTIF(B1:B4, 30)", cells), "1");
  assert.equal(value('=AVERAGEIF(C1:C3, ">0")', cells), "10");
  assert.equal(value('=AVERAGEIF(C1:C3, ">100")', cells), "#DIV/0!");
  assert.equal(value('=COUNTIF(A1:A4, "<p")', cells), "2");
});

test("powers and percents follow the big spreadsheets' precedence", () => {
  assert.equal(value("=2^3"), "8");
  assert.equal(value("=2^3^2"), "64");
  assert.equal(value("=-2^2"), "4");
  assert.equal(value("=2*3^2"), "18");
  assert.equal(value("=10%"), "0.1");
  assert.equal(value("=50%*4"), "2");
  assert.equal(value("=+5"), "5");
  assert.equal(value("=0^-1"), "#DIV/0!");
  assert.equal(value("=(-8)^(1/3)"), "#NUM!");
});

test("absolute references read the same cell", () => {
  const cells = { A1: "2", A2: "3", A3: "4" };
  assert.equal(value("=$A$1+A$2+$A3", cells), "9");
  assert.equal(value("=SUM($A$1:$A$3)", cells), "9");
  assert.equal(value("=$A", cells), "#NAME?");
});

test("ROUND takes halves away from zero", () => {
  assert.equal(value("=ROUND(-2.5,0)"), "-3");
  assert.equal(value("=ROUND(2.5,0)"), "3");
  assert.equal(value("=ROUND(1.005,2)"), "1.01");
  assert.equal(value("=ROUND(-1.25,1)"), "-1.3");
});

test("comparisons ignore case and order numbers before text before TRUE/FALSE", () => {
  assert.equal(value('="a"="A"'), "TRUE");
  assert.equal(value('="apple"<"Banana"'), "TRUE");
  assert.equal(value('=1<"a"'), "TRUE");
  assert.equal(value('="z"<TRUE'), "TRUE");
  assert.equal(value("=B9=0", {}), "TRUE");
});

test("a cell typed TRUE or FALSE is a boolean, skipped by SUM over a range", () => {
  const cells = { A1: "true", A2: "2", A3: "FALSE" };
  assert.equal(value("=A1+1", cells), "2");
  assert.equal(value("=IF(A3,1,0)", cells), "0");
  assert.equal(value("=SUM(A1:A3)", cells), "2");
  assert.equal(value("=COUNT(A1:A3)", cells), "1");
  assert.equal(value("=SUM(A1,A2)", cells), "3");
  assert.equal(value("=COUNTA(A1:A3)", cells), "3");
});

test("a new cell past MAX_CELLS is refused, an existing one can still change", () => {
  let sheet = newSheet("Full");
  const cells: Record<string, string> = {};
  for (let index = 0; index < MAX_CELLS; index += 1) cells[`${String.fromCharCode(65 + (index % 26))}${Math.floor(index / 26) + 1}`] = "1";
  sheet = { ...sheet, cells };
  assert.equal(withCell(sheet, "A199", "2"), sheet);
  assert.equal(withCell(sheet, "A1", "9").cells.A1, "9");
  assert.equal("A1" in withCell(sheet, "A1", " ").cells, false);
  assert.equal(canAddSheet(Array.from({ length: MAX_SHEETS }, () => newSheet("s"))), false);
  assert.equal(canAddSheet([]), true);
});

test("COUNTIF and SUMIF patterns take * and ? wildcards, and ~ for the character itself", () => {
  const cells = { B1: "apple", B2: "Apple pie", B3: "banana", B4: "a*b", B5: "a.c", C1: "1", C2: "2", C3: "3", C4: "4", C5: "5" };
  assert.equal(value('=COUNTIF(B1:B5,"a*")', cells), "4");
  assert.equal(value('=COUNTIF(B1:B5,"?pple")', cells), "1");
  assert.equal(value('=COUNTIF(B1:B5,"a~*b")', cells), "1");
  assert.equal(value('=COUNTIF(B1:B5,"a?c")', cells), "1");
  assert.equal(value('=COUNTIF(B1:B5,"<>*an*")', cells), "4");
  assert.equal(value('=SUMIF(B1:B5,"*pie",C1:C5)', cells), "2");
  assert.equal(value('=COUNTIF(B1:B5,"(")', cells), "0");
  assert.equal(value('=COUNTIF(B1:B5,"x-y/z*")', cells), "0");
});

test("a formula nested past the stack shows an error in its cell, not a crash", () => {
  const deep = `=${"(".repeat(20_000)}1${")".repeat(20_000)}`;
  assert.doesNotThrow(() => evaluateSheet({ A1: deep, A2: "=1+1" }));
  assert.equal(evaluateSheet({ A1: deep, A2: "=1+1" }).A2, "2");
});

test("Enter and Tab move to the next cell and stop at the sheet's edge", async () => {
  const { moveCell, SHEET_ROWS } = await import("./sheets.ts");
  assert.equal(moveCell("A1", 0, 1), "A2");
  assert.equal(moveCell("A1", 1, 0), "B1");
  assert.equal(moveCell("B3", -1, 0), "A3");
  assert.equal(moveCell("A1", -1, -1), "A1");
  assert.equal(moveCell("Z5", 1, 0), "Z5");
  assert.equal(moveCell(`C${SHEET_ROWS}`, 0, 1), `C${SHEET_ROWS}`);
  assert.equal(moveCell("not a cell", 0, 1), null);
});

test("the grid grows to every used cell and stays inside the sheet", async () => {
  const { gridExtent, SHEET_COLS, SHEET_ROWS } = await import("./sheets.ts");
  assert.deepEqual(gridExtent([], 8, 30), { cols: 8, rows: 30 });
  assert.deepEqual(gridExtent(["A1", "C31", "J2"], 8, 30), { cols: 10, rows: 31 });
  assert.deepEqual(gridExtent(["Z200", "junk"], 8, 30), { cols: SHEET_COLS, rows: SHEET_ROWS });
});

test("VLOOKUP, HLOOKUP, INDEX and MATCH find values like the big spreadsheets", () => {
  const cells = {
    A1: "apple", B1: "1.5", C1: "red",
    A2: "banana", B2: "0.5", C2: "yellow",
    A3: "cherry", B3: "4", C3: "red",
    E1: "10", E2: "20", E3: "30",
  };
  assert.equal(value('=VLOOKUP("banana", A1:C3, 2, FALSE)', cells), "0.5");
  assert.equal(value('=VLOOKUP("BANANA", A1:C3, 3, 0)', cells), "yellow");
  assert.equal(value('=VLOOKUP("kiwi", A1:C3, 2, FALSE)', cells), "#N/A");
  assert.equal(value('=VLOOKUP("b*", A1:C3, 3, FALSE)', cells), "yellow");
  assert.equal(value('=VLOOKUP("apple", A1:C3, 4, FALSE)', cells), "#REF!");
  assert.equal(value('=VLOOKUP("apple", A1:C3, 0, FALSE)', cells), "#VALUE!");
  // Approximate (sorted) match: the last key not past the value.
  assert.equal(value("=VLOOKUP(25, E1:E3, 1)", cells), "20");
  assert.equal(value("=VLOOKUP(5, E1:E3, 1)", cells), "#N/A");
  assert.equal(value('=HLOOKUP("banana", A1:C3, 1, FALSE)', { A1: "apple", B1: "banana", A2: "1", B2: "2" }), "banana");
  assert.equal(value('=HLOOKUP("banana", A1:B2, 2, FALSE)', { A1: "apple", B1: "banana", A2: "1", B2: "2" }), "2");
  assert.equal(value("=INDEX(A1:C3, 3, 3)", cells), "red");
  assert.equal(value("=INDEX(E1:E3, 2)", cells), "20");
  assert.equal(value("=INDEX(A1:C1, 2)", cells), "1.5");
  assert.equal(value("=INDEX(A1:C3, 4, 1)", cells), "#REF!");
  assert.equal(value('=MATCH("cherry", A1:A3, 0)', cells), "3");
  assert.equal(value("=MATCH(25, E1:E3)", cells), "2");
  assert.equal(value("=MATCH(1, E1:E3, 0)", cells), "#N/A");
  assert.equal(value('=INDEX(C1:C3, MATCH("cherry", A1:A3, 0))', cells), "red");
  assert.equal(value('=IFERROR(VLOOKUP("kiwi", A1:C3, 2, FALSE), "none")', cells), "none");
  assert.equal(value('=VLOOKUP("apple", A1, 2, FALSE)', cells), "#VALUE!");
});

test("SUMIFS, COUNTIFS and AVERAGEIFS need every criterion to match", () => {
  const cells = { A1: "red", A2: "red", A3: "blue", B1: "1", B2: "5", B3: "7", C1: "10", C2: "20", C3: "30" };
  assert.equal(value('=SUMIFS(C1:C3, A1:A3, "red", B1:B3, ">2")', cells), "20");
  assert.equal(value('=COUNTIFS(A1:A3, "red", B1:B3, ">0")', cells), "2");
  assert.equal(value('=AVERAGEIFS(C1:C3, A1:A3, "red")', cells), "15");
  assert.equal(value('=AVERAGEIFS(C1:C3, A1:A3, "green")', cells), "#DIV/0!");
  assert.equal(value('=SUMIFS(C1:C3, A1:A2, "red")', cells), "#VALUE!");
  assert.equal(value('=COUNTIFS(A1:A3)', cells), "#VALUE!");
});

test("maths and statistics: SIGN, TRUNC, CEILING, FLOOR, logs, LARGE/SMALL, STDEV/VAR", () => {
  const cells = { A1: "2", A2: "4", A3: "4", A4: "4", A5: "5", A6: "5", A7: "7", A8: "9", B1: "TRUE" };
  assert.equal(value("=SIGN(-3)"), "-1");
  assert.equal(value("=TRUNC(-8.97)"), "-8");
  assert.equal(value("=TRUNC(3.14159, 2)"), "3.14");
  assert.equal(value("=CEILING(2.5, 1)"), "3");
  assert.equal(value("=CEILING(0.3, 0.1)"), "0.3");
  assert.equal(value("=FLOOR(-2.5, -2)"), "-2");
  assert.equal(value("=FLOOR(7, 2)"), "6");
  assert.equal(value("=CEILING(5, -1)"), "#NUM!");
  assert.equal(value("=LN(EXP(2))"), "2");
  assert.equal(value("=LOG(8, 2)"), "3");
  assert.equal(value("=LOG10(1000)"), "3");
  assert.equal(value("=LOG(0)"), "#NUM!");
  assert.equal(value("=ROUND(PI(), 4)"), "3.1416");
  assert.equal(value("=LARGE(A1:A8, 2)", cells), "7");
  assert.equal(value("=SMALL(A1:A8, 1)", cells), "2");
  assert.equal(value("=SMALL(A1:A8, 9)", cells), "#NUM!");
  assert.equal(value("=STDEVP(A1:A8)", cells), "2");
  assert.equal(value("=VARP(A1:A8)", cells), "4");
  assert.equal(value("=ROUND(STDEV(A1:A8), 6)", cells), "2.13809");
  assert.equal(value("=VAR(A1)", cells), "#DIV/0!");
  assert.equal(value("=STDEV(B1:B1)", cells), "#DIV/0!");
});

test("text and information: FIND, SEARCH, SUBSTITUTE, REPLACE, REPT, PROPER, TEXTJOIN, IS*, CHOOSE, XOR", () => {
  const cells = { A1: "Привет мир", A2: "", A3: "12", A4: "=1/0", B1: "a", B2: "", B3: "c" };
  assert.equal(value('=FIND("мир", A1)', cells), "8");
  assert.equal(value('=FIND("М", A1)', cells), "#VALUE!");
  assert.equal(value('=SEARCH("М?Р", A1)', cells), "8");
  assert.equal(value('=SEARCH("o", "foo boo", 4)'), "6");
  assert.equal(value('=SUBSTITUTE("a-b-c", "-", "+")'), "a+b+c");
  assert.equal(value('=SUBSTITUTE("a-b-c", "-", "+", 2)'), "a-b+c");
  assert.equal(value('=REPLACE("abcdef", 2, 3, "X")'), "aXef");
  assert.equal(value('=REPT("ab", 3)'), "ababab");
  assert.equal(value('=REPT("ab", 500)'), "#VALUE!");
  assert.equal(value('=PROPER("hello WORLD-wide ёлка")'), "Hello World-Wide Ёлка");
  assert.equal(value('=EXACT("a", "A")'), "FALSE");
  assert.equal(value('=TEXTJOIN(", ", TRUE, B1:B3)', cells), "a, c");
  assert.equal(value('=TEXTJOIN("-", FALSE, B1:B3, "d")', cells), "a--c-d");
  assert.equal(value("=ISBLANK(A2)", cells), "TRUE");
  assert.equal(value("=ISNUMBER(A3)", cells), "TRUE");
  assert.equal(value("=ISTEXT(A1)", cells), "TRUE");
  assert.equal(value("=ISERROR(A4)", cells), "TRUE");
  assert.equal(value('=ISNA(VLOOKUP("x", B1:B3, 1, FALSE))', cells), "TRUE");
  assert.equal(value('=CHOOSE(2, "one", "two", "three")'), "two");
  assert.equal(value('=CHOOSE(4, "one", "two", "three")'), "#VALUE!");
  assert.equal(value("=XOR(TRUE, TRUE, TRUE)"), "TRUE");
  assert.equal(value("=NOSUCH(1)"), "#NAME?");
});

test("IFS, SWITCH and IFNA evaluate only the branch they take", () => {
  const cells = { A1: "75", A2: "=A2+1" };
  assert.equal(value('=IFS(A1>=90, "A", A1>=70, "C", TRUE, "F")', cells), "C");
  assert.equal(value('=IFS(A1>100, "x")', cells), "#N/A");
  assert.equal(value('=IFS(TRUE, "ok", A2, "never")', cells), "ok");
  assert.equal(value('=SWITCH(2, 1, "one", 2, "two", "other")'), "two");
  assert.equal(value('=SWITCH("B", "a", 1, "b", 2)'), "2");
  assert.equal(value('=SWITCH(9, 1, "one", "other")'), "other");
  assert.equal(value('=SWITCH(9, 1, "one")'), "#N/A");
  assert.equal(value('=SWITCH(1, 1, "one", 2, A2)', cells), "one");
  assert.equal(value('=IFNA(MATCH("z", B1:B2, 0), "none")'), "none");
  assert.equal(value('=IFNA(1/0, "none")'), "#DIV/0!");
});

test("dates are day serials like the big spreadsheets: DATE, DATEVALUE, YEAR/MONTH/DAY, WEEKDAY, DAYS, EDATE", () => {
  const cells = { A1: "2026-12-01", A2: "=DATE(2026, 12, 1)", A3: "2024-01-31" };
  assert.equal(value("=DATE(2026, 12, 1)"), "46357");
  assert.equal(value("=DATE(1900, 3, 1)"), "61");
  assert.equal(value("=DATE(2026, 13, 1)"), value("=DATE(2027, 1, 1)"));
  assert.equal(value("=DATE(2026, 3, 0)"), value("=DATE(2026, 2, 28)"));
  assert.equal(value('=DATEVALUE("2026-12-01")'), "46357");
  assert.equal(value('=DATEVALUE("Dec 1, 2026")'), "46357");
  assert.equal(value('=DATEVALUE("soon")'), "#VALUE!");
  assert.equal(value("=YEAR(A1)", cells), "2026");
  assert.equal(value("=MONTH(A2)", cells), "12");
  assert.equal(value("=DAY(A1)", cells), "1");
  assert.equal(value("=WEEKDAY(A1)", cells), "3");
  assert.equal(value("=WEEKDAY(A1, 2)", cells), "2");
  assert.equal(value("=WEEKDAY(A1, 3)", cells), "1");
  assert.equal(value('=DAYS("2026-12-31", A1)', cells), "30");
  assert.equal(value("=DAY(EDATE(A3, 1))", cells), "29");
  assert.equal(value("=MONTH(EDATE(A3, -2))", cells), "11");
  assert.equal(value("=YEAR(EDATE(A3, -2))", cells), "2023");
  assert.ok(Number(value("=TODAY()")) > 46000);
  assert.equal(value("=YEAR(-1)"), "#NUM!");
});
