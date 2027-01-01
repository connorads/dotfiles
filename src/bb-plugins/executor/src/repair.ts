type JsonSchema = Record<string, unknown>;
interface Node {
  type: string;
  fields: Map<string, Node>;
  required: Set<string>;
  item?: Node;
}

export interface Repair {
  before: unknown;
  after: unknown;
  rulesApplied: string[];
}

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const compiled = new WeakMap<JsonSchema, Node>();

function compile(schema: JsonSchema, depth = 0): Node {
  const cached = compiled.get(schema);
  if (cached) return cached;
  const type =
    typeof schema.type === 'string' && !['oneOf', 'allOf', 'anyOf', '$ref', 'if'].some((k) => k in schema)
      ? schema.type
      : '';
  const node: Node = { type, fields: new Map(), required: new Set() };
  if (depth > 48) return { ...node, type: '' };
  compiled.set(schema, node);
  if (type === 'object' && record(schema.properties)) {
    for (const [name, field] of Object.entries(schema.properties)) {
      if (record(field)) node.fields.set(name, compile(field, depth + 1));
    }
    if (Array.isArray(schema.required)) {
      for (const key of schema.required) if (typeof key === 'string') node.required.add(key);
    }
  }
  if (type === 'array' && record(schema.items)) node.item = compile(schema.items, depth + 1);
  return node;
}

function numberFrom(text: string, integer: boolean) {
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(text)) return;
  const n = Number(text);
  if (Number.isFinite(n) && (Number.isInteger(n) ? Number.isSafeInteger(n) : !integer)) return n;
}

/** Only Executor tools can opt into the top-level working-directory alias. */
export function repairToolInput(schema: JsonSchema, before: unknown): Repair {
  const fields = compile(schema).fields;
  if (!fields.has('workdir') || fields.has('cwd') || !record(before) ||
      !Object.hasOwn(before, 'cwd') || Object.hasOwn(before, 'workdir')) return repairInput(schema, before);
  const { cwd, ...rest } = before;
  const fixed = repairInput(schema, { ...rest, workdir: cwd });
  return { before, after: fixed.after, rulesApplied: ['$ use workdir instead of cwd', ...fixed.rulesApplied] };
}

/** Repair shape only. Leave unknown fields, unions and all policy decisions to validation. */
export function repairInput(schema: JsonSchema, before: unknown): Repair {
  const rulesApplied: string[] = [];
  function visit(node: Node, raw: unknown, path: string, depth: number): unknown {
    if (!node.type || depth > 48) return raw;
    let value = raw;
    const mark = (rule: string) => {
      if (rulesApplied.length < 24) rulesApplied.push(path.slice(0, 80) + ' ' + rule);
    };
    if (Array.isArray(value) && value.length === 1 && node.type !== 'array') {
      value = value[0];
      mark('unwrap singleton');
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (node.type === 'number' || node.type === 'integer') {
        const n = numberFrom(text, node.type === 'integer');
        if (n !== undefined) {
          mark('use ' + node.type);
          return n;
        }
      }
      if (node.type === 'boolean' && (text === 'true' || text === 'false')) {
        mark('use boolean');
        return text === 'true';
      }
      if ((node.type === 'object' || node.type === 'array') && /^[[{]/.test(text)) {
        try {
          const decoded: unknown = JSON.parse(text);
          if (record(decoded) || (node.type === 'array' && Array.isArray(decoded))) {
            value = decoded;
            mark('use native JSON');
          }
        } catch {
          return raw;
        }
      }
    }
    if (node.type === 'array' && value !== null) {
      if (!Array.isArray(value)) {
        value = [value];
        mark('wrap singleton');
      }
      const item = node.item;
      return item && Array.isArray(value)
        ? value.map((v, i) => visit(item, v, path + '[' + i + ']', depth + 1))
        : value;
    }
    if (node.type !== 'object' || !record(value)) return value;
    const out = { ...value };
    for (const [key, child] of node.fields) {
      if (!Object.hasOwn(out, key) || !child.type) continue;
      const field = out[key];
      const placeholder =
        (field === null && child.type !== 'null') ||
        (record(field) && !Object.keys(field).length && child.type !== 'object');
      if (placeholder && !node.required.has(key)) {
        delete out[key];
        mark('omit optional ' + key.slice(0, 80));
      } else {
        out[key] = visit(child, field, path + '.' + key, depth + 1);
      }
    }
    return out;
  }
  const after = visit(compile(schema), before, '$', 0);
  return { before, after: rulesApplied.length ? after : before, rulesApplied };
}

export function coaching(repair: Repair): string {
  if (!repair.rulesApplied.length) return '';
  const rules = repair.rulesApplied
    .join(', ')
    .replace(/[<>\r\n]/g, '')
    .slice(0, 460);
  return '<tool-repair>Next time: ' + rules + '.</tool-repair>\n';
}
