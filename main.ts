// tiny-spreadsheet: make.fun tiny-spreadsheet-01 的参赛程序（program/v1）
//
// 功能说明：读取 MAKEFUN_INPUT_DIR 下每个实例目录的 workbook.txt，按 kit 内 SPEC.md 定义的
//           公式子集求值，把每个公式单元格的值写到 MAKEFUN_OUTPUT_DIR/<id>/values.txt。
// 实现要点：静态引用图 + Tarjan 强连通分量判环（环上单元格为 #CIRC!）；求值带记忆化；
//           强制转换、错误传播顺序、查找扫描规则均按 SPEC.md（与 kit 的 sheet.mjs 对照核定）。
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- 值与错误

/** 单元格的值：数字、文本、布尔、空白（null）或错误对象。 */
type Value = number | string | boolean | null | ErrorValue;

/** 错误值：只带错误码的冻结对象，同一错误码全程共用一个实例。 */
interface ErrorValue {
  readonly e: string;
}

const ERROR_CODES = ['#DIV/0!', '#VALUE!', '#REF!', '#NAME?', '#N/A', '#NUM!', '#CIRC!'] as const;
const ERRORS: Record<string, ErrorValue> = {};
for (const code of ERROR_CODES) ERRORS[code] = Object.freeze({ e: code });

/** 取某个错误码对应的错误值。 */
function errorOf(code: string): ErrorValue {
  return ERRORS[code];
}

/** 判断一个值是否为错误（必须带字符串错误码，避免把其它对象误判）。 */
function isError(v: Value): v is ErrorValue {
  return v !== null && typeof v === 'object' && typeof (v as ErrorValue).e === 'string';
}

/** 结果必须有限，否则记为 #NUM!。 */
function finite(x: number): Value {
  return Number.isFinite(x) ? x : errorOf('#NUM!');
}

// ---------------------------------------------------------------- 词法

type Token =
  | { t: 'num'; v: number }
  | { t: 'str'; v: string }
  | { t: 'ref'; v: string }
  | { t: 'word'; v: string }
  | { t: 'op'; v: string };

const TOKEN_RE = /\s*(?:(\d+(?:\.\d+)?)|("(?:[^"]|"")*")|(\$?[A-Z]\$?[1-9]\d{0,2}(?::\$?[A-Z]\$?[1-9]\d{0,2})?)(?![A-Za-z0-9_.(])|([A-Za-z_][A-Za-z0-9_.]*)|(<>|<=|>=|[-+*/^&=<>%(),]))/y;

/** 把公式文本（不含开头的 =）切成 token 序列；单词统一转大写，引用去掉 $。 */
function tokenize(src: string): Token[] {
  const out: Token[] = [];
  let at = 0;
  while (at < src.length) {
    if (/^\s*$/.test(src.slice(at))) break;
    TOKEN_RE.lastIndex = at;
    const m = TOKEN_RE.exec(src);
    if (m === null) throw new SyntaxError('no token at ' + at + ' of ' + JSON.stringify(src));
    at = TOKEN_RE.lastIndex;
    if (m[1] !== undefined) out.push({ t: 'num', v: Number(m[1]) });
    else if (m[2] !== undefined) out.push({ t: 'str', v: m[2].slice(1, -1).replaceAll('""', '"') });
    else if (m[3] !== undefined) out.push({ t: 'ref', v: m[3].replaceAll('$', '') });
    else if (m[4] !== undefined) out.push({ t: 'word', v: m[4].toUpperCase() });
    else out.push({ t: 'op', v: m[5] });
  }
  return out;
}

// ---------------------------------------------------------------- 语法

/** 语法树节点。range 的四个边界已归一化（c1<=c2, r1<=r2）。 */
type Node =
  | { k: 'lit'; v: number | string | boolean }
  | { k: 'ref'; c: number; r: number }
  | { k: 'range'; c1: number; r1: number; c2: number; r2: number }
  | { k: 'name'; v: string }
  | { k: 'fn'; name: string; args: Node[] }
  | { k: 'bin'; op: string; a: Node; b: Node }
  | { k: 'neg'; op: string; a: Node }
  | { k: 'pct'; a: Node };

