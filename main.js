'use strict';
/*
 * Checkbox Actions — a vocabulary of task states that act across periodic notes.
 *
 *   [ ] open     [x] done     [-] canceled
 *   [.] scheduled into the enclosed period   (week -> a day; copies the task there)
 *   [>] postponed to the next period         (day -> next day, week -> next week; copies it)
 *   [<] unscheduled to the enclosing period  (day -> its week; flips the week's [.] back to [ ])
 *
 * Every command toggles: running it on a task already in that state returns it to [ ].
 * Leaving a state undoes that state's side effect (removes the untouched copy, etc.).
 * With several lines selected, only open tasks change, so "select all + postpone"
 * rolls every unfinished task forward and leaves done/canceled ones alone.
 */
const { Plugin, Notice, Menu, Platform, editorLivePreviewField, editorInfoField, PluginSettingTab, Setting, SuggestModal, TFile, normalizePath, moment } = require('obsidian');

// CodeMirror 6 modules, provided by Obsidian at runtime. Used to tie side
// effects to the editor's undo history; without them, undo covers markers only.
let CM = null;
try {
  const { StateEffect, Transaction } = require('@codemirror/state');
  const { EditorView, ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');
  const { invertedEffects, isolateHistory } = require('@codemirror/commands');
  CM = {
    EditorView, ViewPlugin, Decoration, WidgetType, isolateHistory, invertedEffects, Transaction,
    applied: StateEffect.define(),  // value: action record; present on do/redo
    reverted: StateEffect.define(), // value: action record; present on undo
  };
} catch (e) {
  console.warn('Checkbox Actions: undo integration unavailable', e);
}

const TASK_RE =/^(\s*(?:[-*+]|\d+[.)])\s+\[)(.)(\].*)$/;
const indentOf = (s) => s.match(/^\s*/)[0].length;
// Trailing "-> [[note]]" link that records where a task went. Ignored when matching tasks.
const LINK_RE = /\s*->\s*\[\[[^\]]*\]\]\s*$/;
const LINK_PARTS_RE = /(\s*)(->)(\s*)(\[\[[^\]]*\]\])\s*$/;
const stripLink = (s) => s.replace(LINK_RE, '');
const taskText = (m) => stripLink(m[3].slice(1)).trim();
const linkTo = (sc, d) => ` -> [[${d.format(sc.format).split('/').pop()}]]`;

// Subtasks: open ones go wherever their task goes; finished ones ([x], [-]) stay where they were done.
// `kids` are the lines under a task; they're dedented by the task's indent and grouped into subtrees.
function groupKids(kids, parentIndent) {
  const ded = kids.map((l) => l.slice(Math.min(parentIndent, indentOf(l))));
  if (!ded.length) return [];
  const min = Math.min(...ded.map(indentOf));
  const out = [];
  ded.forEach((l, i) => {
    if (!out.length || indentOf(l) <= min) out.push({ start: i, end: i + 1, lines: [l] });
    else { const g = out[out.length - 1]; g.end = i + 1; g.lines.push(l); }
  });
  return out;
}
// Subtasks that don't travel with their task: finished ones, and ones already sent somewhere else.
// ([.] only means "sent" where there's a smaller period to send it to; in a day it means "working on it".)
const isSent = (status, hasFiner) => status === '>' || status === '<' || (status === '.' && hasFiner);
const staysPut = (g, hasFiner) => {
  const m = g.lines[0].match(TASK_RE);
  return !!m && (m[2] === 'x' || m[2] === '-' || isSent(m[2], hasFiner));
};
// A moved subtask starts out open in its new note.
const asOpen = (l) => l.replace(TASK_RE, (_, a, st, b) => a + (st === '.' ? ' ' : st) + b);
const linkTarget = (l) => { const m = LINK_PARTS_RE.exec(l); return m ? m[4].slice(2, -2) : null; };
const subtreeEnd = (lines, i) => {
  const ind = indentOf(lines[i]);
  let j = i + 1;
  while (j < lines.length && lines[j].trim() && indentOf(lines[j]) > ind) j++;
  return j;
};
// Internal state for a daily task postponed past the end of its week. It's written as [<], because
// the day hands it back to its week; the week postpones it, and the next week schedules it.
const CARRIED = '»';
const marker = (state) => (state === CARRIED ? '<' : state);

const indentStr = (l) => l.match(/^\s*/)[0];

// The tasks enclosing line `i`, outermost first, and the indent that nests each under its encloser.
function ancestorsAt(getLine, i) {
  const anc = [];
  let cur = getLine(i);
  let unit = '';
  let node = null;
  for (let l = i - 1; l >= 0 && indentOf(cur) > 0; l--) {
    const s = getLine(l);
    if (!s.trim()) break;
    if (indentOf(s) >= indentOf(cur)) continue;
    const step = indentStr(cur).slice(indentOf(s));
    if (node) node.unit = step; else unit = step;
    const m = s.match(TASK_RE);
    node = { unit: '', line: s, status: m && m[2], text: m && taskText(m) };
    if (m) anc.unshift(node);
    cur = s;
  }
  return { anc, unit };
}

// Find task `t` ({ text, anc }) in a note. The same words can appear under different tasks, so its
// place in the outline counts: same ancestors (3), same parent (2), or loose (1), i.e. a subtask
// sitting at top level or a top-level task that was nested. Never a subtask of some other task.
// `statuses` lists the acceptable markers, preferred first.
function findTask(lines, t, statuses, minScore = 1) {
  let best = -1, bestRank = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(TASK_RE);
    if (!m || !statuses.includes(m[2]) || taskText(m) !== t.text) continue;
    const { anc } = ancestorsAt((l) => lines[l], i);
    const same = anc.length === t.anc.length && anc.every((a, k) => a.text === t.anc[k].text);
    let score = 0;
    if (same) score = 3;
    else if (t.anc.length && anc.length && anc[anc.length - 1].text === t.anc[t.anc.length - 1].text) score = 2;
    else if (!anc.length || !t.anc.length) score = 1;
    const rank = score * 10 - statuses.indexOf(m[2]);
    if (score >= minScore && rank > bestRank) { best = i; bestRank = rank; }
  }
  return best;
}

