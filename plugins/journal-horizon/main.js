"use strict";

const {
  Plugin,
  ItemView,
  PluginSettingTab,
  Setting,
  MarkdownRenderer,
  Component,
  Notice,
  TFile,
  Keymap,
  setIcon,
  normalizePath,
} = require("obsidian");

const VIEW_TYPE = "journal-horizon-view";

const DEFAULT_SETTINGS = {
  journalsFolder: "6_Databases/journals",
  layout: "stack", // "stack" | "grid"
  editorMode: "live", // "live" | "plain"
  showTodayColumn: true,
  todayFilter: "all", // "all" | "in_progress" | "dated_todo" | "today_mention"
  excludedFolders: ["8_AI", "9_Plugins"],
  visibleTiers: {
    yearly: true,
    monthly: true,
    weekly: true,
    daily: true,
  },
  collapsedTiers: {
    yearly: false,
    monthly: false,
    weekly: false,
    daily: false,
  },
  templates: {
    yearly: "9_Plugins/templates/journal-yearly.md",
    monthly: "9_Plugins/templates/journal-monthly.md",
    weekly: "9_Plugins/templates/journal-weekly.md",
    daily: "9_Plugins/templates/journal-daily.md",
  },
};

const TIER_META = [
  { key: "yearly", label: "年", fullLabel: "今年", currentLabel: "今年", dateType: "yearly" },
  { key: "monthly", label: "月", fullLabel: "当月", currentLabel: "当月", dateType: "monthly" },
  { key: "weekly", label: "周", fullLabel: "这周", currentLabel: "本周", dateType: "weekly" },
  { key: "daily", label: "日", fullLabel: "当日", currentLabel: "今天", dateType: "daily" },
];

const WEEKDAY_CN = ["日", "一", "二", "三", "四", "五", "六"];
const WEEKDAY_MON_FIRST = ["一", "二", "三", "四", "五", "六", "日"];

/* ==================== Date Utilities (Local Time, No UTC Drift) ==================== */

function pad2(n) {
  return String(n).padStart(2, "0");
}

function makeLocalDate(year, monthIndex, day) {
  const d = new Date(year, monthIndex, day, 12, 0, 0, 0);
  return d;
}

function todayLocal() {
  const now = new Date();
  return makeLocalDate(now.getFullYear(), now.getMonth(), now.getDate());
}

function parseDateStr(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((str || "").trim());
  if (!m) return null;
  return makeLocalDate(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
}

function formatDate(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function formatMonth(d) {
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}`;
}

function formatYear(d) {
  return `${d.getFullYear()}`;
}

function isSameDay(a, b) {
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

function addDays(d, delta) {
  return makeLocalDate(d.getFullYear(), d.getMonth(), d.getDate() + delta);
}

function addMonths(d, delta) {
  const targetYear = d.getFullYear();
  const targetMonth = d.getMonth() + delta;
  const firstOfTarget = makeLocalDate(targetYear, targetMonth, 1);
  const lastDayOfTarget = new Date(
    firstOfTarget.getFullYear(),
    firstOfTarget.getMonth() + 1,
    0
  ).getDate();
  const clampedDay = Math.min(d.getDate(), lastDayOfTarget);
  return makeLocalDate(
    firstOfTarget.getFullYear(),
    firstOfTarget.getMonth(),
    clampedDay
  );
}

function addYears(d, delta) {
  return addMonths(d, delta * 12);
}

/**
 * ISO 8601 week calculation (Monday = 1 ... Sunday = 7)
 * Returns { isoYear, isoWeek, weekId: "YYYY-Www", monday: Date }
 */
function getISOWeekInfo(d) {
  const utc = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = utc.getUTCDay() || 7; // Mon=1 .. Sun=7
  // Thursday in current week decides ISO week-year
  utc.setUTCDate(utc.getUTCDate() + 4 - dayNum);
  const isoYear = utc.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const isoWeek = Math.ceil(((utc - yearStart) / 86400000 + 1) / 7);

  // Monday of this local date's week
  const localDow = d.getDay() || 7; // Mon=1 .. Sun=7
  const monday = addDays(d, 1 - localDow);

  return {
    isoYear,
    isoWeek,
    weekId: `${isoYear}-W${pad2(isoWeek)}`,
    monday,
  };
}

function getISOWeeksInYear(isoYear) {
  // Dec 28 is always in the last ISO week of its year
  return getISOWeekInfo(makeLocalDate(isoYear, 11, 28)).isoWeek;
}

function getISOWeekMonday(isoYear, isoWeek) {
  // Jan 4 is always in ISO Week 1 of isoYear
  const week1Monday = getISOWeekInfo(makeLocalDate(isoYear, 0, 4)).monday;
  return addDays(week1Monday, (isoWeek - 1) * 7);
}

function getMonthCalendarGrid(year, monthIndex) {
  const first = makeLocalDate(year, monthIndex, 1);
  const firstDow = first.getDay() || 7; // Mon=1..Sun=7
  const gridStart = addDays(first, 1 - firstDow);
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const cellDate = addDays(gridStart, i);
    cells.push({
      date: cellDate,
      inMonth: cellDate.getMonth() === monthIndex,
    });
  }
  return cells;
}

/* ==================== Markdown / Frontmatter Utilities ==================== */

function splitFrontmatter(raw) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(raw);
  if (match) {
    return {
      frontmatter: match[0],
      body: raw.slice(match[0].length),
    };
  }
  const emptyMatch = /^---\r?\n---(?:\r?\n|$)/.exec(raw);
  if (emptyMatch) {
    return {
      frontmatter: emptyMatch[0],
      body: raw.slice(emptyMatch[0].length),
    };
  }
  return {
    frontmatter: "",
    body: raw,
  };
}

function joinFrontmatterAndBody(frontmatter, body) {
  if (!frontmatter) {
    return body;
  }
  const fmClean = frontmatter.replace(/\r?\n$/, "");
  const bodyClean = body.replace(/^\r?\n/, "");
  if (!bodyClean.trim()) {
    return `${fmClean}\n`;
  }
  return `${fmClean}\n\n${bodyClean}`;
}

/**
 * Toggle the N-th markdown task checkbox in body text (skipping fenced code blocks).
 */
function toggleNthTaskInBody(body, targetIndex, checked) {
  const lines = body.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let taskIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    const taskMatch = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([^\]]?)(\])/.exec(line);
    if (taskMatch) {
      if (taskIdx === targetIndex) {
        const nextMark = checked ? "x" : " ";
        lines[i] =
          taskMatch[1] +
          nextMark +
          taskMatch[3] +
          line.slice(taskMatch[0].length);
        return lines.join("\n");
      }
      taskIdx++;
    }
  }
  return body;
}

/* ==================== Synced Block Extraction & Safe Patching ==================== */

function getIndentWidth(line) {
  let width = 0;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === " ") width += 1;
    else if (line[i] === "\t") width += 4;
    else break;
  }
  return width;
}

function getCommonIndent(lines) {
  let minPrefix = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const m = /^[ \t]*/.exec(line);
    const prefix = m ? m[0] : "";
    if (minPrefix === null || prefix.length < minPrefix.length) {
      minPrefix = prefix;
    }
  }
  return minPrefix || "";
}

function dedentBlock(text) {
  const lines = text.split(/\r?\n/);
  const indent = getCommonIndent(lines);
  if (!indent) {
    return { dedented: text, indent: "" };
  }
  const dedented = lines
    .map((line) => (line.startsWith(indent) ? line.slice(indent.length) : line))
    .join("\n");
  return { dedented, indent };
}

function reindentBlock(text, indent) {
  if (!indent) return text;
  return text
    .split(/\r?\n/)
    .map((line) => (line.length > 0 ? indent + line : line))
    .join("\n");
}

function findBodyStartLine(lines) {
  if (lines.length === 0 || lines[0].trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === "---") {
      return i + 1;
    }
  }
  return 0;
}

function findListSubtreeEnd(lines, startIdx) {
  const baseIndent = getIndentWidth(lines[startIdx]);
  let endIdx = startIdx;
  let i = startIdx + 1;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      // Peek ahead to see if indented child continues after blank line
      let peek = i + 1;
      while (peek < lines.length && !lines[peek].trim()) peek++;
      if (peek < lines.length && getIndentWidth(lines[peek]) > baseIndent) {
        i = peek;
        continue;
      }
      break;
    }
    if (getIndentWidth(line) > baseIndent) {
      endIdx = i;
      i++;
    } else {
      break;
    }
  }
  return endIdx;
}

function findHeadingSectionEnd(lines, startIdx, level) {
  let endIdx = startIdx;
  let inFence = false;
  let fenceChar = "";
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      endIdx = i;
      continue;
    }
    if (!inFence) {
      const hMatch = /^(#{1,6})\s+/.exec(line);
      if (hMatch && hMatch[1].length <= level) {
        break;
      }
    }
    if (line.trim()) {
      endIdx = i;
    }
  }
  return endIdx;
}

function findParagraphBounds(lines, idx, bodyStartLine) {
  const isBreak = (line) => {
    if (!line || !line.trim()) return true;
    if (/^#{1,6}\s+/.test(line)) return true;
    if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) return true;
    if (/^\s*(`{3,}|~{3,})/.test(line)) return true;
    return false;
  };
  let start = idx;
  while (start > bodyStartLine && !isBreak(lines[start - 1])) {
    start--;
  }
  let end = idx;
  while (end + 1 < lines.length && !isBreak(lines[end + 1])) {
    end++;
  }
  return { startLine: start, endLine: end };
}

/**
 * Extract synced blocks from a Markdown file for the Today Focus column.
 * Matches:
 * 1. In-progress tasks: `- [/]`
 * 2. Incomplete tasks dated today or earlier (`📅`, `⏳`, `🛫` <= todayStr)
 * 3. Blocks mentioning todayStr (headings, list items, paragraphs; skips completed tasks)
 */