/** 把引用文本（如 B7）拆成列号（A=1）与行号。 */
function cellOfRef(s: string): { c: number; r: number } {
  return { c: s.charCodeAt(0) - 64, r: Number(s.slice(1)) };
}

/**
 * 按 SPEC 的优先级表解析公式：比较 < & < 加减 < 乘除 < 幂（左结合）< 百分号（后缀）< 一元符号 < 基本元。
 * 一元符号比幂紧（-2^2 = 4），百分号作用于一元表达式（-50% = -0.5）。
 */
function parseFormula(src: string): Node {
  const ts = tokenize(src);
  let i = 0;
  const isOp = (v: string): boolean => ts[i] !== undefined && ts[i].t === 'op' && ts[i].v === v;
  const expect = (v: string): void => {
    if (!isOp(v)) throw new SyntaxError('expected ' + v + ' in ' + JSON.stringify(src));
    i++;
  };
  const binary = (next: () => Node, ops: string[]) => (): Node => {
    let a = next();
    while (ts[i] !== undefined && ts[i].t === 'op' && ops.includes(ts[i].v)) {
      const op = (ts[i++] as { v: string }).v;
      a = { k: 'bin', op, a, b: next() };
    }
    return a;
  };
  const primary = (): Node => {
    const t = ts[i++];
    if (t === undefined) throw new SyntaxError('unexpected end of ' + JSON.stringify(src));
    if (t.t === 'num') return { k: 'lit', v: t.v };
    if (t.t === 'str') return { k: 'lit', v: t.v };
    if (t.t === 'ref') {
      const [p, q] = t.v.split(':');
      if (q === undefined) {
        const cell = cellOfRef(p);
        return { k: 'ref', c: cell.c, r: cell.r };
      }
      const a = cellOfRef(p);
      const b = cellOfRef(q);
      return {
        k: 'range',
        c1: Math.min(a.c, b.c),
        r1: Math.min(a.r, b.r),
        c2: Math.max(a.c, b.c),
        r2: Math.max(a.r, b.r),
      };
    }
    if (t.t === 'word') {
      if (isOp('(')) {
        i++;
        const args: Node[] = [];
        if (!isOp(')')) {
          args.push(comparison());
          while (isOp(',')) {
            i++;
            args.push(comparison());
          }
        }
        expect(')');
        return { k: 'fn', name: t.v, args };
      }
      if (t.v === 'TRUE' || t.v === 'FALSE') return { k: 'lit', v: t.v === 'TRUE' };
      return { k: 'name', v: t.v };
    }
    if (t.v === '(') {
      const e = comparison();
      expect(')');
      return e;
    }
    throw new SyntaxError('unexpected token in ' + JSON.stringify(src));
  };
  const unary = (): Node => {
    if (isOp('-') || isOp('+')) {
      const op = (ts[i++] as { v: string }).v;
      return { k: 'neg', op, a: unary() };
    }
    return primary();
  };
  const percent = (): Node => {
    let a = unary();
    while (isOp('%')) {
      i++;
      a = { k: 'pct', a };
    }
    return a;
  };
  const power = binary(percent, ['^']);
  const product = binary(power, ['*', '/']);
  const sum = binary(product, ['+', '-']);
  const concat = binary(sum, ['&']);
  const comparison = binary(concat, ['=', '<>', '<', '>', '<=', '>=']);
  const tree = comparison();
  if (ts[i] !== undefined) throw new SyntaxError('trailing token in ' + JSON.stringify(src));
  return tree;
}

/** 收集一棵语法树提到的所有单个引用与所有矩形区域（不求值，含不会执行的分支）。 */
function collectNames(node: Node, singles: { c: number; r: number }[], rects: Node[]): void {
  if (node.k === 'ref') singles.push(node);
  else if (node.k === 'range') rects.push(node);
  else if (node.k === 'bin') {
    collectNames(node.a, singles, rects);
    collectNames(node.b, singles, rects);
  } else if (node.k === 'neg' || node.k === 'pct') collectNames(node.a, singles, rects);
  else if (node.k === 'fn') for (const a of node.args) collectNames(a, singles, rects);
}

