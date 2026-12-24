// Runs extendscript/inkforge_layout.jsx under Node against a minimal in-memory
// InDesign document. Usage: node fake_indesign.js <script.jsx> <doc.json> <plan.json>
// Prints {log, stories, links, frames} as JSON.
//
// It models the parts of the scripting DOM the script touches, including the
// behaviour behind the September 2026 failures: assigning story.contents keeps
// the OLD formatting at the OLD character positions, photos pushing text away in
// any frame they overlap, and geometry having to stay on the pasteboard. It is
// not a layout engine: "overflows" compares the area the characters need (see
// "charWidth", in ems) with the frame's area not covered by photos.
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const [, , scriptPath, docPath, planPath] = process.argv;
const input = JSON.parse(fs.readFileSync(docPath, "utf8"));

const PARAGRAPH_PROPS = new Set([
  "justification", "spanColumnType", "spanSplitColumnCount", "firstLineIndent",
  "leftIndent", "rightIndent", "spaceBefore", "spaceAfter", "hyphenation",
]);
const CHARACTER_PROPS = new Set([
  "appliedFont", "fontStyle", "pointSize", "leading", "capitalization",
  "horizontalScale", "verticalScale", "tracking", "fillColor", "fillTint",
]);
const DEFAULTS = {
  pointSize: 12, leading: 14.4, horizontalScale: 100, fontStyle: "Regular", capitalization: "Normal",
};

function collection(items) {
  return {
    length: items.length,
    item: (i) => items[i],
    everyItem: () => ({ getElements: () => items.slice() }),
  };
}

const styles = {};
for (const [name, props] of Object.entries(input.styles)) styles[name] = { name, isValid: true, props };

// A story is a list of characters; each keeps its own overrides, and the
// paragraph's style and overrides live on every character of the paragraph.
class Story {
  constructor(id, paragraphs) {
    this.id = id;
    this.chars = [];
    paragraphs.forEach((p, i) => {
      const text = p.runs.map((r) => r.text).join("");
      if (!text && i === paragraphs.length - 1) return;
      const para = { style: styles[p.style], overrides: { ...(p.overrides || {}) } };
      for (const { text: t, ...over } of p.runs) for (const c of t) this.chars.push({ c, para, over });
      if (i < paragraphs.length - 1) this.chars.push({ c: "\r", para, over: {} });
    });
  }
  get contents() { return this.chars.map((x) => x.c).join(""); }
  set contents(text) {
    const old = this.chars;
    const last = old[old.length - 1] || { para: { style: Object.values(styles)[0], overrides: {} }, over: {} };
    const chars = [...String(text)].map((c, i) => ({ c, over: { ...(old[i] || last).over }, para: (old[i] || last).para }));
    this.chars = chars;
    for (const [from, to] of this.bounds()) {
      const source = chars[to - 1].para;
      const para = { style: source.style, overrides: { ...source.overrides } };
      for (let i = from; i < to; i++) chars[i].para = para;
    }
  }
  bounds() {
    const out = [];
    let from = 0;
    this.chars.forEach((x, i) => { if (x.c === "\r") { out.push([from, i + 1]); from = i + 1; } });
    if (from < this.chars.length) out.push([from, this.chars.length]);
    return out;
  }
  // Like the DOM: removing or replacing one character leaves the others' formatting.
  get characters() {
    const chars = this.chars;
    return {
      length: chars.length,
      item: (i) => ({
        get contents() { return chars[i].c; },
        set contents(text) { chars.splice(i, 1, ...[...text].map((c) => ({ ...chars[i], c }))); },
        remove() { chars.splice(i, 1); },
      }),
    };
  }
  get paragraphs() { return collection(this.bounds().map(([a, b]) => textRange(this, a, b))); }
}

function resolved(ch, prop) {
  if (prop in ch.over) return ch.over[prop];
  if (prop in ch.para.overrides) return ch.para.overrides[prop];
  if (prop in ch.para.style.props) return ch.para.style.props[prop];
  return DEFAULTS[prop];
}

