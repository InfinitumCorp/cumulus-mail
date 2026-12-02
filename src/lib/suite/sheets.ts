import { newId } from "../mail/bytes.ts";

/**
 * Cumulus Sheets: small spreadsheets kept with the mailbox settings, encrypted
 * at rest like the calendar. Cells hold text or a formula (`=SUM(A1:A5)+2`).
 * The evaluator below is pure and runs on the client; the server stores the
 * cell text as given and never evaluates it.
 */
export type SuiteSheet = {
  id: string;
  title: string;
  /** Cell key (`A1` … `Z200`, uppercase) -> raw text or formula. */
  cells: Record<string, string>;
  at: string;
};

// Sheets live inside the sealed mailbox settings row (like the calendar), so
// the caps keep that row's size in check.
export const MAX_SHEETS = 10;
export const MAX_SHEET_TITLE = 200;
export const MAX_CELLS = 400;
export const MAX_CELL_TEXT = 200;
export const SHEET_COLS = 26;
export const SHEET_ROWS = 200;
/** A range expands to at most this many cells, so one formula cannot stall a page. */
export const MAX_RANGE_CELLS = 5_000;

const CELL_KEY = /^([A-Z])([0-9]{1,3})$/;

export function newSheet(title: string, now = new Date()): SuiteSheet {
  return {
    id: newId("sheet"),
    title: cleanSheetTitle(title) || "Untitled sheet",
    cells: {},
    at: now.toISOString(),
  };
}

export function cleanSheetTitle(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\r\n\t]/g, " ").trim().slice(0, MAX_SHEET_TITLE) : "";
}

/** Normalize a typed reference (`a12`, ` A12 `) to the stored key, or null. */
export function cellKey(value: string): string | null {
  const key = value.trim().toUpperCase();
  const match = CELL_KEY.exec(key);
  if (!match) return null;
  const row = Number(match[2]);
  return row >= 1 && row <= SHEET_ROWS ? key : null;
}

export function columnLabel(col: number): string {
  return col >= 0 && col < SHEET_COLS ? String.fromCharCode(65 + col) : "";
}

export function refLabel(col: number, row: number): string {
  return `${columnLabel(col)}${row + 1}`;
}

/**
 * The cell a key press moves to from `key` (Enter: down, Tab: right, Shift reverses),
 * held inside the sheet's SHEET_COLS × SHEET_ROWS. Null for a key that is not a cell.
 */
export function moveCell(key: string, cols: number, rows: number): string | null {
  const match = CELL_KEY.exec(key);
  if (!match) return null;
  const col = Math.min(SHEET_COLS - 1, Math.max(0, match[1].charCodeAt(0) - 65 + cols));
  const row = Math.min(SHEET_ROWS, Math.max(1, Number(match[2]) + rows));
  return `${columnLabel(col)}${row}`;
}

/** Column count and row count the grid shows: at least the minimums, and every used or active cell. */
export function gridExtent(keys: Iterable<string>, minCols: number, minRows: number): { cols: number; rows: number } {
  let cols = minCols;
  let rows = minRows;
  for (const key of keys) {
    const match = CELL_KEY.exec(key);
    if (!match) continue;
    cols = Math.max(cols, match[1].charCodeAt(0) - 64);
    rows = Math.max(rows, Number(match[2]));
  }
  return { cols: Math.min(cols, SHEET_COLS), rows: Math.min(rows, SHEET_ROWS) };
}

/** Save one edit. An empty value removes the cell, so sheets stay small. */
/** Room for one more sheet; past MAX_SHEETS the server would drop the oldest on save (sanitizeSheets). */
export function canAddSheet(sheets: SuiteSheet[]): boolean {
  return sheets.length < MAX_SHEETS;
}

/**
 * Set or clear one cell. A new cell past MAX_CELLS is refused (the sheet comes back unchanged),
 * because the server keeps only MAX_CELLS and the extra one would vanish after a reload.
 */
export function withCell(sheet: SuiteSheet, key: string, value: string, now = new Date()): SuiteSheet {
  const cells = { ...sheet.cells };
  const clean = value.slice(0, MAX_CELL_TEXT);
  if (clean.trim() && !(key in cells) && Object.keys(cells).length >= MAX_CELLS) return sheet;
  if (clean.trim()) cells[key] = clean;
  else delete cells[key];
  return { ...sheet, cells, at: now.toISOString() };
}

export function withSheetTitle(sheets: SuiteSheet[], id: string, title: string, now = new Date()): SuiteSheet[] {
  const clean = cleanSheetTitle(title);
  if (!clean) return sheets;
  return sheets.map((sheet) => (sheet.id === id ? { ...sheet, title: clean, at: now.toISOString() } : sheet));
}

export function sortSheets(sheets: SuiteSheet[]): SuiteSheet[] {
  return [...sheets].sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
}

/** A settings payload as stored: drops anything the client is not allowed to invent. */
export function sanitizeSheets(value: unknown): SuiteSheet[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const sheets: SuiteSheet[] = [];
  for (const item of value) {
    const sheet = asSheet(item);
    if (!sheet || seen.has(sheet.id)) continue;
    seen.add(sheet.id);
    sheets.push(sheet);
  }
  return sheets.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0)).slice(0, MAX_SHEETS);
}

function asSheet(value: unknown): SuiteSheet | null {
  if (!value || typeof value !== "object") return null;
  const row = value as Partial<SuiteSheet>;
  if (typeof row.id !== "string" || !/^sheet-[0-9a-f]{24}$/.test(row.id)) return null;
  const at = typeof row.at === "string" && Number.isFinite(Date.parse(row.at)) ? new Date(row.at).toISOString() : new Date(0).toISOString();
  const cells: Record<string, string> = {};
  if (row.cells && typeof row.cells === "object") {
    for (const [key, text] of Object.entries(row.cells)) {
      const normalized = cellKey(key);
      if (!normalized || typeof text !== "string") continue;
      const clean = text.slice(0, MAX_CELL_TEXT);
      if (clean.trim()) cells[normalized] = clean;
      if (Object.keys(cells).length >= MAX_CELLS) break;
    }
  }
  return {
    id: row.id,
    title: cleanSheetTitle(row.title) || "Untitled sheet",
    cells,
    at,
  };
}

// ---------------------------------------------------------------------------
// Formula evaluation
// ---------------------------------------------------------------------------

export type CellValue = number | string | boolean | CellError;

export type CellError = { error: "#DIV/0!" | "#VALUE!" | "#NAME?" | "#CYCLE!" | "#NUM!" | "#N/A" | "#REF!" };

const isError = (value: unknown): value is CellError => typeof value === "object" && value !== null && "error" in value;

const err = (error: CellError["error"]): CellError => ({ error });

type Token =
  | { kind: "number"; value: number }
  | { kind: "string"; value: string }
  | { kind: "ref"; value: string }
  | { kind: "op"; value: string }
  | { kind: "name"; value: string }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }
  | { kind: "colon" };

const COMPARE_OPS = ["<=", ">=", "<>", "=", "<", ">"];

