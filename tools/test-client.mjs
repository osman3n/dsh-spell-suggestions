/**
 * Offline check of the built client bundle: loads client.js through a stub
 * module loader, runs apply() against a fake contextMenus service, then queries
 * the suggestion engine directly. This proves data, ranking and wiring without
 * a browser.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
let source = readFileSync(join(ROOT, "client.js"), "utf8");

const NEEDLE = 'return { apply };';
if (!source.includes(NEEDLE)) throw new Error("cannot find factory return statement");
source = source.replace(
  NEEDLE,
  "return { apply, __test: { suggestionsFor, dictionary, distance, maxCostFor, parseContext, contextForText, contextFromComposer, fitMenuToViewport, menuRowContainer } };",
);

let captured = null;
const sandbox = {
  console,
  window: {
    __ModuleLoader__: {
      load(spec) {
        captured = spec;
      },
    },
    localStorage: {
      store: new Map(),
      getItem(key) {
        return this.store.has(key) ? this.store.get(key) : null;
      },
      setItem(key, value) {
        this.store.set(key, String(value));
      },
    },
    getSelection() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
  },
  document: {
    addEventListener() {},
    removeEventListener() {},
    activeElement: null,
  },
  Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
  InputEvent: class {},
  navigator: { clipboard: { readText: async () => "" } },
};
vm.createContext(sandbox);
vm.runInContext(source, sandbox, { filename: "client.js" });

if (!captured) throw new Error("module loader was not called");
if (captured.id !== "@osman3n/dsh-spell-suggestions") throw new Error("unexpected module id " + captured.id);

let contributed = null;
const disposers = [];
const contextMenus = {
  register(def) {
    contributed = def;
    return () => disposers.push("menu");
  },
  notify() {},
  open() {},
  close() {},
};
const ctx = {
  // cordis: ctx.get(name) reads a service without the inject requirement, and
  // reading ctx.<service> for anything not injected throws. The plugin must
  // only ever go through get().
  get(name) {
    return name === "contextMenus" ? contextMenus : undefined;
  },
  effect(fn, label) {
    const dispose = fn();
    disposers.push(label);
    return dispose;
  },
};

const exports = captured.factory(() => ({}));
if (typeof exports.apply !== "function") throw new Error("apply is not exported");

// Regression: when the sibling context-menu plugin has not provided its
// service yet, apply() must still activate. It used to read ctx.contextMenus
// directly and throw, which failed the whole client entry at boot:
// "web boot: 1 entry did not activate".
const quiet = [];
exports.apply({
  get() {
    return undefined;
  },
  effect(fn, label) {
    quiet.push(label);
    fn();
    return () => {};
  },
});
if (contributed !== null) throw new Error("contributed a menu without a menu service");
if (quiet.length !== 2) throw new Error("unexpected effects without a menu service: " + quiet.join(","));

exports.apply(ctx);

const problems = [];
const check = (label, condition, detail) => {
  if (!condition) problems.push(label + (detail ? ` — ${detail}` : ""));
};

check("contributions registered", contributed !== null);
check("target kind", contributed && contributed.target === "spell-suggestions", contributed && contributed.target);
check("disposers registered", disposers.length === 3, String(disposers.length));check("unknown token resolves to empty", Array.isArray(contributed.resolve({ token: 12345 })) && contributed.resolve({ token: 12345 }).length === 0);
check("resolve tolerates junk", Array.isArray(contributed.resolve(null)));

const { suggestionsFor, dictionary } = exports.__test;
check("dictionary loaded", dictionary.size > 25000, String(dictionary.size));

const { parseContext } = exports.__test;
const parsed = parseContext("email address 10\nred dress 7\nzero pair 0\nbad\nEmail Address 3\nx y 11\n");
check(
  "context table parses scored pairs",
  parsed && typeof parsed.get === "function" && parsed.size === 2,
  String(parsed && parsed.size),
);
check("context table keeps email address", parsed.get("email address") === 10, String(parsed.get("email address")));
check("context table keeps red dress", parsed.get("red dress") === 7, String(parsed.get("red dress")));
check(
  "context parser rejects malformed lines",
  !parsed.has("zero pair") && !parsed.has("x y") && !parsed.has("Email Address"),
);
check("context parser tolerates missing data", parseContext(undefined).size === 0 && parseContext("").size === 0);

const { distance, maxCostFor } = exports.__test;
check("keyboard-neighbour substitution costs 6", distance("form", "dorm", 35) === 6, String(distance("form", "dorm", 35)));
check("vowel substitution costs 8", distance("form", "farm", 35) === 8, String(distance("form", "farm", 35)));
check("transposition costs 7", distance("from", "form", 35) === 7, String(distance("from", "form", 35)));
check(
  "doubled-letter insertions are discounted",
  distance("adres", "address", 35) === 8,
  String(distance("adres", "address", 35)),
);
check(
  "length thresholds",
  maxCostFor(4) === 20 && maxCostFor(5) === 25 && maxCostFor(7) === 25 && maxCostFor(8) === 35,
);

const hardCases = [
  ["sucssuful", "successful"],
  ["dissapoiting", "disappointing"],
  ["unessasarily", "unnecessarily"],
  ["avaiblity", "availability"],
  ["ineffiect", "inefficient"],
  ["acquantences", "acquaintances"],
];
console.log("hard word       -> suggestions");
for (const [word, expected] of hardCases) {
  const list = suggestionsFor(word);
  console.log(`${word.padEnd(15)} -> ${list.join(", ")}`);
  check(
    `hard suggestion for ${word}`,
    list.includes(expected),
    "expected " + expected + ", got " + JSON.stringify(list),
  );
}
const adresWords = suggestionsFor("adres");
check(
  "word-only adres starts with acres, dares, address",
  adresWords[0] === "acres" && adresWords[1] === "dares" && adresWords[2] === "address",
  JSON.stringify(adresWords),
);

const bare = suggestionsFor("adres");
const emailOnly = suggestionsFor("adres", { prev: "email" });
check("email context puts address first", emailOnly[0] === "address", JSON.stringify(emailOnly));
check(
  "context only reorders word-only candidates",
  emailOnly.length === bare.length && emailOnly.every((item) => bare.includes(item)),
  JSON.stringify({ bare, emailOnly }),
);
const unmatched = suggestionsFor("adres", { prev: "please", next: "this" });
check("unmatched context equals word-only order", unmatched.join(",") === bare.join(","), JSON.stringify(unmatched));
check(
  "context with both sides ranks address",
  suggestionsFor("adres", { prev: "email", next: "is" })[0] === "address",
  JSON.stringify(suggestionsFor("adres", { prev: "email", next: "is" })),
);
check(
  "red dres ranks dress first",
  suggestionsFor("dres", { prev: "red" })[0] === "dress",
  JSON.stringify(suggestionsFor("dres", { prev: "red" })),
);
check("word-only dres still ranks dress first", suggestionsFor("dres")[0] === "dress", JSON.stringify(suggestionsFor("dres")));
check(
  "curated which stays first with context",
  suggestionsFor("wich", { prev: "which" })[0] === "which",
  JSON.stringify(suggestionsFor("wich", { prev: "which" })),
);
check(
  "curated which stays first without context",
  suggestionsFor("wich")[0] === "which",
  JSON.stringify(suggestionsFor("wich")),
);
check(
  "context input is normalized",
  suggestionsFor("Adres", { prev: "Email" })[0] === "Address",
  JSON.stringify(suggestionsFor("Adres", { prev: "Email" })),
);
check(
  "unknown context words are ignored",
  suggestionsFor("adres", { prev: "zzzq", next: "qqqz" }).join(",") === bare.join(","),
);
const withContext = suggestionsFor("sucssuful", { prev: "email", next: "address" });
const withoutContext = suggestionsFor("sucssuful");
check(
  "context never creates candidates",
  withContext.length === withoutContext.length && withContext.every((item) => withoutContext.includes(item)),
  JSON.stringify({ withContext, withoutContext }),
);
check(
  "word-only scoring is deterministic",
  JSON.stringify(suggestionsFor("adres")) === JSON.stringify(suggestionsFor("adres", undefined)),
);

const { contextForText, contextFromComposer } = exports.__test;

const text1 = "Please email adres this now";
const start1 = text1.indexOf("adres");
const ctx1 = contextForText(text1, start1, start1 + 5);
check("context finds the previous word", ctx1.prev === "email", JSON.stringify(ctx1));
check("context finds the next word", ctx1.next === "this", JSON.stringify(ctx1));

const text2 = "Email, adres, now";
const start2 = text2.indexOf("adres");
const ctx2 = contextForText(text2, start2, start2 + 5);
check(
  "context ignores punctuation and case",
  ctx2.prev === "email" && ctx2.next === "now",
  JSON.stringify(ctx2),
);

const text3 = "I don\u2019t adres it";
const start3 = text3.indexOf("adres");
const ctx3 = contextForText(text3, start3, start3 + 5);
check(
  "context keeps apostrophe words normalized",
  ctx3.prev === "don't" && ctx3.next === "it",
  JSON.stringify(ctx3),
);

const text4 = "email\nadres\nthis";
const start4 = text4.indexOf("adres");
const ctx4 = contextForText(text4, start4, start4 + 5);
check(
  "context does not cross line boundaries",
  ctx4.prev === undefined && ctx4.next === undefined,
  JSON.stringify(ctx4),
);

const text5 = "email adres\nthis";
const start5 = text5.indexOf("adres");
const ctx5 = contextForText(text5, start5, start5 + 5);
check(
  "context stops the next word at a newline",
  ctx5.prev === "email" && ctx5.next === undefined,
  JSON.stringify(ctx5),
);

const text6 = "email\nadres this";
const start6 = text6.indexOf("adres");
const ctx6 = contextForText(text6, start6, start6 + 5);
check(
  "context stops the previous word at a newline",
  ctx6.prev === undefined && ctx6.next === "this",
  JSON.stringify(ctx6),
);

const contextTextNode = (data) => ({ nodeType: 3, data, childNodes: [], parentElement: null });
const contextElement = (tagName, children = []) => {
  const element = { nodeType: 1, tagName, childNodes: children, parentElement: null };
  for (const child of children) child.parentElement = element;
  return element;
};

const adresNode = contextTextNode("adres");
const inlineParagraph = contextElement("P", [
  contextTextNode("Please email "),
  contextElement("SPAN", [adresNode]),
  contextTextNode(" this"),
]);
const inlineRoot = contextElement("DIV", [inlineParagraph]);
const inline = contextFromComposer(inlineRoot, adresNode, 0, 5);
check(
  "composer context reads inline siblings",
  inline.prev === "email" && inline.next === "this",
  JSON.stringify(inline),
);

const adresParagraph = contextElement("P", [contextTextNode("adres")]);
const paragraphRoot = contextElement("DIV", [
  contextElement("P", [contextTextNode("email")]),
  adresParagraph,
  contextElement("P", [contextTextNode("this")]),
]);
const isolated = contextFromComposer(paragraphRoot, adresParagraph.childNodes[0], 0, 5);
check(
  "composer context stays in its own paragraph",
  isolated.prev === undefined && isolated.next === undefined,
  JSON.stringify(isolated),
);

const brParagraph = contextElement("P", [
  contextTextNode("email"),
  contextElement("BR"),
  contextTextNode("adres"),
  contextElement("BR"),
  contextTextNode("this"),
]);
const brRoot = contextElement("DIV", [brParagraph]);
const br = contextFromComposer(brRoot, brParagraph.childNodes[2], 0, 5);
check(
  "composer context stops at line breaks",
  br.prev === undefined && br.next === undefined,
  JSON.stringify(br),
);

const cases = [
  ["recieve", "receive"],
  ["definately", "definitely"],
  ["seperate", "separate"],
  ["dont", "don't"],
  ["teh", "the"],
  ["implmentation", "implementation"],
  ["accomodate", "accommodate"],
  ["succesful", "successful"],
  ["performace", "performance"],
  ["untill", "until"],
  ["Recieve", "Receive"],
];

console.log("word            -> suggestions");
for (const [word, expected] of cases) {
  const started = process.hrtime.bigint();
  const list = suggestionsFor(word);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  const hit = list.some((item) => item.toLowerCase() === expected.toLowerCase());
  console.log(`${word.padEnd(15)} -> ${list.join(", ")}   [${ms.toFixed(2)} ms]`);
  check(`suggestion for ${word}`, hit, "expected " + expected + ", got " + JSON.stringify(list));
}

for (const word of ["the", "github", "javascript", "typescript", "plugin", "kubernetes", "composer", "spellcheck", "don't", "config", "implementation", "configuration", "receive"]) {
  check(`known word ${word}`, dictionary.has(word), "not in dictionary");
}

const slow = [];
for (const word of ["implementatoin", "configuratoin", "unnecesarily", "internatonal", "widht", "recieving"]) {
  const started = process.hrtime.bigint();
  const list = suggestionsFor(word);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  slow.push(`${word}:${ms.toFixed(1)}ms(${list.length})`);
  check(`suggestions for ${word}`, list.length > 0, "none");
}
console.log("timing: " + slow.join("  "));

// Regression for the in-plugin fallback that keeps a tall menu reachable. The
// shared menu already clamps and scrolls itself, so the fitter must be a no-op
// in that case and only step in when the measured box leaves the viewport or
// its rows overflow a container that cannot scroll.
const { fitMenuToViewport } = exports.__test;

function fakeMenu({ top = 100, height = 600, width = 200, right = 400, rows = 12, clientHeight = 600, scrollHeight = 600, overflowY = "visible" } = {}) {
  const items = Array.from({ length: rows }, () => ({}));
  const ownerDocument = {
    defaultView: {
      innerHeight: 300,
      innerWidth: 800,
      getComputedStyle: (element) => ({ overflowY: element.__overflowY || "visible" }),
    },
    documentElement: {},
  };
  const rowElement = {
    ownerDocument,
    __overflowY: overflowY,
    clientHeight,
    scrollHeight,
    style: {},
    querySelectorAll: () => items,
  };
  const menu = {
    ownerDocument,
    style: {},
    children: [rowElement],
    querySelectorAll: () => items,
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ top, bottom: top + height, height, width, right, left: right - width }),
  };
  return { menu, rowElement };
}

const alreadyFine = fakeMenu({ top: 20, height: 200, clientHeight: 200, scrollHeight: 200 });
check("fit leaves a menu that already fits untouched", fitMenuToViewport(alreadyFine.menu) === false);
check("fit did not restyle a menu that fits", !alreadyFine.menu.style.maxHeight && !alreadyFine.rowElement.style.overflowY);

const hostScrolls = fakeMenu({ top: 20, height: 200, clientHeight: 200, scrollHeight: 420, overflowY: "auto" });
check("fit trusts a container the host already made scrollable", fitMenuToViewport(hostScrolls.menu) === false);
check("fit did not touch the host scroll container", !hostScrolls.rowElement.style.overflowY);

const spills = fakeMenu({ top: 100, height: 600 });
check("fit clamps a menu that spills past the viewport", fitMenuToViewport(spills.menu) === true);
check("fit capped the spilled menu", /^\d+px$/.test(spills.menu.style.maxHeight || ""), spills.menu.style.maxHeight);
check("fit made the spilled rows scroll", spills.rowElement.style.overflowY === "auto", spills.rowElement.style.overflowY);
check("fit hid overflow on the frame", spills.menu.style.overflow === "hidden", spills.menu.style.overflow);

const clipped = fakeMenu({ top: 20, height: 200, clientHeight: 200, scrollHeight: 420 });
check("fit acts when rows overflow a clipped container", fitMenuToViewport(clipped.menu) === true);
check("fit made clipped rows scroll", clipped.rowElement.style.overflowY === "auto");

const tinyRoom = fakeMenu({ top: 280, height: 600, right: 900 });
fitMenuToViewport(tinyRoom.menu);
check("fit pins a menu with no room below it", tinyRoom.menu.style.top === "8px", tinyRoom.menu.style.top);
check("fit pulls a menu back inside the window", tinyRoom.menu.style.left === "592px", tinyRoom.menu.style.left);

check("suggestion engine makes no network calls", !/\bfetch\s*\(|XMLHttpRequest|WebSocket/.test(source));

const timings = [];
for (let i = 0; i < 3; i += 1) suggestionsFor("adres", { prev: "email" });
for (let i = 0; i < 25; i += 1) {
  const started = process.hrtime.bigint();
  suggestionsFor("adres", { prev: "email" });
  timings.push(Number(process.hrtime.bigint() - started) / 1e6);
}
timings.sort((a, b) => a - b);
const median = timings[Math.floor(timings.length / 2)];
console.log(`median context suggestion time: ${median.toFixed(2)} ms`);
check("median context suggestion under 50 ms", median < 50, `${median.toFixed(2)} ms`);


if (problems.length) {
  console.error("\nFAILED");
  for (const problem of problems) console.error(" - " + problem);
  process.exit(1);
}
console.log("\nall checks passed");