// Add subtasks to a task's existing ones (both dedented by the task's indent). One that is already
// there, open or as the marker left when it was sent away, is updated in place, not duplicated.
function mergeKids(existing, incoming, hasFiner) {
  const groups = groupKids(existing, 0);
  const used = new Set();
  const added = [];
  const pad = groups.length ? indentStr(groups[0].lines[0]) : null;
  for (const g of groupKids(incoming, 0)) {
    const root = g.lines[0];
    const gi = indentOf(root);
    const m = root.match(TASK_RE);
    const hit = m && groups.find((x) => {
      const k = x.lines[0].match(TASK_RE);
      return k && !used.has(x) && taskText(k) === taskText(m) && (k[2] === ' ' || k[2] === '.' || isSent(k[2], hasFiner));
    });
    if (hit) {
      used.add(hit);
      const h = hit.lines[0];
      const k = h.match(TASK_RE);
      const kids = mergeKids(hit.lines.slice(1).map((l) => l.slice(indentOf(h))), g.lines.slice(1).map((l) => l.slice(gi)), hasFiner);
      hit.lines = [k[1] + m[2] + stripLink(k[3]) + (LINK_RE.exec(m[3]) || [''])[0], ...kids.map((l) => indentStr(h) + l)];
    } else {
      added.push(...g.lines.map((l) => (pad === null ? l : pad + l.slice(gi))));
    }
  }
  return groups.flatMap((g) => g.lines).concat(added);
}

// `lines` with the subtasks of the task at `i` replaced by the merge of old and new.
function withKids(lines, i, incoming, hasFiner) {
  const ind = indentStr(lines[i]);
  const end = subtreeEnd(lines, i);
  const kids = mergeKids(lines.slice(i + 1, end).map((l) => l.slice(ind.length)), incoming, hasFiner);
  return [...lines.slice(0, i + 1), ...kids.map((l) => ind + l), ...lines.slice(end)];
}

const DEFAULTS = { heading: '', skipWeekends: false, syncDone: true, links: true };

// Coarse to fine. `pn` = setting keys in Periodic Notes v0.x / v1 beta.
const SCOPES = [
  { key: 'year', unit: 'year', pn: ['yearly', 'year'], def: 'YYYY' },
  { key: 'quarter', unit: 'quarter', pn: ['quarterly', 'quarter'], def: 'YYYY-[Q]Q' },
  { key: 'month', unit: 'month', pn: ['monthly', 'month'], def: 'YYYY-MM' },
  { key: 'week', unit: 'week', pn: ['weekly', 'week'], def: 'gggg-[W]ww' },
  { key: 'day', unit: 'day', pn: ['daily', 'day'], def: 'YYYY-MM-DD' },
];