// ---------------------------------------------------------------- 强制转换

const NUM_TEXT_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*(%?)\s*$/;

/** 转数字：布尔为 1/0，空白为 0，文本按数字字面量规则（可带 % 与指数），否则 #VALUE!；错误原样。 */
function toNum(v: Value): Value {
  if (typeof v === 'number') return v;
  if (v === null) return 0;
  if (isError(v)) return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  const m = NUM_TEXT_RE.exec(v);
  if (m === null) return errorOf('#VALUE!');
  return m[2] === '%' ? Number(m[1]) / 100 : Number(m[1]);
}

/** 数字转文本：15 位有效数字（toPrecision(15) 后再 String），0 记作 "0"。 */
function numText(n: number): string {
  if (n === 0) return '0';
  return String(Number(n.toPrecision(15)));
}

/** 转文本：空白为空串，布尔为 TRUE/FALSE，数字走 numText；错误原样。 */
function toText(v: Value): Value {
  if (typeof v === 'string') return v;
  if (v === null) return '';
  if (isError(v)) return v;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  return numText(v);
}

/** 转布尔：数字非 0 为真，空白为假，文本只认 TRUE/FALSE（不分大小写）；错误原样。 */
function toBool(v: Value): Value {
  if (typeof v === 'boolean') return v;
  if (isError(v)) return v;
  if (v === null) return false;
  if (typeof v === 'number') return v !== 0;
  const u = v.toUpperCase();
  if (u === 'TRUE') return true;
  if (u === 'FALSE') return false;
  return errorOf('#VALUE!');
}

/** 整数参数：先转数字，再向零截断；错误原样。 */
function toInt(v: Value): Value {
  return isError(v) ? v : Math.trunc(v as number);
}

/** 类型号：数字 0 < 文本 1 < 布尔 2。 */
function rankOf(v: number | string | boolean): number {
  return typeof v === 'number' ? 0 : typeof v === 'string' ? 1 : 2;
}

/**
 * 比较顺序：空白先按对方类型替换为 0 / 空串 / FALSE（两边都空则相等）；
 * 跨类型按类型号；文本转小写后按 UTF-16 码元比；数字与布尔按数值比。返回 -1/0/1。
 */
function compareOrder(a: Value, b: Value): number {
  let x = a;
  let y = b;
  if (x === null || y === null) {
    if (x === null && y === null) return 0;
    if (x === null) x = typeof y === 'number' ? 0 : typeof y === 'string' ? '' : false;
    else y = typeof x === 'number' ? 0 : typeof x === 'string' ? '' : false;
  }
  const rx = rankOf(x as number | string | boolean);
  const ry = rankOf(y as number | string | boolean);
  if (rx !== ry) return rx < ry ? -1 : 1;
  if (rx === 1) {
    const lx = (x as string).toLowerCase();
    const ly = (y as string).toLowerCase();
    return lx < ly ? -1 : lx > ly ? 1 : 0;
  }
  const nx = Number(x);
  const ny = Number(y);
  return nx < ny ? -1 : nx > ny ? 1 : 0;
}

/** 查找时同类型判断：非空、非错误、类型号相同。 */
function sameKind(a: Value, b: Value): boolean {
  if (a === null || b === null || isError(a) || isError(b)) return false;
  return rankOf(a as number | string | boolean) === rankOf(b as number | string | boolean);
}

// ---------------------------------------------------------------- 日期（proleptic Gregorian）