function extractSyncedBlocksFromContent(raw, filePath, todayStr, options = {}) {
  const skipTodayMentions = !!options.skipTodayMentions;
  const lines = raw.split(/\r?\n/);
  const bodyStartLine = findBodyStartLine(lines);

  let inFence = false;
  let fenceChar = "";
  const headingStack = []; // [{ level, text }]
  const listStack = []; // [{ indent, label }]
  const rawMatches = [];

  const cleanListLabel = (rawLine) => {
    let s = rawLine
      .replace(/^\s*(?:[-*+]|\d+[.)])\s+(?:\[[^\]]?\]\s+)?/, "")
      .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target)
      .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
      .replace(/(?:📅|⏳|🛫|✅|➕|🔁)\s*\S+/g, "")
      .replace(/(?:^|\s)#[^\s#]+/g, "")
      .trim();
    if (s.length > 26) s = s.slice(0, 25) + "…";
    return s;
  };

  const buildContext = (headings, parents) => {
    const parts = headings.map((h) => h.text);
    // Append the closest meaningful non-date parent list item (if nested)
    for (let k = parents.length - 1; k >= 0; k--) {
      const lbl = parents[k].label;
      if (lbl && !/^\d{4}-\d{2}-\d{2}$/.test(lbl)) {
        parts.push(lbl);
        break;
      }
    }
    return parts.join(" / ");
  };

  for (let i = bodyStartLine; i < lines.length; i++) {
    const line = lines[i];
    const fenceMatch = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceMatch) {
      const ch = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = ch;
      } else if (ch === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;

    // Track headings for breadcrumb context
    const hMatch = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (hMatch) {
      const level = hMatch[1].length;
      const headingText = hMatch[2].replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, target, alias) => alias || target);
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      listStack.length = 0;
      const parentContext = headingStack.map((h) => h.text).join(" / ");
      headingStack.push({ level, text: headingText });

      if (!skipTodayMentions && line.includes(todayStr)) {
        const endLine = findHeadingSectionEnd(lines, i, level);
        rawMatches.push({
          startLine: i,
          endLine,
          headingContext: parentContext,
          categories: ["today_mention"],
          earliestDate: null,
        });
      }
      continue;
    }

    const isListLine = /^\s*(?:[-*+]|\d+[.)])\s+/.test(line);
    let currentIndent = 0;
    if (isListLine) {
      currentIndent = getIndentWidth(line);
      while (listStack.length > 0 && listStack[listStack.length - 1].indent >= currentIndent) {
        listStack.pop();
      }
    } else if (line.trim() && getIndentWidth(line) === 0) {
      listStack.length = 0;
    }

    const headingContext = buildContext(headingStack, listStack);
    const taskMatch = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([^\]]?)(\])/.exec(line);

    if (taskMatch) {
      const mark = taskMatch[2];
      const isCompleted = mark === "x" || mark === "X" || mark === "-";
      if (!isCompleted) {
        const isInProgress = mark === "/";

        // Extract Tasks date emojis <= todayStr, separating today vs overdue
        const dateRe = /(?:📅|⏳|🛫)\s*(\d{4}-\d{2}-\d{2})/g;
        let earliestDate = null;
        let hasTodayDate = false;
        let hasOverdueDate = false;
        let dm;
        while ((dm = dateRe.exec(line)) !== null) {
          const dStr = dm[1];
          if (dStr === todayStr) {
            hasTodayDate = true;
            if (!earliestDate || dStr < earliestDate) earliestDate = dStr;
          } else if (dStr < todayStr) {
            hasOverdueDate = true;
            if (!earliestDate || dStr < earliestDate) earliestDate = dStr;
          }
        }

        const cats = [];
        if (isInProgress) cats.push("in_progress");
        if (hasTodayDate) cats.push("today_todo");
        if (hasOverdueDate) cats.push("overdue_todo");
        if (!skipTodayMentions && line.includes(todayStr) && !hasTodayDate) {
          cats.push("today_mention");
        }

        if (cats.length > 0) {
          const endLine = findListSubtreeEnd(lines, i);
          rawMatches.push({
            startLine: i,
            endLine,
            headingContext,
            categories: cats,
            earliestDate,
          });
        }
      }
      listStack.push({ indent: currentIndent, label: cleanListLabel(line) });
      continue;
    }

    // Non-task line mentioning todayStr
    if (!skipTodayMentions && line.includes(todayStr)) {
      if (isListLine) {
        const endLine = findListSubtreeEnd(lines, i);
        rawMatches.push({
          startLine: i,
          endLine,
          headingContext,
          categories: ["today_mention"],
          earliestDate: null,
        });
      } else {
        const bounds = findParagraphBounds(lines, i, bodyStartLine);
        rawMatches.push({
          startLine: bounds.startLine,
          endLine: bounds.endLine,
          headingContext,
          categories: ["today_mention"],
          earliestDate: null,
        });
      }
    }

    if (isListLine) {
      listStack.push({ indent: currentIndent, label: cleanListLabel(line) });
    }
  }

  // Only deduplicate nested matches within the SAME category;
  // keep child tasks of a different category (e.g. today_todo inside in_progress) as standalone blocks.
  rawMatches.sort((a, b) => {
    if (a.startLine !== b.startLine) return a.startLine - b.startLine;
    return b.endLine - a.endLine;
  });

  const kept = [];
  for (const m of rawMatches) {
    // Exact same span -> merge categories
    const sameSpan = kept.find(
      (prev) => prev.startLine === m.startLine && prev.endLine === m.endLine
    );
    if (sameSpan) {
      for (const c of m.categories) {
        if (!sameSpan.categories.includes(c)) sameSpan.categories.push(c);
      }
      if (
        m.earliestDate &&
        (!sameSpan.earliestDate || m.earliestDate < sameSpan.earliestDate)
      ) {
        sameSpan.earliestDate = m.earliestDate;
      }
      continue;
    }

    // Filter out only categories already covered by a strictly enclosing block
    const remainingCats = m.categories.filter((cat) => {
      return !kept.some(
        (prev) =>
          m.startLine >= prev.startLine &&
          m.endLine <= prev.endLine &&
          prev.categories.includes(cat)
      );
    });

    if (remainingCats.length > 0) {
      kept.push({
        startLine: m.startLine,
        endLine: m.endLine,
        headingContext: m.headingContext,
        categories: remainingCats,
        earliestDate: m.earliestDate,
      });
    }
  }

  return kept.map((m) => {
    const rawText = lines.slice(m.startLine, m.endLine + 1).join("\n");
    return {
      id: `${filePath}::${m.startLine}::${m.endLine}`,
      filePath,
      startLine: m.startLine,
      endLine: m.endLine,
      rawText,
      headingContext: m.headingContext,
      categories: m.categories,
      earliestDate: m.earliestDate,
      isOverdue: m.categories.includes("overdue_todo"),
      isTodayDate: m.categories.includes("today_todo"),
    };
  });
}

/**
 * Safely patch a synced block back into a Markdown file with line-drift recovery
 * and conflict detection (never silently overwrites concurrent external edits).
 */
function patchSyncedBlockInContent(fileContent, anchor, nextRawText) {
  const eol = fileContent.includes("\r\n") ? "\r\n" : "\n";
  const lines = fileContent.split(/\r?\n/);
  const origLines = anchor.originalRawText.split(/\r?\n/);
  const nextLines = nextRawText.split(/\r?\n/);
  const len = origLines.length;

  const matchesAt = (idx) => {
    if (idx < 0 || idx + len > lines.length) return false;
    for (let j = 0; j < len; j++) {
      if (lines[idx + j] !== origLines[j]) return false;
    }
    return true;
  };

  let targetStart = -1;
  if (matchesAt(anchor.startLine)) {
    targetStart = anchor.startLine;
  } else {
    const found = [];
    for (let i = 0; i <= lines.length - len; i++) {
      if (matchesAt(i)) found.push(i);
    }
    if (found.length === 1) {
      targetStart = found[0];
    } else if (found.length > 1) {
      // Pick unique closest match if unambiguous
      found.sort(
        (a, b) => Math.abs(a - anchor.startLine) - Math.abs(b - anchor.startLine)
      );
      if (
        Math.abs(found[0] - anchor.startLine) <
        Math.abs(found[1] - anchor.startLine)
      ) {
        targetStart = found[0];
      } else {
        return { ok: false, reason: "ambiguous" };
      }
    } else {
      return { ok: false, reason: "conflict" };
    }
  }

  lines.splice(targetStart, len, ...nextLines);
  return {
    ok: true,
    content: lines.join(eol),
    newStartLine: targetStart,
    newEndLine: targetStart + nextLines.length - 1,
  };
}

/* ==================== Native Live Preview Embeddable Editor ==================== */

let _cachedMarkdownEditorClass = undefined;

function resolveMarkdownEditorClass(app) {
  if (_cachedMarkdownEditorClass !== undefined) {
    return _cachedMarkdownEditorClass;
  }
  try {
    const creator = app?.embedRegistry?.embedByExtension?.md;
    if (typeof creator !== "function") {
      _cachedMarkdownEditorClass = null;
      return null;
    }
    const tempEl = document.createElement("div");
    const widgetEditorView = creator({ app, containerEl: tempEl }, null, "");
    if (!widgetEditorView) {
      _cachedMarkdownEditorClass = null;
      return null;
    }
    widgetEditorView.editable = true;
    if (typeof widgetEditorView.showEditor === "function") {
      widgetEditorView.showEditor();
    }
    const editMode = widgetEditorView.editMode;
    const proto = editMode
      ? Object.getPrototypeOf(Object.getPrototypeOf(editMode))
      : null;
    if (typeof widgetEditorView.unload === "function") {
      widgetEditorView.unload();
    }
    if (proto && typeof proto.constructor === "function") {
      _cachedMarkdownEditorClass = proto.constructor;
      return _cachedMarkdownEditorClass;
    }
  } catch (err) {
    console.warn("[Journal Horizon] Fallback to plain editor:", err);
  }
  _cachedMarkdownEditorClass = null;
  return null;
}

/**
 * Creates a native Obsidian Live Preview Markdown editor (ScrollableMarkdownEditor)
 * inside containerEl, falling back cleanly to a <textarea> if unavailable.
 */
