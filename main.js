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
  const { StateEffect } = require('@codemirror/state');
  const { EditorView, ViewPlugin, Decoration, WidgetType } = require('@codemirror/view');
  const { invertedEffects, isolateHistory } = require('@codemirror/commands');
  CM = {
    EditorView, ViewPlugin, Decoration, WidgetType, isolateHistory, invertedEffects,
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
const isFinished = (g) => { const m = g.lines[0].match(TASK_RE); return !!m && (m[2] === 'x' || m[2] === '-'); };
const subtreeEnd = (lines, i) => {
  const ind = indentOf(lines[i]);
  let j = i + 1;
  while (j < lines.length && lines[j].trim() && indentOf(lines[j]) > ind) j++;
  return j;
};
const indentStr = (l) => l.match(/^\s*/)[0];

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
              if (undo && e.is(CM.reverted)) this.replay(e.value, true);
              if (redo && e.is(CM.applied)) this.replay(e.value, false);
            }
          }
        }),
      ]);
    }
  }

  // Re-run an action's side effects backwards (undo) or forwards (redo). The editor's own history
  // restores this note (markers, links, subtasks); this redoes the other notes to match.
  async replay(rec, backwards) {
    if (!rec.ctx) return;
    for (const c of rec.changes) {
      try {
        if (backwards) {
          await this.leave(rec.ctx, Object.assign({}, c.t, { prev: c.next, appended: c.appended }), { expect: c.sent });
          const when = c.whenPrev || (c.prev === '.' && rec.ctx.finer ? this.defaultScheduled(rec.ctx) : null);
          await this.enter(rec.ctx, c.t, c.prev, when, c.returned);
        } else {
          await this.leave(rec.ctx, Object.assign({}, c.t, { prev: c.prev, appended: false }), { expect: c.returned });
          await this.enter(rec.ctx, c.t, c.next, c.whenNext, c.sent);
        }
      } catch (e) {
        console.error(e);
      }
    }
    new Notice(`Checkbox Actions: ${backwards ? 'undid' : 'redid'} ${rec.changes.length > 1 ? rec.changes.length + ' tasks' : 'task'} in other notes`);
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

  async run(editor, file, target, opts = {}) {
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
      tasks.push({ line: l, ch: m[1].length, prev: m[2], rest: m[3], text: taskText(m), parentLine: line, end, kids });
      // Subtasks travel with their task, so in a bulk selection they aren't acted on separately
      // (except done/cancel, where marking each line is the point).
      if (target !== 'x' && target !== '-') skipUntil = end;
    }
    if (!tasks.length) { new Notice('No task here'); return; }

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

    const moves = (n) => !!ctx && ((n === '.' && !!ctx.finer) || n === '>' || (n === '<' && !!ctx.coarser));
    const items = changes.map(([t, n]) => {
      const groups = groupKids(t.kids, indentOf(t.parentLine));
      return {
        t, prev: t.prev, next: n, whenPrev: null, whenNext: n === '.' ? when : null, appended: false,
        // Open subtasks leaving this note with their task (line ranges in this note).
        movedOut: moves(n) ? groups.filter((g) => !isFinished(g)) : [],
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
      if (moves(c.next)) c.sent = c.movedOut.flatMap((g) => g.lines).concat(c.returned);
      else c.insertHere = c.returned;
    }

    // 2. This note: markers, links and subtasks in one transaction = one undo step.
    const rec = ctx ? { ctx, changes: items } : null;
    try {
      this.applyHere(editor, items, rec, ctx, when);
    } catch (e) {
      console.error(e);
      new Notice('Checkbox Actions: ' + e.message);
      // Put back anything step 1 took from other notes.
      if (ctx) for (const c of items) await this.enter(ctx, c.t, c.prev, c.whenPrev, c.returned).catch(() => {});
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
    if (n === '<' && ctx.coarser) return linkTo(ctx.coarser, ctx.date);
    return '';
  }

  applyHere(editor, items, rec, ctx, when) {
    const lineCount = editor.lineCount();
    const start = (l) => editor.posToOffset({ line: l, ch: 0 });
    const endOf = (l) => editor.posToOffset({ line: l, ch: editor.getLine(l).length });
    const docEnd = endOf(lineCount - 1);
    const specs = [];
    for (const c of items) {
      const t = c.t;
      if (editor.getLine(t.line) !== t.parentLine) throw new Error('The note changed while acting on it; try again');
      // Marker and link.
      const tail = c.next + stripLink(t.rest) + this.linkFor(ctx, c.next, when);
      if (tail !== t.prev + t.rest) specs.push({ from: start(t.line) + t.ch, to: endOf(t.line), insert: tail });
      // Open subtasks leaving with the task: delete their lines (merging adjacent subtrees).
      const ranges = [];
      for (const g of c.movedOut) {
        const a = t.line + 1 + g.start, b = t.line + 1 + g.end; // [a, b) lines
        const last = ranges[ranges.length - 1];
        if (last && last[1] === a) last[1] = b; else ranges.push([a, b]);
      }
      for (const [a, b] of ranges) {
        if (b < lineCount) specs.push({ from: start(a), to: start(b), insert: '' });
        else specs.push({ from: start(a) - 1, to: docEnd, insert: '' }); // at the end: take the preceding newline
      }
      // Subtasks coming back: add them at the end of the task's subtree.
      if (c.insertHere.length) {
        const text = c.insertHere.map((l) => indentStr(t.parentLine) + l).join('\n');
        if (t.end < lineCount) specs.push({ from: start(t.end), to: start(t.end), insert: text + '\n' });
        else specs.push({ from: docEnd, to: docEnd, insert: '\n' + text });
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
      for (const d of this.periodsIn(ctx)) {
        const f = this.fileFor(ctx.finer, d);
        const kids = f && await this.removeOpen(f, t.text);
        if (kids) return { found: d.clone().startOf(ctx.finer.startUnit), children: kids };
      }
    } else if (t.prev === '>') {
      const f = this.fileFor(ctx.scope, this.nextPeriod(ctx));
      const kids = f && await this.removeOpen(f, t.text);
      if (kids) return { found: null, children: kids };
    } else if (t.prev === '<' && ctx.coarser) {
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (!f) return none;
      // If unscheduling had to add the task to the week, take it back out; otherwise re-mark it [.]
      // and bring its open subtasks back down with it.
      if (t.appended) return { found: null, children: (await this.removeOpen(f, t.text)) || [] };
      const kids = await this.takeChildren(f, t.text, ' ', opts.expect);
      await this.setStatus(f, t.text, ' ', '.', this.settings.links ? linkTo(ctx.scope, ctx.date) : undefined);
      return { found: null, children: kids };
    } else if ((t.prev === 'x' || t.prev === '-') && ctx.coarser && this.settings.syncDone) {
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (f) await this.setStatus(f, t.text, t.prev, '.');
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
    if (n === '<') {
      if (!ctx.coarser) return { msg: 'Nothing encloses this note, so only the marker changed' };
      const f = await this.ensureFile(ctx.coarser, ctx.date);
      let appended = false;
      if (await this.setStatus(f, t.text, '.', ' ', '')) await this.addChildren(f, t.text, ' ', children);
      else appended = await this.copyTo(ctx.coarser, ctx.date, t, children);
      return { msg: `Unscheduled → ${label(ctx.coarser, ctx.date)}`, appended };
    }
    // Done and canceled carry up to the task this one was scheduled from.
    if ((n === 'x' || n === '-') && ctx.coarser && this.settings.syncDone) {
      const f = this.fileFor(ctx.coarser, ctx.date);
      if (f) await this.setStatus(f, t.text, '.', n);
    }
    return null;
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

  // Copy a task (as open, without its link) plus `children` into a note. If an open copy is
  // already there, the children join it instead. Returns true if a new copy was added.
  async copyTo(sc, date, t, children = []) {
    const f = await this.ensureFile(sc, date);
    const parent = t.parentLine.slice(indentOf(t.parentLine)).replace(TASK_RE, (_, a, s, b) => a + ' ' + stripLink(b));
    let inserted = false;
    await this.app.vault.process(f, (data) => {
      const lines = data.split('\n');
      const i = lines.findIndex((l) => { const m = l.match(TASK_RE); return m && m[2] === ' ' && taskText(m) === t.text; });
      if (i >= 0) {
        if (!children.length) return data;
        lines.splice(subtreeEnd(lines, i), 0, ...children.map((l) => indentStr(lines[i]) + l));
        return lines.join('\n');
      }
      inserted = true;
      return this.insert(data, [parent, ...children]);
    });
    return inserted;
  }

  // Add subtasks to the end of a task's subtree in a note.
  async addChildren(f, text, status, children) {
    if (!children.length) return;
    await this.app.vault.process(f, (data) => {
      const lines = data.split('\n');
      const i = lines.findIndex((l) => { const m = l.match(TASK_RE); return m && m[2] === status && taskText(m) === text; });
      if (i < 0) return data;
      lines.splice(subtreeEnd(lines, i), 0, ...children.map((l) => indentStr(lines[i]) + l));
      return lines.join('\n');
    });
  }

  // Remove subtasks from a task in a note and return them (dedented): the ones named in `expect`,
  // or else every open one.
  async takeChildren(f, text, status, expect) {
    let taken = [];
    await this.app.vault.process(f, (data) => {
      const lines = data.split('\n');
      const i = lines.findIndex((l) => { const m = l.match(TASK_RE); return m && m[2] === status && taskText(m) === text; });
      if (i < 0) return data;
      const j = subtreeEnd(lines, i);
      const groups = groupKids(lines.slice(i + 1, j), indentOf(lines[i]));
      const want = expect && new Set(groupKids(expect, 0).map((g) => g.lines[0].trim()));
      const pick = groups.filter((g) => (want ? want.has(g.lines[0].trim()) : !isFinished(g)));
      if (!pick.length) return data;
      taken = pick.flatMap((g) => g.lines);
      for (const g of pick.slice().reverse()) lines.splice(i + 1 + g.start, g.end - g.start);
      return lines.join('\n');
    });
    return taken;
  }

  // `link`: undefined keeps the line's link, '' removes it, a string replaces it.
  async setStatus(f, text, from, to, link) {
    let hit = false;
    await this.app.vault.process(f, (data) => {
      const lines = data.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(TASK_RE);
        if (m && m[2] === from && taskText(m) === text) {
          lines[i] = m[1] + to + (link === undefined ? m[3] : stripLink(m[3]) + link);
          hit = true;
          break;
        }
      }
      return hit ? lines.join('\n') : data;
    });
    return hit;
  }

  // Remove an untouched (still open) copy of a task with its subtree. Returns its subtasks
  // (dedented), or null if there was no open copy.
  async removeOpen(f, text) {
    let kids = null;
    await this.app.vault.process(f, (data) => {
      const lines = data.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = lines[i].match(TASK_RE);
        if (m && m[2] === ' ' && taskText(m) === text) {
          const j = subtreeEnd(lines, i);
          kids = lines.slice(i + 1, j).map((l) => l.slice(Math.min(indentOf(lines[i]), indentOf(l))));
          lines.splice(i, j - i);
          break;
        }
      }
      return kids ? lines.join('\n') : data;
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