/** 公历日期转日号（1970-01-01 为 0），Howard Hinnant 的 days_from_civil。 */
function daysFromCivil(y0: number, m: number, d: number): number {
  const y = m <= 2 ? y0 - 1 : y0;
  const era = Math.floor(y / 400);
  const yoe = y - era * 400;
  const doy = Math.floor((153 * (m + (m > 2 ? -3 : 9)) + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

/** 日号转公历 [年, 月, 日]，civil_from_days。 */
function civilFromDays(z0: number): [number, number, number] {
  const z = z0 + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const d = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const m = mp + (mp < 10 ? 3 : -9);
  return [yoe + era * 400 + (m <= 2 ? 1 : 0), m, d];
}

/** 序列号 0 对应的日号：1899-12-30，于是序列号 61 = 1900-03-01，与 Excel 一致。 */
const EPOCH = daysFromCivil(1899, 12, 30);
const SERIAL_MIN = 61;
const SERIAL_MAX = 2958465;

// ---------------------------------------------------------------- 工作簿

/** 单元格在表中的存放形态：常量直接存值，公式存语法树并缓存求值结果。 */
interface Cell {
  c: number;
  r: number;
  formula: boolean;
  ast: Node | null;
  value: Value;
  done: boolean;
}

const keyOf = (c: number, r: number): number => r * 32 + c;

/** 常量内容分类：' 开头为文本，TRUE/FALSE 为布尔，数字字面量为数字，其余为文本。 */
function constantOf(content: string): Value {
  if (content.startsWith("'")) return content.slice(1);
  if (content === 'TRUE') return true;
  if (content === 'FALSE') return false;
  if (/^-?\d+(\.\d+)?$/.test(content)) return Number(content);
  return content;
}

/** 一张工作表：建静态引用图、判环、按需求值并缓存。 */
class Sheet {
  private cells = new Map<number, Cell>();
  private circular = new Set<Cell>();

  constructor(text: string) {
    const formulas: Cell[] = [];
    for (const line of text.split('\n')) {
      if (line === '') continue;
      const tab = line.indexOf('\t');
      const ref = line.slice(0, tab);
      const content = line.slice(tab + 1);
      const c = ref.charCodeAt(0) - 64;
      const r = Number(ref.slice(1));
      const isFormula = content.startsWith('=');
      const cell: Cell = {
        c,
        r,
        formula: isFormula,
        ast: isFormula ? parseFormula(content.slice(1)) : null,
        value: null,
        done: !isFormula,
      };
      if (!isFormula) cell.value = constantOf(content);
      else formulas.push(cell);
      this.cells.set(keyOf(c, r), cell);
    }
    this.markCircular(formulas);
  }

  /** Tarjan 强连通分量：分量多于一个点、或自环的公式单元格即在环上，值为 #CIRC!。 */
  private markCircular(formulas: Cell[]): void {
    const deps = new Map<Cell, Cell[]>();
    for (const f of formulas) {
      const singles: { c: number; r: number }[] = [];
      const rects: Node[] = [];
      collectNames(f.ast as Node, singles, rects);
      const out = new Set<Cell>();
      for (const s of singles) {
        const g = this.cells.get(keyOf(s.c, s.r));
        if (g !== undefined && g.formula) out.add(g);
      }
      for (const q of rects) {
        if (q.k !== 'range') continue;
        for (const g of formulas) {
          if (g.c >= q.c1 && g.c <= q.c2 && g.r >= q.r1 && g.r <= q.r2) out.add(g);
        }
      }
      deps.set(f, [...out]);
    }
    let counter = 0;
    const index = new Map<Cell, number>();
    const low = new Map<Cell, number>();
    const stack: Cell[] = [];
    const onStack = new Set<Cell>();
    const visit = (v: Cell): void => {
      index.set(v, counter);
      low.set(v, counter);
      counter++;
      stack.push(v);
      onStack.add(v);
      for (const w of deps.get(v) as Cell[]) {
        if (!index.has(w)) {
          visit(w);
          low.set(v, Math.min(low.get(v) as number, low.get(w) as number));
        } else if (onStack.has(w)) {
          low.set(v, Math.min(low.get(v) as number, index.get(w) as number));
        }
      }
      if (low.get(v) === index.get(v)) {
        const comp: Cell[] = [];
        let w: Cell;
        do {
          w = stack.pop() as Cell;
          onStack.delete(w);
          comp.push(w);
        } while (w !== v);
        if (comp.length > 1 || (deps.get(v) as Cell[]).includes(v)) {
          for (const x of comp) this.circular.add(x);
        }
      }
    };
    for (const f of formulas) if (!index.has(f)) visit(f);
  }

  /** 读一个单元格的值：无此格为空白；环上公式格为 #CIRC!；公式结果为空白时记 0。 */
  cellValue(c: number, r: number): Value {
    const cell = this.cells.get(keyOf(c, r));
    if (cell === undefined) return null;
    if (!cell.formula) return cell.value;
    if (this.circular.has(cell)) return errorOf('#CIRC!');
    if (!cell.done) {
      const v = this.evaluate(cell.ast as Node);
      cell.value = v === null ? 0 : v;
      cell.done = true;
    }
    return cell.value;
  }

  /** 引用类参数给出的矩形（单个引用视为 1x1），其余表达式返回 null（按值读）。 */
  private rectOf(node: Node): { c1: number; r1: number; c2: number; r2: number } | null {
    if (node.k === 'range') return node;
    if (node.k === 'ref') return { c1: node.c, r1: node.r, c2: node.c, r2: node.r };
    return null;
  }

  /** 矩形内所有单元格的值，行优先（先左到右走完一行，再下一行）。 */
  private rectValues(q: { c1: number; r1: number; c2: number; r2: number }): Value[] {
    const out: Value[] = [];
    for (let r = q.r1; r <= q.r2; r++) {
      for (let c = q.c1; c <= q.c2; c++) out.push(this.cellValue(c, r));
    }
    return out;
  }

  /**
   * SUM/AVERAGE/MIN/MAX 读的数字：引用参数取其单元格中的数字（跳过文本/布尔/空白，
   * 遇到的第一个错误即结果）；值参数强制转数字（错误即结果）。
   */
  private numbersOf(args: Node[]): number[] | ErrorValue {
    const out: number[] = [];
    for (const a of args) {
      const q = this.rectOf(a);
      if (q !== null) {
        for (const v of this.rectValues(q)) {
          if (isError(v)) return v;
          if (typeof v === 'number') out.push(v);
        }
      } else {
        const v = toNum(this.evaluate(a));
        if (isError(v)) return v;
        out.push(v as number);
      }
    }
    return out;
  }

  /** 查找：在同类型单元格中按 type（0 精确 / 1 不大于的最大 / -1 不小于的最小）定位，返回 0 基下标或 -1。 */
  private lookup(v: Value, list: Value[], t: number): number {
    let found = -1;
    for (let k = 0; k < list.length; k++) {
      const x = list[k];
      if (!sameKind(x, v)) continue;
      const o = compareOrder(x, v);
      if (t === 0) {
        if (o === 0) return k;
      } else if (t === 1 ? o <= 0 : o >= 0) {
        found = k;
      } else break;
    }
    return found;
  }

  /** 求值一个语法树节点（值上下文：区域在此出现即 #VALUE!）。 */
  evaluate(node: Node): Value {
    switch (node.k) {
      case 'lit':
        return node.v;
      case 'ref':
        return this.cellValue(node.c, node.r);
      case 'range':
        return errorOf('#VALUE!');
      case 'name':
        return errorOf('#NAME?');
      case 'neg': {
        const v = this.evaluate(node.a);
        if (node.op === '+') return v;
        const x = toNum(v);
        if (isError(x)) return x;
        return x === 0 ? 0 : -(x as number);
      }
      case 'pct': {
        const x = toNum(this.evaluate(node.a));
        return isError(x) ? x : (x as number) / 100;
      }
      case 'fn':
        return this.callFunction(node.name, node.args);
      case 'bin':
        return this.binary(node.op, this.evaluate(node.a), this.evaluate(node.b));
    }
  }

  /** 二元运算：先左后右取值，左操作数的错误先报。 */
  private binary(op: string, a: Value, b: Value): Value {
    if (op === '&') {
      const s = toText(a);
      if (isError(s)) return s;
      const t = toText(b);
      return isError(t) ? t : (s as string) + (t as string);
    }
    if (op === '=' || op === '<>' || op === '<' || op === '>' || op === '<=' || op === '>=') {
      if (isError(a)) return a;
      if (isError(b)) return b;
      const o = compareOrder(a, b);
      if (op === '=') return o === 0;
      if (op === '<>') return o !== 0;
      if (op === '<') return o < 0;
      if (op === '>') return o > 0;
      if (op === '<=') return o <= 0;
      return o >= 0;
    }
    const x = toNum(a);
    if (isError(x)) return x;
    const y = toNum(b);
    if (isError(y)) return y;
    const xn = x as number;
    const yn = y as number;
    if (op === '+') return finite(xn + yn);
    if (op === '-') return finite(xn - yn);
    if (op === '*') return finite(xn * yn);
    if (op === '/') return yn === 0 ? errorOf('#DIV/0!') : finite(xn / yn);
    // op === '^'
    if (xn === 0 && yn === 0) return errorOf('#NUM!');
    if (xn === 0 && yn < 0) return errorOf('#DIV/0!');
    const p = Math.pow(xn, yn);
    return Number.isNaN(p) ? errorOf('#NUM!') : finite(p);
  }

  /** 函数分发：未知函数名直接 #NAME?，不求值其参数。 */
  private callFunction(name: string, args: Node[]): Value {
    switch (name) {
      case 'SUM':
      case 'AVERAGE':
      case 'MIN':
      case 'MAX':
        return this.aggregate(name, args);
      case 'COUNT':
        return this.countCells(args);
      case 'IF':
        return this.conditional(args);
      case 'VLOOKUP':
        return this.vlookup(args);
      case 'INDEX':
        return this.indexFn(args);
      case 'MATCH':
        return this.matchFn(args);
      case 'CONCAT':
        return this.concat(args);
      case 'LEFT':
        return this.side(args, true);
      case 'RIGHT':
        return this.side(args, false);
      case 'LEN': {
        if (args.length !== 1) return errorOf('#VALUE!');
        const t = toText(this.evaluate(args[0]));
        return isError(t) ? t : (t as string).length;
      }
      case 'DATE':
        return this.dateFn(args);
      case 'YEAR':
        return this.datePart(args, 0);
      case 'MONTH':
        return this.datePart(args, 1);
      case 'DAY':
        return this.datePart(args, 2);
      default:
        return errorOf('#NAME?');
    }
  }

  /** SUM/AVERAGE/MIN/MAX：数字集合见 numbersOf；空集时 SUM/MIN/MAX 为 0，AVERAGE 为 #DIV/0!。 */
  private aggregate(name: string, args: Node[]): Value {
    const read = this.numbersOf(args);
    if (isError(read)) return read;
    const xs = read;
    if (name === 'MIN' || name === 'MAX') {
      let m = xs.length === 0 ? 0 : xs[0];
      for (const x of xs) {
        if (name === 'MIN' ? x < m : x > m) m = x;
      }
      return m;
    }
    let s = 0;
    for (const x of xs) s += x;
    if (name === 'SUM') return finite(s);
    if (xs.length === 0) return errorOf('#DIV/0!');
    return finite(s / xs.length);
  }

  /** COUNT：引用里数数字单元格；值参数为数字、布尔或可转数字的文本时计 1；跳过错误，永不报错。 */
  private countCells(args: Node[]): Value {
    let n = 0;
    for (const a of args) {
      const q = this.rectOf(a);
      if (q !== null) {
        for (const v of this.rectValues(q)) if (typeof v === 'number') n++;
        continue;
      }
      const v = this.evaluate(a);
      if (typeof v === 'number') n++;
      else if (typeof v === 'boolean') n++;
      else if (typeof v === 'string' && !isError(toNum(v))) n++;
    }
    return n;
  }

  /** IF：条件转布尔，只求值选中的分支；无 else 且条件为假时给 FALSE。 */
  private conditional(args: Node[]): Value {
    if (args.length < 2 || args.length > 3) return errorOf('#VALUE!');
    const c = toBool(this.evaluate(args[0]));
    if (isError(c)) return c;
    if (c) return this.evaluate(args[1]);
    return args.length === 3 ? this.evaluate(args[2]) : false;
  }

  /** VLOOKUP：依次校验查找值、表、列号、近似标志，再查第一列并取同行第 col 列的单元格。 */
  private vlookup(args: Node[]): Value {
    if (args.length < 3 || args.length > 4) return errorOf('#VALUE!');
    const v = this.evaluate(args[0]);
    if (isError(v)) return v;
    if (v === null) return errorOf('#N/A');
    const q = this.rectOf(args[1]);
    if (q === null) return errorOf('#VALUE!');
    const col = toInt(toNum(this.evaluate(args[2])));
    if (isError(col)) return col;
    const approx = args.length === 4 ? toBool(this.evaluate(args[3])) : true;
    if (isError(approx)) return approx;
    if ((col as number) < 1) return errorOf('#VALUE!');
    if ((col as number) > q.c2 - q.c1 + 1) return errorOf('#REF!');
    const keys = this.rectValues({ c1: q.c1, r1: q.r1, c2: q.c1, r2: q.r2 });
    const k = this.lookup(v, keys, approx ? 1 : 0);
    if (k < 0) return errorOf('#N/A');
    return this.cellValue(q.c1 + (col as number) - 1, q.r1 + k);
  }

  /** INDEX：两参数时，单行多列的区域把第二参数当列号，其余当行号；越界区分 #VALUE! 与 #REF!。 */
  private indexFn(args: Node[]): Value {
    if (args.length < 2 || args.length > 3) return errorOf('#VALUE!');
    const q = this.rectOf(args[0]);
    if (q === null) return errorOf('#VALUE!');
    let row = toInt(toNum(this.evaluate(args[1])));
    if (isError(row)) return row;
    let col: Value = 1;
    if (args.length === 3) {
      col = toInt(toNum(this.evaluate(args[2])));
      if (isError(col)) return col;
    } else if (q.r1 === q.r2 && q.c2 > q.c1) {
      col = row;
      row = 1;
    }
    if ((row as number) < 1 || (col as number) < 1) return errorOf('#VALUE!');
    if ((row as number) > q.r2 - q.r1 + 1 || (col as number) > q.c2 - q.c1 + 1) return errorOf('#REF!');
    return this.cellValue(q.c1 + (col as number) - 1, q.r1 + (row as number) - 1);
  }

  /** MATCH：区域须是单行或单列（行列都大于 1 时 #N/A）；type 取符号，默认 1。 */
  private matchFn(args: Node[]): Value {
    if (args.length < 2 || args.length > 3) return errorOf('#VALUE!');
    const v = this.evaluate(args[0]);
    if (isError(v)) return v;
    if (v === null) return errorOf('#N/A');
    const q = this.rectOf(args[1]);
    if (q === null) return errorOf('#VALUE!');
    let t = 1;
    if (args.length === 3) {
      const raw = toInt(toNum(this.evaluate(args[2])));
      if (isError(raw)) return raw;
      t = Math.sign(raw as number);
    }
    if (q.r1 !== q.r2 && q.c1 !== q.c2) return errorOf('#N/A');
    const k = this.lookup(v, this.rectValues(q), t);
    return k < 0 ? errorOf('#N/A') : k + 1;
  }

  /** CONCAT：引用展开为全部单元格，值参数单个取值，逐个转文本拼接，第一个错误即结果。 */
  private concat(args: Node[]): Value {
    let s = '';
    for (const a of args) {
      const q = this.rectOf(a);
      const values = q !== null ? this.rectValues(q) : [this.evaluate(a)];
      for (const v of values) {
        const t = toText(v);
        if (isError(t)) return t;
        s += t as string;
      }
    }
    return s;
  }

  /** LEFT/RIGHT：文本转文本，个数默认 1、截断取整，负数 #VALUE!；按 UTF-16 码元切。 */
  private side(args: Node[], left: boolean): Value {
    if (args.length < 1 || args.length > 2) return errorOf('#VALUE!');
    const t = toText(this.evaluate(args[0]));
    if (isError(t)) return t;
    const n = args.length === 2 ? toInt(toNum(this.evaluate(args[1]))) : 1;
    if (isError(n)) return n;
    if ((n as number) < 0) return errorOf('#VALUE!');
    const text = t as string;
    const count = n as number;
    return left ? text.slice(0, count) : count === 0 ? '' : text.slice(-count);
  }

  /** DATE：年月日截断取整，年须在 1900–9999；月、日可越界滚动；结果序列号须在 [61, 2958465]。 */
  private dateFn(args: Node[]): Value {
    if (args.length !== 3) return errorOf('#VALUE!');
    const p: number[] = [];
    for (const a of args) {
      const x = toInt(toNum(this.evaluate(a)));
      if (isError(x)) return x;
      p.push(x as number);
    }
    const [y, m, d] = p;
    if (y < 1900 || y > 9999) return errorOf('#NUM!');
    const months = y * 12 + (m - 1);
    const yy = Math.floor(months / 12);
    const serial = daysFromCivil(yy, months - yy * 12 + 1, 1) + (d - 1) - EPOCH;
    if (serial < SERIAL_MIN || serial > SERIAL_MAX) return errorOf('#NUM!');
    return serial;
  }

  /** YEAR/MONTH/DAY：序列号转数字后向下取整，须在 [61, 2958465]，再换算公历取对应部分。 */
  private datePart(args: Node[], part: number): Value {
    if (args.length !== 1) return errorOf('#VALUE!');
    const raw = toNum(this.evaluate(args[0]));
    if (isError(raw)) return raw;
    const n = Math.floor(raw as number);
    if (n < SERIAL_MIN || n > SERIAL_MAX) return errorOf('#NUM!');
    return civilFromDays(n + EPOCH)[part];
  }
}

// ---------------------------------------------------------------- 输出

/** 值按 values.txt 的格式写：数字用 JS 最短形式（-0 记 0），文本用 JSON 字符串，布尔 TRUE/FALSE，错误写错误码。 */
function formatValue(v: Value): string {
  if (isError(v)) return v.e;
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  if (typeof v === 'string') return JSON.stringify(v);
  if (v === null) return '0';
  return String(v === 0 ? 0 : v);
}

/** 求一个工作簿的全部公式单元格，返回 values.txt 的全文（按工作簿中的出现顺序）。 */
function evaluateWorkbook(text: string): string {
  const sheet = new Sheet(text);
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    if (!line.slice(tab + 1).startsWith('=')) continue;
    const ref = line.slice(0, tab);
    const c = ref.charCodeAt(0) - 64;
    const r = Number(ref.slice(1));
    lines.push(ref + '\t' + formatValue(sheet.cellValue(c, r)));
  }
  return lines.map((l) => l + '\n').join('');
}

/** 兜底输出：某实例求值意外失败时，按起步程序的口径给每个公式单元格写 0，保证其余实例不受牵连。 */
function fallbackWorkbook(text: string): string {
  const lines: string[] = [];
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    if (line.slice(tab + 1).startsWith('=')) lines.push(line.slice(0, tab) + '\t0');
  }
  return lines.map((l) => l + '\n').join('');
}

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
for (const id of readdirSync(INPUT_DIR).sort()) {
  const text = readFileSync(join(INPUT_DIR, id, 'workbook.txt'), 'utf8');
  let out: string;
  try {
    out = evaluateWorkbook(text);
  } catch (err) {
    console.error('instance ' + id + ' failed, writing zeros: ' + String(err));
    out = fallbackWorkbook(text);
  }
  mkdirSync(join(OUTPUT_DIR, id), { recursive: true });
  writeFileSync(join(OUTPUT_DIR, id, 'values.txt'), out);
}
