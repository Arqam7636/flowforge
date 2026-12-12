/**
 * Parser for FlowForge value expressions (docs/architecture/expressions.md).
 *
 * The control plane only *parses* expressions to validate syntax and reference scoping; the Go
 * worker evaluates them. Both implementations are checked against
 * tests/fixtures/expressions/parse.json.
 */

export const MAX_EXPRESSION_DEPTH = 16;
export const MAX_PATH_SEGMENTS = 32;

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*/;
const NODE_ID = /^[a-z][a-z0-9_]{0,63}/;

export const OPERATIONS: Readonly<Record<string, 'unary' | 'binary' | 'variadic' | 'literal'>> = {
  $literal: 'literal',
  $concat: 'variadic',
  $coalesce: 'variadic',
  $lower: 'unary',
  $upper: 'unary',
  $trim: 'unary',
  $length: 'unary',
  $toString: 'unary',
  $toNumber: 'unary',
  $add: 'binary',
  $sub: 'binary',
  $mul: 'binary',
  $div: 'binary',
  $round: 'binary',
};

export type PathSegment = string | number;

export interface Reference {
  root: 'trigger' | 'nodes' | 'vars';
  /** Present when root is `nodes`. */
  nodeId?: string;
  path: PathSegment[];
  /** Canonical source text, e.g. `$nodes.fetch.output.body.email`. */
  text: string;
}

export interface Placeholder {
  reference: Reference;
  hasDefault: boolean;
  defaultValue?: unknown;
}

export type TemplatePart =
  { kind: 'text'; value: string } | { kind: 'placeholder'; placeholder: Placeholder };

export class ExpressionSyntaxError extends Error {
  constructor(
    message: string,
    readonly position: number,
  ) {
    super(message);
    this.name = 'ExpressionSyntaxError';
  }
}

class Cursor {
  pos = 0;
  constructor(readonly src: string) {}
  peek(n = 0): string {
    return this.src[this.pos + n] ?? '';
  }
  startsWith(s: string): boolean {
    return this.src.startsWith(s, this.pos);
  }
  skipSpaces(): void {
    while (/\s/.test(this.peek())) this.pos++;
  }
  match(re: RegExp): string | null {
    const m = re.exec(this.src.slice(this.pos));
    if (!m) return null;
    this.pos += m[0].length;
    return m[0];
  }
  fail(message: string): never {
    throw new ExpressionSyntaxError(message, this.pos);
  }
}

/** Parses a JSON string literal starting at the cursor and returns its decoded value. */
function readJsonString(c: Cursor): string {
  const start = c.pos;
  if (c.peek() !== '"') c.fail('expected string literal');
  c.pos++;
  while (c.pos < c.src.length) {
    const ch = c.peek();
    if (ch === '\\') {
      c.pos += 2;
      continue;
    }
    if (ch === '"') {
      c.pos++;
      try {
        return JSON.parse(c.src.slice(start, c.pos)) as string;
      } catch {
        c.fail('invalid string literal');
      }
    }
    c.pos++;
  }
  return c.fail('unterminated string literal');
}

/** Scans exactly one JSON value at the cursor (used for `?? <default>`). */
function readJsonLiteral(c: Cursor): unknown {
  const start = c.pos;
  const ch = c.peek();
  if (ch === '"') {
    readJsonString(c);
  } else if (ch === '{' || ch === '[') {
    let depth = 0;
    while (c.pos < c.src.length) {
      const cur = c.peek();
      if (cur === '"') {
        readJsonString(c);
        continue;
      }
      if (cur === '{' || cur === '[') depth++;
      if (cur === '}' || cur === ']') {
        depth--;
        if (depth === 0) {
          c.pos++;
          break;
        }
      }
      c.pos++;
    }
    if (depth !== 0) c.fail('unterminated default literal');
  } else {
    const token = c.match(/^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/);
    if (token === null) c.fail('default must be a JSON literal');
  }
  try {
    return JSON.parse(c.src.slice(start, c.pos));
  } catch {
    return c.fail('default must be a JSON literal');
  }
}