function textRange(story, from, to) {
  const chars = () => story.chars.slice(from, to);
  const methods = {
    get contents() { return chars().map((x) => x.c).join(""); },
    get appliedParagraphStyle() { return chars()[0].para.style; },
    get textStyleRanges() {
      const key = (x) => JSON.stringify([...CHARACTER_PROPS].map((p) => resolved(x, p)));
      const out = [];
      for (let i = from; i < to;) {
        let j = i + 1;
        while (j < to && key(story.chars[j]) === key(story.chars[i])) j++;
        out.push(textRange(story, i, j));
        i = j;
      }
      return collection(out);
    },
    get texts() { return [textRange(story, from, to)]; },
    applyParagraphStyle(style, clear) {
      const para = chars()[0].para;
      para.style = style;
      if (clear) this.clearOverrides();
    },
    applyCharacterStyle() {},
    clearOverrides() { for (const x of chars()) { x.over = {}; x.para.overrides = {}; } },
  };
  return new Proxy(methods, {
    get(t, prop) {
      if (PARAGRAPH_PROPS.has(prop) || CHARACTER_PROPS.has(prop)) return resolved(chars()[0], prop);
      return Reflect.get(t, prop);
    },
    set(t, prop, value) {
      if (PARAGRAPH_PROPS.has(prop)) chars()[0].para.overrides[prop] = value;
      else if (CHARACTER_PROPS.has(prop)) for (const x of chars()) x.over[prop] = value;
      else throw new Error("Unsupported property: " + String(prop));
      return true;
    },
  });
}

const charWidth = input.charWidth === undefined ? 0.42 : input.charWidth;
const textArea = (story) => story.chars.reduce((sum, x) => (
  sum + charWidth * resolved(x, "pointSize") * resolved(x, "leading") * (resolved(x, "horizontalScale") / 100)
), 0);

const stories = {};
for (const [id, paragraphs] of Object.entries(input.stories)) stories[id] = new Story(id, paragraphs);

const PAGE_HEIGHT = 822;
const PASTEBOARD = 72;
const links = {};
let nextId = 900000;

const overlap = (a, b) => Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])) *
  Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));

class PageItem {
  constructor(page, spec, list) {
    this.id = spec.id;
    this.page = page;
    this.list = list;
    this.locked = !!spec.locked;
    this.visible = spec.visible !== false;
    this.itemLayer = { locked: false, visible: true };
    this.geometricBounds = spec.bounds;
    list.push(this);
  }
  get geometricBounds() { return this.box.slice(); }
  set geometricBounds(b) {
    if (this.locked) throw new Error("The item is locked.");
    const flat = this instanceof Line;
    if (!b.every(Number.isFinite) || b[2] < b[0] || b[3] < b[1] ||
        (!flat && (b[2] === b[0] || b[3] === b[1]))) throw new Error("Invalid bounds: " + b);
    if (b[0] < -PASTEBOARD || b[2] > PAGE_HEIGHT + PASTEBOARD) throw new Error("Outside the pasteboard: " + b);
    this.box = [...b];
  }
  move(to, by) {
    if (to !== undefined) throw new Error("Only relative moves are modelled");
    const [t, l, b, r] = this.box;
    this.geometricBounds = [t + by[1], l + by[0], b + by[1], r + by[0]];
  }
  remove() { this.list.splice(this.list.indexOf(this), 1); }
}

class TextFrame extends PageItem {
  constructor(page, spec, story) {
    super(page, spec, page.text);
    this.parentStory = story;
    this.textFramePreferences = { textColumnCount: spec.columns || 1 };
    this.nextTextFrame = spec.threaded ? {} : null;
    this.previousTextFrame = null;
  }
  get contents() { return this.parentStory.contents; }
  get paragraphs() { return this.parentStory.paragraphs; }
  get overflows() {
    const covered = this.page.photos.reduce((sum, p) => (
      sum + (p.textWrapPreferences.textWrapMode === "None" ? 0 : overlap(this.box, p.box))
    ), 0);
    return textArea(this.parentStory) > overlap(this.box, this.box) - covered;
  }
  duplicate() {
    const id = nextId++;
    const story = new Story("copy" + id, []);
    story.chars = this.parentStory.chars.map((x) => ({ ...x, over: { ...x.over } }));
    const paras = new Map();
    for (const x of story.chars) {
      if (!paras.has(x.para)) paras.set(x.para, { style: x.para.style, overrides: { ...x.para.overrides } });
      x.para = paras.get(x.para);
    }
    stories[story.id] = story;
    return new TextFrame(
      this.page, { id, bounds: this.box, columns: this.textFramePreferences.textColumnCount }, story,
    );
  }
}

// As in InDesign, a straight line's bounds have zero height or width.
class Line extends PageItem {
  constructor(page, spec) { super(page, spec, page.lines); }
  duplicate() { return new Line(this.page, { id: nextId++, bounds: this.box }); }
}