function createLiveMarkdownEditor(app, parentComp, containerEl, options) {
  const wantLive = options.mode !== "plain";
  const BaseEditor = wantLive ? resolveMarkdownEditorClass(app) : null;
  const initialValue = options.value || "";

  if (BaseEditor) {
    try {
      const hostEl = containerEl.createDiv({
        cls: "jh-live-editor markdown-source-view mod-cm6 is-live-preview is-readable-line-width",
      });

      // Intentionally set file: null so third-party auto-save / formatter plugins
      // can never overwrite the full underlying file with a partial block or body.
      const owner = {
        app,
        file: null,
        editMode: null,
        editor: null,
        hoverPopover: null,
        show() {},
        requestSave() {},
        save() {},
        getViewType() {
          return VIEW_TYPE;
        },
      };

      class EmbeddedLiveEditor extends BaseEditor {
        onUpdate(update, changed) {
          if (typeof super.onUpdate === "function") {
            super.onUpdate(update, changed);
          }
          if (
            changed &&
            this._jhReady &&
            this._jhOpts &&
            typeof this._jhOpts.onChange === "function"
          ) {
            this._jhOpts.onChange(this._jhGetValue());
          }
        }

        _jhGetValue() {
          if (this.cm && this.cm.state && this.cm.state.doc) {
            return this.cm.state.doc.toString();
          }
          if (typeof this.get === "function") return this.get();
          if (this.editor && typeof this.editor.getValue === "function") {
            return this.editor.getValue();
          }
          return "";
        }
      }

      const instance = new EmbeddedLiveEditor(app, hostEl, owner);
      instance._jhReady = false;
      instance._jhOpts = options;
      owner.editMode = instance;
      owner.editor = instance.editor;

      if (typeof parentComp.addChild === "function") {
        parentComp.addChild(instance);
      } else if (typeof instance.load === "function") {
        instance.load();
      }

      // Initialize value without triggering dirty state
      if (typeof instance.set === "function") {
        instance.set(initialValue);
      } else if (instance.editor && typeof instance.editor.setValue === "function") {
        instance.editor.setValue(initialValue);
      } else if (instance.cm) {
        instance.cm.dispatch({
          changes: { from: 0, to: instance.cm.state.doc.length, insert: initialValue },
        });
      }
      instance._jhReady = true;

      let blurTimer = null;
      const onFocusIn = () => {
        if (blurTimer) {
          clearTimeout(blurTimer);
          blurTimer = null;
        }
        app.workspace.activeEditor = owner;
      };
      const onFocusOut = (evt) => {
        if (evt.relatedTarget && hostEl.contains(evt.relatedTarget)) return;
        if (blurTimer) clearTimeout(blurTimer);
        blurTimer = setTimeout(() => {
          blurTimer = null;
          if (destroyed) return;
          // Keep editing while an autocomplete popup is active or focus returned inside
          if (document.querySelector(".suggestion-container")) return;
          if (document.activeElement && hostEl.contains(document.activeElement)) return;
          if (app.workspace.activeEditor === owner) {
            app.workspace.activeEditor = null;
          }
          if (typeof options.onBlur === "function") {
            options.onBlur();
          }
        }, 150);
      };
      const onKeyDown = (evt) => {
        if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === "s") {
          evt.preventDefault();
          evt.stopPropagation();
          if (typeof options.onSave === "function") options.onSave();
          return;
        }
        if (evt.key === "Escape") {
          // Allow Escape to dismiss autocomplete/suggester popups first
          if (document.querySelector(".suggestion-container")) return;
          evt.preventDefault();
          evt.stopPropagation();
          if (typeof options.onEscape === "function") options.onEscape();
        }
      };

      hostEl.addEventListener("focusin", onFocusIn);
      hostEl.addEventListener("focusout", onFocusOut);
      hostEl.addEventListener("keydown", onKeyDown, true);

      let destroyed = false;
      const ctrl = {
        isLivePreview: true,
        getValue() {
          return instance._jhGetValue();
        },
        focus() {
          setTimeout(() => {
            if (destroyed) return;
            app.workspace.activeEditor = owner;
            if (instance.cm) {
              const len = instance.cm.state.doc.length;
              instance.cm.dispatch({ selection: { anchor: len } });
              instance.cm.focus();
            } else if (instance.editor && typeof instance.editor.focus === "function") {
              instance.editor.focus();
            }
          }, 0);
        },
        destroy() {
          if (destroyed) return;
          destroyed = true;
          instance._jhReady = false;
          if (blurTimer) {
            clearTimeout(blurTimer);
            blurTimer = null;
          }
          hostEl.removeEventListener("focusin", onFocusIn);
          hostEl.removeEventListener("focusout", onFocusOut);
          hostEl.removeEventListener("keydown", onKeyDown, true);
          if (app.workspace.activeEditor === owner) {
            app.workspace.activeEditor = null;
          }
          try {
            if (typeof parentComp.removeChild === "function") {
              parentComp.removeChild(instance);
            }
            if (typeof instance.destroy === "function") {
              instance.destroy();
            }
          } catch {
            // Ignore teardown errors
          }
        },
      };

      return ctrl;
    } catch (err) {
      console.warn("[Journal Horizon] Live Preview editor mount failed, using fallback:", err);
      containerEl.empty();
    }
  }

  // Fallback plain textarea editor (guaranteed to work on any Obsidian version)
  const wrap = containerEl.createDiv({ cls: "jh-editor-wrap" });
  const textarea = wrap.createEl("textarea", {
    cls: `jh-editor-textarea ${options.extraCls || ""}`,
    attr: {
      placeholder: options.placeholder || "输入 Markdown 内容（Cmd/Ctrl+S 保存，Esc 完成）",
      spellcheck: "false",
    },
  });
  textarea.value = initialValue;

  const minH = options.minHeight || 120;
  const autoResize = () => {
    textarea.style.height = "auto";
    textarea.style.height = Math.max(minH, textarea.scrollHeight + 10) + "px";
  };
  autoResize();

  textarea.addEventListener("input", () => {
    autoResize();
    if (typeof options.onChange === "function") {
      options.onChange(textarea.value);
    }
  });

  textarea.addEventListener("keydown", (evt) => {
    if (evt.key === "Tab") {
      evt.preventDefault();
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const val = textarea.value;
      if (!evt.shiftKey) {
        textarea.value = val.slice(0, start) + "    " + val.slice(end);
        textarea.selectionStart = textarea.selectionEnd = start + 4;
      } else {
        const lineStart = val.lastIndexOf("\n", start - 1) + 1;
        const linePrefix = val.slice(lineStart, lineStart + 4);
        const spacesMatch = /^ {1,4}/.exec(linePrefix);
        if (spacesMatch) {
          const removeLen = spacesMatch[0].length;
          textarea.value = val.slice(0, lineStart) + val.slice(lineStart + removeLen);
          textarea.selectionStart = Math.max(lineStart, start - removeLen);
          textarea.selectionEnd = Math.max(lineStart, end - removeLen);
        }
      }
      textarea.dispatchEvent(new Event("input"));
      return;
    }
    if ((evt.metaKey || evt.ctrlKey) && evt.key.toLowerCase() === "s") {
      evt.preventDefault();
      if (typeof options.onSave === "function") options.onSave();
      return;
    }
    if (evt.key === "Escape") {
      evt.preventDefault();
      evt.stopPropagation();
      if (typeof options.onEscape === "function") options.onEscape();
    }
  });

  textarea.addEventListener("blur", () => {
    if (typeof options.onBlur === "function") options.onBlur();
  });

  return {
    isLivePreview: false,
    getValue() {
      return textarea.value;
    },
    focus() {
      setTimeout(() => {
        textarea.focus();
        textarea.selectionStart = textarea.selectionEnd = textarea.value.length;
      }, 0);
    },
    destroy() {
      textarea.remove();
    },
  };
}

/* ==================== Main View ==================== */