function tokenize(source: string): Token[] | null {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === " " || char === "\t") {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(char)) {
      const match = /^(\d+(\.\d+)?|\.\d+)([eE][+-]?\d+)?/.exec(source.slice(i));
      if (!match) return null;
      tokens.push({ kind: "number", value: Number(match[0]) });
      i += match[0].length;
      continue;
    }
    if (char === '"') {
      let text = "";
      i += 1;
      for (;;) {
        if (i >= source.length) return null;
        if (source[i] === '"') {
          if (source[i + 1] === '"') {
            text += '"';
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        text += source[i];
        i += 1;
      }
      tokens.push({ kind: "string", value: text.slice(0, MAX_CELL_TEXT) });
      continue;
    }
    if (char === "$" || /[A-Za-z]/.test(char)) {
      // `$A$1`, `A$1`, `$A1`: an absolute reference reads the same cell; there is no fill to keep it from moving.
      const absolute = /^\$?([A-Za-z])\$?([0-9]{1,3})(?![A-Za-z0-9_])/.exec(source.slice(i));
      if (absolute && absolute[0].includes("$")) {
        tokens.push({ kind: "ref", value: `${absolute[1]!.toUpperCase()}${absolute[2]}` });
        i += absolute[0].length;
        continue;
      }
      if (char === "$") return null;
      const match = /^[A-Za-z]+[0-9]*/.exec(source.slice(i))!;
      const word = match[0];
      const upper = word.toUpperCase();
      if (CELL_KEY.test(upper)) tokens.push({ kind: "ref", value: upper });
      else tokens.push({ kind: "name", value: upper });
      i += word.length;
      continue;
    }
    const op = COMPARE_OPS.find((candidate) => source.startsWith(candidate, i));
    if (op) {
      tokens.push({ kind: "op", value: op });
      i += op.length;
      continue;
    }
    if ("+-*/&^%".includes(char)) {
      tokens.push({ kind: "op", value: char });
      i += 1;
      continue;
    }
    if (char === "(") tokens.push({ kind: "lparen" });
    else if (char === ")") tokens.push({ kind: "rparen" });
    else if (char === ",") tokens.push({ kind: "comma" });
    else if (char === ":") tokens.push({ kind: "colon" });
    else return null;
    i += 1;
  }
  return tokens;
}

type Arg = { expr: Node } | { range: [string, string] };
type Node =
  | { kind: "literal"; value: number | string | boolean }
  | { kind: "ref"; value: string }
  | { kind: "unary"; op: string; operand: Node }
  | { kind: "binary"; op: string; left: Node; right: Node }
  | { kind: "call"; name: string; args: Arg[] };