class Photo extends PageItem {
  constructor(page, spec) {
    super(page, spec, page.photos);
    links[this.id] = spec.link;
    this.textWrapPreferences = { textWrapMode: "BoundingBox", textWrapOffset: [0, 0, 0, 0] };
    this.allGraphics = [{ itemLink: { relink: (file) => { links[this.id] = file.fsName; } } }];
  }
  // A frame whose picture was not refitted after a change shows up as "fitted: false".
  fit(option) {
    if (option === "fill") this.filled = true;
    if (option === "center" && this.filled) this.fitted = [...this.box];
  }
  duplicate() { return new Photo(this.page, { id: nextId++, bounds: this.box, link: links[this.id] }); }
}

const pages = input.pages.map((p) => {
  const page = { text: [], photos: [], others: [], lines: [] };
  for (const f of p.textFrames || []) new TextFrame(page, f, stories[f.story]);
  for (const f of p.photos || []) new Photo(page, f);
  for (const f of p.lines || []) new Line(page, f);
  for (const f of p.others || []) new PageItem(page, f, page.others);
  page.textFrames = collection(page.text);
  page.rectangles = collection(page.photos);
  page.polygons = collection([]);
  page.ovals = collection([]);
  page.pageItems = {
    everyItem: () => ({ getElements: () => [...page.text, ...page.photos, ...page.others, ...page.lines] }),
  };
  return page;
});

const doc = {
  stories: { everyItem: () => ({ getElements: () => Object.values(stories) }) },
  pages: collection(pages),
  paragraphStyles: { itemByName: (n) => styles[n] || { isValid: false } },
  characterStyles: { item: () => ({ name: "[None]" }) },
  textVariables: { itemByName: () => ({ isValid: false }) },
};

class FakeFile {
  constructor(p) { this.fsName = String(p); }
  open() { return true; }
  close() {}
  read() { return fs.readFileSync(this.fsName, "utf8"); }
}

const args = {
  docPath: "issue.indd", planPath, issueDate: "2026-10-01", issueNumber: "10", ...input.scriptArgs,
};
const scriptPreferences = { measurementUnit: "document" };
const context = vm.createContext({
  $: { writeln() {} },
  File: FakeFile,
  FontStatus: { INSTALLED: "INSTALLED" },
  Capitalization: { ALL_CAPS: "AllCaps" },
  TextWrapModes: { NONE: "None" },
  FitOptions: { FILL_PROPORTIONALLY: "fill", CENTER_CONTENT: "center" },
  MeasurementUnits: { POINTS: "points" },
  confirm: () => true,
  app: {
    scriptPreferences,
    fonts: { itemByName: (name) => ({ name, isValid: true, status: "INSTALLED" }) },
    scriptArgs: { isDefined: (k) => k in args, get: (k) => args[k] },
    open: () => doc,
  },
});

const source = fs.readFileSync(scriptPath, "utf8")
  .replace(/^\uFEFF/, "")
  .replace(/^#target.*$/m, "")
  .replace(/^#include "(.+)"$/m, (_, rel) => fs.readFileSync(path.join(path.dirname(scriptPath), rel), "utf8"));
const log = vm.runInContext(source, context);

const dump = {};
for (const [id, story] of Object.entries(stories)) {
  dump[id] = story.bounds().map(([a, b]) => ({
    style: story.chars[a].para.style.name,
    ...story.chars[a].para.overrides,
    runs: textRange(story, a, b).textStyleRanges.everyItem().getElements().map((r) => {
      const run = { text: r.contents.replace(/\r$/, "") };
      for (const p of CHARACTER_PROPS) if (r[p] !== undefined) run[p] = r[p];
      return run;
    }).filter((r) => r.text),
  }));
}
if (scriptPreferences.measurementUnit !== "document") throw new Error("measurementUnit was not restored");
const frames = pages.map((page) => ({
  text: page.text.map((f) => ({
    id: f.id, story: f.parentStory.id, bounds: f.box, overflows: f.overflows,
    columns: f.textFramePreferences.textColumnCount,
  })),
  lines: page.lines.map((f) => ({ id: f.id, bounds: f.box })),
  photos: page.photos.map((f) => ({
    id: f.id, bounds: f.box, link: links[f.id], wrap: f.textWrapPreferences.textWrapMode,
    fitted: !!f.fitted && [2, 3].every((i) => (
      Math.abs((f.fitted[i] - f.fitted[i - 2]) - (f.box[i] - f.box[i - 2])) < 0.01
    )),
  })),
}));
process.stdout.write(JSON.stringify({ log, stories: dump, links, frames }));