module.exports = class CheckboxActions extends Plugin {
  async onload() {
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    const cmds = [
      ['toggle-done', 'Toggle done', 'x'],
      ['toggle-scheduled', 'Toggle scheduled (into enclosed period)', '.'],
      ['toggle-postponed', 'Toggle postponed (to next period)', '>'],
      ['toggle-unscheduled', 'Toggle unscheduled (to enclosing period)', '<'],
      ['toggle-canceled', 'Toggle canceled', '-'],
    ];
    for (const [id, name, status] of cmds) {
      this.addCommand({ id, name, editorCallback: (editor, view) => this.run(editor, view.file, status) });
    }
    this.addCommand({ id: 'reopen', name: 'Clear', editorCallback: (editor, view) => this.run(editor, view.file, ' ') });
    this.addCommand({
      id: 'schedule-pick',
      name: 'Schedule to…',
      editorCallback: (editor, view) => this.run(editor, view.file, '.', { pick: true }),
    });
    this.addSettingTab(new SettingsTab(this.app, this));
    this.registerMarkdownPostProcessor((el) => styleBacklinksInReadingView(el));

    // Checkbox clicks in the editor go through the plugin (capture phase, ahead of Obsidian's own toggle).
    this.registerDomEvent(document, 'click', (evt) => this.onCheckbox(evt, false), { capture: true });
    this.registerDomEvent(document, 'contextmenu', (evt) => this.onCheckbox(evt, true), { capture: true });

    if (CM) {
      this.registerEditorExtension([
        // Undoing an action's transaction carries `reverted`; redoing it carries `applied` again.
        CM.invertedEffects.of((tr) => {
          const out = [];
          for (const e of tr.effects) {
            if (e.is(CM.applied)) out.push(CM.reverted.of(e.value));
            else if (e.is(CM.reverted)) out.push(CM.applied.of(e.value));
          }
          return out;
        }),
        backlinkDecorations(this),
        CM.EditorView.updateListener.of((u) => {
          for (const tr of u.transactions) {
            const undo = tr.isUserEvent('undo'), redo = tr.isUserEvent('redo');
            if (!undo && !redo) continue;
            for (const e of tr.effects) {
              if (undo && e.is(CM.reverted)) this.replay(e.value, true, u.view);
              if (redo && e.is(CM.applied)) this.replay(e.value, false, u.view);
            }
          }
        }),
      ]);
    }
  }

  // Run one action (or undo) at a time, so quick keypresses can't interleave across notes.
  enqueue(fn) {
    const p = (this.queue || Promise.resolve()).then(fn);
    this.queue = p.catch((e) => console.error(e));
    return p;
  }

  // Every edit to another note goes through here, so an action knows exactly what it changed.
  async process(f, fn) {
    await this.app.vault.process(f, (data) => {
      const next = fn(data);
      if (this.log && next !== data) {
        const e = this.log.get(f.path);
        if (e) e.after = next; else this.log.set(f.path, { before: data, after: next });
      }
      return next;
    });
  }

  // If nothing has touched the other notes since, put them back exactly. Returns false if something has.
  async restore(files, backwards) {
    const todo = [];
    for (const [path, e] of files) {
      const f = this.app.vault.getAbstractFileByPath(path);
      const [now, want] = backwards ? [e.after, e.before] : [e.before, e.after];
      if (!(f instanceof TFile) || (await this.app.vault.read(f)) !== now) return false;
      todo.push([f, now, want]);
    }
    for (const [f, now, want] of todo) await this.app.vault.process(f, (data) => (data === now ? want : data));
    return true;
  }

  // Undo or redo an action in the other notes. The editor's own history restores this note.
  replay(rec, backwards, view) {
    return this.enqueue(() => this.doReplay(rec, backwards, view));
  }

  async doReplay(rec, backwards, view) {
    if (!rec.ctx) return;
    this.log = null;
    if (!(await this.restore(rec.files, backwards))) {
      // Another note was edited since: reverse the action step by step and keep those edits.
      for (const c of rec.changes) {
        try {
          const [a, b] = backwards ? [c.next, c.prev] : [c.prev, c.next];
          const left = await this.leave(rec.ctx, Object.assign({}, c.t, { prev: a, appended: backwards && c.appended }),
            { expect: backwards ? c.sent : c.returned });
          let kids = backwards ? c.returned : c.sent;
          if (this.moves(rec.ctx, b)) kids = mergeKids(kids, left.children, !!rec.ctx.finer);
          else this.keepHere(view, c.t, b, left.children, rec.ctx);
          const when = (backwards ? c.whenPrev : c.whenNext)
            || (b === '.' && rec.ctx.finer ? this.defaultScheduled(rec.ctx) : null);
          await this.enter(rec.ctx, c.t, b, when, kids);
        } catch (e) {
          console.error(e);
          new Notice('Checkbox Actions: ' + e.message);
        }
      }
    }
    if (rec.files.size) {
      new Notice(`Checkbox Actions: ${backwards ? 'undid' : 'redid'} ${rec.changes.length > 1 ? rec.changes.length + ' tasks' : 'task'} in other notes`);
    }
  }

  // After an undo, bring subtasks that were added or checked off in the other note into this one.
  keepHere(view, t, status, children, ctx) {
    if (!children.length || !view) return;
    const doc = view.state.doc;
    const lines = doc.toString().split('\n');
    const i = findTask(lines, t, [marker(status)]);
    if (i < 0) return;
    const next = withKids(lines, i, children, !!ctx.finer);
    const end = subtreeEnd(lines, i);
    const kids = next.slice(i + 1, next.length - (lines.length - end));
    if (kids.join('\n') === lines.slice(i + 1, end).join('\n')) return;
    view.dispatch({
      changes: { from: doc.line(i + 1).to, to: doc.line(end).to, insert: kids.map((l) => '\n' + l).join('') },
      annotations: CM.Transaction.addToHistory.of(false),
    });
  }

  // Does a task entering state `n` in this note go to another one?
  moves(ctx, n) {
    return !!ctx && ((n === '.' && !!ctx.finer) || n === '>' || n === CARRIED || (n === '<' && !!ctx.coarser));
  }

  // ---------- clicks and menu ----------

  onCheckbox(evt, isContextMenu) {
    const el = evt.target;
    if (!(el instanceof HTMLInputElement) || el.type !== 'checkbox') return;
    if (!el.closest('.markdown-source-view') || el.closest('.markdown-embed, .internal-embed')) return;
    const hit = this.locate(el);
    if (!hit) return;
    const m = hit.editor.getLine(hit.line).match(TASK_RE);
    if (!m) return;
    evt.preventDefault();
    evt.stopPropagation();
    const s = m[2];
    // Option/Alt-click opens the menu like right-click.
    if (!isContextMenu && !evt.altKey && !Platform.isMobile && (s === ' ' || s === 'x')) {
      this.run(hit.editor, hit.file, 'x', { lines: [hit.line, hit.line] }).finally(() => this.syncBox(el, hit));
      this.syncBox(el, hit);
      return;
    }
    this.syncBox(el, hit); // undo the browser's own toggle while the menu is open
    this.showMenu(evt, hit, s, el);
  }

  // Obsidian reuses the checkbox element when the line changes, and the browser restores its
  // checked state after a cancelled click, so set it from the line once the click is over.
  syncBox(el, hit) {
    setTimeout(() => {
      if (!el.isConnected) return;
      const m = hit.editor.getLine(hit.line).match(TASK_RE);
      if (m) el.checked = m[2] !== ' ';
    }, 0);
  }

  // Find the editor and line a checkbox element belongs to (Live Preview only).
  locate(el) {
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view;
      if (!view.contentEl.contains(el)) continue;
      const cm = view.editor && view.editor.cm;
      if (!cm || !cm.posAtDOM) return null;
      try {
        return { editor: view.editor, file: view.file, line: cm.state.doc.lineAt(cm.posAtDOM(el)).number - 1 };
      } catch (e) {
        return null;
      }
    }
    return null;
  }

  showMenu(evt, hit, s, el) {
    const go = (target, opts = {}) =>
      this.run(hit.editor, hit.file, target, Object.assign({ lines: [hit.line, hit.line] }, opts))
        .finally(() => this.syncBox(el, hit));
    const menu = new Menu();
    const items = [
      ['x', 'Done', 'check'],
      ['.', 'Schedule', 'calendar-check'],
      ['pick', 'Schedule to…', 'calendar-days'],
      ['>', 'Postpone', 'arrow-right'],
      ['<', 'Unschedule', 'undo-2'],
      ['-', 'Cancel', 'minus'],
    ];
    const ctx = this.contextFor(hit.file);
    for (const [k, title, icon] of items) {
      // Hide actions this note can't do, unless the task already has that state (so it can be undone).
      if (ctx && k === 'pick' && !ctx.finer) continue;
      if (ctx && k === '<' && !ctx.coarser && s !== '<') continue;
      menu.addItem((i) => {
        i.setTitle(title).setIcon(icon).onClick(() => (k === 'pick' ? go('.', { pick: true }) : go(k)));
        if (k === s && i.setChecked) i.setChecked(true);
      });
    }
    if (s !== ' ') {
      menu.addSeparator();
      menu.addItem((i) => i.setTitle('Clear').setIcon('eraser').onClick(() => go(' ')));
    }
    menu.showAtMouseEvent(evt);
  }

  // ---------- main flow ----------

  // Which periodic note a file is, with the periods just inside and outside it.
  contextFor(file) {
    const scopes = this.getScopes();
    const here = file && this.identify(file, scopes);
    return here && Object.assign(here, {
      finer: scopes[scopes.indexOf(here.scope) + 1],
      coarser: scopes[scopes.indexOf(here.scope) - 1],
    });
  }

  run(editor, file, target, opts = {}) {
    return this.enqueue(() => this.doRun(editor, file, target, opts));
  }

  async doRun(editor, file, target, opts) {
    this.log = new Map();
    const ctx = this.contextFor(file);

    const from = opts.lines ? opts.lines[0] : editor.getCursor('from').line;
    const to = opts.lines ? opts.lines[1] : editor.getCursor('to').line;
    const tasks = [];
    let skipUntil = -1;
    for (let l = from; l <= to; l++) {
      if (l < skipUntil) continue;
      const line = editor.getLine(l);
      const m = line.match(TASK_RE);
      if (!m) continue;
      const kids = [];
      let end = l + 1;
      while (end < editor.lineCount()) {
        const k = editor.getLine(end);
        if (!k.trim() || indentOf(k) <= indentOf(line)) break;
        kids.push(k);
        end++;
      }
      tasks.push({ line: l, ch: m[1].length, prev: m[2], rest: m[3], text: taskText(m), parentLine: line, end, kids, ...ancestorsAt((i) => editor.getLine(i), l) });
      // Subtasks travel with their task, so in a bulk selection they aren't acted on separately
      // (except done/cancel, where marking each line is the point).
      if (target !== 'x' && target !== '-') skipUntil = end;
    }
    if (!tasks.length) { new Notice('No task here'); return; }

    // A postponed task never crosses into another week directly.
    if (this.leavesWeek(ctx)) {
      if (target === '>') target = CARRIED;
      const f = this.fileFor(ctx.coarser, ctx.date);
      const week = f ? (await this.app.vault.read(f)).split('\n') : [];
      for (const t of tasks) {
        if (t.prev === '<' && findTask(week, t, [' ', '.']) < 0 && findTask(week, t, ['>']) >= 0) t.prev = CARRIED;
      }
    }

    let changes;
    if (target === ' ') {
      // Clear: everything that isn't open goes back to [ ].
      changes = tasks.filter((t) => t.prev !== ' ').map((t) => [t, ' ']);
    } else if (opts.pick) {
      // Always schedule; an already-scheduled task gets rescheduled.
      changes = tasks.filter((t) => tasks.length === 1 || t.prev === ' ' || t.prev === '.').map((t) => [t, '.']);
    } else if (tasks.length === 1) {
      const t = tasks[0];
      changes = [[t, t.prev === target ? ' ' : target]];
    } else {
      const open = tasks.filter((t) => t.prev === ' ');
      changes = open.length
        ? open.map((t) => [t, target])
        : tasks.filter((t) => t.prev === target).map((t) => [t, ' ']);
    }
    changes = changes.filter(([t, n]) => t.prev !== n || opts.pick);
    if (!changes.length) return;

    // The top period has nothing to unschedule to. (Already-marked tasks can still be toggled off.)
    // In the smallest period (a day), [.] is just a marker meaning "working on it".
    if (ctx && !ctx.coarser && changes.some(([t, n]) => n === '<' && t.prev !== '<')) {
      new Notice(`Can't unschedule from a ${ctx.scope.key} note: nothing encloses it`);
      return;
    }

    let when = null;
    if (ctx && ctx.finer && changes.some(([, n]) => n === '.')) {
      when = opts.pick ? await this.pickPeriod(ctx) : this.defaultScheduled(ctx);
      if (!when) return;
    }

    const moves = (n) => this.moves(ctx, n);
    const items = changes.map(([t, n]) => {
      const groups = groupKids(t.kids, indentOf(t.parentLine));
      return {
        t, prev: t.prev, next: n, whenPrev: null, whenNext: n === '.' ? when : null, appended: false,
        // Open subtasks leaving this note with their task (line ranges in this note).
        movedOut: moves(n) ? groups.filter((g) => !staysPut(g, !!ctx.finer)) : [],
        returned: [], // subtasks coming back from the note the task is leaving
        sent: [],     // subtasks sent to the note the task is entering
        insertHere: [],
      };
    });

    // 1. Take the task back from wherever its old state put it, collecting subtasks that come back.
    if (ctx) {
      for (const c of items) {
        try {
          const r = await this.leave(ctx, c.t);
          if (c.prev === '.' && r.found) c.whenPrev = r.found; // so undo can put it back where it was
          c.returned = r.children;
        } catch (e) {
          console.error(e);
          new Notice('Checkbox Actions: ' + e.message);
        }
      }
    }
    for (const c of items) {
      if (moves(c.next)) c.sent = mergeKids(c.movedOut.flatMap((g) => [asOpen(g.lines[0]), ...g.lines.slice(1)]), c.returned, !!ctx.finer);
      else c.insertHere = c.returned;
    }

    // 2. This note: markers, links and subtasks in one transaction = one undo step.
    const rec = ctx ? { ctx, changes: items, files: this.log } : null;
    try {
      this.applyHere(editor, items, rec, ctx, when);
    } catch (e) {
      console.error(e);
      new Notice('Checkbox Actions: ' + e.message);
      // Put back anything step 1 took from other notes.
      await this.restore(this.log, true);
      return;
    }

    if (!ctx) {
      if (items.some((c) => '.><'.includes(c.next))) new Notice('Not a periodic note, so only the marker changed');
      return;
    }

    // 3. Carry the task (with its open subtasks) to wherever its new state puts it.
    const messages = new Set();
    for (const c of items) {
      try {
        const res = await this.enter(ctx, c.t, c.next, c.whenNext, c.sent);
        if (res && res.appended) c.appended = true;
        if (res && res.msg) messages.add(res.msg);
      } catch (e) {
        console.error(e);
        new Notice('Checkbox Actions: ' + e.message);
      }
    }
    for (const msg of messages) new Notice(msg);
  }

  // Where a task in state `n` points: the day it's scheduled to, the next period, the enclosing period.
  linkFor(ctx, n, when) {
    if (!ctx || !this.settings.links) return '';
    if (n === '.' && ctx.finer && when) return linkTo(ctx.finer, when);
    if (n === '>') return linkTo(ctx.scope, this.nextPeriod(ctx));
    if ((n === '<' || n === CARRIED) && ctx.coarser) return linkTo(ctx.coarser, ctx.date);
    return '';
  }

  applyHere(editor, items, rec, ctx, when) {
    const start = (l) => editor.posToOffset({ line: l, ch: 0 });
    const endOf = (l) => editor.posToOffset({ line: l, ch: editor.getLine(l).length });
    const specs = [];
    for (const c of items) {
      const t = c.t;
      if (editor.getLine(t.line) !== t.parentLine) throw new Error('The note changed while acting on it; try again');
      // Marker and link.
      const tail = marker(c.next) + stripLink(t.rest) + this.linkFor(ctx, c.next, when);
      if (tail !== marker(t.prev) + t.rest) specs.push({ from: start(t.line) + t.ch, to: endOf(t.line), insert: tail });
      // Subtasks: drop the ones leaving with the task, merge in the ones coming back.
      const own = t.kids.map((l) => l.slice(Math.min(indentOf(t.parentLine), indentOf(l))));
      const stay = own.filter((_, i) => !c.movedOut.some((g) => i >= g.start && i < g.end));
      const kids = mergeKids(stay, c.insertHere, !!(ctx && ctx.finer));
      if (kids.join('\n') !== own.join('\n')) {
        specs.push({ from: endOf(t.line), to: endOf(t.end - 1), insert: kids.map((l) => '\n' + indentStr(t.parentLine) + l).join('') });
      }
    }
    specs.sort((x, y) => x.from - y.from || x.to - y.to);
    const view = editor.cm;
    if (CM && view && view.dispatch) {
      if (!specs.length && !rec) return;
      view.dispatch({
        changes: specs,
        effects: rec ? [CM.applied.of(rec)] : [],
        annotations: CM.isolateHistory.of('full'),
        userEvent: 'checkbox-actions',
      });
      return;
    }
    if (specs.length) {
      editor.transaction({
        changes: specs.map((x) => ({ from: editor.offsetToPos(x.from), to: editor.offsetToPos(x.to), text: x.insert })),
      });
    }
  }

  // Undo the side effect of the state a task is leaving.
  // Returns { found, children }: the period a [.] copy was found in, and subtasks that come back with it.
  // `expect` (used by undo/redo) names exactly which subtasks to take back from the enclosing note.
  async leave(ctx, t, opts = {}) {
    const none = { found: null, children: [] };
    if (t.prev === '.' && ctx.finer) {
      // Look in the day it links to first; other days may hold a copy of it for a single subtask.
      const target = linkTarget(t.parentLine);
      const isTarget = (d) => d.format(ctx.finer.format).split('/').pop() === target;
      const periods = this.periodsIn(ctx);
      for (const d of [...periods.filter(isTarget), ...periods.filter((x) => !isTarget(x))]) {
        const f = this.fileFor(ctx.finer, d);
        const kids = f && await this.removeOpen(f, t);
        if (kids) return { found: d.clone().startOf(ctx.finer.startUnit), children: kids };
      }
    } else if (t.prev === '>') {
      const f = this.fileFor(ctx.scope, this.nextPeriod(ctx));
      const kids = f && await this.removeOpen(f, t);
      if (kids) return { found: null, children: kids };
    } else if (t.prev === CARRIED) {
      // Take it back from the next week (from its day, or the week itself if it was unscheduled since).
      const next = this.nextPeriod(ctx);
      const day = this.fileFor(ctx.scope, next);
      const week = this.fileFor(ctx.coarser, next);
      let kids = day && await this.removeOpen(day, t);
      const rest = week && await this.removeOpen(week, t, kids ? ['.', ' '] : [' ']);
      if (!kids && !rest) return none; // already finished there, or moved on: leave it be
      kids = mergeKids(kids || [], rest || [], !!ctx.finer);
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (f) await this.setStatus(f, t, '>', '.', this.settings.links ? linkTo(ctx.scope, ctx.date) : '');
      return { found: null, children: kids };
    } else if (t.prev === '<' && ctx.coarser) {
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (!f) return none;
      // If unscheduling had to add the task to the week, take it back out; otherwise re-mark it [.]
      // and bring its open subtasks back down with it.
      if (t.appended) return { found: null, children: (await this.removeOpen(f, t)) || [] };
      const kids = await this.takeChildren(f, t, ctx.coarser, opts.expect);
      await this.setStatus(f, t, ' ', '.', this.settings.links ? linkTo(ctx.scope, ctx.date) : undefined);
      return { found: null, children: kids };
    } else if ((t.prev === 'x' || t.prev === '-') && ctx.coarser && this.settings.syncDone) {
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (f) await this.setStatus(f, t, t.prev, '.');
    }
    return none;
  }

  // Perform the side effect of the state a task is entering, carrying `children` (open subtasks) along.
  // Returns { msg, appended } or null.
  async enter(ctx, t, n, when, children = []) {
    const label = (sc, d) => d.format(sc.format).split('/').pop();
    if (n === '.') {
      if (!ctx.finer) return null; // a day's [.] means "working on it": marker only
      await this.copyTo(ctx.finer, when, t, children);
      return { msg: `Scheduled → ${label(ctx.finer, when)}` };
    }
    if (n === '>') {
      const d = this.nextPeriod(ctx);
      await this.copyTo(ctx.scope, d, t, children);
      return { msg: `Postponed → ${label(ctx.scope, d)}` };
    }
    if (n === CARRIED) return this.carryToNextWeek(ctx, t, children);
    if (n === '<') {
      if (!ctx.coarser) return { msg: 'Nothing encloses this note, so only the marker changed' };
      const f = await this.ensureFile(ctx.coarser, ctx.date);
      let appended = false;
      if (await this.openElsewhere(ctx, t, f)) await this.addChildren(f, t, '.', children, ctx.coarser);
      else if (await this.setStatus(f, t, '.', ' ', '')) await this.addChildren(f, t, ' ', children, ctx.coarser);
      else appended = await this.copyTo(ctx.coarser, ctx.date, t, children);
      return { msg: `Unscheduled → ${label(ctx.coarser, ctx.date)}`, appended };
    }
    // Done and canceled carry up to the task this one was scheduled from.
    if ((n === 'x' || n === '-') && ctx.coarser && this.settings.syncDone) {
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (f && !(await this.openElsewhere(ctx, t, f))) await this.setStatus(f, t, '.', n);
    }
    return null;
  }

  // Would postponing from this daily note land in a different week?
  leavesWeek(ctx) {
    return !!ctx && ctx.scope.key === 'day' && !!ctx.coarser && ctx.coarser.key === 'week'
      && this.pathFor(ctx.coarser, this.nextPeriod(ctx)) !== this.pathFor(ctx.coarser, ctx.date);
  }

  // Postpone a daily task past the end of its week: unschedule it to this week, postpone it there to
  // the next week, and schedule it from there.
  async carryToNextWeek(ctx, t, children) {
    const wk = ctx.coarser;
    const next = this.nextPeriod(ctx);
    const link = (sc, d) => (this.settings.links ? linkTo(sc, d) : '');
    let kids = children;

    // This week: [>] to the next one, along with any open subtasks still there.
    const f = await this.ensureFile(wk, ctx.date);
    if (!(await this.openElsewhere(ctx, t, f))) {
      if (findTask((await this.app.vault.read(f)).split('\n'), t, [' ', '.', '>', 'x', '-', '<']) < 0) {
        await this.copyTo(wk, ctx.date, t);
      }
      kids = mergeKids(kids, (await this.takeChildren(f, t, wk)).map(asOpen), false);
      if (!(await this.setStatus(f, t, '.', '>', link(wk, next)))) await this.setStatus(f, t, ' ', '>', link(wk, next));
    }

    // Next week: [.] on the day.
    const g = await this.ensureFile(wk, next);
    if (findTask((await this.app.vault.read(g)).split('\n'), t, ['.']) < 0) {
      await this.copyTo(wk, next, t);
      kids = mergeKids(kids, await this.takeChildren(g, t, wk), false);
      await this.setStatus(g, t, ' ', '.', link(ctx.scope, next));
    }
    await this.copyTo(ctx.scope, next, t, kids);
    const label = (sc, d) => d.format(sc.format).split('/').pop();
    return { msg: `Postponed → ${label(ctx.scope, next)}, through ${label(wk, next)}` };
  }

  // Is the enclosing note's [.] for this task about a different day, where the task is still open?
  // Then the copy here only holds a subtask or two, and doesn't speak for the whole task.
  async openElsewhere(ctx, t, f) {
    const lines = (await this.app.vault.read(f)).split('\n');
    const i = findTask(lines, t, ['.']);
    const target = i >= 0 && linkTarget(lines[i]);
    const name = (d) => d.format(ctx.scope.format).split('/').pop();
    if (!target || target === name(ctx.date)) return false;
    const d = this.periodsIn({ scope: ctx.coarser, finer: ctx.scope, date: ctx.date }).find((x) => name(x) === target);
    const other = d && this.fileFor(ctx.scope, d);
    return !!other && findTask((await this.app.vault.read(other)).split('\n'), t, [' ', '.']) >= 0;
  }

  hasFiner(sc) {
    const scopes = this.getScopes();
    return scopes[scopes.length - 1].key !== sc.key;
  }

  // ---------- periods ----------

  getScopes() {
    const pn = this.app.plugins && this.app.plugins.getPlugin && this.app.plugins.getPlugin('periodic-notes');
    let src = null;
    if (pn && pn.settings) {
      const s = pn.settings;
      src = Array.isArray(s.calendarSets)
        ? (s.calendarSets.find((c) => c.id === s.activeCalendarSet) || s.calendarSets[0])
        : s;
    }
    const core = this.app.internalPlugins && this.app.internalPlugins.getPluginById
      && this.app.internalPlugins.getPluginById('daily-notes');

    const scopes = [];
    for (const sc of SCOPES) {
      let cfg = src && (src[sc.pn[0]] || src[sc.pn[1]]);
      if (!(cfg && cfg.enabled) && sc.key === 'day' && core && core.enabled) {
        const o = (core.instance && core.instance.options) || {};
        cfg = { enabled: true, format: o.format, folder: o.folder, template: o.template };
      }
      if (!src && sc.key === 'week') cfg = { enabled: true };
      if (!(cfg && cfg.enabled)) continue;
      const format = cfg.format || sc.def;
      const iso = /W/.test(format.replace(/\[[^\]]*\]/g, ''));
      scopes.push(Object.assign({}, sc, {
        format,
        folder: (cfg.folder || '').replace(/^\/+|\/+$/g, ''),
        template: cfg.template || cfg.templatePath || '',
        startUnit: sc.key === 'week' && iso ? 'isoWeek' : sc.unit,
      }));
    }
    return scopes;
  }

  identify(file, scopes) {
    const noExt = file.path.replace(/\.md$/, '');
    for (const sc of scopes) {
      let rel = noExt;
      if (sc.folder) {
        if (!noExt.startsWith(sc.folder + '/')) continue;
        rel = noExt.slice(sc.folder.length + 1);
      }
      for (const cand of [rel, file.basename]) {
        const m = moment(cand, sc.format, true);
        if (m.isValid()) return { scope: sc, date: m };
      }
    }
    return null;
  }

  defaultScheduled(ctx) {
    const now = moment();
    const start = ctx.date.clone().startOf(ctx.scope.startUnit);
    const end = ctx.date.clone().endOf(ctx.scope.startUnit);
    const d = now.isBetween(start, end, null, '[]') ? now : start;
    return d.clone().startOf(ctx.finer.startUnit);
  }

  periodsIn(ctx) {
    const out = [];
    const d = ctx.date.clone().startOf(ctx.scope.startUnit);
    const end = ctx.date.clone().endOf(ctx.scope.startUnit);
    while (d.isSameOrBefore(end)) { out.push(d.clone()); d.add(1, ctx.finer.unit); }
    return out;
  }

  nextPeriod(ctx) {
    const d = ctx.date.clone().startOf(ctx.scope.startUnit).add(1, ctx.scope.unit);
    if (ctx.scope.key === 'day' && this.settings.skipWeekends) {
      while (d.isoWeekday() > 5) d.add(1, 'day');
    }
    return d;
  }

  pickPeriod(ctx) {
    const def = this.defaultScheduled(ctx);
    const fmt = ctx.finer.key === 'day' ? 'ddd, MMM D' : null;
    const seen = new Set();
    let items = [];
    for (const raw of this.periodsIn(ctx)) {
      const d = raw.clone().startOf(ctx.finer.startUnit);
      const name = d.format(ctx.finer.format).split('/').pop();
      if (seen.has(name)) continue;
      seen.add(name);
      items.push({ date: d, label: fmt ? `${d.format(fmt)}  ·  ${name}` : name });
    }
    const i = items.findIndex((it) => it.date.isSame(def, ctx.finer.startUnit));
    if (i > 0) items = items.slice(i).concat(items.slice(0, i)); // default first, so Enter picks it
    return new Promise((resolve) => new PeriodModal(this.app, items, resolve).open());
  }

  // ---------- files ----------

  pathFor(sc, date) {
    return normalizePath((sc.folder ? sc.folder + '/' : '') + date.format(sc.format) + '.md');
  }

  fileFor(sc, date) {
    const f = this.app.vault.getAbstractFileByPath(this.pathFor(sc, date));
    return f instanceof TFile ? f : null;
  }

  async ensureFile(sc, date) {
    const existing = this.fileFor(sc, date);
    if (existing) return existing;
    const path = this.pathFor(sc, date);
    const parts = path.split('/');
    parts.pop();
    let cur = '';
    for (const p of parts) {
      cur = cur ? cur + '/' + p : p;
      if (!this.app.vault.getAbstractFileByPath(cur)) await this.app.vault.createFolder(cur);
    }
    let content = '';
    if (sc.template) {
      const tp = this.app.metadataCache.getFirstLinkpathDest(sc.template, '');
      if (tp) content = await this.app.vault.read(tp);
    }
    const title = date.format(sc.format).split('/').pop();
    content = content
      .replace(/{{\s*title\s*}}/gi, title)
      .replace(/{{\s*(date|time)\s*(?::([^}]*))?}}/gi, (_, k, f) =>
        (k.toLowerCase() === 'time' && !f) ? moment().format('HH:mm') : date.format(f ? f.trim() : sc.format))
      .replace(/{{\s*(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\s*(?::([^}]*))?}}/gi, (_, day, f) =>
        date.clone().day(day).format(f ? f.trim() : 'YYYY-MM-DD'));
    return this.app.vault.create(path, content);
  }

  // Copy a task (as open, without its link) plus `children` into a note. A subtask goes under its
  // parent, which is created there if missing. If an open copy of the task is already there, the
  // children join it instead. Returns true if a new copy was added.
  async copyTo(sc, date, t, children = []) {
    const f = await this.ensureFile(sc, date);
    const finer = this.hasFiner(sc);
    const bare = (l) => l.slice(indentOf(l)).replace(TASK_RE, (_, a, s, b) => a + ' ' + stripLink(b));
    let inserted = false;
    await this.process(f, (data) => {
      const lines = data.split('\n');
      const i = findTask(lines, t, [' '], t.anc.length ? 2 : 1);
      if (i >= 0) return children.length ? withKids(lines, i, children, finer).join('\n') : data;
      inserted = true;
      // The closest enclosing task that's already there and not finished.
      let at = -1, k = t.anc.length;
      for (; k > 0; k--) {
        at = findTask(lines, { text: t.anc[k - 1].text, anc: t.anc.slice(0, k - 1) }, [' ', '.'], 2);
        if (at >= 0) break;
      }
      // Whatever is missing between it and the task, then the task and its children.
      const block = [];
      let pad = '';
      for (const n of [...t.anc.slice(k), { line: t.parentLine, unit: t.unit }]) {
        if (block.length || at >= 0) pad += n.unit || '\t';
        block.push(pad + bare(n.line));
      }
      block.push(...children.map((l) => pad + l));
      return at >= 0 ? withKids(lines, at, block, finer).join('\n') : this.insert(data, block);
    });
    return inserted;
  }

  // Add subtasks to a task in a note.
  async addChildren(f, t, status, children, sc) {
    if (!children.length) return;
    await this.process(f, (data) => {
      const lines = data.split('\n');
      const i = findTask(lines, t, [status]);
      return i < 0 ? data : withKids(lines, i, children, this.hasFiner(sc)).join('\n');
    });
  }

  // Remove subtasks from a task in a note and return them (dedented): the ones named in `expect`,
  // or else every one that would travel with it.
  async takeChildren(f, t, sc, expect) {
    let taken = [];
    await this.process(f, (data) => {
      const lines = data.split('\n');
      const i = findTask(lines, t, [' ', '.']);
      if (i < 0) return data;
      const groups = groupKids(lines.slice(i + 1, subtreeEnd(lines, i)), indentOf(lines[i]));
      const want = expect && new Set(groupKids(expect, 0).map((g) => g.lines[0].trim()));
      const pick = groups.filter((g) => (want ? want.has(g.lines[0].trim()) : !staysPut(g, this.hasFiner(sc))));
      if (!pick.length) return data;
      taken = pick.flatMap((g) => g.lines);
      for (const g of pick.slice().reverse()) lines.splice(i + 1 + g.start, g.end - g.start);
      return lines.join('\n');
    });
    return taken;
  }

  // `link`: undefined keeps the line's link, '' removes it, a string replaces it.
  async setStatus(f, t, from, to, link) {
    let hit = false;
    await this.process(f, (data) => {
      const lines = data.split('\n');
      const i = findTask(lines, t, [from]);
      if (i < 0) return data;
      hit = true;
      const m = lines[i].match(TASK_RE);
      lines[i] = m[1] + to + (link === undefined ? m[3] : stripLink(m[3]) + link);
      return lines.join('\n');
    });
    return hit;
  }

  // Remove an untouched (still open) copy of a task with its subtree. Returns its subtasks
  // (dedented), or null if there was no open copy.
  async removeOpen(f, t, statuses = [' ']) {
    let kids = null;
    await this.process(f, (data) => {
      const lines = data.split('\n');
      let i = findTask(lines, t, statuses);
      if (i < 0) return data;
      const nested = ancestorsAt((l) => lines[l], i).anc.length > 0;
      const j = subtreeEnd(lines, i);
      kids = lines.slice(i + 1, j).map((l) => l.slice(Math.min(indentOf(lines[i]), indentOf(l))));
      lines.splice(i, j - i);
      // If its parent was only there to hold it, that goes too: it's empty now, and the real one
      // is still in the note we came from (or was sent somewhere else).
      for (let k = t.anc.length; nested && k > 0; k--) {
        const a = t.anc[k - 1];
        const target = linkTarget(a.line);
        if (!(a.status === ' ' || (a.status === '.' && !target) || (target && target !== f.basename))) break;
        i = findTask(lines, { text: a.text, anc: t.anc.slice(0, k - 1) }, [' '], 2);
        if (i < 0 || subtreeEnd(lines, i) > i + 1) break;
        lines.splice(i, 1);
      }
      return lines.join('\n');
    });
    return kids;
  }

  // Insert at the end of the configured section, or the end of the note.
  insert(data, block) {
    const lines = data.split('\n');
    let at = lines.length;
    const want = this.settings.heading.trim().replace(/^#+\s*/, '');
    if (want) {
      let hi = -1, level = 0;
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(/^(#+)\s+(.*)$/);
        if (m && m[2].trim() === want) { hi = i; level = m[1].length; break; }
      }
      if (hi >= 0) {
        at = lines.length;
        for (let i = hi + 1; i < lines.length; i++) {
          const m = lines[i].match(/^(#+)\s/);
          if (m && m[1].length <= level) { at = i; break; }
        }
      }
    }
    while (at > 0 && lines[at - 1].trim() === '') at--;
    lines.splice(at, 0, ...block);
    return lines.join('\n');
  }
};

// ---------- backlink display ----------
// The file keeps plain "-> [[note]]"; on screen it becomes a tag-style "→ note" pill that opens the note.
// In Live Preview the raw text comes back while the cursor is in or next to it.

function backlinkDecorations(plugin) {
  class PillWidget extends CM.WidgetType {
    constructor(target, sourcePath, status) { super(); this.target = target; this.sourcePath = sourcePath; this.status = status; }
    eq(o) { return o.target === this.target && o.sourcePath === this.sourcePath && o.status === this.status; }
    toDOM() {
      const s = document.createElement('span');
      s.className = 'ca-pill';
      s.dataset.task = this.status;
      const arrow = document.createElement('span');
      arrow.className = 'ca-pill-arrow';
      arrow.textContent = '→';
      s.append(arrow, this.target.split('|').pop());
      s.setAttribute('aria-label', 'Open ' + this.target);
      s.addEventListener('mousedown', (e) => e.preventDefault());
      s.addEventListener('click', (e) => {
        e.preventDefault();
        plugin.app.workspace.openLinkText(this.target.split('|')[0], this.sourcePath, e.metaKey || e.ctrlKey);
      });
      return s;
    }
    ignoreEvent() { return true; }
  }

  const build = (view) => {
    const live = editorLivePreviewField ? view.state.field(editorLivePreviewField, false) : true;
    if (!live) return CM.Decoration.none;
    const info = editorInfoField && view.state.field(editorInfoField, false);
    const sourcePath = (info && info.file && info.file.path) || '';
    // Like Obsidian's own links: raw text only while the focused cursor touches the backlink.
    const sel = view.hasFocus ? view.state.selection.ranges : [];
    const decos = [];
    for (const { from, to } of view.visibleRanges) {
      let pos = from;
      while (pos <= to) {
        const line = view.state.doc.lineAt(pos);
        const tm = line.text.match(TASK_RE);
        const m = tm && LINK_PARTS_RE.exec(line.text);
        const a = m ? line.from + m.index + m[1].length : 0;
        const b = m ? a + m[2].length + m[3].length + m[4].length : 0;
        if (m && !sel.some((r) => r.to >= a && r.from <= b)) {
          const target = m[4].slice(2, -2);
          decos.push(CM.Decoration.replace({ widget: new PillWidget(target, sourcePath, tm[2]) }).range(a, b));
        }
        pos = line.to + 1;
      }
    }
    return CM.Decoration.set(decos, true);
  };

  return CM.ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = build(view); }
    update(u) {
      const modeChanged = editorLivePreviewField
        && u.startState.field(editorLivePreviewField, false) !== u.state.field(editorLivePreviewField, false);
      if (u.docChanged || u.viewportChanged || u.selectionSet || u.focusChanged || modeChanged) this.decorations = build(u.view);
    }
  }, { decorations: (v) => v.decorations });
}

