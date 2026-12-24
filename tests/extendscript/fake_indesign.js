// Runs extendscript/inkforge_layout.jsx under Node against a minimal in-memory
// InDesign document. Usage: node fake_indesign.js <script.jsx> <doc.json> <plan.json>
// Prints {log, stories, links} as JSON.
//
// It models the parts of the scripting DOM the script touches, including the
// behaviour behind the September 2026 failures: assigning story.contents keeps
// the OLD formatting at the OLD character positions. It is not a layout engine;
// "overflows" is an estimate based on each frame's "capacity".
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

const usage = (story) => story.chars.reduce((sum, x) => {
  const size = resolved(x, "pointSize");
  return sum + size * resolved(x, "leading") * (resolved(x, "horizontalScale") / 100);
}, 0);

const stories = {};
for (const [id, paragraphs] of Object.entries(input.stories)) stories[id] = new Story(id, paragraphs);

const links = {};
const pages = input.pages.map((p) => ({
  textFrames: collection((p.textFrames || []).map((f) => {
    const story = stories[f.story];
    const capacity = f.capacity === undefined ? Infinity : f.capacity * usage(story);
    return {
      id: f.id, geometricBounds: f.bounds, parentStory: story,
      get contents() { return story.contents; },
      get paragraphs() { return story.paragraphs; },
      get overflows() { return usage(story) > capacity; },
    };
  })),
  rectangles: collection((p.photos || []).map((f) => {
    links[f.id] = f.link;
    return {
      id: f.id, geometricBounds: f.bounds,
      allGraphics: [{ itemLink: { relink: (file) => { links[f.id] = file.fsName; } } }],
    };
  })),
  polygons: collection([]),
  ovals: collection([]),
}));

const doc = {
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

const args = { docPath: "issue.indd", planPath, issueDate: "2026-10-01", issueNumber: "10" };
const context = vm.createContext({
  $: { writeln() {} },
  File: FakeFile,
  FontStatus: { INSTALLED: "INSTALLED" },
  Capitalization: { ALL_CAPS: "AllCaps" },
  confirm: () => true,
  app: {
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
process.stdout.write(JSON.stringify({ log, stories: dump, links }));
