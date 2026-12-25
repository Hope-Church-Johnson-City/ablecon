// A small XML tree for Live sets (.als): enough to read, change and write them, like Python's
// ElementTree, which Jeremy's prep scripts used. Live's XML is plain: elements with attributes,
// whitespace between them, no mixed content. Text and whitespace are kept, so a file read and written
// again keeps its shape.

export interface XmlElement {
  tag: string;
  attrs: Array<[string, string]>; // in order
  children: XmlElement[];
  /** Whitespace (or text) before the first child, and after each child (like ElementTree's text/tail). */
  text: string;
  tail: string;
}

/** Text as written in the file, as it reads (&amp; is &). */
export const decode = (s: string) => s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
  if (e[0] === '#') return String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
  return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }[e.toLowerCase()]!;
});
const encodeAttr = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  .replace(/\n/g, '&#10;').replace(/\r/g, '&#13;').replace(/\t/g, '&#9;');
const encodeText = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export function el(tag: string, attrs: Record<string, string | number> = {}): XmlElement {
  return { tag, attrs: Object.entries(attrs).map(([k, v]) => [k, String(v)]), children: [], text: '', tail: '' };
}

/** Parses a whole document; returns its root element. */
export function parseXml(xml: string): XmlElement {
  const re = /<(\/?)([A-Za-z_][\w.:-]*)((?:\s+[\w.:-]+\s*=\s*"[^"]*")*)\s*(\/?)>|<\?[\s\S]*?\?>|<!--[\s\S]*?-->/g;
  const attrRe = /([\w.:-]+)\s*=\s*"([^"]*)"/g;
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  let last = 0;
  let prev: { el: XmlElement; asTail: boolean } | null = null; // where text between tags goes
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const between = xml.slice(last, m.index);
    last = re.lastIndex;
    if (prev && between) {
      if (prev.asTail) prev.el.tail += decode(between);
      else prev.el.text += decode(between);
    }
    if (!m[2]) continue; // declaration or comment
    if (m[1]) {
      const done = stack.pop()!;
      prev = { el: done, asTail: true };
      continue;
    }
    const node = el(m[2]);
    for (let a = attrRe.exec(m[3]); a; a = attrRe.exec(m[3])) node.attrs.push([a[1], decode(a[2])]);
    attrRe.lastIndex = 0;
    if (stack.length) stack[stack.length - 1].children.push(node);
    else if (!root) root = node;
    if (m[4]) prev = { el: node, asTail: true };
    else {
      stack.push(node);
      prev = { el: node, asTail: false };
    }
  }
  if (!root || stack.length) throw new Error('not a complete XML document');
  return root;
}

/** Writes a document the way Live writes its sets. */
export function serializeXml(root: XmlElement): string {
  const out: string[] = ['<?xml version="1.0" encoding="UTF-8"?>\n'];
  const write = (e: XmlElement) => {
    out.push(`<${e.tag}`);
    for (const [k, v] of e.attrs) out.push(` ${k}="${encodeAttr(v)}"`);
    if (!e.children.length && !e.text) out.push(' />');
    else {
      out.push('>', encodeText(e.text));
      for (const c of e.children) write(c);
      out.push(`</${e.tag}>`);
    }
    out.push(encodeText(e.tail));
  };
  write(root);
  return out.join('');
}

// ---- finding things (paths like ElementTree's: "A/B/C", children only) ---------------------------

export function attr(e: XmlElement, name: string): string | undefined {
  return e.attrs.find(([k]) => k === name)?.[1];
}

export function setAttr(e: XmlElement, name: string, value: string | number): void {
  const a = e.attrs.find(([k]) => k === name);
  if (a) a[1] = String(value);
  else e.attrs.push([name, String(value)]);
}

/** The first element at `path` (child tags separated by "/"), or undefined. */
export function find(e: XmlElement, path: string): XmlElement | undefined {
  let cur: XmlElement | undefined = e;
  for (const part of path.split('/')) {
    cur = cur?.children.find((c) => c.tag === part);
    if (!cur) return undefined;
  }
  return cur;
}

/** Every element at `path`. */
export function findAll(e: XmlElement, path: string): XmlElement[] {
  const parts = path.split('/');
  let level = [e];
  for (const part of parts) level = level.flatMap((x) => x.children.filter((c) => c.tag === part));
  return level;
}

/** Every element below `e` (and `e` itself), in document order, optionally only those named `tag`. */
export function* iter(e: XmlElement, tag?: string): Generator<XmlElement> {
  if (!tag || e.tag === tag) yield e;
  for (const c of e.children) yield* iter(c, tag);
}

/** The Value attribute at `path`. Throws when it isn't there (as the scripts did). */
export function value(e: XmlElement, path: string): string {
  const x = find(e, path);
  const v = x && attr(x, 'Value');
  if (v === undefined) throw new Error(`no ${path} in ${e.tag}`);
  return v;
}

export function setValue(e: XmlElement, path: string, v: string | number): void {
  const x = find(e, path);
  if (!x) throw new Error(`no ${path} in ${e.tag}`);
  setAttr(x, 'Value', v);
}

/** A deep copy. */
export function clone(e: XmlElement): XmlElement {
  return { tag: e.tag, attrs: e.attrs.map(([k, v]) => [k, v]), children: e.children.map(clone), text: e.text, tail: e.tail };
}

export function remove(parent: XmlElement, child: XmlElement): void {
  const i = parent.children.indexOf(child);
  if (i >= 0) parent.children.splice(i, 1);
}

/** A new child at the end (ElementTree's SubElement). */
export function subElement(parent: XmlElement, tag: string, attrs: Record<string, string | number> = {}): XmlElement {
  const c = el(tag, attrs);
  parent.children.push(c);
  return c;
}

/** Python's repr() of a float: "76.0" for whole numbers, else the shortest form. */
export function pyRepr(n: number): string {
  if (Number.isInteger(n) && Math.abs(n) < 1e16) return `${n}.0`;
  const s = String(n);
  return /e/.test(s) ? s.replace(/e([+-])(\d)$/, 'e$10$2') : s;
}

/** Python's '%g' (6 significant digits, no trailing zeros). */
export function pyG(n: number, digits = 6): string {
  if (n === 0) return '0';
  const exp = Math.floor(Math.log10(Math.abs(n)));
  if (exp < -4 || exp >= digits) {
    const [m, e] = n.toExponential(digits - 1).split('e');
    const mant = m.includes('.') ? m.replace(/\.?0+$/, '') : m;
    const ev = Number(e);
    return `${mant}e${ev < 0 ? '-' : '+'}${String(Math.abs(ev)).padStart(2, '0')}`;
  }
  const fixed = n.toFixed(Math.max(0, digits - 1 - exp));
  return fixed.includes('.') ? fixed.replace(/\.?0+$/, '') : fixed;
}