class Parser {
  private pos = 0;
  private readonly tokens: Token[];

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  parse(): Node | null {
    const node = this.parseCompare();
    return node && this.pos === this.tokens.length ? node : null;
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private parseCompare(): Node | null {
    let left = this.parseConcat();
    if (!left) return null;
    while (this.peek()?.kind === "op" && COMPARE_OPS.includes((this.peek() as { value: string }).value)) {
      const op = (this.tokens[this.pos] as { value: string }).value;
      this.pos += 1;
      const right = this.parseConcat();
      if (!right) return null;
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseConcat(): Node | null {
    let left = this.parseTerm();
    if (!left) return null;
    while (this.peek()?.kind === "op" && (this.peek() as { value: string }).value === "&") {
      this.pos += 1;
      const right = this.parseTerm();
      if (!right) return null;
      left = { kind: "binary", op: "&", left, right };
    }
    return left;
  }

  private parseTerm(): Node | null {
    let left = this.parseFactor();
    if (!left) return null;
    for (;;) {
      const token = this.peek();
      if (token?.kind === "op" && (token.value === "+" || token.value === "-")) {
        this.pos += 1;
        const right = this.parseFactor();
        if (!right) return null;
        left = { kind: "binary", op: token.value, left, right };
        continue;
      }
      return left;
    }
  }

  private parseFactor(): Node | null {
    let left = this.parsePower();
    if (!left) return null;
    for (;;) {
      const token = this.peek();
      if (token?.kind === "op" && (token.value === "*" || token.value === "/")) {
        this.pos += 1;
        const right = this.parsePower();
        if (!right) return null;
        left = { kind: "binary", op: token.value, left, right };
        continue;
      }
      return left;
    }
  }

  /** `^` binds tighter than `*` and reads left to right, as the big spreadsheets do: 2^3^2 is 64. */
  private parsePower(): Node | null {
    let left = this.parseUnary();
    if (!left) return null;
    while (this.peek()?.kind === "op" && (this.peek() as { value: string }).value === "^") {
      this.pos += 1;
      const right = this.parseUnary();
      if (!right) return null;
      left = { kind: "binary", op: "^", left, right };
    }
    return left;
  }

  /** A sign binds tighter than `^`, so -2^2 is 4 like the big spreadsheets. */
  private parseUnary(): Node | null {
    const token = this.peek();
    if (token?.kind === "op" && (token.value === "-" || token.value === "+")) {
      this.pos += 1;
      const operand = this.parseUnary();
      return operand ? { kind: "unary", op: token.value, operand } : null;
    }
    return this.parsePercent();
  }

  /** `10%` is 0.1. */
  private parsePercent(): Node | null {
    let node = this.parsePrimary();
    while (node && this.peek()?.kind === "op" && (this.peek() as { value: string }).value === "%") {
      this.pos += 1;
      node = { kind: "binary", op: "/", left: node, right: { kind: "literal", value: 100 } };
    }
    return node;
  }

  private parsePrimary(): Node | null {
    const token = this.tokens[this.pos];
    if (!token) return null;
    if (token.kind === "number" || token.kind === "string") {
      this.pos += 1;
      return { kind: "literal", value: token.value };
    }
    if (token.kind === "ref") {
      this.pos += 1;
      return { kind: "ref", value: token.value };
    }
    if (token.kind === "lparen") {
      this.pos += 1;
      const inner = this.parseCompare();
      if (!inner || this.peek()?.kind !== "rparen") return null;
      this.pos += 1;
      return inner;
    }
    if (token.kind === "name") {
      if ((token.value === "TRUE" || token.value === "FALSE") && this.tokens[this.pos + 1]?.kind !== "lparen") {
        this.pos += 1;
        return { kind: "literal", value: token.value === "TRUE" };
      }
      this.pos += 1;
      if (this.peek()?.kind !== "lparen") return null;
      this.pos += 1;
      const args: Arg[] = [];
      if (this.peek()?.kind !== "rparen") {
        for (;;) {
          const arg = this.parseArg();
          if (!arg) return null;
          args.push(arg);
          if (this.peek()?.kind === "comma") {
            this.pos += 1;
            continue;
          }
          break;
        }
      }
      if (this.peek()?.kind !== "rparen") return null;
      this.pos += 1;
      return { kind: "call", name: token.value, args };
    }
    return null;
  }

  private parseArg(): Arg | null {
    const token = this.tokens[this.pos];
    if (token?.kind === "ref") {
      const after = this.tokens[this.pos + 1];
      const to = this.tokens[this.pos + 2];
      if (after?.kind === "colon" && to?.kind === "ref") {
        this.pos += 3;
        return { range: [token.value, to.value] };
      }
    }
    const expr = this.parseCompare();
    return expr ? { expr } : null;
  }
}

function toNumber(value: CellValue): number | CellError {
  if (isError(value)) return value;
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  const text = value.trim();
  if (!text) return 0;
  const number = Number(text.replace(/,/g, ""));
  return Number.isFinite(number) ? number : err("#VALUE!");
}

function numbersOf(values: CellValue[]): number[] | CellError {
  const out: number[] = [];
  for (const value of values) {
    if (isError(value)) return value;
    if (typeof value === "number") out.push(value);
    else if (typeof value === "boolean") out.push(value ? 1 : 0);
    else if (value.trim() && Number.isFinite(Number(value))) out.push(Number(value));
  }
  return out;
}

function compareValues(left: CellValue, right: CellValue): number | CellError {
  if (isError(left)) return left;
  if (isError(right)) return right;
  // Like the big spreadsheets: text ignores case, and across types numbers < text < TRUE/FALSE.
  const rank = (value: CellValue) => (typeof value === "number" ? 0 : typeof value === "string" ? 1 : 2);
  if (typeof left === "string" && left === "" && typeof right !== "string") left = typeof right === "boolean" ? false : 0;
  if (typeof right === "string" && right === "" && typeof left !== "string") right = typeof left === "boolean" ? false : 0;
  if (rank(left) !== rank(right)) return rank(left) < rank(right) ? -1 : 1;
  if (typeof left === "string" && typeof right === "string") {
    const a = left.toLowerCase();
    const b = right.toLowerCase();
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const a = toNumber(left);
  const b = toNumber(right);
  if (isError(a)) return a;
  if (isError(b)) return b;
  return a < b ? -1 : a > b ? 1 : 0;
}

function callFunction(name: string, args: Arg[], lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  const evaluateArg = (arg: Arg): CellValue[] | CellError => {
    if ("range" in arg) return expandRange(arg.range, lookup);
    const value = evaluateNode(arg.expr, lookup, visiting);
    return isError(value) ? value : [value];
  };
  // `numeric`: the aggregates skip TRUE/FALSE cells inside a range (SUM(A1:A3)), but count a TRUE typed as an argument.
  const collect = (numeric = false): CellValue[] | CellError => {
    const out: CellValue[] = [];
    for (const arg of args) {
      const values = evaluateArg(arg);
      if (isError(values)) return values;
      out.push(...(numeric && "range" in arg ? values.filter((value) => typeof value !== "boolean") : values));
    }
    return out;
  };
  switch (name) {
    case "SUM": {
      const values = collect(true);
      if (isError(values)) return values;
      const numbers = numbersOf(values);
      if (isError(numbers)) return numbers;
      return finish(numbers.reduce((total, value) => total + value, 0));
    }
    case "AVERAGE": {
      const values = collect(true);
      if (isError(values)) return values;
      const numbers = numbersOf(values);
      if (isError(numbers)) return numbers;
      if (!numbers.length) return err("#DIV/0!");
      return finish(numbers.reduce((total, value) => total + value, 0) / numbers.length);
    }
    case "MIN":
    case "MAX": {
      const values = collect(true);
      if (isError(values)) return values;
      const numbers = numbersOf(values);
      if (isError(numbers)) return numbers;
      if (!numbers.length) return 0;
      return name === "MIN" ? Math.min(...numbers) : Math.max(...numbers);
    }
    case "COUNT": {
      const values = collect(true);
      if (isError(values)) return values;
      const numbers = numbersOf(values);
      if (isError(numbers)) return numbers;
      return numbers.length;
    }
    case "ABS": {
      if (args.length !== 1) return err("#VALUE!");
      const values = evaluateArg(args[0]!);
      if (isError(values)) return values;
      const number = toNumber(values[0] ?? 0);
      return isError(number) ? number : Math.abs(number);
    }
    case "ROUND": {
      if (args.length < 1 || args.length > 2) return err("#VALUE!");
      const values = evaluateArg(args[0]!);
      if (isError(values)) return values;
      const number = toNumber(values[0] ?? 0);
      if (isError(number)) return number;
      let digits = 0;
      if (args[1]) {
        const places = evaluateArg(args[1]);
        if (isError(places)) return places;
        const value = toNumber(places[0] ?? 0);
        if (isError(value)) return value;
        digits = Math.trunc(value);
      }
      const factor = 10 ** Math.min(Math.max(digits, -15), 15);
      // Half away from zero (ROUND(-2.5, 0) is -3), and 1.005 is taken as typed, not as its binary neighbour.
      const scaled = Number((Math.abs(number) * factor).toPrecision(15));
      return finish((Math.sign(number) * Math.round(scaled)) / factor);
    }
    default:
      return callMoreFunctions(name, args, evaluateArg, collect);
  }
}

type ArgValues = (arg: Arg) => CellValue[] | CellError;

/** The first value of one argument (a range gives its top-left cell). */
function scalarOf(values: CellValue[] | CellError): CellValue {
  return isError(values) ? values : (values[0] ?? "");
}

/** Text functions, logic, more maths and the conditional aggregates. Unknown names are #NAME?. */
function callMoreFunctions(name: string, args: Arg[], evaluateArg: ArgValues, collect: (numeric?: boolean) => CellValue[] | CellError): CellValue {
  const scalar = (index: number): CellValue => (args[index] ? scalarOf(evaluateArg(args[index]!)) : "");
  const number = (index: number): number | CellError => toNumber(scalar(index));
  const arity = (min: number, max: number) => args.length >= min && args.length <= max;
  switch (name) {
    case "PRODUCT":
    case "MEDIAN": {
      const values = collect(true);
      if (isError(values)) return values;
      const numbers = numbersOf(values);
      if (isError(numbers)) return numbers;
      if (name === "PRODUCT") return finish(numbers.reduce((total, value) => total * value, numbers.length ? 1 : 0));
      if (!numbers.length) return err("#NUM!");
      const sorted = [...numbers].sort((a, b) => a - b);
      const mid = Math.floor(sorted.length / 2);
      return sorted.length % 2 ? sorted[mid]! : finish((sorted[mid - 1]! + sorted[mid]!) / 2);
    }
    case "COUNTA":
    case "COUNTBLANK": {
      const values = collect();
      if (isError(values)) return values;
      const filled = values.filter((value) => isError(value) || typeof value !== "string" || value !== "").length;
      return name === "COUNTA" ? filled : values.length - filled;
    }
    case "MOD": {
      if (!arity(2, 2)) return err("#VALUE!");
      const a = number(0);
      const b = number(1);
      if (isError(a)) return a;
      if (isError(b)) return b;
      if (b === 0) return err("#DIV/0!");
      return finish(a - b * Math.floor(a / b));
    }
    case "POWER": {
      if (!arity(2, 2)) return err("#VALUE!");
      const a = number(0);
      const b = number(1);
      if (isError(a)) return a;
      if (isError(b)) return b;
      return finish(a ** b);
    }
    case "SQRT":
    case "INT": {
      if (!arity(1, 1)) return err("#VALUE!");
      const a = number(0);
      if (isError(a)) return a;
      if (name === "INT") return Math.floor(a);
      return a < 0 ? err("#NUM!") : finish(Math.sqrt(a));
    }
    case "ROUNDUP":
    case "ROUNDDOWN": {
      if (!arity(1, 2)) return err("#VALUE!");
      const a = number(0);
      if (isError(a)) return a;
      const places = args[1] ? number(1) : 0;
      if (isError(places)) return places;
      const factor = 10 ** Math.min(Math.max(Math.trunc(places), -15), 15);
      const scaled = Math.abs(a) * factor;
      // Away from zero (up) or toward zero (down), like the big spreadsheets; the epsilon absorbs 0.1+0.2.
      const rounded = name === "ROUNDUP" ? Math.ceil(scaled - 1e-9) : Math.floor(scaled + 1e-9);
      return finish((Math.sign(a) * rounded) / factor);
    }
    case "AND":
    case "OR": {
      const values = collect();
      if (isError(values)) return values;
      const counted = values.filter((value) => !(typeof value === "string" && value.trim() === ""));
      if (!counted.length) return err("#VALUE!");
      return name === "AND" ? counted.every(truthy) : counted.some(truthy);
    }
    case "NOT": {
      if (!arity(1, 1)) return err("#VALUE!");
      const value = scalar(0);
      return isError(value) ? value : !truthy(value);
    }
    case "CONCAT":
    case "CONCATENATE": {
      const values = collect();
      if (isError(values)) return values;
      const bad = values.find(isError);
      if (bad) return bad;
      return values.map(display).join("").slice(0, MAX_CELL_TEXT);
    }
    case "LEN":
    case "UPPER":
    case "LOWER":
    case "TRIM": {
      if (!arity(1, 1)) return err("#VALUE!");
      const value = scalar(0);
      if (isError(value)) return value;
      const text = display(value);
      if (name === "LEN") return [...text].length;
      if (name === "UPPER") return text.toUpperCase();
      if (name === "LOWER") return text.toLowerCase();
      return text.trim().replace(/ {2,}/g, " ");
    }
    case "LEFT":
    case "RIGHT":
    case "MID": {
      if (name === "MID" ? !arity(3, 3) : !arity(1, 2)) return err("#VALUE!");
      const value = scalar(0);
      if (isError(value)) return value;
      const chars = [...display(value)];
      if (name === "MID") {
        const start = number(1);
        const length = number(2);
        if (isError(start)) return start;
        if (isError(length)) return length;
        if (start < 1 || length < 0) return err("#VALUE!");
        return chars.slice(Math.trunc(start) - 1, Math.trunc(start) - 1 + Math.trunc(length)).join("");
      }
      const count = args[1] ? number(1) : 1;
      if (isError(count)) return count;
      if (count < 0) return err("#VALUE!");
      const n = Math.trunc(count);
      return name === "LEFT" ? chars.slice(0, n).join("") : n === 0 ? "" : chars.slice(-n).join("");
    }
    case "SUMIF":
    case "COUNTIF":
    case "AVERAGEIF": {
      if (name === "COUNTIF" ? !arity(2, 2) : !arity(2, 3)) return err("#VALUE!");
      const range = evaluateArg(args[0]!);
      if (isError(range)) return range;
      const criterion = scalar(1);
      if (isError(criterion)) return criterion;
      const totals = args[2] ? evaluateArg(args[2]) : range;
      if (isError(totals)) return totals;
      let sum = 0;
      let count = 0;
      range.forEach((value, index) => {
        if (!matchesCriterion(value, criterion)) return;
        if (name === "COUNTIF") {
          count += 1;
          return;
        }
        const total = totals[index];
        if (typeof total === "number") {
          sum += total;
          count += 1;
        } else if (typeof total === "string" && total.trim() && Number.isFinite(Number(total))) {
          sum += Number(total);
          count += 1;
        }
      });
      if (name === "COUNTIF") return count;
      if (name === "SUMIF") return finish(sum);
      return count ? finish(sum / count) : err("#DIV/0!");
    }
    case "VLOOKUP":
    case "HLOOKUP":
    case "INDEX":
    case "MATCH":
      return callLookup(name, args, evaluateArg, number);
    case "SUMIFS":
    case "COUNTIFS":
    case "AVERAGEIFS": {
      // SUMIFS(totals, range1, criterion1, …) / COUNTIFS(range1, criterion1, …): every pair must match.
      const first = name === "COUNTIFS" ? 0 : 1;
      if (args.length < first + 2 || (args.length - first) % 2 !== 0) return err("#VALUE!");
      const totals = first ? evaluateArg(args[0]!) : null;
      if (totals && isError(totals)) return totals;
      const pairs: Array<{ range: CellValue[]; criterion: CellValue }> = [];
      for (let index = first; index < args.length; index += 2) {
        const range = evaluateArg(args[index]!);
        if (isError(range)) return range;
        const criterion = scalar(index + 1);
        if (isError(criterion)) return criterion;
        pairs.push({ range, criterion });
      }
      const size = totals ? totals.length : pairs[0]!.range.length;
      if (pairs.some((pair) => pair.range.length !== size)) return err("#VALUE!");
      let sum = 0;
      let count = 0;
      for (let index = 0; index < size; index += 1) {
        if (!pairs.every((pair) => matchesCriterion(pair.range[index]!, pair.criterion))) continue;
        if (!totals) {
          count += 1;
          continue;
        }
        const total = totals[index];
        const value = typeof total === "number" ? total : typeof total === "string" && total.trim() && Number.isFinite(Number(total)) ? Number(total) : null;
        if (value === null) continue;
        sum += value;
        count += 1;
      }
      if (name === "COUNTIFS") return count;
      if (name === "SUMIFS") return finish(sum);
      return count ? finish(sum / count) : err("#DIV/0!");
    }
    default:
      return callExtraFunctions(name, args, evaluateArg, collect, scalar, number);
  }
}

/** Maths, statistics, text and information functions beyond the core set. Unknown names are #NAME?. */
function callExtraFunctions(
  name: string,
  args: Arg[],
  evaluateArg: ArgValues,
  collect: (numeric?: boolean) => CellValue[] | CellError,
  scalar: (index: number) => CellValue,
  number: (index: number) => number | CellError,
): CellValue {
  const arity = (min: number, max: number) => args.length >= min && args.length <= max;
  const numbers = (): number[] | CellError => {
    const values = collect(true);
    return isError(values) ? values : numbersOf(values);
  };
  switch (name) {
    case "PI":
      return args.length ? err("#VALUE!") : Math.PI;
    case "SIGN":
    case "EXP":
    case "LN":
    case "LOG10": {
      if (!arity(1, 1)) return err("#VALUE!");
      const a = number(0);
      if (isError(a)) return a;
      if (name === "SIGN") return Math.sign(a);
      if (name === "EXP") return finish(Math.exp(a));
      if (a <= 0) return err("#NUM!");
      return finish(name === "LN" ? Math.log(a) : Math.log10(a));
    }
    case "LOG": {
      if (!arity(1, 2)) return err("#VALUE!");
      const a = number(0);
      const base = args[1] ? number(1) : 10;
      if (isError(a)) return a;
      if (isError(base)) return base;
      if (a <= 0 || base <= 0 || base === 1) return err(base === 1 ? "#DIV/0!" : "#NUM!");
      return finish(Math.log(a) / Math.log(base));
    }
    case "TRUNC": {
      if (!arity(1, 2)) return err("#VALUE!");
      const a = number(0);
      const places = args[1] ? number(1) : 0;
      if (isError(a)) return a;
      if (isError(places)) return places;
      const factor = 10 ** Math.min(Math.max(Math.trunc(places), -15), 15);
      return finish(Math.trunc(Number((a * factor).toPrecision(15))) / factor);
    }
    case "CEILING":
    case "FLOOR": {
      if (!arity(1, 2)) return err("#VALUE!");
      const a = number(0);
      if (isError(a)) return a;
      const step = args[1] ? number(1) : Math.sign(a) || 1;
      if (isError(step)) return step;
      if (step === 0) return 0;
      if (a > 0 && step < 0) return err("#NUM!");
      // Multiples of `step`, away from zero (CEILING) or toward it (FLOOR); the epsilon absorbs 0.1+0.2.
      const ratio = Number((a / step).toPrecision(15));
      return finish((name === "CEILING" ? Math.ceil(ratio) : Math.floor(ratio)) * step);
    }
    case "LARGE":
    case "SMALL": {
      if (!arity(2, 2)) return err("#VALUE!");
      const values = evaluateArg(args[0]!);
      if (isError(values)) return values;
      const list = numbersOf(values.filter((value) => typeof value !== "boolean"));
      if (isError(list)) return list;
      const k = number(1);
      if (isError(k)) return k;
      const index = Math.ceil(k) - 1;
      if (index < 0 || index >= list.length) return err("#NUM!");
      const sorted = [...list].sort((x, y) => (name === "LARGE" ? y - x : x - y));
      return sorted[index]!;
    }
    case "STDEV":
    case "VAR":
    case "STDEVP":
    case "VARP": {
      const list = numbers();
      if (isError(list)) return list;
      const sample = name === "STDEV" || name === "VAR";
      if (list.length < (sample ? 2 : 1)) return err("#DIV/0!");
      const mean = list.reduce((total, value) => total + value, 0) / list.length;
      const squares = list.reduce((total, value) => total + (value - mean) ** 2, 0);
      const variance = squares / (list.length - (sample ? 1 : 0));
      return finish(name.startsWith("VAR") ? variance : Math.sqrt(variance));
    }
    default:
      return callTextFunctions(name, args, evaluateArg, collect, scalar, number);
  }
}

function callTextFunctions(
  name: string,
  args: Arg[],
  evaluateArg: ArgValues,
  collect: (numeric?: boolean) => CellValue[] | CellError,
  scalar: (index: number) => CellValue,
  number: (index: number) => number | CellError,
): CellValue {
  const arity = (min: number, max: number) => args.length >= min && args.length <= max;
  const text = (index: number): string | CellError => {
    const value = scalar(index);
    return isError(value) ? value : display(value);
  };
  const cap = (value: string) => value.slice(0, MAX_CELL_TEXT);
  switch (name) {
    case "ISBLANK":
    case "ISNUMBER":
    case "ISTEXT":
    case "ISLOGICAL":
    case "ISERROR":
    case "ISNA": {
      if (!arity(1, 1)) return err("#VALUE!");
      const value = scalar(0);
      if (name === "ISERROR") return isError(value);
      if (name === "ISNA") return isError(value) && value.error === "#N/A";
      if (name === "ISBLANK") return value === "";
      if (name === "ISNUMBER") return typeof value === "number";
      if (name === "ISLOGICAL") return typeof value === "boolean";
      return typeof value === "string" && value !== "";
    }
    case "EXACT": {
      if (!arity(2, 2)) return err("#VALUE!");
      const a = text(0);
      const b = text(1);
      if (isError(a)) return a;
      if (isError(b)) return b;
      return a === b;
    }
    case "PROPER": {
      if (!arity(1, 1)) return err("#VALUE!");
      const value = text(0);
      if (isError(value)) return value;
      return value.toLowerCase().replace(/(^|[^\p{L}])(\p{L})/gu, (_, before: string, letter: string) => before + letter.toUpperCase());
    }
    case "REPT": {
      if (!arity(2, 2)) return err("#VALUE!");
      const value = text(0);
      const times = number(1);
      if (isError(value)) return value;
      if (isError(times)) return times;
      if (times < 0) return err("#VALUE!");
      if (value.length * Math.trunc(times) > MAX_CELL_TEXT) return err("#VALUE!");
      return value.repeat(Math.trunc(times));
    }
    case "FIND":
    case "SEARCH": {
      // FIND is case-sensitive with no wildcards; SEARCH ignores case and takes * and ?. 1-based, #VALUE! if absent.
      if (!arity(2, 3)) return err("#VALUE!");
      const needle = text(0);
      const haystack = text(1);
      const start = args[2] ? number(2) : 1;
      if (isError(needle)) return needle;
      if (isError(haystack)) return haystack;
      if (isError(start)) return start;
      const chars = [...haystack];
      const from = Math.trunc(start) - 1;
      if (from < 0 || from > chars.length) return err("#VALUE!");
      const rest = chars.slice(from).join("");
      let at = -1;
      if (name === "FIND") at = rest.indexOf(needle);
      else {
        const pattern = wildcard(needle).source.replace(/^\^|\$$/g, "");
        at = rest.search(new RegExp(pattern, "iu"));
      }
      if (at < 0) return err("#VALUE!");
      return from + [...rest.slice(0, at)].length + 1;
    }
    case "SUBSTITUTE": {
      if (!arity(3, 4)) return err("#VALUE!");
      const value = text(0);
      const from = text(1);
      const to = text(2);
      if (isError(value)) return value;
      if (isError(from)) return from;
      if (isError(to)) return to;
      if (!from) return value;
      if (!args[3]) return cap(value.split(from).join(to));
      const nth = number(3);
      if (isError(nth)) return nth;
      if (nth < 1) return err("#VALUE!");
      const parts = value.split(from);
      const index = Math.trunc(nth);
      if (index >= parts.length) return value;
      return cap(parts.slice(0, index).join(from) + to + parts.slice(index).join(from));
    }
    case "REPLACE": {
      if (!arity(4, 4)) return err("#VALUE!");
      const value = text(0);
      const start = number(1);
      const length = number(2);
      const insert = text(3);
      if (isError(value)) return value;
      if (isError(start)) return start;
      if (isError(length)) return length;
      if (isError(insert)) return insert;
      if (start < 1 || length < 0) return err("#VALUE!");
      const chars = [...value];
      chars.splice(Math.trunc(start) - 1, Math.trunc(length), insert);
      return cap(chars.join(""));
    }
    case "TEXTJOIN": {
      // TEXTJOIN(delimiter, ignore_empty, value1, …)
      if (args.length < 3) return err("#VALUE!");
      const delimiter = text(0);
      const ignore = scalar(1);
      if (isError(delimiter)) return delimiter;
      if (isError(ignore)) return ignore;
      const values: CellValue[] = [];
      for (const arg of args.slice(2)) {
        const part = evaluateArg(arg);
        if (isError(part)) return part;
        values.push(...part);
      }
      const bad = values.find(isError);
      if (bad) return bad;
      const parts = values.map(display).filter((part) => !(truthy(ignore) && part === ""));
      return cap(parts.join(delimiter));
    }
    case "CHOOSE": {
      if (args.length < 2) return err("#VALUE!");
      const index = number(0);
      if (isError(index)) return index;
      const pick = Math.trunc(index);
      if (pick < 1 || pick >= args.length) return err("#VALUE!");
      return scalar(pick);
    }
    case "XOR": {
      const values = collect();
      if (isError(values)) return values;
      const counted = values.filter((value) => !(typeof value === "string" && value.trim() === ""));
      if (!counted.length) return err("#VALUE!");
      return counted.filter(truthy).length % 2 === 1;
    }
    default:
      return callDateFunctions(name, args, scalar, number);
  }
}

/** A range argument's cells as rows, or null when the argument is not a range. */
function rangeRows(arg: Arg | undefined, evaluateArg: ArgValues): CellValue[][] | CellError | null {
  if (!arg || !("range" in arg)) return null;
  const from = parseCell(arg.range[0]);
  const to = parseCell(arg.range[1]);
  if (!from || !to) return err("#VALUE!");
  const width = Math.abs(to.col - from.col) + 1;
  const values = evaluateArg(arg);
  if (isError(values)) return values;
  const rows: CellValue[][] = [];
  for (let index = 0; index < values.length; index += width) rows.push(values.slice(index, index + width));
  return rows;
}

/** Equal for a lookup: numbers by value, text without case, TRUE/FALSE as themselves. */
function sameValue(a: CellValue, b: CellValue): boolean {
  if (isError(a) || isError(b)) return false;
  const compared = compareValues(a, b);
  return !isError(compared) && compared === 0 && (typeof a === "string") === (typeof b === "string");
}

/**
 * The position (0-based) of `target` in `list`: exact (`mode` 0), or for a sorted list the last item
 * not past it (`mode` 1) / the last not before it in a descending list (`mode` -1). -1 when absent.
 */
function findIn(list: CellValue[], target: CellValue, mode: number): number {
  if (mode === 0) {
    if (typeof target === "string" && /[*?~]/.test(target)) {
      return list.findIndex((value) => typeof value === "string" && matchesCriterion(value, target));
    }
    return list.findIndex((value) => sameValue(value, target));
  }
  let found = -1;
  for (let index = 0; index < list.length; index += 1) {
    const value = list[index]!;
    if (typeof value === "string" && value === "") continue;
    const compared = compareValues(value, target);
    if (isError(compared)) continue;
    if (mode > 0 ? compared <= 0 : compared >= 0) found = index;
    else break;
  }
  return found;
}

/** VLOOKUP, HLOOKUP, INDEX and MATCH, like the big spreadsheets (approximate match on by default for V/HLOOKUP). */
function callLookup(name: string, args: Arg[], evaluateArg: ArgValues, number: (index: number) => number | CellError): CellValue {
  if (name === "INDEX") {
    if (args.length < 2 || args.length > 3) return err("#VALUE!");
    const rows = rangeRows(args[0], evaluateArg);
    if (rows === null) return err("#VALUE!");
    if (isError(rows)) return rows;
    let row = number(1);
    if (isError(row)) return row;
    let col = args[2] ? number(2) : 1;
    if (isError(col)) return col;
    row = Math.trunc(row);
    col = Math.trunc(col);
    // One row or one column: the single index walks along it.
    if (!args[2] && rows.length === 1 && rows[0]!.length > 1) [row, col] = [1, row];
    if (row < 1 || col < 1 || row > rows.length || col > rows[0]!.length) return err("#REF!");
    return rows[row - 1]![col - 1]!;
  }
  if (name === "MATCH") {
    if (args.length < 2 || args.length > 3) return err("#VALUE!");
    const target = scalarOf(evaluateArg(args[0]!));
    if (isError(target)) return target;
    const rows = rangeRows(args[1], evaluateArg);
    if (rows === null) return err("#VALUE!");
    if (isError(rows)) return rows;
    if (rows.length > 1 && rows[0]!.length > 1) return err("#N/A");
    const mode = args[2] ? number(2) : 1;
    if (isError(mode)) return mode;
    const found = findIn(rows.flat(), target, Math.sign(Math.trunc(mode)));
    return found < 0 ? err("#N/A") : found + 1;
  }
  // VLOOKUP(value, range, column, [sorted]) / HLOOKUP(value, range, row, [sorted])
  if (args.length < 3 || args.length > 4) return err("#VALUE!");
  const target = scalarOf(evaluateArg(args[0]!));
  if (isError(target)) return target;
  const rows = rangeRows(args[1], evaluateArg);
  if (rows === null) return err("#VALUE!");
  if (isError(rows)) return rows;
  const at = number(2);
  if (isError(at)) return at;
  const index = Math.trunc(at);
  let sorted = true;
  if (args[3]) {
    const flag = scalarOf(evaluateArg(args[3]));
    if (isError(flag)) return flag;
    sorted = truthy(flag);
  }
  const vertical = name === "VLOOKUP";
  const keys = vertical ? rows.map((row) => row[0]!) : rows[0]!;
  const span = vertical ? rows[0]!.length : rows.length;
  if (index < 1) return err("#VALUE!");
  if (index > span) return err("#REF!");
  const found = findIn(keys, target, sorted ? 1 : 0);
  if (found < 0) return err("#N/A");
  return vertical ? rows[found]![index - 1]! : rows[index - 1]![found]!;
}

/**
 * The criterion of SUMIF / COUNTIF / AVERAGEIF: a number or text to equal, or text that starts with
 * a comparison (">5", "<>done", "=").
 */
export function matchesCriterion(value: CellValue, criterion: CellValue): boolean {
  if (isError(value) || isError(criterion)) return false;
  let op = "=";
  let target: CellValue = criterion;
  if (typeof criterion === "string") {
    const found = COMPARE_OPS.find((candidate) => criterion.startsWith(candidate));
    if (found) {
      op = found;
      target = criterion.slice(found.length);
    }
    const text = (target as string).trim();
    if (text && Number.isFinite(Number(text))) target = Number(text);
  }
  if (typeof target === "number") {
    const own = typeof value === "number" ? value : typeof value === "string" && value.trim() && Number.isFinite(Number(value)) ? Number(value) : null;
    if (own === null) return op === "<>";
    return compareWith(op, own < target ? -1 : own > target ? 1 : 0);
  }
  const left = display(value).toLowerCase();
  const right = display(target).toLowerCase();
  if (op === "=" || op === "<>") {
    const same = typeof target === "string" && typeof value === "string" && /[*?~]/.test(right) ? wildcard(right).test(left) : left === right;
    return same === (op === "=");
  }
  return compareWith(op, left < right ? -1 : left > right ? 1 : 0);
}

/** A COUNTIF pattern: `*` any run, `?` one character, `~*` / `~?` / `~~` the character itself. */
function wildcard(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
    if (char === "~" && i + 1 < pattern.length && "*?~".includes(pattern[i + 1]!)) {
      source += escapeRegex(pattern[i + 1]!);
      i += 1;
    } else if (char === "*") source += "[\\s\\S]*";
    else if (char === "?") source += "[\\s\\S]";
    else source += escapeRegex(char);
  }
  return new RegExp(`^${source}$`, "u");
}

function escapeRegex(text: string): string {
  // Only regex syntax characters: the `u` flag refuses an escaped `-` or `/`.
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compareWith(op: string, compared: number): boolean {
  switch (op) {
    case "=": return compared === 0;
    case "<>": return compared !== 0;
    case "<": return compared < 0;
    case "<=": return compared <= 0;
    case ">": return compared > 0;
    default: return compared >= 0;
  }
}

function truthy(value: CellValue): boolean {
  if (isError(value)) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  const text = value.trim().toLowerCase();
  return text === "true" || (text !== "false" && text !== "" && toNumber(value) !== 0 && !Number.isNaN(Number(text)));
}

/** IF keeps the branch it does not take unevaluated, so it is handled in the walker. */
function evaluateNode(node: Node, lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  switch (node.kind) {
    case "literal":
      return node.value;
    case "ref":
      return lookup(node.value);
    case "unary": {
      const value = toNumber(evaluateNode(node.operand, lookup, visiting));
      return isError(value) ? value : finish(node.op === "+" ? value : -value);
    }
    case "call": {
      if (node.name === "IF") return evaluateIf(node.args, lookup, visiting);
      if (node.name === "IFERROR") return evaluateIfError(node.args, lookup, visiting);
      if (node.name === "IFNA") return evaluateIfError(node.args, lookup, visiting, "#N/A");
      if (node.name === "IFS") return evaluateIfs(node.args, lookup, visiting);
      if (node.name === "SWITCH") return evaluateSwitch(node.args, lookup, visiting);
      return callFunction(node.name, node.args, lookup, visiting);
    }
    case "binary": {
      if (node.op === "&") {
        const left = evaluateNode(node.left, lookup, visiting);
        if (isError(left)) return left;
        const right = evaluateNode(node.right, lookup, visiting);
        if (isError(right)) return right;
        return `${display(left)}${display(right)}`;
      }
      if (COMPARE_OPS.includes(node.op)) {
        const left = evaluateNode(node.left, lookup, visiting);
        if (isError(left)) return left;
        const right = evaluateNode(node.right, lookup, visiting);
        if (isError(right)) return right;
        const compared = compareValues(left, right);
        if (isError(compared)) return compared;
        switch (node.op) {
          case "=": return compared === 0;
          case "<>": return compared !== 0;
          case "<": return compared < 0;
          case "<=": return compared <= 0;
          case ">": return compared > 0;
          default: return compared >= 0;
        }
      }
      const left = toNumber(evaluateNode(node.left, lookup, visiting));
      if (isError(left)) return left;
      const right = toNumber(evaluateNode(node.right, lookup, visiting));
      if (isError(right)) return right;
      switch (node.op) {
        case "+": return finish(left + right);
        case "-": return finish(left - right);
        case "*": return finish(left * right);
        case "^":
          if (left === 0 && right < 0) return err("#DIV/0!");
          if (left === 0 && right === 0) return err("#NUM!");
          return finish(left ** right);
        default:
          if (right === 0) return err("#DIV/0!");
          return finish(left / right);
      }
    }
  }
}

function evaluateIf(args: Arg[], lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  if (args.length < 2 || args.length > 3) return err("#VALUE!");
  const condition = "range" in args[0]! ? err("#VALUE!") : evaluateNode(args[0]!.expr, lookup, visiting);
  if (isError(condition)) return condition;
  if (!truthy(condition)) {
    if (!args[2]) return false;
    return "range" in args[2] ? err("#VALUE!") : evaluateNode(args[2].expr, lookup, visiting);
  }
  return "range" in args[1]! ? err("#VALUE!") : evaluateNode(args[1]!.expr, lookup, visiting);
}

/** IFERROR(value, fallback): the fallback is only evaluated when needed. A cycle is never hidden. */
/** One argument, evaluated only when reached (IFS and SWITCH skip the branches they do not take). */
function lazyArg(arg: Arg, lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  return "range" in arg ? err("#VALUE!") : evaluateNode(arg.expr, lookup, visiting);
}

/** IFS(test1, value1, test2, value2, …): the value of the first true test; #N/A when none is. */
function evaluateIfs(args: Arg[], lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  if (args.length < 2 || args.length % 2) return err("#VALUE!");
  for (let index = 0; index < args.length; index += 2) {
    const test = lazyArg(args[index]!, lookup, visiting);
    if (isError(test)) return test;
    if (truthy(test)) return lazyArg(args[index + 1]!, lookup, visiting);
  }
  return err("#N/A");
}

/** SWITCH(value, case1, result1, …, [default]): the result of the first equal case, else the default or #N/A. */
function evaluateSwitch(args: Arg[], lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  if (args.length < 3) return err("#VALUE!");
  const subject = lazyArg(args[0]!, lookup, visiting);
  if (isError(subject)) return subject;
  const pairs = args.length - 1;
  for (let index = 1; index + 1 < args.length; index += 2) {
    const candidate = lazyArg(args[index]!, lookup, visiting);
    if (isError(candidate)) return candidate;
    if (sameValue(subject, candidate)) return lazyArg(args[index + 1]!, lookup, visiting);
  }
  return pairs % 2 ? lazyArg(args[args.length - 1]!, lookup, visiting) : err("#N/A");
}

function evaluateIfError(args: Arg[], lookup: (key: string) => CellValue, visiting: Set<string>, only?: CellError["error"]): CellValue {
  if (args.length < 1 || args.length > 2) return err("#VALUE!");
  const first = "range" in args[0]! ? err("#VALUE!") : evaluateNode(args[0]!.expr, lookup, visiting);
  if (!isError(first) || first.error === "#CYCLE!" || (only && first.error !== only)) return first;
  if (!args[1]) return "";
  return "range" in args[1] ? err("#VALUE!") : evaluateNode(args[1].expr, lookup, visiting);
}

function expandRange(range: [string, string], lookup: (key: string) => CellValue): CellValue[] | CellError {
  const from = parseCell(range[0]);
  const to = parseCell(range[1]);
  if (!from || !to) return err("#VALUE!");
  const colFrom = Math.min(from.col, to.col);
  const colTo = Math.max(from.col, to.col);
  const rowFrom = Math.min(from.row, to.row);
  const rowTo = Math.max(from.row, to.row);
  if ((colTo - colFrom + 1) * (rowTo - rowFrom + 1) > MAX_RANGE_CELLS) return err("#NUM!");
  const values: CellValue[] = [];
  for (let row = rowFrom; row <= rowTo; row += 1) {
    for (let col = colFrom; col <= colTo; col += 1) {
      // parseCell's row is the 1-based sheet row, not refLabel's 0-based index.
      values.push(lookup(`${columnLabel(col)}${row}`));
    }
  }
  return values;
}

function parseCell(key: string): { col: number; row: number } | null {
  const match = CELL_KEY.exec(key);
  if (!match) return null;
  return { col: match[1]!.charCodeAt(0) - 65, row: Number(match[2]) };
}

/** Trim float noise the way a spreadsheet shows it: 0.1+0.2 is 0.3. */
function finish(value: number): number | CellError {
  if (!Number.isFinite(value)) return err("#NUM!");
  const rounded = Number(value.toPrecision(12));
  return Object.is(rounded, -0) ? 0 : rounded;
}

export function display(value: CellValue): string {
  if (isError(value)) return value.error;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "number") return Number.isInteger(value) ? String(value) : String(Number(value.toPrecision(12)));
  return value;
}

/** A typed (non-formula) cell: a number when it reads as one (`1,000` too), TRUE/FALSE as booleans, else the text. */
function literalValue(raw: string): CellValue {
  const literal = raw.trim();
  if (literal === "") return raw;
  const upper = literal.toUpperCase();
  if (upper === "TRUE" || upper === "FALSE") return upper === "TRUE";
  const asNumber = Number(literal.replace(/,/g, ""));
  return Number.isFinite(asNumber) ? asNumber : raw;
}

const parseCache = new Map<string, Node | null>();

function parseFormula(source: string): Node | null {
  if (parseCache.has(source)) return parseCache.get(source)!;
  const tokens = tokenize(source);
  let tree: Node | null = null;
  try {
    tree = tokens ? new Parser(tokens).parse() : null;
  } catch {
    tree = null; // nested past the stack: unreadable, so #NAME?
  }
  if (parseCache.size < 2_000) parseCache.set(source, tree);
  return tree;
}

/**
 * Every cell's displayed value. Formulas evaluate against other cells'
 * values; a formula that (indirectly) reads itself shows `#CYCLE!`, and a
 * formula that cannot be read shows `#NAME?`, as the big spreadsheets do.
 */
export function evaluateSheet(cells: Record<string, string>): Record<string, string> {
  const memo = new Map<string, CellValue>();
  const visiting = new Set<string>();

  const lookup = (key: string): CellValue => {
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const raw = cells[key];
    if (raw === undefined) return "";
    if (!raw.startsWith("=")) {
      const value = literalValue(raw);
      memo.set(key, value);
      return value;
    }
    if (visiting.has(key)) return err("#CYCLE!");
    visiting.add(key);
    const value = runFormula(raw, lookup, visiting);
    visiting.delete(key);
    memo.set(key, value);
    return value;
  };

  const out: Record<string, string> = {};
  for (const key of Object.keys(cells)) out[key] = display(lookup(key));
  return out;
}

/** One formula's value, used by tests and by the editor's live preview. */
export function evaluateFormula(source: string, cells: Record<string, string> = {}): CellValue {
  return evaluateWithCells(source, cells, new Set<string>());
}

function evaluateWithCells(source: string, cells: Record<string, string>, visiting: Set<string>): CellValue {
  const lookup = (key: string): CellValue => {
    const raw = cells[key];
    if (raw === undefined) return "";
    if (!raw.startsWith("=")) return literalValue(raw);
    if (visiting.has(key)) return err("#CYCLE!");
    visiting.add(key);
    const value = evaluateWithCells(raw, cells, visiting);
    visiting.delete(key);
    return value;
  };
  return evaluateFormulaWithLookup(source, lookup, visiting);
}

function runFormula(source: string, lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  return evaluateFormulaWithLookup(source, lookup, visiting);
}

function evaluateFormulaWithLookup(source: string, lookup: (key: string) => CellValue, visiting: Set<string>): CellValue {
  const tree = parseFormula(source.slice(1).trim());
  if (!tree) return err("#NAME?");
  // One formula that trips something unexpected (a deep nest overflowing the stack, a bad pattern)
  // shows #VALUE! in its cell instead of taking the whole sheet view down.
  try {
    return evaluateNode(tree, lookup, visiting);
  } catch {
    return err("#VALUE!");
  }
}

const DAY_MS = 86_400_000;
const EPOCH = Date.UTC(1899, 11, 30);

/** A day serial (days since 1899-12-30, as the big spreadsheets count) from a date at UTC midnight. */
function serialOf(year: number, month: number, day: number): number {
  return Math.round((Date.UTC(year, month - 1, day) - EPOCH) / DAY_MS);
}

function dateOfSerial(serial: number): Date {
  return new Date(EPOCH + Math.floor(serial) * DAY_MS);
}

/** A cell value as a day serial: a number is one already; text must be a date (`2026-12-01`, `Dec 1, 2026`). */
function toSerial(value: CellValue): number | CellError {
  if (isError(value)) return value;
  if (typeof value === "number") return value;
  if (typeof value === "boolean") return err("#VALUE!");
  const text = value.trim();
  if (!text) return 0;
  if (Number.isFinite(Number(text))) return Number(text);
  const iso = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (iso) return serialOf(Number(iso[1]), Number(iso[2]), Number(iso[3]));
  const parsed = Date.parse(`${text} UTC`);
  if (Number.isNaN(parsed)) return err("#VALUE!");
  const date = new Date(parsed);
  return serialOf(date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate());
}

/** Dates as day serials. TODAY is the current UTC day. */
function callDateFunctions(name: string, args: Arg[], scalar: (index: number) => CellValue, number: (index: number) => number | CellError): CellValue {
  const arity = (min: number, max: number) => args.length >= min && args.length <= max;
  switch (name) {
    case "TODAY": {
      if (args.length) return err("#VALUE!");
      const now = new Date();
      return serialOf(now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate());
    }
    case "DATE": {
      if (!arity(3, 3)) return err("#VALUE!");
      const parts = [number(0), number(1), number(2)];
      const bad = parts.find(isError);
      if (bad) return bad;
      const [year, month, day] = (parts as number[]).map(Math.trunc) as [number, number, number];
      // Years 0-1899 are counted from 1900, and months and days carry over, as the big spreadsheets do.
      const full = year < 1900 ? year + 1900 : year;
      if (full > 9999 || full < 1900) return err("#NUM!");
      const serial = serialOf(full, month, day);
      return serial < 0 ? err("#NUM!") : serial;
    }
    case "DATEVALUE": {
      if (!arity(1, 1)) return err("#VALUE!");
      const value = scalar(0);
      if (typeof value !== "string") return isError(value) ? value : err("#VALUE!");
      return toSerial(value);
    }
    case "YEAR":
    case "MONTH":
    case "DAY":
    case "WEEKDAY": {
      if (name === "WEEKDAY" ? !arity(1, 2) : !arity(1, 1)) return err("#VALUE!");
      const serial = toSerial(scalar(0));
      if (isError(serial)) return serial;
      if (serial < 0) return err("#NUM!");
      const date = dateOfSerial(serial);
      if (name === "YEAR") return date.getUTCFullYear();
      if (name === "MONTH") return date.getUTCMonth() + 1;
      if (name === "DAY") return date.getUTCDate();
      // WEEKDAY type 1: Sunday 1 … Saturday 7; type 2: Monday 1 … Sunday 7; type 3: Monday 0 … Sunday 6.
      const type = args[1] ? number(1) : 1;
      if (isError(type)) return type;
      const sunday0 = date.getUTCDay();
      if (type === 1) return sunday0 + 1;
      if (type === 2) return ((sunday0 + 6) % 7) + 1;
      if (type === 3) return (sunday0 + 6) % 7;
      return err("#NUM!");
    }
    case "DAYS": {
      if (!arity(2, 2)) return err("#VALUE!");
      const end = toSerial(scalar(0));
      const start = toSerial(scalar(1));
      if (isError(end)) return end;
      if (isError(start)) return start;
      return Math.floor(end) - Math.floor(start);
    }
    case "EDATE": {
      if (!arity(2, 2)) return err("#VALUE!");
      const start = toSerial(scalar(0));
      const months = number(1);
      if (isError(start)) return start;
      if (isError(months)) return months;
      const date = dateOfSerial(start);
      const target = date.getUTCMonth() + Math.trunc(months);
      const year = date.getUTCFullYear() + Math.floor(target / 12);
      const month = ((target % 12) + 12) % 12;
      // The same day of the month, or the month's last day when it is shorter.
      const last = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
      return serialOf(year, month + 1, Math.min(date.getUTCDate(), last));
    }
    default:
      return err("#NAME?");
  }
}