class JournalHorizonView extends ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin = plugin;
    const now = todayLocal();
    this.tierDates = {
      yearly: now,
      monthly: now,
      weekly: now,
      daily: now,
    };

    // Active floating picker state: { tier, anchorEl, cursorYear, cursorMonth } | null
    this.pickerState = null;

    // Per-tier runtime state
    this.panelState = {
      yearly: this.createEmptyPanelState(),
      monthly: this.createEmptyPanelState(),
      weekly: this.createEmptyPanelState(),
      daily: this.createEmptyPanelState(),
    };

    this.panelDom = {};
    this.selfWritePaths = new Map(); // path -> timestamp
    this.renderToken = 0;

    // Independent Right Column: Today Focus & Synced Blocks
    this.todayIndex = new Map(); // filePath -> blocks[]
    this.todayIndexedForDate = null;
    this.todayRenderComps = [];
    this.todayRenderSeq = 0;
    this.todayVaultTimer = null;
    this.pendingTodayFiles = new Set();
    this.editingSyncBlock = null; // { id, filePath, startLine, endLine, originalRawText, indent, textarea, saveTimer, dirty, statusSpan }
  }

  createEmptyPanelState() {
    return {
      editing: false,
      dirty: false,
      renderComp: null,
      saveTimer: null,
      renderTimer: null,
      vaultTimer: null,
      renderSeq: 0,
      statusSpan: null,
      activeEditor: null,
      activeFile: null,
    };
  }

  getViewType() {
    return VIEW_TYPE;
  }

  getDisplayText() {
    return "Journal Horizon";
  }

  getIcon() {
    return "calendar-range";
  }

  async onOpen() {
    this.contentEl.empty();
    this.contentEl.addClass("jh-root");

    // Register vault file watchers for live updates
    this.registerEvent(
      this.app.vault.on("modify", (file) => this.handleVaultChange(file, "modify"))
    );
    this.registerEvent(
      this.app.vault.on("create", (file) => this.handleVaultChange(file, "create"))
    );
    this.registerEvent(
      this.app.vault.on("delete", (file) => this.handleVaultChange(file, "delete"))
    );
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.handleVaultRename(file, oldPath);
      })
    );

    // Close floating picker on outside click or Escape
    this.registerDomEvent(document, "click", (evt) => {
      if (!this.pickerState) return;
      if (
        this.pickerHostEl &&
        this.pickerHostEl.contains(evt.target)
      ) {
        return;
      }
      if (
        this.pickerState.anchorEl &&
        this.pickerState.anchorEl.contains(evt.target)
      ) {
        return;
      }
      this.closePicker();
    });

    this.registerDomEvent(document, "keydown", (evt) => {
      if (evt.key === "Escape" && this.pickerState) {
        this.closePicker();
      }
    });

    // Auto-refresh if the calendar day rolled over (e.g. past midnight)
    const checkDateRollover = () => {
      if (!this.todayIndexedForDate) return;
      if (formatDate(todayLocal()) === this.todayIndexedForDate) return;
      const isEditingAny =
        !!this.editingSyncBlock ||
        Object.values(this.panelState).some((st) => st.editing);
      if (!isEditingAny) {
        this.refreshAll();
      }
    };
    this.registerEvent(
      this.app.workspace.on("active-leaf-change", (leaf) => {
        if (leaf === this.leaf) checkDateRollover();
      })
    );
    this.registerDomEvent(window, "focus", checkDateRollover);

    await this.renderAll();
  }

  async onClose() {
    for (const tier of Object.keys(this.panelState)) {
      const st = this.panelState[tier];
      st.renderSeq++;
      if (st.saveTimer) {
        clearTimeout(st.saveTimer);
        st.saveTimer = null;
      }
      if (st.renderTimer) {
        clearTimeout(st.renderTimer);
        st.renderTimer = null;
      }
      if (st.vaultTimer) {
        clearTimeout(st.vaultTimer);
        st.vaultTimer = null;
      }
      if (st.renderComp) {
        this.removeChild(st.renderComp);
        st.renderComp = null;
      }
      if (st.activeEditor) {
        st.activeEditor.destroy();
        st.activeEditor = null;
      }
    }
    this.todayRenderSeq++;
    if (this.todayVaultTimer) {
      clearTimeout(this.todayVaultTimer);
      this.todayVaultTimer = null;
    }
    if (this.editingSyncBlock?.saveTimer) {
      clearTimeout(this.editingSyncBlock.saveTimer);
    }
    if (this.editingSyncBlock?.editorCtrl) {
      this.editingSyncBlock.editorCtrl.destroy();
      this.editingSyncBlock.editorCtrl = null;
    }
    this.closePicker();
    this.cleanupTodayRenderComps();
  }

  /* ---------- Path & Target Resolution ---------- */

  getJournalsFolder() {
    return normalizePath(
      (this.plugin.settings.journalsFolder || "6_Databases/journals").replace(/\/+$/, "")
    );
  }

  getTierTarget(tier, date = this.tierDates[tier]) {
    const folder = this.getJournalsFolder();
    const weekInfo = getISOWeekInfo(date);
    let basename = "";
    let subtitle = "";

    if (tier === "yearly") {
      basename = formatYear(date);
    } else if (tier === "monthly") {
      basename = formatMonth(date);
    } else if (tier === "weekly") {
      basename = weekInfo.weekId;
      const sun = addDays(weekInfo.monday, 6);
      subtitle = `${pad2(weekInfo.monday.getMonth() + 1)}/${pad2(
        weekInfo.monday.getDate()
      )} – ${pad2(sun.getMonth() + 1)}/${pad2(sun.getDate())}`;
    } else {
      basename = formatDate(date);
      subtitle = `周${WEEKDAY_CN[date.getDay()]}`;
    }

    const path = normalizePath(`${folder}/${basename}.md`);
    const file = this.app.vault.getAbstractFileByPath(path);
    return {
      tier,
      basename,
      subtitle,
      path,
      file: file instanceof TFile ? file : null,
    };
  }

  isTierAtCurrent(tier) {
    const today = todayLocal();
    const d = this.tierDates[tier];
    if (tier === "yearly") return d.getFullYear() === today.getFullYear();
    if (tier === "monthly") {
      return d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth();
    }
    if (tier === "weekly") {
      return getISOWeekInfo(d).weekId === getISOWeekInfo(today).weekId;
    }
    return isSameDay(d, today);
  }

  hasJournalFile(basename) {
    const path = normalizePath(`${this.getJournalsFolder()}/${basename}.md`);
    return this.app.vault.getAbstractFileByPath(path) instanceof TFile;
  }

  /* ---------- Per-Card Navigation ---------- */

  setTierDate(tier, nextDate, { debounceMs = 0 } = {}) {
    this.closePicker();
    const st = this.panelState[tier];

    if (st.dirty) {
      // Flush pending edits in background without blocking rapid clicks
      this.flushPanelSave(tier);
    }
    if (st.activeEditor) {
      st.activeEditor.destroy();
      st.activeEditor = null;
    }

    this.tierDates[tier] = makeLocalDate(
      nextDate.getFullYear(),
      nextDate.getMonth(),
      nextDate.getDate()
    );
    st.editing = false;
    st.dirty = false;
    st.activeFile = null;

    // Header updates synchronously (0ms latency); body renders debounced + cancellable
    this.renderPanelHeader(tier);
    this.schedulePanelBodyRender(tier, debounceMs);
  }

  stepTier(tier, delta) {
    const cur = this.tierDates[tier];
    let next = cur;
    if (tier === "yearly") next = addYears(cur, delta);
    else if (tier === "monthly") next = addMonths(cur, delta);
    else if (tier === "weekly") next = addDays(cur, delta * 7);
    else next = addDays(cur, delta);
    this.setTierDate(tier, next, { debounceMs: 200 });
  }

  async jumpToToday() {
    this.closePicker();
    await this.flushAllPendingSaves();
    const now = todayLocal();
    for (const meta of TIER_META) {
      this.tierDates[meta.key] = now;
      this.panelState[meta.key].editing = false;
      this.panelState[meta.key].dirty = false;
    }
    await this.renderAll();
  }

  /* ---------- Vault Event Sync ---------- */

  markSelfWrite(path) {
    this.selfWritePaths.set(path, Date.now());
  }

  isRecentSelfWrite(path) {
    const ts = this.selfWritePaths.get(path);
    if (!ts) return false;
    if (Date.now() - ts < 1200) return true;
    this.selfWritePaths.delete(path);
    return false;
  }

  handleVaultChange(file, kind) {
    if (!(file instanceof TFile)) return;
    const isSelf = kind === "modify" && this.isRecentSelfWrite(file.path);

    // 1. Update left journal cards if this file belongs to journals folder
    const folder = this.getJournalsFolder();
    if (file.path.startsWith(folder + "/") && !isSelf) {
      for (const meta of TIER_META) {
        const tier = meta.key;
        const target = this.getTierTarget(tier);
        const st = this.panelState[tier];
        if (target.path === file.path && !st.editing) {
          if (st.vaultTimer) clearTimeout(st.vaultTimer);
          st.vaultTimer = setTimeout(() => {
            st.vaultTimer = null;
            if (!st.editing) {
              this.renderPanelHeader(tier);
              this.schedulePanelBodyRender(tier, 0);
            }
          }, 200);
        }
      }
    }

    // 2. Incrementally update right Today Synced Blocks column
    if (this.plugin.settings.showTodayColumn && file.extension === "md") {
      if (kind === "delete") {
        this.todayIndex.delete(file.path);
        this.scheduleTodayColumnRefresh(null, 200);
      } else if (!isSelf && this.shouldScanFileForToday(file.path)) {
        this.scheduleTodayColumnRefresh(file.path, 250);
      }
    }
  }

  handleVaultRename(file, oldPath) {
    if (oldPath) {
      this.todayIndex.delete(oldPath);
    }
    this.handleVaultChange(file, "rename");
  }

  /* ---------- Right Column: Today Focus & Synced Blocks ---------- */

  shouldScanFileForToday(filePath) {
    const excluded = this.plugin.settings.excludedFolders || ["8_AI", "9_Plugins"];
    for (const rawDir of excluded) {
      const dir = normalizePath((rawDir || "").replace(/\/+$/, ""));
      if (!dir) continue;
      if (filePath === dir || filePath.startsWith(dir + "/")) return false;
    }
    return true;
  }

  getTodayDailyPath(todayStr) {
    return normalizePath(`${this.getJournalsFolder()}/${todayStr}.md`);
  }

  async rebuildTodayIndex() {
    const todayStr = formatDate(todayLocal());
    const todayDailyPath = this.getTodayDailyPath(todayStr);
    const nextIndex = new Map();
    const files = this.app.vault.getMarkdownFiles();

    for (const file of files) {
      if (!this.shouldScanFileForToday(file.path)) continue;
      try {
        const raw = await this.app.vault.cachedRead(file);
        const blocks = extractSyncedBlocksFromContent(raw, file.path, todayStr, {
          skipTodayMentions: file.path === todayDailyPath,
        });
        if (blocks.length > 0) {
          nextIndex.set(file.path, blocks);
        }
      } catch {
        // Skip unreadable files
      }
    }

    this.todayIndex = nextIndex;
    this.todayIndexedForDate = todayStr;
  }

  async updateSingleFileInTodayIndex(filePath) {
    const todayStr = formatDate(todayLocal());
    if (this.todayIndexedForDate !== todayStr) {
      await this.rebuildTodayIndex();
      return;
    }
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile) || !this.shouldScanFileForToday(file.path)) {
      this.todayIndex.delete(filePath);
      return;
    }
    try {
      const raw = await this.app.vault.cachedRead(file);
      const blocks = extractSyncedBlocksFromContent(raw, file.path, todayStr, {
        skipTodayMentions: file.path === this.getTodayDailyPath(todayStr),
      });
      if (blocks.length > 0) {
        this.todayIndex.set(file.path, blocks);
      } else {
        this.todayIndex.delete(file.path);
      }
    } catch {
      this.todayIndex.delete(file.path);
    }
  }

  scheduleTodayColumnRefresh(filePath, delayMs = 250) {
    if (filePath) this.pendingTodayFiles.add(filePath);
    if (this.todayVaultTimer) clearTimeout(this.todayVaultTimer);
    this.todayVaultTimer = setTimeout(async () => {
      this.todayVaultTimer = null;
      const paths = Array.from(this.pendingTodayFiles);
      this.pendingTodayFiles.clear();

      // Skip re-rendering while actively editing a block from one of the updated files
      const editingPath = this.editingSyncBlock?.filePath;
      for (const p of paths) {
        await this.updateSingleFileInTodayIndex(p);
      }
      if (editingPath && paths.includes(editingPath)) {
        return;
      }
      await this.renderTodayColumn();
    }, delayMs);
  }

  cleanupTodayRenderComps() {
    for (const comp of this.todayRenderComps) {
      this.removeChild(comp);
    }
    this.todayRenderComps = [];
  }

  collectTodayBlocks() {
    const all = [];
    for (const blocks of this.todayIndex.values()) {
      for (const b of blocks) all.push(b);
    }
    // Sort: in_progress -> today_todo -> today_mention -> overdue_todo
    const priority = (b) => {
      if (b.categories.includes("in_progress")) return 0;
      if (b.categories.includes("today_todo")) return 1;
      if (b.categories.includes("today_mention")) return 2;
      return 3;
    };
    all.sort((a, b) => {
      const pa = priority(a);
      const pb = priority(b);
      if (pa !== pb) return pa - pb;
      if (a.earliestDate && b.earliestDate && a.earliestDate !== b.earliestDate) {
        return a.earliestDate < b.earliestDate ? -1 : 1;
      }
      if (a.filePath !== b.filePath) return a.filePath.localeCompare(b.filePath, "zh-CN");
      return a.startLine - b.startLine;
    });
    return all;
  }

  async renderTodayColumn({ forceRescan = false } = {}) {
    if (!this.todayColEl || !this.plugin.settings.showTodayColumn) return;

    const seq = ++this.todayRenderSeq;
    const todayStr = formatDate(todayLocal());

    if (forceRescan || this.todayIndexedForDate !== todayStr) {
      this.todayColEl.addClass("is-loading");
      await this.rebuildTodayIndex();
      if (seq !== this.todayRenderSeq) return;
      this.todayColEl.removeClass("is-loading");
    }

    const allBlocks = this.collectTodayBlocks();
    const counts = {
      all: allBlocks.length,
      in_progress: allBlocks.filter((b) => b.categories.includes("in_progress")).length,
      today_todo: allBlocks.filter((b) => b.categories.includes("today_todo")).length,
      today_mention: allBlocks.filter((b) => b.categories.includes("today_mention")).length,
      overdue_todo: allBlocks.filter((b) => b.categories.includes("overdue_todo")).length,
    };

    const validFilters = ["all", "in_progress", "today_todo", "today_mention", "overdue_todo"];
    const activeFilter = validFilters.includes(this.plugin.settings.todayFilter)
      ? this.plugin.settings.todayFilter
      : "all";

    this.cleanupTodayRenderComps();
    this.todayColEl.empty();

    // ---- Sticky Single-Row Column Header ----
    const colHead = this.todayColEl.createDiv({ cls: "jh-today-head" });

    const titleLeft = colHead.createDiv({ cls: "jh-today-title-left" });
    titleLeft.createSpan({ cls: "jh-today-title", text: "今日聚焦" });
    titleLeft.createSpan({ cls: "jh-today-date-chip", text: todayStr.slice(5) });

    // Inline filter tabs (same row)
    const filterRow = colHead.createDiv({ cls: "jh-today-filters" });
    const filters = [
      { key: "all", label: "全部" },
      { key: "in_progress", label: "进行中" },
      { key: "today_todo", label: "今日" },
      { key: "today_mention", label: "关联" },
      { key: "overdue_todo", label: "逾期" },
    ];
    for (const f of filters) {
      const btn = filterRow.createEl("button", {
        cls: `jh-filter-chip ${activeFilter === f.key ? "is-active" : ""}`,
      });
      btn.createSpan({ text: f.label });
      btn.createSpan({ cls: "jh-filter-count", text: String(counts[f.key]) });
      btn.addEventListener("click", async () => {
        await this.flushSyncBlockSave();
        this.editingSyncBlock = null;
        this.plugin.settings.todayFilter = f.key;
        await this.plugin.saveSettings();
        await this.renderTodayColumn();
      });
    }

    // ---- Column Scroll Body ----
    const colBody = this.todayColEl.createDiv({ cls: "jh-today-body" });

    const filtered =
      activeFilter === "all"
        ? allBlocks
        : allBlocks.filter((b) => b.categories.includes(activeFilter));

    if (filtered.length === 0) {
      colBody.createDiv({
        cls: "jh-today-empty",
        text: "暂无匹配的条目",
      });
      return;
    }

    if (activeFilter === "all") {
      // Group cleanly by primary category: 进行中 -> 今日待办 -> 今日关联 -> 已逾期
      const groups = [
        {
          key: "in_progress",
          title: "进行中",
          items: filtered.filter((b) => b.categories.includes("in_progress")),
        },
        {
          key: "today_todo",
          title: "今日待办",
          items: filtered.filter(
            (b) =>
              !b.categories.includes("in_progress") &&
              b.categories.includes("today_todo")
          ),
        },
        {
          key: "today_mention",
          title: "今日关联",
          items: filtered.filter(
            (b) =>
              !b.categories.includes("in_progress") &&
              !b.categories.includes("today_todo") &&
              b.categories.includes("today_mention")
          ),
        },
        {
          key: "overdue_todo",
          title: "已逾期",
          items: filtered.filter(
            (b) =>
              !b.categories.includes("in_progress") &&
              !b.categories.includes("today_todo") &&
              !b.categories.includes("today_mention") &&
              b.categories.includes("overdue_todo")
          ),
        },
      ];

      for (const g of groups) {
        if (g.items.length === 0) continue;
        const secEl = colBody.createDiv({ cls: "jh-sync-section" });
        const secHead = secEl.createDiv({ cls: "jh-sync-section-head" });
        secHead.createSpan({ cls: "jh-sync-section-title", text: g.title });
        secHead.createSpan({ cls: "jh-sync-section-count", text: String(g.items.length) });
        for (const block of g.items) {
          await this.renderSyncBlockCard(secEl, block, seq, g.key);
          if (seq !== this.todayRenderSeq) return;
        }
      }
    } else {
      for (const block of filtered) {
        await this.renderSyncBlockCard(colBody, block, seq, activeFilter);
        if (seq !== this.todayRenderSeq) return;
      }
    }
  }

  findOpenLeafForFile(filePath) {
    let found = null;
    this.app.workspace.iterateRootLeaves((leaf) => {
      if (!found && leaf.getViewState()?.state?.file === filePath) {
        found = leaf;
      }
    });
    return found;
  }

  async openFileAtLine(filePath, line = null) {
    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return;
    const existing = this.findOpenLeafForFile(filePath);
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      this.app.workspace.setActiveLeaf(existing, { focus: true });
      if (typeof line === "number") {
        existing.setEphemeralState({ line });
      }
      return;
    }
    const leaf = this.app.workspace.getLeaf("tab");
    await leaf.openFile(
      file,
      typeof line === "number" ? { active: true, eState: { line } } : { active: true }
    );
  }

  async renderSyncBlockCard(parentEl, block, seq, groupKey = null) {
    const isEditing = this.editingSyncBlock?.id === block.id;
    const card = parentEl.createDiv({
      cls: `jh-sync-card ${isEditing ? "is-editing" : ""}`,
    });

    // Source Header
    const head = card.createDiv({ cls: "jh-sync-card-head" });
    const left = head.createDiv({ cls: "jh-sync-card-meta" });

    const fileName = block.filePath.split("/").pop().replace(/\.md$/, "");
    const sourceBtn = left.createEl("button", {
      cls: "jh-sync-source",
      text: fileName,
      attr: { title: `打开 ${block.filePath} (第 ${block.startLine + 1} 行)` },
    });
    sourceBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.openFileAtLine(block.filePath, block.startLine);
    });

    if (block.headingContext) {
      left.createSpan({
        cls: "jh-sync-crumb",
        text: `· ${block.headingContext}`,
        attr: { title: block.headingContext },
      });
    }

    // Only show badges that add information beyond the section title
    const badges = left.createDiv({ cls: "jh-sync-badges" });
    if (block.categories.includes("in_progress") && groupKey !== "in_progress") {
      badges.createSpan({ cls: "jh-sync-badge is-progress", text: "进行中" });
    }
    if (block.isTodayDate && groupKey !== "today_todo") {
      badges.createSpan({ cls: "jh-sync-badge is-today", text: "今日" });
    }
    if (block.isOverdue && block.earliestDate) {
      badges.createSpan({
        cls: "jh-sync-badge is-overdue",
        text: `逾期 ${block.earliestDate.slice(5)}`,
      });
    }
    if (
      block.categories.includes("today_mention") &&
      groupKey !== "today_mention" &&
      !block.isTodayDate
    ) {
      badges.createSpan({ cls: "jh-sync-badge is-mention", text: "关联" });
    }

    const right = head.createDiv({ cls: "jh-sync-card-actions" });
    const statusSpan = right.createSpan({ cls: "jh-save-status" });

    // Body
    const bodyEl = card.createDiv({ cls: "jh-sync-card-body" });
    const { dedented, indent } = dedentBlock(block.rawText);

    if (isEditing) {
      this.renderSyncBlockEditor(block, dedented, indent, bodyEl, statusSpan);
      return;
    }

    // Preview mode via MarkdownRenderer
    const previewEl = document.createElement("div");
    previewEl.className = "jh-preview jh-sync-preview markdown-rendered";
    const comp = new Component();
    comp.load();

    await MarkdownRenderer.render(
      this.app,
      dedented,
      previewEl,
      block.filePath,
      comp
    );

    if (seq !== this.todayRenderSeq) {
      comp.unload();
      return;
    }

    this.addChild(comp);
    this.todayRenderComps.push(comp);

    // Wire internal links & hover
    previewEl.querySelectorAll("a.internal-link").forEach((linkEl) => {
      const href = linkEl.getAttr("data-href") || linkEl.getAttr("href");
      if (!href) return;
      linkEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        this.app.workspace.openLinkText(
          href,
          block.filePath,
          Keymap.isModEvent(evt)
        );
      });
      linkEl.addEventListener("mouseover", (evt) => {
        this.app.workspace.trigger("hover-link", {
          event: evt,
          source: VIEW_TYPE,
          hoverParent: this,
          targetEl: linkEl,
          linktext: href,
          sourcePath: block.filePath,
        });
      });
    });

    // Wire checkboxes to write back to original block in source file
    const checkboxes = previewEl.querySelectorAll("input.task-list-item-checkbox");
    checkboxes.forEach((cb, idx) => {
      cb.addEventListener("click", async (evt) => {
        evt.stopPropagation();
        const checked = cb.checked;
        const nextDedented = toggleNthTaskInBody(dedented, idx, checked);
        const nextRaw = reindentBlock(nextDedented, indent);
        const res = await this.writeSyncBlockToFile(block, nextRaw);
        if (!res.ok) {
          cb.checked = !checked;
          return;
        }
        // Re-index this file so completed tasks cleanly update / exit
        await this.updateSingleFileInTodayIndex(block.filePath);
        await this.renderTodayColumn();
      });
    });

    // Double-click to enter Notion-like synced block editing
    previewEl.addEventListener("dblclick", (evt) => {
      if (
        evt.target.closest("a") ||
        evt.target.closest("input") ||
        evt.target.closest("button")
      ) {
        return;
      }
      this.enterSyncBlockEdit(block);
    });

    bodyEl.replaceChildren(previewEl);
  }

  async enterSyncBlockEdit(block) {
    if (this.editingSyncBlock) {
      await this.flushSyncBlockSave();
      if (this.editingSyncBlock.editorCtrl) {
        this.editingSyncBlock.editorCtrl.destroy();
        this.editingSyncBlock.editorCtrl = null;
      }
    }
    const { indent } = dedentBlock(block.rawText);
    this.editingSyncBlock = {
      id: block.id,
      filePath: block.filePath,
      startLine: block.startLine,
      endLine: block.endLine,
      originalRawText: block.rawText,
      indent,
      editorCtrl: null,
      statusSpan: null,
      saveTimer: null,
      dirty: false,
    };
    await this.renderTodayColumn();
  }

  async exitSyncBlockEdit() {
    const editSt = this.editingSyncBlock;
    if (!editSt || editSt.exiting) return;
    editSt.exiting = true;
    const filePath = editSt.filePath;
    await this.flushSyncBlockSave();
    if (editSt.editorCtrl) {
      editSt.editorCtrl.destroy();
      editSt.editorCtrl = null;
    }
    if (this.editingSyncBlock === editSt) {
      this.editingSyncBlock = null;
    }
    if (filePath) {
      await this.updateSingleFileInTodayIndex(filePath);
    }
    await this.renderTodayColumn();
  }

  renderSyncBlockEditor(block, dedented, indent, bodyEl, statusSpan) {
    const editSt = this.editingSyncBlock;
    if (!editSt) return;

    if (editSt.editorCtrl) {
      editSt.editorCtrl.destroy();
      editSt.editorCtrl = null;
    }

    editSt.statusSpan = statusSpan;
    editSt.indent = indent;

    const ctrl = createLiveMarkdownEditor(this.app, this, bodyEl, {
      mode: this.plugin.settings.editorMode || "live",
      value: dedented,
      extraCls: "jh-sync-textarea",
      minHeight: 76,
      placeholder: "编辑内容将同步写回原文件（Cmd/Ctrl+S 保存，Esc 或点外部完成）",
      onChange: () => {
        editSt.dirty = true;
        if (statusSpan) statusSpan.setText("未保存…");
        if (editSt.saveTimer) clearTimeout(editSt.saveTimer);
        editSt.saveTimer = setTimeout(() => {
          this.flushSyncBlockSave();
        }, 500);
      },
      onSave: () => {
        this.flushSyncBlockSave();
      },
      onEscape: () => {
        this.exitSyncBlockEdit();
      },
      onBlur: () => {
        this.exitSyncBlockEdit();
      },
    });

    editSt.editorCtrl = ctrl;
    ctrl.focus();
  }

  async flushSyncBlockSave() {
    const editSt = this.editingSyncBlock;
    if (!editSt) return;
    if (editSt.saveTimer) {
      clearTimeout(editSt.saveTimer);
      editSt.saveTimer = null;
    }
    if (!editSt.dirty || !editSt.editorCtrl) return;

    const nextRaw = reindentBlock(editSt.editorCtrl.getValue(), editSt.indent);
    const res = await this.writeSyncBlockToFile(
      {
        filePath: editSt.filePath,
        startLine: editSt.startLine,
        endLine: editSt.endLine,
        rawText: editSt.originalRawText,
      },
      nextRaw
    );

    if (res.ok) {
      editSt.dirty = false;
      editSt.originalRawText = nextRaw;
      editSt.startLine = res.newStartLine;
      editSt.endLine = res.newEndLine;
      if (editSt.statusSpan) {
        editSt.statusSpan.setText("已同步");
        setTimeout(() => {
          if (editSt.statusSpan && !editSt.dirty) editSt.statusSpan.setText("");
        }, 1500);
      }
    }
  }

  async writeSyncBlockToFile(block, nextRawText) {
    const file = this.app.vault.getAbstractFileByPath(block.filePath);
    if (!(file instanceof TFile)) {
      new Notice(`原文件不存在：${block.filePath}`);
      return { ok: false };
    }

    let patchResult = { ok: false, reason: "unknown" };
    try {
      this.markSelfWrite(file.path);
      await this.app.vault.process(file, (content) => {
        patchResult = patchSyncedBlockInContent(
          content,
          {
            startLine: block.startLine,
            endLine: block.endLine,
            originalRawText: block.rawText,
          },
          nextRawText
        );
        return patchResult.ok ? patchResult.content : content;
      });
    } catch (err) {
      new Notice(`同步写回失败：${err.message}`);
      return { ok: false };
    }

    if (!patchResult.ok) {
      new Notice(
        patchResult.reason === "ambiguous"
          ? "原文件存在多处相同内容，已停止覆盖，请直接打开原文件修改"
          : "原文件该段落已被其他地方修改，已停止覆盖，请刷新后重试"
      );
      return { ok: false };
    }

    // Refresh left card too if the edited synced block lives in a currently displayed journal file
    for (const meta of TIER_META) {
      const target = this.getTierTarget(meta.key);
      if (target.path === file.path && !this.panelState[meta.key].editing) {
        this.schedulePanelBodyRender(meta.key, 0);
      }
    }

    return patchResult;
  }

  /* ---------- Floating Date Picker Popover ---------- */

  togglePicker(tier, anchorEl) {
    if (this.pickerState && this.pickerState.tier === tier) {
      this.closePicker();
      return;
    }
    const cur = this.tierDates[tier];
    const weekInfo = getISOWeekInfo(cur);
    this.pickerState = {
      tier,
      anchorEl,
      cursorYear: tier === "weekly" ? weekInfo.isoYear : cur.getFullYear(),
      cursorMonth: cur.getMonth(),
    };
    this.renderPicker();
  }

  closePicker() {
    this.pickerState = null;
    if (this.pickerHostEl) {
      this.pickerHostEl.remove();
      this.pickerHostEl = null;
    }
  }

  positionPickerPopover(popEl, anchorEl) {
    const win = this.contentEl.win || window;
    const rect = anchorEl.getBoundingClientRect();
    // Measure after appended to body
    const popRect = popEl.getBoundingClientRect();
    const margin = 8;
    let left = rect.left;
    let top = rect.bottom + 6;

    if (left + popRect.width > win.innerWidth - margin) {
      left = Math.max(margin, win.innerWidth - popRect.width - margin);
    }
    if (left < margin) {
      left = margin;
    }
    if (top + popRect.height > win.innerHeight - margin) {
      const aboveTop = rect.top - popRect.height - 6;
      top =
        aboveTop >= margin
          ? aboveTop
          : Math.max(margin, win.innerHeight - popRect.height - margin);
    }

    popEl.style.left = `${Math.round(left)}px`;
    popEl.style.top = `${Math.round(top)}px`;
  }

  renderPicker() {
    if (this.pickerHostEl) {
      this.pickerHostEl.remove();
      this.pickerHostEl = null;
    }
    if (!this.pickerState) return;

    // Mount directly on document.body so ancestor transforms/contain (e.g. open Obsidian sidebars)
    // never offset position: fixed coordinates or clip the popover.
    const doc = this.contentEl.doc || document;
    this.pickerHostEl = doc.body.createDiv({ cls: "jh-picker-host" });

    const { tier, anchorEl } = this.pickerState;
    const pop = this.pickerHostEl.createDiv({
      cls: `jh-picker-popover jh-picker-${tier}`,
    });
    pop.addEventListener("click", (e) => e.stopPropagation());

    if (tier === "yearly") {
      this.renderYearPickerBody(pop);
    } else if (tier === "monthly") {
      this.renderMonthPickerBody(pop);
    } else if (tier === "weekly") {
      this.renderWeekPickerBody(pop);
    } else {
      this.renderDailyPickerBody(pop);
    }

    this.positionPickerPopover(pop, anchorEl);
  }

  renderYearPickerBody(pop) {
    const today = todayLocal();
    const selectedYear = this.tierDates.yearly.getFullYear();
    const baseYear = Math.floor(this.pickerState.cursorYear / 12) * 12;

    const head = pop.createDiv({ cls: "jh-picker-head" });
    const prevBtn = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "前 12 年" } });
    setIcon(prevBtn, "chevron-left");
    prevBtn.addEventListener("click", () => {
      this.pickerState.cursorYear -= 12;
      this.renderPicker();
    });

    head.createSpan({
      cls: "jh-picker-title",
      text: `${baseYear} – ${baseYear + 11}`,
    });

    const nextBtn = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "后 12 年" } });
    setIcon(nextBtn, "chevron-right");
    nextBtn.addEventListener("click", () => {
      this.pickerState.cursorYear += 12;
      this.renderPicker();
    });

    const grid = pop.createDiv({ cls: "jh-picker-grid-3" });
    for (let y = baseYear; y < baseYear + 12; y++) {
      const exists = this.hasJournalFile(String(y));
      const btn = grid.createEl("button", {
        cls: [
          "jh-picker-cell",
          y === selectedYear ? "is-selected" : "",
          y === today.getFullYear() ? "is-today" : "",
          exists ? "has-note" : "",
        ]
          .filter(Boolean)
          .join(" "),
        text: String(y),
      });
      btn.addEventListener("click", () => {
        this.setTierDate("yearly", makeLocalDate(y, 0, 1));
      });
    }

    const foot = pop.createDiv({ cls: "jh-picker-foot" });
    const nowBtn = foot.createEl("button", {
      cls: "jh-picker-now-btn",
      text: `今年 (${today.getFullYear()})`,
    });
    nowBtn.addEventListener("click", () => this.setTierDate("yearly", today));
  }

  renderMonthPickerBody(pop) {
    const today = todayLocal();
    const curDate = this.tierDates.monthly;
    const viewYear = this.pickerState.cursorYear;

    const head = pop.createDiv({ cls: "jh-picker-head" });
    const prevBtn = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "上一年" } });
    setIcon(prevBtn, "chevron-left");
    prevBtn.addEventListener("click", () => {
      this.pickerState.cursorYear -= 1;
      this.renderPicker();
    });

    head.createSpan({
      cls: "jh-picker-title",
      text: `${viewYear} 年`,
    });

    const nextBtn = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "下一年" } });
    setIcon(nextBtn, "chevron-right");
    nextBtn.addEventListener("click", () => {
      this.pickerState.cursorYear += 1;
      this.renderPicker();
    });

    const grid = pop.createDiv({ cls: "jh-picker-grid-3" });
    for (let m = 0; m < 12; m++) {
      const basename = `${viewYear}-${pad2(m + 1)}`;
      const exists = this.hasJournalFile(basename);
      const isSelected = curDate.getFullYear() === viewYear && curDate.getMonth() === m;
      const isCurrent = today.getFullYear() === viewYear && today.getMonth() === m;
      const btn = grid.createEl("button", {
        cls: [
          "jh-picker-cell",
          isSelected ? "is-selected" : "",
          isCurrent ? "is-today" : "",
          exists ? "has-note" : "",
        ]
          .filter(Boolean)
          .join(" "),
        text: `${m + 1} 月`,
      });
      btn.addEventListener("click", () => {
        this.setTierDate("monthly", makeLocalDate(viewYear, m, 1));
      });
    }

    const foot = pop.createDiv({ cls: "jh-picker-foot" });
    const nowBtn = foot.createEl("button", {
      cls: "jh-picker-now-btn",
      text: `当月 (${formatMonth(today)})`,
    });
    nowBtn.addEventListener("click", () => this.setTierDate("monthly", today));
  }

  renderWeekPickerBody(pop) {
    const today = todayLocal();
    const todayWeekId = getISOWeekInfo(today).weekId;
    const selectedWeekId = getISOWeekInfo(this.tierDates.weekly).weekId;
    const viewYear = this.pickerState.cursorYear;
    const totalWeeks = getISOWeeksInYear(viewYear);

    const head = pop.createDiv({ cls: "jh-picker-head" });
    const prevBtn = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "上一年" } });
    setIcon(prevBtn, "chevron-left");
    prevBtn.addEventListener("click", () => {
      this.pickerState.cursorYear -= 1;
      this.renderPicker();
    });

    head.createSpan({
      cls: "jh-picker-title",
      text: `${viewYear} 年 (${totalWeeks} 周)`,
    });

    const nextBtn = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "下一年" } });
    setIcon(nextBtn, "chevron-right");
    nextBtn.addEventListener("click", () => {
      this.pickerState.cursorYear += 1;
      this.renderPicker();
    });

    const grid = pop.createDiv({ cls: "jh-picker-grid-weeks" });
    let selectedBtn = null;
    for (let w = 1; w <= totalWeeks; w++) {
      const weekId = `${viewYear}-W${pad2(w)}`;
      const mon = getISOWeekMonday(viewYear, w);
      const sun = addDays(mon, 6);
      const rangeTip = `${pad2(mon.getMonth() + 1)}/${pad2(mon.getDate())} – ${pad2(
        sun.getMonth() + 1
      )}/${pad2(sun.getDate())}`;
      const exists = this.hasJournalFile(weekId);
      const isSelected = weekId === selectedWeekId;
      const btn = grid.createEl("button", {
        cls: [
          "jh-picker-cell jh-picker-week-cell",
          isSelected ? "is-selected" : "",
          weekId === todayWeekId ? "is-today" : "",
          exists ? "has-note" : "",
        ]
          .filter(Boolean)
          .join(" "),
        text: `W${pad2(w)}`,
        attr: { title: `${weekId} (${rangeTip})` },
      });
      if (isSelected) selectedBtn = btn;
      btn.addEventListener("click", () => {
        this.setTierDate("weekly", mon);
      });
    }

    if (selectedBtn) {
      setTimeout(() => selectedBtn.scrollIntoView({ block: "nearest" }), 0);
    }

    const foot = pop.createDiv({ cls: "jh-picker-foot" });
    const nowBtn = foot.createEl("button", {
      cls: "jh-picker-now-btn",
      text: `本周 (${todayWeekId})`,
    });
    nowBtn.addEventListener("click", () => this.setTierDate("weekly", today));
  }

  renderDailyPickerBody(pop) {
    const today = todayLocal();
    const selected = this.tierDates.daily;
    const year = this.pickerState.cursorYear;
    const monthIndex = this.pickerState.cursorMonth;

    const head = pop.createDiv({ cls: "jh-picker-head" });

    const prevY = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "上一年" } });
    setIcon(prevY, "chevrons-left");
    prevY.addEventListener("click", () => {
      this.pickerState.cursorYear -= 1;
      this.renderPicker();
    });

    const prevM = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "上一月" } });
    setIcon(prevM, "chevron-left");
    prevM.addEventListener("click", () => {
      const next = makeLocalDate(year, monthIndex - 1, 1);
      this.pickerState.cursorYear = next.getFullYear();
      this.pickerState.cursorMonth = next.getMonth();
      this.renderPicker();
    });

    head.createSpan({
      cls: "jh-picker-title",
      text: `${year} 年 ${monthIndex + 1} 月`,
    });

    const nextM = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "下一月" } });
    setIcon(nextM, "chevron-right");
    nextM.addEventListener("click", () => {
      const next = makeLocalDate(year, monthIndex + 1, 1);
      this.pickerState.cursorYear = next.getFullYear();
      this.pickerState.cursorMonth = next.getMonth();
      this.renderPicker();
    });

    const nextY = head.createEl("button", { cls: "jh-mini-btn", attr: { title: "下一年" } });
    setIcon(nextY, "chevrons-right");
    nextY.addEventListener("click", () => {
      this.pickerState.cursorYear += 1;
      this.renderPicker();
    });

    const dowRow = pop.createDiv({ cls: "jh-picker-grid-7 jh-picker-dow-row" });
    for (const label of WEEKDAY_MON_FIRST) {
      dowRow.createDiv({ cls: "jh-picker-dow", text: label });
    }

    const grid = pop.createDiv({ cls: "jh-picker-grid-7" });
    const cells = getMonthCalendarGrid(year, monthIndex);
    for (const cell of cells) {
      const exists = this.hasJournalFile(formatDate(cell.date));
      const btn = grid.createEl("button", {
        cls: [
          "jh-picker-cell jh-picker-day-cell",
          cell.inMonth ? "" : "is-outside",
          isSameDay(cell.date, selected) ? "is-selected" : "",
          isSameDay(cell.date, today) ? "is-today" : "",
          exists ? "has-note" : "",
        ]
          .filter(Boolean)
          .join(" "),
        text: String(cell.date.getDate()),
      });
      btn.addEventListener("click", () => {
        this.setTierDate("daily", cell.date);
      });
    }

    const foot = pop.createDiv({ cls: "jh-picker-foot" });
    const nowBtn = foot.createEl("button", {
      cls: "jh-picker-now-btn",
      text: `今天 (${formatDate(today)})`,
    });
    nowBtn.addEventListener("click", () => this.setTierDate("daily", today));
  }

  /* ---------- Rendering ---------- */

  async refreshAll() {
    await this.flushAllPendingSaves();
    await this.flushSyncBlockSave();
    if (this.editingSyncBlock?.editorCtrl) {
      this.editingSyncBlock.editorCtrl.destroy();
      this.editingSyncBlock.editorCtrl = null;
    }
    this.editingSyncBlock = null;
    for (const tier of Object.keys(this.panelState)) {
      this.panelState[tier].editing = false;
      this.panelState[tier].dirty = false;
    }
    this.todayIndexedForDate = null;
    await this.renderAll();
  }

  async renderAll() {
    const token = ++this.renderToken;
    // Cancel any pending per-panel timers/renders before rebuilding shell
    for (const tier of Object.keys(this.panelState)) {
      const st = this.panelState[tier];
      st.renderSeq++;
      if (st.renderTimer) {
        clearTimeout(st.renderTimer);
        st.renderTimer = null;
      }
      if (st.vaultTimer) {
        clearTimeout(st.vaultTimer);
        st.vaultTimer = null;
      }
      if (st.renderComp) {
        this.removeChild(st.renderComp);
        st.renderComp = null;
      }
      if (st.activeEditor) {
        st.activeEditor.destroy();
        st.activeEditor = null;
      }
    }
    if (this.editingSyncBlock?.editorCtrl) {
      this.editingSyncBlock.editorCtrl.destroy();
      this.editingSyncBlock.editorCtrl = null;
    }
    this.closePicker();
    this.cleanupTodayRenderComps();

    this.contentEl.empty();

    // Main two-column workspace (no top toolbar)
    this.workspaceEl = this.contentEl.createDiv({
      cls: `jh-workspace ${this.plugin.settings.showTodayColumn ? "has-today-col" : ""}`,
    });

    // Left (Primary) column: Independent Today Focus & Synced Blocks
    if (this.plugin.settings.showTodayColumn) {
      this.todayColEl = this.workspaceEl.createDiv({ cls: "jh-today-col" });
    } else {
      this.todayColEl = null;
    }

    // Right (Secondary) column: Periodic Journals (Year/Month/Week/Day)
    this.journalColEl = this.workspaceEl.createDiv({ cls: "jh-journal-col" });
    const journalHead = this.journalColEl.createDiv({ cls: "jh-journal-head" });
    journalHead.createSpan({ cls: "jh-journal-title", text: "周期日记" });

    this.boardEl = this.journalColEl.createDiv({ cls: "jh-board" });
    this.boardEl.addEventListener("scroll", () => {
      if (this.pickerState) this.closePicker();
    });
    this.applyBoardLayoutClass();
    this.closePicker();

    if (token !== this.renderToken) return;

    this.panelDom = {};
    for (const meta of TIER_META) {
      if (!this.plugin.settings.visibleTiers[meta.key]) continue;
      const cardEl = this.boardEl.createDiv({
        cls: `jh-card jh-card-${meta.key}`,
      });
      const headEl = cardEl.createDiv({ cls: "jh-card-head" });
      const bodyEl = cardEl.createDiv({ cls: "jh-card-body" });
      this.panelDom[meta.key] = { cardEl, headEl, bodyEl };
      this.renderPanelHeader(meta.key);
      this.schedulePanelBodyRender(meta.key, 0);
    }

    if (this.plugin.settings.showTodayColumn) {
      this.renderTodayColumn();
    }
  }

  applyBoardLayoutClass() {
    if (!this.boardEl) return;
    this.boardEl.removeClass("jh-layout-grid", "jh-layout-stack");
    this.boardEl.addClass(
      this.plugin.settings.layout === "stack" ? "jh-layout-stack" : "jh-layout-grid"
    );
  }

  /* ---------- Panel Rendering & In-Place Editing ---------- */

  async renderSinglePanel(tier) {
    this.renderPanelHeader(tier);
    await this.schedulePanelBodyRender(tier, 0);
  }

  renderPanelHeader(tier) {
    const dom = this.panelDom[tier];
    if (!dom) return;

    const { cardEl, headEl, bodyEl } = dom;
    const meta = TIER_META.find((m) => m.key === tier);
    const target = this.getTierTarget(tier);
    const st = this.panelState[tier];
    const collapsed = !!this.plugin.settings.collapsedTiers[tier];

    cardEl.toggleClass("is-collapsed", collapsed);
    cardEl.toggleClass("is-editing", st.editing);
    bodyEl.style.display = collapsed ? "none" : "";

    headEl.empty();

    const leftEl = headEl.createDiv({ cls: "jh-card-head-left" });

    // Collapse / expand chevron on the far left (tree-fold style)
    const collapseBtn = leftEl.createEl("button", {
      cls: "jh-mini-btn jh-fold-btn",
      attr: { title: collapsed ? "展开" : "折叠" },
    });
    setIcon(collapseBtn, collapsed ? "chevron-right" : "chevron-down");
    collapseBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      if (st.editing) {
        await this.flushPanelSave(tier);
        st.editing = false;
      }
      this.plugin.settings.collapsedTiers[tier] = !collapsed;
      await this.plugin.saveSettings();
      await this.renderSinglePanel(tier);
    });

    // Tier pill
    leftEl.createSpan({
      cls: `jh-tier-badge jh-tier-${tier}`,
      text: meta.label,
    });

    // Date title placed right after badge on all 4 cards so they vertically align
    const titleBtn = leftEl.createEl("button", {
      cls: "jh-card-title",
      attr: { title: `点击选择${meta.label}` },
    });
    titleBtn.createSpan({ text: target.basename });
    const caret = titleBtn.createSpan({ cls: "jh-title-caret" });
    setIcon(caret, "chevron-down");
    titleBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.togglePicker(tier, titleBtn);
    });

    if (target.subtitle) {
      leftEl.createSpan({
        cls: "jh-card-subtitle",
        text: target.subtitle,
      });
    }

    // Keep prev/next steppers (< >) ONLY on Daily card, placed after date/weekday
    if (tier === "daily") {
      const stepWrap = leftEl.createDiv({ cls: "jh-card-steppers" });
      const prevBtn = stepWrap.createEl("button", {
        cls: "jh-mini-btn",
        attr: { title: "上一天" },
      });
      setIcon(prevBtn, "chevron-left");
      prevBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.stepTier(tier, -1);
      });

      const nextBtn = stepWrap.createEl("button", {
        cls: "jh-mini-btn",
        attr: { title: "下一天" },
      });
      setIcon(nextBtn, "chevron-right");
      nextBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        this.stepTier(tier, 1);
      });
    }

    // ---- Right Actions ----
    const rightEl = headEl.createDiv({ cls: "jh-card-head-right" });

    // Save status hint
    const statusSpan = rightEl.createSpan({ cls: "jh-save-status" });
    st.statusSpan = statusSpan;

    if (target.file) {
      // Open file (reuse existing tab if already open)
      const openBtn = rightEl.createEl("button", {
        cls: "jh-mini-btn",
        attr: { title: "打开笔记（已打开则跳转）" },
      });
      setIcon(openBtn, "external-link");
      openBtn.addEventListener("click", () => {
        this.openFileAtLine(target.file.path);
      });
    } else {
      const createBtn = rightEl.createEl("button", {
        cls: "jh-create-btn",
        text: "+ 新建",
        attr: { title: `按模板创建 ${target.path}` },
      });
      createBtn.addEventListener("click", () => this.createJournalAndEdit(tier));
    }
  }

  schedulePanelBodyRender(tier, debounceMs = 0) {
    const dom = this.panelDom[tier];
    if (!dom) return Promise.resolve();

    const st = this.panelState[tier];
    if (st.renderTimer) {
      clearTimeout(st.renderTimer);
      st.renderTimer = null;
    }

    const seq = ++st.renderSeq;
    const collapsed = !!this.plugin.settings.collapsedTiers[tier];

    if (collapsed) {
      if (st.renderComp) {
        this.removeChild(st.renderComp);
        st.renderComp = null;
      }
      dom.bodyEl.empty();
      dom.bodyEl.removeClass("is-loading");
      return Promise.resolve();
    }

    if (debounceMs > 0) {
      dom.bodyEl.addClass("is-loading");
      return new Promise((resolve) => {
        st.renderTimer = setTimeout(async () => {
          st.renderTimer = null;
          await this.renderPanelBody(tier, seq);
          resolve();
        }, debounceMs);
      });
    }

    return this.renderPanelBody(tier, seq);
  }

  async renderPanelBody(tier, seq) {
    const dom = this.panelDom[tier];
    if (!dom) return;

    const st = this.panelState[tier];
    if (seq !== st.renderSeq) return;

    const { bodyEl } = dom;
    const meta = TIER_META.find((m) => m.key === tier);
    const target = this.getTierTarget(tier);

    if (!target.file) {
      if (st.renderComp) {
        this.removeChild(st.renderComp);
        st.renderComp = null;
      }
      bodyEl.empty();
      bodyEl.removeClass("is-loading");
      const placeholder = bodyEl.createDiv({
        cls: "jh-blank-body",
        text: `尚未创建，点击新建 ${target.basename}.md…`,
      });
      placeholder.addEventListener("click", () => this.createJournalAndEdit(tier));
      return;
    }

    // Use cachedRead for fast read-only preview; full read when editing
    let raw;
    try {
      raw = st.editing
        ? await this.app.vault.read(target.file)
        : await this.app.vault.cachedRead(target.file);
    } catch {
      bodyEl.removeClass("is-loading");
      return;
    }

    if (seq !== st.renderSeq) return;

    const { body } = splitFrontmatter(raw);

    if (st.editing) {
      if (st.renderComp) {
        this.removeChild(st.renderComp);
        st.renderComp = null;
      }
      bodyEl.empty();
      bodyEl.removeClass("is-loading");
      this.renderEditor(tier, target.file, body, bodyEl, st.statusSpan);
    } else {
      await this.renderPreview(tier, target.file, body, bodyEl, seq);
    }
  }

  async renderPreview(tier, file, body, bodyEl, seq) {
    const st = this.panelState[tier];
    if (seq !== st.renderSeq) return;

    if (!body.trim()) {
      if (st.renderComp) {
        this.removeChild(st.renderComp);
        st.renderComp = null;
      }
      bodyEl.empty();
      bodyEl.removeClass("is-loading");
      const placeholder = bodyEl.createDiv({
        cls: "jh-blank-body",
        text: "点击开始写…",
      });
      placeholder.addEventListener("click", () => this.enterEditMode(tier));
      return;
    }

    // Render into a detached container first so stale async renders never touch live DOM
    const previewEl = document.createElement("div");
    previewEl.className = "jh-preview markdown-rendered";
    const comp = new Component();
    comp.load();

    await MarkdownRenderer.render(
      this.app,
      body,
      previewEl,
      file.path,
      comp
    );

    // Abort cleanly if user already switched date while MarkdownRenderer was running
    if (seq !== st.renderSeq) {
      comp.unload();
      return;
    }

    if (st.renderComp) {
      this.removeChild(st.renderComp);
      st.renderComp = null;
    }
    this.addChild(comp);
    st.renderComp = comp;

    // Wire internal links & hover previews
    previewEl.querySelectorAll("a.internal-link").forEach((linkEl) => {
      const href = linkEl.getAttr("data-href") || linkEl.getAttr("href");
      if (!href) return;
      linkEl.addEventListener("click", (evt) => {
        evt.preventDefault();
        evt.stopPropagation();
        this.app.workspace.openLinkText(
          href,
          file.path,
          Keymap.isModEvent(evt)
        );
      });
      linkEl.addEventListener("mouseover", (evt) => {
        this.app.workspace.trigger("hover-link", {
          event: evt,
          source: VIEW_TYPE,
          hoverParent: this,
          targetEl: linkEl,
          linktext: href,
          sourcePath: file.path,
        });
      });
    });

    // Wire task checkboxes directly back to the file
    const checkboxes = previewEl.querySelectorAll(
      "input.task-list-item-checkbox"
    );
    checkboxes.forEach((cb, index) => {
      cb.addEventListener("click", async (evt) => {
        evt.stopPropagation();
        const checked = cb.checked;
        try {
          this.markSelfWrite(file.path);
          await this.app.vault.process(file, (content) => {
            const parts = splitFrontmatter(content);
            const nextBody = toggleNthTaskInBody(parts.body, index, checked);
            return joinFrontmatterAndBody(parts.frontmatter, nextBody);
          });
          const li = cb.closest("li");
          if (li) li.toggleClass("is-checked", checked);
        } catch (err) {
          cb.checked = !checked;
          new Notice(`勾选任务失败：${err.message}`);
        }
      });
    });

    // Double-click preview area to enter edit mode (ignore links/checkboxes)
    previewEl.addEventListener("dblclick", (evt) => {
      if (
        evt.target.closest("a") ||
        evt.target.closest("input") ||
        evt.target.closest("button")
      ) {
        return;
      }
      this.enterEditMode(tier);
    });

    bodyEl.replaceChildren(previewEl);
    bodyEl.removeClass("is-loading");
  }

  renderEditor(tier, file, initialBody, bodyEl, statusSpan) {
    const st = this.panelState[tier];
    if (st.activeEditor) {
      st.activeEditor.destroy();
      st.activeEditor = null;
    }

    const cleanInitial = initialBody.replace(/^\r?\n/, "");
    st.activeFile = file;
    st.statusSpan = statusSpan;

    const ctrl = createLiveMarkdownEditor(this.app, this, bodyEl, {
      mode: this.plugin.settings.editorMode || "live",
      value: cleanInitial,
      minHeight: 140,
      placeholder: "输入 Markdown 内容（Cmd/Ctrl+S 保存，Esc 或点外部完成）",
      onChange: () => {
        st.dirty = true;
        if (statusSpan) statusSpan.setText("未保存…");
        if (st.saveTimer) clearTimeout(st.saveTimer);
        st.saveTimer = setTimeout(() => {
          this.flushPanelSave(tier);
        }, 500);
      },
      onSave: () => {
        this.flushPanelSave(tier);
      },
      onEscape: () => {
        this.exitEditMode(tier);
      },
      onBlur: () => {
        this.exitEditMode(tier);
      },
    });

    st.activeEditor = ctrl;
    ctrl.focus();
  }

  async enterEditMode(tier) {
    // Expand if collapsed
    if (this.plugin.settings.collapsedTiers[tier]) {
      this.plugin.settings.collapsedTiers[tier] = false;
      await this.plugin.saveSettings();
    }
    this.panelState[tier].editing = true;
    await this.renderSinglePanel(tier);
  }

  async exitEditMode(tier) {
    const st = this.panelState[tier];
    if (!st.editing || st.exiting) return;
    st.exiting = true;
    try {
      await this.flushPanelSave(tier);
      if (st.activeEditor) {
        st.activeEditor.destroy();
        st.activeEditor = null;
      }
      st.editing = false;
      st.activeFile = null;
      await this.renderSinglePanel(tier);
    } finally {
      st.exiting = false;
    }
  }

  async flushPanelSave(tier) {
    const st = this.panelState[tier];
    if (st.saveTimer) {
      clearTimeout(st.saveTimer);
      st.saveTimer = null;
    }
    if (!st.dirty || !st.activeEditor || !st.activeFile) return;

    const file = st.activeFile;
    const nextBody = st.activeEditor.getValue();
    try {
      this.markSelfWrite(file.path);
      await this.app.vault.process(file, (content) => {
        const { frontmatter } = splitFrontmatter(content);
        return joinFrontmatterAndBody(frontmatter, nextBody);
      });
      st.dirty = false;
      if (st.statusSpan) {
        st.statusSpan.setText("已保存");
        setTimeout(() => {
          if (st.statusSpan && !st.dirty) st.statusSpan.setText("");
        }, 1500);
      }
    } catch (err) {
      new Notice(`保存 ${file.basename} 失败：${err.message}`);
    }
  }

  async flushAllPendingSaves() {
    for (const tier of Object.keys(this.panelState)) {
      await this.flushPanelSave(tier);
    }
  }

  /* ---------- Create Missing Journal From Template ---------- */

  async createJournalAndEdit(tier) {
    const meta = TIER_META.find((m) => m.key === tier);
    const target = this.getTierTarget(tier);

    if (target.file) {
      await this.enterEditMode(tier);
      return;
    }

    try {
      // Ensure folder exists
      const folderPath = normalizePath(
        (this.plugin.settings.journalsFolder || "6_Databases/journals").replace(/\/+$/, "")
      );
      if (!this.app.vault.getAbstractFileByPath(folderPath)) {
        await this.app.vault.createFolder(folderPath);
      }

      // Load template if available
      let content = `---\ndate_type:\n  - ${meta.dateType}\ndone: false\n---\n\n`;
      const tplPath = normalizePath(this.plugin.settings.templates[tier] || "");
      if (tplPath) {
        const tplFile = this.app.vault.getAbstractFileByPath(tplPath);
        if (tplFile instanceof TFile) {
          const tplRaw = await this.app.vault.read(tplFile);
          content = tplRaw.endsWith("\n") ? tplRaw + "\n" : tplRaw + "\n\n";
        }
      }

      this.markSelfWrite(target.path);
      await this.app.vault.create(target.path, content);

      this.plugin.settings.collapsedTiers[tier] = false;
      this.panelState[tier].editing = true;
      await this.renderSinglePanel(tier);
      new Notice(`已创建 ${target.basename}.md`);
    } catch (err) {
      new Notice(`创建失败：${err.message}`);
    }
  }
}

