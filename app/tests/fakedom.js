// A minimal DOM for UI module tests (node --test). Just what the modules use: elements and SVG
// elements, attributes, classList, dataset, style, text (an element's own text shows as one text
// node in childNodes), events with bubbling, closest() for "tag.class" selectors. Not loaded by
// the app.

class ClassList {
  constructor(node) {
    this.node = node;
  }
  _list() {
    return this.node.className.split(/\s+/).filter(Boolean);
  }
  contains(c) {
    return this._list().includes(c);
  }
  add(...cs) {
    const l = this._list();
    for (const c of cs) if (!l.includes(c)) l.push(c);
    this.node.className = l.join(' ');
  }
  remove(...cs) {
    this.node.className = this._list().filter((c) => !cs.includes(c)).join(' ');
  }
  toggle(c, force) {
    const on = force === undefined ? !this.contains(c) : Boolean(force);
    if (on) this.add(c);
    else this.remove(c);
    return on;
  }
}

export class FakeNode {
  constructor(doc, tag, ns = null) {
    this.ownerDocument = doc;
    this.tagName = tag.toUpperCase();
    this.ns = ns;
    this.children = [];
    this.parent = null;
    this.className = '';
    this.dataset = {};
    this.style = { setProperty: (k, v) => (this.style[k] = v), removeProperty: (k) => delete this.style[k] };
    this.attrs = {};
    this._text = '';
    this.listeners = {};
    this.classList = new ClassList(this);
    this.hidden = false;
  }
  get parentNode() {
    return this.parent;
  }
  get parentElement() {
    return this.parent;
  }
  get nodeType() {
    return this.tagName === '#TEXT' ? 3 : 1;
  }
  /** A text node's text. */
  get data() {
    return this._text;
  }
  /** Children, after the element's own text as a text node (what textContent = ... makes). */
  get childNodes() {
    if (this.tagName === '#TEXT' || !this._text) return this.children;
    if (!this._textNode) {
      this._textNode = new FakeNode(this.ownerDocument, '#text');
      this._textNode._text = this._text;
      this._textNode.parent = this;
    }
    return [this._textNode, ...this.children];
  }
  get firstChild() {
    return this.childNodes[0] ?? null;
  }
  get previousSibling() {
    const sibs = this.parent?.children ?? [];
    const k = sibs.indexOf(this);
    return k > 0 ? sibs[k - 1] : null;
  }
  /** Insert `node` right after this one. */
  after(node) {
    if (!this.parent) return;
    node.parent?.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = this.parent;
    this.parent.children.splice(this.parent.children.indexOf(this) + 1, 0, node);
  }
  getBoundingClientRect() {
    return this.rect ?? { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  scrollTo(o) {
    this.scrollTop = o?.top ?? 0;
  }
  setPointerCapture(id) {
    this.captured = id;
  }
  releasePointerCapture() {
    this.captured = null;
  }
  get isConnected() {
    let p = this;
    while (p.parent) p = p.parent;
    return p.tagName === 'ROOT';
  }
  append(...nodes) {
    for (const n of nodes) {
      if (n == null) continue;
      if (n.tagName === '#FRAGMENT') {
        this.append(...n.children.splice(0));
        continue;
      }
      if (typeof n === 'string') {
        const t = new FakeNode(this.ownerDocument, '#text');
        t._text = n;
        t.parent = this;
        this.children.push(t);
        continue;
      }
      n.parent?.children.splice(n.parent.children.indexOf(n), 1);
      n.parent = this;
      this.children.push(n);
    }
  }
  replaceChildren(...nodes) {
    for (const c of this.children) c.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = null;
  }
  set textContent(t) {
    for (const c of this.children) c.parent = null;
    this._textNode = null;
    this._text = String(t);
    this.children = [];
  }
  get textContent() {
    return [this._text, ...this.children.map((c) => c.textContent)].filter(Boolean).join(' ');
  }
  setAttribute(k, v) {
    this.attrs[k] = String(v);
    if (k === 'class') this.className = String(v);
    if (k.startsWith('data-')) this.dataset[k.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = String(v);
  }
  getAttribute(k) {
    return k in this.attrs ? this.attrs[k] : null;
  }
  removeAttribute(k) {
    delete this.attrs[k];
  }
  addEventListener(t, f) {
    (this.listeners[t] ??= new Set()).add(f);
  }
  removeEventListener(t, f) {
    this.listeners[t]?.delete(f);
  }
  /** Fire an event at this node only. */
  emit(type, ev = {}) {
    for (const f of this.listeners[type] ?? []) f({ type, target: this, ...ev });
  }
  contains(n) {
    for (let p = n; p; p = p.parent) if (p === this) return true;
    return false;
  }
  /** Supports "tag.class" and ".class". */
  closest(sel) {
    const [tag, cls] = sel.split('.');
    for (let p = this; p; p = p.parent) {
      if ((!tag || p.tagName === tag.toUpperCase()) && (!cls || p.classList.contains(cls))) return p;
    }
    return null;
  }
  /** Dispatch a click on this node, bubbling. */
  click() {
    for (let p = this; p; p = p.parent) for (const f of p.listeners.click ?? []) f({ target: this, type: 'click' });
  }
  /** Descendants (and self) with a class name, or matching a predicate. */
  all(match) {
    const test = typeof match === 'function' ? match : (n) => n.classList.contains(match);
    const out = [];
    const walk = (n) => {
      if (n.tagName !== '#TEXT' && test(n)) out.push(n);
      n.children.forEach(walk);
    };
    walk(this);
    return out;
  }
  focus() {
    this.ownerDocument.activeElement = this;
  }
}

export class FakeDocument {
  constructor() {
    this.activeElement = null;
    this.listeners = {};
  }
  addEventListener(t, f) {
    (this.listeners[t] ??= new Set()).add(f);
  }
  removeEventListener(t, f) {
    this.listeners[t]?.delete(f);
  }
  emit(type, ev = {}) {
    for (const f of this.listeners[type] ?? []) f({ type, target: this, ...ev });
  }
  createElement(tag) {
    return new FakeNode(this, tag);
  }
  createDocumentFragment() {
    return new FakeNode(this, '#fragment');
  }
  createElementNS(ns, tag) {
    return new FakeNode(this, tag, ns);
  }
}
