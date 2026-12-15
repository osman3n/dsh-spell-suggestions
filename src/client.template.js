window.__ModuleLoader__.load({
  id: "@osman3n/dsh-spell-suggestions",
  factory(require) {
    /**
     * Spellcheck suggestions for the conversation composer.
     *
     * The composer is a Lexical contentEditable ([data-composer-input]). Chromium
     * already underlines misspelled words there, but the desktop shell has no
     * native context menu, so the squiggle leads nowhere. This plugin adds one
     * menu of its own for right-clicks inside the composer: spelling suggestions
     * first, then the ordinary editing commands (cut/copy/paste/select all/undo/
     * redo) so nothing that the default menu used to offer is lost.
     *
     * Everything else about the app's right-click behaviour is untouched: the
     * listener only claims events whose target sits inside the composer.
     */

    /** Suggestion candidates are ranked by weighted edit cost, context, prefix, then corpus rank. */
    const MAX_SUGGESTIONS = 5;
    const MAX_LENGTH_GAP = 4;
    /** Words the user explicitly accepted from this menu. */
    const USER_WORDS_KEY = "dsh.spell-suggestions.user-words";
    /** Where the same list lived before the package was renamed. */
    const LEGACY_USER_WORDS_KEY = "dsh.composer-spellcheck.user-words";
    const COMPOSER_SELECTOR = "[data-composer-input]";
    const TARGET_KIND = "spell-suggestions";
    /** Clear space kept above and below a menu that had to be clamped. */
    const MENU_MARGIN = 8;
    /** Marks the menu this plugin opened, so nothing else is ever touched. */
    const MENU_OWNED_ATTR = "data-spell-suggestions-menu";

    // ---------------------------------------------------------------------
    // Word data. The build step replaces these five placeholders with the
    // contents of tools/prepare-words.mjs plus src/*.txt|json, and with the
    // prebuilt context table from tools/prepare-context.py.
    // ---------------------------------------------------------------------
    const CORPUS = __WORDS__.split(" ");
    const EXTRA = __EXTRA__.split(" ");
    const DROP = __DROP__.split(" ");
    const TYPOS = __TYPOS__;
    const CONTEXT_TEXT = __CONTEXT__;

    const DROP_SET = new Set(DROP);

    /**
     * Parse the prebuilt "left right score" rows without letting one malformed
     * line take down the whole menu.
     */
    function parseContext(text) {
      const scores = new Map();
      if (typeof text !== "string" || !text) return scores;
      const pair = /^[a-z]+(?:'[a-z]+)? [a-z]+(?:'[a-z]+)?$/;
      for (const rawLine of text.split(/\r?\n/)) {
        const fields = rawLine.trim().split(/\s+/);
        if (fields.length !== 3) continue;
        const key = fields[0] + " " + fields[1];
        if (!pair.test(key) || !/^(?:[1-9]|10)$/.test(fields[2])) continue;
        if (!scores.has(key)) scores.set(key, Number(fields[2]));
      }
      return scores;
    }

    const contextScores = parseContext(CONTEXT_TEXT);

    // ---------------------------------------------------------------------
    // Locale
    // ---------------------------------------------------------------------
    const EN = {
      "suggestion.unknown": "No suggestions",
      "menu.addToDictionary": "Add to dictionary",
      "menu.cut": "Cut",
      "menu.copy": "Copy",
      "menu.paste": "Paste",
      "menu.selectAll": "Select all",
      "menu.undo": "Undo",
      "menu.redo": "Redo",
      "notify.added": "Added “{word}” to your dictionary",
      "notify.replaced": "Replaced with “{word}”",
      "notify.nothingToPaste": "Clipboard is empty",
      "notify.pasteFailed": "Could not read the clipboard",
      "notify.stale": "The text changed before the word could be replaced",
    };
    const ZH = {
      "suggestion.unknown": "没有建议",
      "menu.addToDictionary": "添加到词典",
      "menu.cut": "剪切",
      "menu.copy": "复制",
      "menu.paste": "粘贴",
      "menu.selectAll": "全选",
      "menu.undo": "撤销",
      "menu.redo": "重做",
      "notify.added": "已将“{word}”添加到词典",
      "notify.replaced": "已替换为“{word}”",
      "notify.nothingToPaste": "剪贴板是空的",
      "notify.pasteFailed": "无法读取剪贴板",
      "notify.stale": "文本已改变，无法替换该词",
    };

    // ---------------------------------------------------------------------
    // Dictionary
    // ---------------------------------------------------------------------
    /** lowercase word -> corpus rank (lower is more frequent) */
    const dictionary = new Map();
    /** word length -> entries, so a lookup only scans words of nearby length */
    const byLength = new Map();

    function letterMask(word) {
      let mask = 0;
      for (let i = 0; i < word.length; i += 1) {
        const code = word.charCodeAt(i) - 97;
        if (code >= 0 && code < 26) mask |= 1 << code;
      }
      return mask;
    }

    function popcount(value) {
      let v = value - ((value >> 1) & 0x55555555);
      v = (v & 0x33333333) + ((v >> 2) & 0x33333333);
      return (((v + (v >> 4)) & 0x0f0f0f0f) * 0x01010101) >> 24;
    }

    function addWord(word, rank) {
      const key = word.toLowerCase();
      if (!key || DROP_SET.has(key) || dictionary.has(key)) return;
      // The corpus contains informal "dont"/"cant" spellings; the curated
      // typo map owns those so they still produce suggestions.
      if (TYPOS[key]) return;
      dictionary.set(key, rank);
      const entry = { word: key, rank, mask: letterMask(key) };
      const bucket = byLength.get(key.length);
      if (bucket) bucket.push(entry);
      else byLength.set(key.length, [entry]);
    }

    function loadUserWords() {
      try {
        const raw =
          window.localStorage.getItem(USER_WORDS_KEY) ||
          window.localStorage.getItem(LEGACY_USER_WORDS_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((item) => typeof item === "string") : [];
      } catch {
        return [];
      }
    }

    function saveUserWords(words) {
      try {
        window.localStorage.setItem(USER_WORDS_KEY, JSON.stringify(words.slice(-500)));
      } catch {
        /* storage is best effort */
      }
    }

    // ---------------------------------------------------------------------
    // Text helpers
    // ---------------------------------------------------------------------
    function normalizeCase(word) {
      return word.toLowerCase().replace(/\u2019/g, "'");
    }

    function isWordChar(ch) {
      return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "'" || ch === "\u2019";
    }

    /** Apply the source word's capitalisation to a suggestion. */
    function matchCase(source, target) {
      if (source.length > 1 && source === source.toUpperCase() && /^[A-Z][A-Z]+$/.test(source)) {
        return target.toUpperCase();
      }
      if (/^[A-Z]/.test(source)) {
        return target.charAt(0).toUpperCase() + target.slice(1);
      }
      return target;
    }

    const BLOCK_TAGS = new Set([
      "P",
      "DIV",
      "LI",
      "BLOCKQUOTE",
      "PRE",
      "H1",
      "H2",
      "H3",
      "H4",
      "H5",
      "H6",
    ]);

    /**
     * Return the word immediately before and after [start,end), without crossing
     * a paragraph or line boundary. Punctuation is skipped; tokens are normalized.
     */
    function contextForText(text, start, end) {
      if (typeof text !== "string") return {};
      const lower = normalizeCase(text);
      const from = Math.max(0, Math.min(lower.length, Number.isFinite(start) ? Math.floor(start) : 0));
      const to = Math.max(from, Math.min(lower.length, Number.isFinite(end) ? Math.floor(end) : from));
      const lineStart = lower.lastIndexOf("\n", Math.max(0, from - 1)) + 1;
      const newline = lower.indexOf("\n", to);
      const lineEnd = newline < 0 ? lower.length : newline;
      const before = lower.slice(lineStart, from);
      const after = lower.slice(to, lineEnd);
      const token = /[a-z]+(?:'[a-z]+)?/g;
      let prev;
      let next;
      let match;
      while ((match = token.exec(before))) prev = match[0];
      token.lastIndex = 0;
      match = token.exec(after);
      if (match) next = match[0];
      return { prev, next };
    }

    function paragraphFor(node, root) {
      let current = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      while (current && current !== root) {
        if (BLOCK_TAGS.has(current.tagName)) return current;
        current = current.parentElement;
      }
      return root;
    }

    /** Read the surrounding words from the misspelled word's own paragraph. */
    function contextFromComposer(root, node, start, end) {
      const block = paragraphFor(node, root);
      if (!block) return {};
      let text = "";
      let base = -1;
      const walk = (current) => {
        if (current.nodeType === Node.TEXT_NODE) {
          if (current === node) base = text.length;
          text += current.data || "";
          return;
        }
        if (current.nodeType !== Node.ELEMENT_NODE) return;
        if (current.tagName === "BR") {
          text += "\n";
          return;
        }
        const blockChild = current !== block && BLOCK_TAGS.has(current.tagName);
        if (blockChild) text += "\n";
        const children = current.childNodes || [];
        for (let i = 0; i < children.length; i += 1) walk(children[i]);
        if (blockChild) text += "\n";
      };
      walk(block);
      if (base < 0) return {};
      return contextForText(text, base + start, base + end);
    }

    // Rows are recycled between lookups: a right-click may compare this word
    // against thousands of candidates, and per-call allocation dominated the
    // cost of that scan.
    let scratchA = new Int32Array(64);
    let scratchB = new Int32Array(64);
    let scratchC = new Int32Array(64);

    const KEYBOARD_ROWS = ["qwertyuiop", "asdfghjkl", "zxcvbnm"];
    const KEYBOARD_OFFSETS = [
      [0, 1],
      [0, -1],
      [1, -1],
      [1, 0],
      [1, 1],
      [-1, -1],
      [-1, 0],
      [-1, 1],
    ];
    const KEYBOARD_NEIGHBORS = new Set();
    for (let row = 0; row < KEYBOARD_ROWS.length; row += 1) {
      for (let col = 0; col < KEYBOARD_ROWS[row].length; col += 1) {
        const ch = KEYBOARD_ROWS[row][col];
        for (const [dRow, dCol] of KEYBOARD_OFFSETS) {
          const line = KEYBOARD_ROWS[row + dRow];
          if (line && line[col + dCol]) KEYBOARD_NEIGHBORS.add(ch + line[col + dCol]);
        }
      }
    }

    // char-code pair -> substitution cost; 128 covers ASCII, with 10 as fallback.
    const SUBSTITUTION = new Uint8Array(128 * 128).fill(10);
    for (let i = 0; i < 128; i += 1) SUBSTITUTION[i * 128 + i] = 0;
    for (const vowel of "aeiouy") {
      for (const other of "aeiouy") {
        if (vowel !== other) {
          SUBSTITUTION[vowel.charCodeAt(0) * 128 + other.charCodeAt(0)] = 8;
        }
      }
    }
    for (const pair of KEYBOARD_NEIGHBORS) {
      const a = pair.charCodeAt(0);
      const b = pair.charCodeAt(1);
      SUBSTITUTION[a * 128 + b] = 6;
      SUBSTITUTION[b * 128 + a] = 6;
    }

    /** ASCII substitution cost; non-ASCII code units use the ordinary cost. */
    function substitutionCost(a, b) {
      if (a === b) return 0;
      return a < 128 && b < 128 ? SUBSTITUTION[a * 128 + b] : 10;
    }

    function maxCostFor(length) {
      if (length <= 4) return 20;
      if (length <= 7) return 25;
      return 35;
    }

    function sharedPrefix(a, b) {
      const limit = Math.min(a.length, b.length);
      let i = 0;
      while (i < limit && a.charCodeAt(i) === b.charCodeAt(i)) i += 1;
      return i;
    }

    /** Weighted optimal string alignment distance, bailing out above `max`. */
    function distance(a, b, max) {
      const al = a.length;
      const bl = b.length;
      if (Math.abs(al - bl) * 4 > max) return max + 1;
      if (a === b) return 0;
      if (bl + 1 > scratchA.length) {
        const size = Math.max(bl + 1, 64) * 2;
        scratchA = new Int32Array(size);
        scratchB = new Int32Array(size);
        scratchC = new Int32Array(size);
      }
      let prev2 = scratchC;
      let prev = scratchA;
      let cur = scratchB;

      prev[0] = 0;
      for (let j = 1; j <= bl; j += 1) {
        const duplicate = j > 1 && b.charCodeAt(j - 2) === b.charCodeAt(j - 1);
        prev[j] = prev[j - 1] + (duplicate ? 4 : 8);
      }

      for (let i = 1; i <= al; i += 1) {
        const ai = a.charCodeAt(i - 1);
        const ai2 = i > 1 ? a.charCodeAt(i - 2) : -1;
        cur[0] = prev[0] + (i > 1 && ai2 === ai ? 4 : 8);
        let rowMin = cur[0];
        for (let j = 1; j <= bl; j += 1) {
          const bj = b.charCodeAt(j - 1);
          const bj2 = j > 1 ? b.charCodeAt(j - 2) : -1;
          const deleteCost = i > 1 && ai2 === ai ? 4 : 8;
          const insertCost = j > 1 && bj2 === bj ? 4 : 8;
          let value = prev[j] + deleteCost;
          const insertion = cur[j - 1] + insertCost;
          if (insertion < value) value = insertion;
          const diagonal = prev[j - 1] + substitutionCost(ai, bj);
          if (diagonal < value) value = diagonal;
          if (i > 1 && j > 1 && ai === bj2 && ai2 === bj && ai !== bj) {
            const transposed = prev2[j - 2] + 7;
            if (transposed < value) value = transposed;
          }
          cur[j] = value;
          if (value < rowMin) rowMin = value;
        }
        if (rowMin > max) return max + 1;
        const recycled = prev2;
        prev2 = prev;
        prev = cur;
        cur = recycled;
      }
      return prev[bl];
    }

    function contextBonus(candidate, prev, next) {
      let bonus = 0;
      if (prev) bonus += (contextScores.get(prev + " " + candidate) || 0) * 0.5;
      if (next) bonus += (contextScores.get(candidate + " " + next) || 0) * 0.4;
      return Math.min(7, bonus);
    }

    function suggestionsFor(word, context = {}) {
      const lower = normalizeCase(word);
      const input = context && typeof context === "object" ? context : {};
      const prev = typeof input.prev === "string" ? normalizeCase(input.prev) : "";
      const next = typeof input.next === "string" ? normalizeCase(input.next) : "";
      const found = [];
      const seen = new Set([lower]);

      const push = (candidate, force) => {
        const key = normalizeCase(candidate);
        if (seen.has(key)) return;
        if (!force && !dictionary.has(key)) return;
        seen.add(key);
        found.push(candidate);
      };

      // 1. Curated typo corrections win outright.
      const direct = TYPOS[lower];
      if (direct) push(direct, true);

      // 2. Weighted edit-distance candidates, reordered by context and ties.
      if (found.length < MAX_SUGGESTIONS) {
        const maxCost = maxCostFor(lower.length);
        const mask = letterMask(lower);
        // Each distinct input letter missing from the candidate needs at least one
        // deletion, and the cheapest deletion is the duplicate-letter cost (4).
        const maxMissing = Math.floor(maxCost / 4);
        const candidates = [];
        const minLength = Math.max(1, lower.length - MAX_LENGTH_GAP);
        const maxLength = lower.length + MAX_LENGTH_GAP;
        for (let length = minLength; length <= maxLength; length += 1) {
          const bucket = byLength.get(length);
          if (!bucket) continue;
          for (let i = 0; i < bucket.length; i += 1) {
            const entry = bucket[i];
            if (popcount(mask & ~entry.mask) > maxMissing) continue;
            const d = distance(lower, entry.word, maxCost);
            if (d > maxCost) continue;
            const bonus = contextBonus(entry.word, prev, next);
            candidates.push({
              word: entry.word,
              cost: d,
              adjusted: d - bonus,
              prefix: sharedPrefix(lower, entry.word),
              rank: entry.rank,
            });
          }
        }
        candidates.sort(
          (a, b) =>
            a.adjusted - b.adjusted ||
            a.cost - b.cost ||
            b.prefix - a.prefix ||
            a.rank - b.rank ||
            (a.word < b.word ? -1 : a.word > b.word ? 1 : 0),
        );
        for (const candidate of candidates) {
          if (found.length >= MAX_SUGGESTIONS) break;
          push(candidate.word);
        }
      }

      return found.map((candidate) => matchCase(word, candidate));
    }

    // ---------------------------------------------------------------------
    // Composer access
    // ---------------------------------------------------------------------
    /** True when the node lives inside an element that opts out of spellcheck. */
    function isExcluded(node, root) {
      for (let el = node.parentElement; el && el !== root; el = el.parentElement) {
        const tag = el.tagName;
        if (tag === "CODE" || tag === "PRE" || tag === "A") return true;
        if (el.getAttribute("spellcheck") === "false") return true;
        if (el.hasAttribute("data-composer-text-ref")) return true;
      }
      return false;
    }

    function caretAtPoint(x, y) {
      if (typeof document.caretPositionFromPoint === "function") {
        const position = document.caretPositionFromPoint(x, y);
        if (position) return { node: position.offsetNode, offset: position.offset };
      }
      if (typeof document.caretRangeFromPoint === "function") {
        const range = document.caretRangeFromPoint(x, y);
        if (range) return { node: range.startContainer, offset: range.startOffset };
      }
      return null;
    }

    /** Expand the caret position to the whole word around it. */
    function wordAt(node, offset) {
      if (!node || node.nodeType !== Node.TEXT_NODE) return null;
      const text = node.data || "";
      let index = Math.min(Math.max(offset, 0), text.length);
      // Right-clicking just past a word should still pick that word up.
      if (index > 0 && (index === text.length || !isWordChar(text[index]))) {
        if (isWordChar(text[index - 1])) index -= 1;
      }
      if (!isWordChar(text[index] || "")) return null;

      let start = index;
      while (start > 0 && isWordChar(text[start - 1])) start -= 1;
      let end = index;
      while (end < text.length && isWordChar(text[end])) end += 1;

      // Trim apostrophes at either edge ("'what'" and trailing possessives).
      while (start < end && !/[A-Za-z]/.test(text[start])) start += 1;
      while (end > start && !/[A-Za-z]/.test(text[end - 1])) end -= 1;

      const word = text.slice(start, end);
      if (!/^[A-Za-z][A-Za-z'\u2019]*$/.test(word)) return null;
      if (word.length < 2 || word.length > 40) return null;
      return { word, start, end };
    }

    function selectRange(node, start, end) {
      const selection = window.getSelection();
      if (!selection) return null;
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, end);
      selection.removeAllRanges();
      selection.addRange(range);
      return range;
    }

    /** Character offset of `node`'s `offset` position, counted from the editor root. */
    function absoluteOffset(root, node, offset) {
      if (!root.contains(node)) return -1;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      let total = 0;
      for (let current = walker.nextNode(); current; current = walker.nextNode()) {
        if (current === node) return total + offset;
        total += current.data.length;
      }
      return -1;
    }

    /**
     * Re-find a word inside the editor. Lexical re-renders text nodes as it
     * reconciles, so the node captured on right-click may be gone by the time a
     * menu action runs.
     */
    function locateWord(root, word, preferredOffset) {
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
      let total = 0;
      let best = null;
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        const data = node.data || "";
        let index = data.indexOf(word);
        while (index !== -1) {
          const start = total + index;
          if (!isExcluded(node, root) && (best === null || Math.abs(start - preferredOffset) < Math.abs(best.absStart - preferredOffset))) {
            best = { node, start, end: start + word.length, absStart: start };
          }
          index = data.indexOf(word, index + 1);
        }
        total += data.length;
      }
      return best;
    }

    /** The live position of the word this session was opened on, if still there. */
    function currentLocation(session) {
      const node = session.node;
      if (node && node.isConnected && (node.data || "").slice(session.start, session.end) === session.word) {
        return { node, start: session.start, end: session.end, absStart: session.absStart };
      }
      return locateWord(session.root, session.word, session.absStart);
    }

    function restoreSelection(session) {
      if (!session) return false;
      const location = currentLocation(session) || (session.node && session.node.isConnected ? { node: session.node, start: session.caret, end: session.caret } : null);
      if (!location) return false;
      const selection = window.getSelection();
      if (!selection) return false;
      if (session.savedRange) {
        try {
          selection.removeAllRanges();
          selection.addRange(session.savedRange);
          return true;
        } catch {
          /* the saved range may point at replaced text */
        }
      }
      selectRange(location.node, location.start, location.end);
      return true;
    }

    /**
     * Replace `[start, end)` of a text node with `text` and prove it stuck.
     * The first attempt goes through the editing command so Lexical sees a
     * normal input event; the fallback edits the text node directly and raises
     * an input event for the editor to reconcile.
     */
    function replaceRange(root, node, start, end, text) {
      root.focus();
      selectRange(node, start, end);
      try {
        document.execCommand("insertText", false, text);
      } catch {
        /* fall through to the direct edit */
      }
      const stillThere = node.isConnected && (node.data || "").slice(start, start + text.length) === text;
      if (stillThere || (root.textContent || "").indexOf(text) !== -1) return true;

      try {
        if (node.isConnected) {
          node.data = (node.data || "").slice(0, start) + text + (node.data || "").slice(end);
          node.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
        }
      } catch {
        /* nothing else to try */
      }
      return (root.textContent || "").indexOf(text) !== -1;
    }

    // ---------------------------------------------------------------------
    // Plugin
    // ---------------------------------------------------------------------
    /**
     * Undo/redo go through the editor's own keyboard command handler: a direct
     * `execCommand("undo")` rewinds the DOM behind Lexical's model and leaves
     * the two out of sync.
     */
    function dispatchShortcut(root, key, shift) {
      root.focus();
      const isMac = /Mac|iPhone|iPad/i.test(navigator.platform || "");
      const event = new KeyboardEvent("keydown", {
        key: shift ? "Z" : key,
        code: "Key" + key.toUpperCase(),
        ctrlKey: !isMac,
        metaKey: isMac,
        shiftKey: Boolean(shift),
        bubbles: true,
        cancelable: true,
      });
      root.dispatchEvent(event);
    }

    // ---------------------------------------------------------------------
    // Menu fit
    // ---------------------------------------------------------------------
    /**
     * The row container of a menu: the direct child that holds the items. Found
     * by counting `[role="menuitem"]` instead of by class name, because the
     * primitive's class names are hashed per build.
     */
    function menuRowContainer(menu) {
      let best = null;
      let bestCount = 0;
      for (const child of menu.children) {
        const count = child.querySelectorAll('[role="menuitem"]').length;
        if (count > bestCount) {
          best = child;
          bestCount = count;
        }
      }
      if (best) return best;
      const all = menu.querySelectorAll('[role="menuitem"]');
      return all.length > 0 ? menu : null;
    }

    function canScroll(element) {
      const view = (element.ownerDocument && element.ownerDocument.defaultView) || window;
      const computed = view.getComputedStyle ? view.getComputedStyle(element) : null;
      if (!computed) return false;
      return computed.overflowY === "auto" || computed.overflowY === "scroll";
    }

    /**
     * Keep a long menu inside the window and reachable.
     *
     * The shared menu already clamps itself and scrolls its rows through its own
     * stylesheet, and this deliberately does nothing when that worked: it only
     * steps in once the measured box would leave the viewport, or its rows
     * overflow a container that cannot scroll. That keeps the plugin usable when
     * the host stylesheet is missing, renamed by a rebuild, or overridden — the
     * list then scrolls here instead of running off the screen with its last
     * entries unreachable.
     *
     * Returns true when it had to change something.
     */
    function fitMenuToViewport(menu) {
      if (!menu || typeof menu.getBoundingClientRect !== "function") return false;
      const doc = menu.ownerDocument || document;
      const view = doc.defaultView || window;
      const vh = view.innerHeight || (doc.documentElement && doc.documentElement.clientHeight) || 0;
      const vw = view.innerWidth || (doc.documentElement && doc.documentElement.clientWidth) || 0;
      if (!vh || !vw) return false;

      const rows = menuRowContainer(menu);
      if (!rows) return false;

      const box = menu.getBoundingClientRect();
      const limit = vh - MENU_MARGIN;
      const overflowsBottom = box.bottom > limit + 0.5;
      const rowsOverflow = rows.scrollHeight - rows.clientHeight > 1;
      if (!overflowsBottom && !(rowsOverflow && !canScroll(rows))) return false;

      const style = menu.style || (menu.style = {});
      style.display = "flex";
      style.flexDirection = "column";

      let height = box.height;
      if (overflowsBottom) {
        // Shrink to the room that is actually left below the menu's own top.
        const room = Math.floor(limit - Math.max(box.top, MENU_MARGIN));
        if (room >= 120) {
          height = Math.min(height, room);
          style.maxHeight = height + "px";
        } else {
          // Too little room underneath: pin the box near the top instead.
          height = Math.min(height, vh - MENU_MARGIN * 2);
          style.top = MENU_MARGIN + "px";
          style.maxHeight = height + "px";
        }
      }
      if (box.right > vw - MENU_MARGIN + 0.5 && typeof box.width === "number") {
        style.left = Math.max(MENU_MARGIN, Math.floor(vw - MENU_MARGIN - box.width)) + "px";
      }
      style.overflow = "hidden";

      const rowStyle = rows.style || (rows.style = {});
      rowStyle.overflowY = "auto";
      rowStyle.minHeight = "0";
      rowStyle.flex = "1 1 auto";
      return true;
    }

    function apply(ctx) {
      let menu = null;
      let contributed = false;

      /**
       * The shared menu is provided by a sibling plugin, so it is looked up
       * lazily: a declared inject would silently cancel this plugin whenever
       * that sibling had not been applied first, while a real right-click can
       * only happen once every bundle is loaded.
       */
      function ensureMenu() {
        if (menu) return menu;
        // `ctx.get` is the only safe lookup: touching `ctx.contextMenus`
        // directly throws "cannot get property ... without inject", which fails
        // the whole client entry during boot. Stay quiet and let a later
        // right-click pick the service up once the sibling plugin provided it.
        let candidate = null;
        try {
          candidate = (ctx.get && ctx.get("contextMenus")) || null;
        } catch {
          candidate = null;
        }
        if (!candidate) return null;
        menu = candidate;
        if (!contributed) {
          contributed = true;
          ctx.effect(
            () => menu.register({ id: "spell-suggestions", target: TARGET_KIND, order: 10, resolve }),
            "spell-suggestions menu contribution",
          );
        }
        return menu;
      }

      const locale = (ctx.get && ctx.get("locale")) || null;
      if (locale && typeof locale.register === "function") {
        try {
          locale.register("spell-suggestions", "en", EN);
          locale.register("spell-suggestions", "zh", ZH);
        } catch (error) {
          console.warn("[spell-suggestions] locale registration failed", error);
        }
      }
      const translator = locale && typeof locale.bind === "function" ? locale.bind("spell-suggestions") : null;
      const t = (key, vars) => {
        if (translator) {
          try {
            const value = translator(key, vars);
            if (value && value !== key) return value;
          } catch {
            /* fall through to English */
          }
        }
        let text = EN[key] || key;
        if (vars) {
          for (const [name, value] of Object.entries(vars)) {
            text = text.split("{" + name + "}").join(String(value));
          }
        }
        return text;
      };
      const notify = (text, failed) => {
        const service = ensureMenu();
        if (service && typeof service.notify === "function") service.notify(text, !failed);
      };

      // Build the known-word index once.
      for (let i = 0; i < CORPUS.length; i += 1) addWord(CORPUS[i], i);
      for (const word of EXTRA) addWord(word, CORPUS.length + 100000);
      for (const word of loadUserWords()) addWord(word, CORPUS.length + 200000);

      /** Right-click sessions, keyed by the token embedded in the menu target. */
      const sessions = new Map();
      let nextToken = 0;

      /**
       * The menu is rendered by the shared primitive, so it can only be located
       * once React paints it. It is recognised as "the one that appeared when we
       * opened" plus one of the action labels this plugin contributes — never by
       * the primitive's hashed class names, which change on every rebuild.
       */
      function openMenus() {
        const found = document.querySelectorAll('[role="menu"][data-context-menu]');
        return Array.prototype.slice.call(found);
      }

      function carriesOurActions(node) {
        const labels = [t("menu.copy"), t("menu.selectAll"), t("menu.addToDictionary")];
        const buttons = node.querySelectorAll('button[role="menuitem"]');
        for (const button of buttons) {
          if (labels.indexOf((button.textContent || "").trim()) !== -1) return true;
        }
        return false;
      }

      /**
       * Measure our menu after the primitive paints it and apply the fallback
       * only if its own styling left it unusable. Retried for a few frames
       * because the menu animates in.
       *
       * A menu is "ours" only if it was not on screen before this right-click
       * and it carries one of the labels contributed here. That keeps a menu
       * that is still animating out from being mistaken for the new one.
       */
      function scheduleMenuFit(before) {
        let frames = 0;
        const step = () => {
          frames += 1;
          const candidate =
            openMenus().filter(
              (node) => (!before || before.indexOf(node) === -1) && carriesOurActions(node),
            )[0] || null;
          if (candidate) {
            // Only one of these menus is ever open, so an older tag is stale.
            for (const node of openMenus()) {
              if (node !== candidate && node.hasAttribute(MENU_OWNED_ATTR)) node.removeAttribute(MENU_OWNED_ATTR);
            }
            candidate.setAttribute(MENU_OWNED_ATTR, "1");
            fitMenuToViewport(candidate);
          }
          if (!candidate && frames < 4) requestAnimationFrame(step);
        };
        requestAnimationFrame(step);
      }

      function remember(session) {
        sessions.set(session.token, session);
        while (sessions.size > 6) {
          const oldest = sessions.keys().next();
          if (oldest.done) break;
          sessions.delete(oldest.value);
        }
      }

      function onContextMenu(event) {
        const service = ensureMenu();
        if (!service) return;

        const origin = event.target;
        const target = origin instanceof Element ? origin : origin && origin.parentElement;
        if (!target) return;
        const root = target.closest(COMPOSER_SELECTOR);
        if (!root) return;

        const point = caretAtPoint(event.clientX, event.clientY);
        if (!point || !point.node || !root.contains(point.node)) return;
        if (isExcluded(point.node, root)) return;

        const found = wordAt(point.node, point.offset);
        if (!found) return;

        // Claim the event from the app's own dismissal handler, which only
        // closes on events whose default was not already prevented.
        event.preventDefault();
        event.stopPropagation();

        const selection = window.getSelection();
        const savedRange = selection && selection.rangeCount > 0 ? selection.getRangeAt(0).cloneRange() : null;
        const absStart = absoluteOffset(root, point.node, found.start);
        const context = contextFromComposer(root, point.node, found.start, found.end);
        const session = {
          token: nextToken += 1,
          root,
          node: point.node,
          word: found.word,
          start: found.start,
          end: found.end,
          absStart: absStart < 0 ? found.start : absStart,
          caret: Math.min(Math.max(point.offset, found.start), found.end),
          savedRange,
          context,
        };
        remember(session);

        try {
          const before = openMenus();
          service.open({ kind: TARGET_KIND, value: { token: session.token } }, { x: event.clientX, y: event.clientY });
          scheduleMenuFit(before);
        } catch (error) {
          console.warn("[spell-suggestions] could not open menu", error);
        }
      }

      function resolve(value) {
        const token = value && typeof value === "object" ? value.token : undefined;
        const session = typeof token === "number" ? sessions.get(token) : undefined;
        if (!session) return [];
        const lower = normalizeCase(session.word);
        const known = dictionary.has(lower);
        const actions = [];

        if (!known) {
          const suggestions = suggestionsFor(session.word, session.context);
          if (suggestions.length === 0) {
            actions.push({ id: "none", label: t("suggestion.unknown"), disabled: true });
          } else {
            suggestions.forEach((suggestion, index) => {
              actions.push({
                id: "s:" + index + ":" + suggestion,
                label: suggestion,
                run: () => replaceWord(session, suggestion),
              });
            });
          }
          actions.push({
            id: "add",
            label: t("menu.addToDictionary"),
            run: () => addToDictionary(session),
          });
        }

        actions.push({
          id: "cut",
          label: t("menu.cut"),
          separatorBefore: true,
          run: () => {
            restoreSelection(session);
            document.execCommand("cut");
          },
        });
        actions.push({
          id: "copy",
          label: t("menu.copy"),
          run: () => {
            restoreSelection(session);
            document.execCommand("copy");
          },
        });
        actions.push({
          id: "paste",
          label: t("menu.paste"),
          run: async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (!text) {
                notify(t("notify.nothingToPaste"), true);
                return;
              }
              restoreSelection(session);
              session.root.focus();
              document.execCommand("insertText", false, text);
            } catch {
              notify(t("notify.pasteFailed"), true);
            }
          },
        });
        actions.push({
          id: "selectAll",
          label: t("menu.selectAll"),
          run: () => {
            session.root.focus();
            const selection = window.getSelection();
            if (!selection) return;
            const range = document.createRange();
            range.selectNodeContents(session.root);
            selection.removeAllRanges();
            selection.addRange(range);
          },
        });
        actions.push({
          id: "undo",
          label: t("menu.undo"),
          separatorBefore: true,
          run: () => dispatchShortcut(session.root, "z", false),
        });
        actions.push({
          id: "redo",
          label: t("menu.redo"),
          run: () => dispatchShortcut(session.root, "z", true),
        });

        return actions;
      }

      function replaceWord(session, suggestion) {
        const location = currentLocation(session);
        if (!location) {
          notify(t("notify.stale"), true);
          return;
        }
        const ok = replaceRange(session.root, location.node, location.start, location.end, suggestion);
        if (ok) notify(t("notify.replaced", { word: suggestion }));
        else notify(t("notify.stale"), true);
      }

      function addToDictionary(session) {
        const words = loadUserWords();
        const lower = normalizeCase(session.word);
        if (!words.some((item) => normalizeCase(item) === lower)) {
          words.push(session.word);
          saveUserWords(words);
        }
        addWord(session.word, CORPUS.length + 200000);
        notify(t("notify.added", { word: session.word }));
      }

      ctx.effect(() => {
        document.addEventListener("contextmenu", onContextMenu, true);
        return () => document.removeEventListener("contextmenu", onContextMenu, true);
      }, "spell-suggestions right-click listener");

      // A menu that is still open must be re-measured when the window changes
      // shape, otherwise it can end up taller than the new viewport.
      ctx.effect(() => {
        const onResize = () => {
          const current = document.querySelector("[" + MENU_OWNED_ATTR + "]");
          if (current) fitMenuToViewport(current);
        };
        window.addEventListener("resize", onResize);
        return () => window.removeEventListener("resize", onResize);
      }, "spell-suggestions menu resize listener");

      // Contribute the extra actions right away when the service is already
      // up; otherwise the first right-click inside the composer does it.
      ensureMenu();
    }

    return { apply };
  },
});