/* ==================== Settings Tab ==================== */

class JournalHorizonSettingTab extends PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.createEl("h2", { text: "Journal Horizon 设置" });

    new Setting(containerEl)
      .setName("日记目录")
      .setDesc("存放年/月/周/日日记的文件夹路径（相对 Vault 根目录）")
      .addText((text) =>
        text
          .setPlaceholder("6_Databases/journals")
          .setValue(this.plugin.settings.journalsFolder)
          .onChange(async (val) => {
            this.plugin.settings.journalsFolder = val.trim() || "6_Databases/journals";
            await this.plugin.saveSettings();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName("默认布局")
      .setDesc("纵向流适合连续滚动阅读；2×2 网格适合宽屏一眼全览")
      .addDropdown((dd) =>
        dd
          .addOption("stack", "纵向流")
          .addOption("grid", "2×2 网格")
          .setValue(this.plugin.settings.layout)
          .onChange(async (val) => {
            this.plugin.settings.layout = val;
            await this.plugin.saveSettings();
            this.plugin.refreshOpenViews();
          })
      );

    new Setting(containerEl)
      .setName("编辑模式")
      .setDesc("实时渲染支持所见即所得和双链补全；如遇第三方插件冲突可切回纯文本")
      .addDropdown((dd) =>
        dd
          .addOption("live", "实时渲染（推荐）")
          .addOption("plain", "纯文本源码（最稳）")
          .setValue(this.plugin.settings.editorMode || "live")
          .onChange(async (val) => {
            this.plugin.settings.editorMode = val;
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName("今日聚焦排除目录")
      .setDesc("扫描今日关联与待办时跳过的目录，逗号分隔（如 8_AI, 9_Plugins）")
      .addText((text) =>
        text
          .setPlaceholder("8_AI, 9_Plugins")
          .setValue((this.plugin.settings.excludedFolders || []).join(", "))
          .onChange(async (val) => {
            this.plugin.settings.excludedFolders = val
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean);
            await this.plugin.saveSettings();
            this.plugin.refreshOpenViews();
          })
      );

    containerEl.createEl("h3", { text: "模板路径" });
    for (const meta of TIER_META) {
      new Setting(containerEl)
        .setName(`${meta.fullLabel}模板 (${meta.label})`)
        .addText((text) =>
          text
            .setPlaceholder(DEFAULT_SETTINGS.templates[meta.key])
            .setValue(this.plugin.settings.templates[meta.key] || "")
            .onChange(async (val) => {
              this.plugin.settings.templates[meta.key] = val.trim();
              await this.plugin.saveSettings();
            })
        );
    }
  }
}

/* ==================== Plugin Entry ==================== */

class JournalHorizonPlugin extends Plugin {
  async onload() {
    await this.loadSettings();

    this.registerView(VIEW_TYPE, (leaf) => new JournalHorizonView(leaf, this));

    this.addRibbonIcon("calendar-range", "打开 Journal Horizon（年/月/周/日）", () => {
      this.activateView();
    });

    this.addCommand({
      id: "open-journal-horizon",
      name: "打开 Journal Horizon",
      callback: () => this.activateView(),
    });

    this.addCommand({
      id: "refresh-journal-horizon",
      name: "刷新 Journal Horizon",
      callback: async () => {
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE);
        if (leaves.length === 0) {
          await this.activateView();
          return;
        }
        for (const leaf of leaves) {
          if (leaf.view instanceof JournalHorizonView) {
            await leaf.view.refreshAll();
          }
        }
        new Notice("已刷新 Journal Horizon");
      },
    });

    this.addSettingTab(new JournalHorizonSettingTab(this.app, this));
  }

  onunload() {
    this.app.workspace.detachLeavesOfType(VIEW_TYPE);
  }

  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) {
      leaf = workspace.getLeaf("tab");
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    workspace.revealLeaf(leaf);
    return leaf.view instanceof JournalHorizonView ? leaf.view : null;
  }

  refreshOpenViews() {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof JournalHorizonView) {
        leaf.view.renderAll();
      }
    }
  }

  async loadSettings() {
    const saved = await this.loadData();
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved || {});
    this.settings.visibleTiers = Object.assign(
      {},
      DEFAULT_SETTINGS.visibleTiers,
      saved?.visibleTiers || {}
    );
    this.settings.collapsedTiers = Object.assign(
      {},
      DEFAULT_SETTINGS.collapsedTiers,
      saved?.collapsedTiers || {}
    );
    this.settings.templates = Object.assign(
      {},
      DEFAULT_SETTINGS.templates,
      saved?.templates || {}
    );
    if (!Array.isArray(this.settings.excludedFolders)) {
      this.settings.excludedFolders = DEFAULT_SETTINGS.excludedFolders.slice();
    }
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

module.exports = JournalHorizonPlugin;