function styleBacklinksInReadingView(el) {
  for (const li of el.querySelectorAll('li.task-list-item')) {
    const box = li.querySelector(':scope > p') || li;
    const nodes = Array.from(box.childNodes).filter((n) =>
      !(n.nodeType === 3 && !n.textContent.trim()) && !(n.nodeType === 1 && /^(UL|OL)$/.test(n.nodeName)));
    const last = nodes[nodes.length - 1];
    const before = nodes[nodes.length - 2];
    if (!last || !before || last.nodeName !== 'A' || !last.classList.contains('internal-link')) continue;
    if (before.nodeType !== 3) continue;
    const m = /\s*->\s*$/.exec(before.textContent);
    if (!m) continue;
    before.textContent = before.textContent.slice(0, m.index) + ' ';
    last.classList.add('ca-pill');
    if (li.dataset.task) last.dataset.task = li.dataset.task;
    const arrow = document.createElement('span');
    arrow.className = 'ca-pill-arrow';
    arrow.textContent = '→';
    last.prepend(arrow);
  }
}

class PeriodModal extends SuggestModal {
  constructor(app, items, resolve) {
    super(app);
    this.items = items;
    this.resolve = resolve;
    this.setPlaceholder('Schedule to…');
  }
  getSuggestions(q) {
    q = q.toLowerCase();
    return this.items.filter((i) => i.label.toLowerCase().includes(q));
  }
  renderSuggestion(item, el) { el.setText(item.label); }
  onChooseSuggestion(item) { this.resolve(item.date); }
  onClose() { setTimeout(() => this.resolve(null), 0); } // choose fires after close
}

class SettingsTab extends PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    const c = this.containerEl;
    c.empty();
    const s = this.plugin.settings;
    const save = () => this.plugin.saveData(s);
    new Setting(c)
      .setName('Insert under heading')
      .setDesc('Copied tasks go at the end of this section (e.g. "Tasks"). Empty = end of the note.')
      .addText((t) => t.setPlaceholder('Tasks').setValue(s.heading).onChange((v) => { s.heading = v; save(); }));
    new Setting(c)
      .setName('Skip weekends when postponing a day')
      .addToggle((t) => t.setValue(s.skipWeekends).onChange((v) => { s.skipWeekends = v; save(); }));
    new Setting(c)
      .setName('Link to where tasks went')
      .setDesc('Scheduling, postponing or unscheduling adds "-> [[note]]" to the original task.')
      .addToggle((t) => t.setValue(s.links).onChange((v) => { s.links = v; save(); }));
    new Setting(c)
      .setName('Sync done and canceled upward')
      .setDesc('Completing or canceling a task in a daily note does the same to its [.] in the weekly note.')
      .addToggle((t) => t.setValue(s.syncDone).onChange((v) => { s.syncDone = v; save(); }));
  }
}