function readReference(c: Cursor): Reference {
  const start = c.pos;
  if (c.peek() !== '$') c.fail('reference must start with $trigger, $nodes or $vars');
  c.pos++;
  const rootName = c.match(IDENT);
  let root: Reference['root'];
  let nodeId: string | undefined;
  if (rootName === 'trigger' || rootName === 'vars') {
    root = rootName;
  } else if (rootName === 'nodes') {
    root = 'nodes';
    if (c.peek() !== '.') c.fail('expected .<nodeId> after $nodes');
    c.pos++;
    const id = c.match(NODE_ID);
    if (id === null || /[A-Za-z0-9_]/.test(c.peek())) c.fail('invalid node id in reference');
    nodeId = id;
    if (!c.startsWith('.output')) c.fail('node references must continue with .output');
    c.pos += '.output'.length;
    if (/[A-Za-z0-9_]/.test(c.peek())) c.fail('node references must continue with .output');
  } else {
    return c.fail('reference must start with $trigger, $nodes or $vars');
  }

  const path: PathSegment[] = [];
  for (;;) {
    const ch = c.peek();
    if (ch === '.') {
      c.pos++;
      const ident = c.match(IDENT);
      if (ident === null) c.fail('expected property name after "."');
      path.push(ident);
    } else if (ch === '[') {
      c.pos++;
      if (c.peek() === '"') {
        path.push(readJsonString(c));
      } else {
        const digits = c.match(/^(?:0|[1-9]\d{0,8})/);
        if (digits === null) c.fail('index must be a non-negative integer or a string literal');
        path.push(Number(digits));
      }
      if (c.peek() !== ']') c.fail('expected "]"');
      c.pos++;
    } else {
      break;
    }
    if (path.length > MAX_PATH_SEGMENTS)
      c.fail(`reference exceeds ${MAX_PATH_SEGMENTS} path segments`);
  }
  return { root, nodeId, path, text: c.src.slice(start, c.pos) };
}

/** Splits a template string into literal text and placeholders. Throws ExpressionSyntaxError. */
export function parseTemplate(source: string): TemplatePart[] {
  const parts: TemplatePart[] = [];
  const c = new Cursor(source);
  let textStart = 0;
  while (c.pos < source.length) {
    if (!c.startsWith('{{')) {
      c.pos++;
      continue;
    }
    if (c.pos > textStart) parts.push({ kind: 'text', value: source.slice(textStart, c.pos) });
    c.pos += 2;
    c.skipSpaces();
    const reference = readReference(c);
    c.skipSpaces();
    const placeholder: Placeholder = { reference, hasDefault: false };
    if (c.startsWith('??')) {
      c.pos += 2;
      c.skipSpaces();
      placeholder.hasDefault = true;
      placeholder.defaultValue = readJsonLiteral(c);
      c.skipSpaces();
    }
    if (!c.startsWith('}}')) c.fail('expected "}}" to close placeholder');
    c.pos += 2;
    parts.push({ kind: 'placeholder', placeholder });
    textStart = c.pos;
  }
  if (textStart < source.length) parts.push({ kind: 'text', value: source.slice(textStart) });
  return parts;
}

export interface ExpressionIssue {
  message: string;
  /** JSON pointer relative to the expression root. */
  path: string;
}

export interface ExpressionAnalysis {
  references: Array<{ reference: Reference; path: string }>;
  issues: ExpressionIssue[];
}

const pointerEscape = (s: string) => s.replace(/~/g, '~0').replace(/\//g, '~1');

/** Walks a value expression, collecting references and syntax issues without evaluating it. */
export function analyzeExpression(value: unknown, basePath = ''): ExpressionAnalysis {
  const result: ExpressionAnalysis = { references: [], issues: [] };

  const visit = (v: unknown, path: string, depth: number): void => {
    if (depth > MAX_EXPRESSION_DEPTH) {
      result.issues.push({
        message: `expression exceeds maximum depth ${MAX_EXPRESSION_DEPTH}`,
        path,
      });
      return;
    }
    if (typeof v === 'string') {
      try {
        for (const part of parseTemplate(v)) {
          if (part.kind === 'placeholder')
            result.references.push({ reference: part.placeholder.reference, path });
        }
      } catch (err) {
        if (!(err instanceof ExpressionSyntaxError)) throw err;
        result.issues.push({ message: `${err.message} (at offset ${err.position})`, path });
      }
      return;
    }
    if (Array.isArray(v)) {
      v.forEach((item, i) => visit(item, `${path}/${i}`, depth + 1));
      return;
    }
    if (v !== null && typeof v === 'object') {
      const keys = Object.keys(v);
      const only = keys.length === 1 ? keys[0] : undefined;
      if (only !== undefined && only.startsWith('$')) {
        const arity = OPERATIONS[only];
        const arg = (v as Record<string, unknown>)[only];
        const argPath = `${path}/${pointerEscape(only)}`;
        if (arity === undefined) {
          result.issues.push({ message: `unknown operation ${only}`, path });
          return;
        }
        if (arity === 'literal') return;
        if (arity === 'unary') {
          visit(arg, argPath, depth + 1);
          return;
        }
        if (!Array.isArray(arg)) {
          result.issues.push({ message: `${only} expects an array of arguments`, path: argPath });
          return;
        }
        if (arity === 'binary' && arg.length !== 2) {
          result.issues.push({ message: `${only} expects exactly 2 arguments`, path: argPath });
          return;
        }
        if (arity === 'variadic' && (arg.length < 1 || arg.length > 50)) {
          result.issues.push({ message: `${only} expects 1 to 50 arguments`, path: argPath });
          return;
        }
        visit(arg, argPath, depth + 1);
        return;
      }
      for (const key of keys) {
        visit((v as Record<string, unknown>)[key], `${path}/${pointerEscape(key)}`, depth + 1);
      }
    }
  };

  visit(value, basePath, 1);
  return result;
}
