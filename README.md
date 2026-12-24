# Checkbox Actions

A checkbox vocabulary for [Periodic Notes](https://github.com/liamcain/obsidian-periodic-notes) in Obsidian. Plan a week, place tasks on days, roll unfinished work forward, and send tasks back up — with one keystroke or click, and without copy-pasting between notes.

```markdown
- [ ] Not done
- [.] Scheduled into an enclosed period     -> [[2026-12-21]]
- [>] Postponed to the next period          -> [[2026-12-22]]
- [<] Unscheduled to the enclosing period   -> [[2026-W52]]
- [-] Canceled
- [x] Done
```

The marks come from a paper system. The dot is the only temporary one: on paper, you can draw an x, an arrow or a dash right over it. The others are final. So a dot always means "not settled yet", and by the end of a week there should be none left in it.

## What each action does

| Action | Marker | Side effect |
| --- | --- | --- |
| **Done** | `[x]` | If the task came from the week, the week's `[.]` becomes `[x]` too. |
| **Schedule** | `[.]` | Copies the task into the enclosed period: a weekly task goes to today (or the week's first day), a monthly task to this week. **Schedule to…** lets you pick the day. In a daily note, `[.]` is just a marker meaning "working on it". |
| **Postpone** | `[>]` | Copies the task into the next period of the same kind: tomorrow, next week, next month. A daily task never crosses into another week directly: on the last day of a week, it's unscheduled to its week (`[<]`), postponed there to the next week (`[>]`), and scheduled from there on the next day (`[.]`). |
| **Unschedule** | `[<]` | Sends a task back up: the enclosing week's `[.]` becomes `[ ]` again (or the task is added to the week if it wasn't there). |
| **Cancel** | `[-]` | If the task came from the week, the week's `[.]` becomes `[-]` too. |
| **Clear** | `[ ]` | Returns any task to open and undoes whatever its state had caused. |

Every action is a toggle: run it again to take it back. Leaving a state undoes its side effect — the untouched copy in tomorrow's note is removed, the week's marker is restored, the link goes away.

**Subtasks move with their task, so they never exist in two places.** Open subtasks go wherever the task goes; finished ones (`[x]`, `[-]`) stay where they were done, as a record. Scheduling a weekly task moves its open steps to the day; postponing moves the remaining steps to tomorrow and leaves today's finished ones under today's `[>]`; unscheduling brings the open steps back up to the week. Clear and undo bring them back too, including any you added in the meantime.

**Subtasks can also be acted on individually.** A subtask lands under its parent in the other note, and the parent is created there if it's missing. So you can schedule two steps of a weekly task on different days, and each day shows the task with just that day's step. Clearing the subtask removes the parent again if nothing else is under it.

Copies go at the end of the note, or under a heading you choose.

## Working with it

- **Keyboard:** every action is a command. Assign hotkeys in *Settings → Hotkeys* (search "Checkbox Actions"). Suggested: `Cmd+Opt+X` done, `Cmd+.` schedule, `Cmd+Shift+.` postpone, `Cmd+Shift+,` unschedule, `Cmd+Opt+-` cancel.
- **Mouse:** clicking `[ ]` / `[x]` toggles done. Clicking any other state, right-clicking, or Option-clicking a checkbox opens the actions menu.
- **Mobile:** tapping a checkbox opens the actions menu.
- **Bulk:** select several lines and run an action. Subtasks inside the selection move with their task rather than separately. Only open tasks change, so *select all → Postpone* rolls every unfinished task forward and leaves done and canceled ones alone.
- **Undo:** `Cmd+Z` undoes the whole action, including the changes in other notes. Bulk actions undo in one step.

## Backlinks

Scheduling, postponing and unscheduling append a plain-text link to the original task, such as `-> [[2026-12-22]]`, so you can always see where it went. In Live Preview and Reading view it shows as a pill tinted with the task's color; click it to open the note. The raw text appears while your cursor is in it. Turn links off in settings if you don't want them.

## Styling

The plugin ships styles for the custom markers: a blue dot for `[.]`, an orange arrow for `[>]`, a teal U-turn for `[<]`, and a struck-through minus for `[-]`. They use your theme's color variables, so they follow light and dark mode.

## Requirements

- Obsidian 1.4 or later.
- [Periodic Notes](https://github.com/liamcain/obsidian-periodic-notes) (or the core Daily Notes plugin). Checkbox Actions reads its formats, folders and templates, and works with any levels you've enabled: year, quarter, month, week, day. Missing notes are created from your templates.

## Settings

- **Insert under heading** — put copied tasks at the end of a section (e.g. "Tasks") instead of the end of the note.
- **Skip weekends when postponing a day** — Friday postpones to Monday.
- **Link to where tasks went** — the `-> [[note]]` backlinks.
- **Sync done and canceled upward** — completing or canceling a daily task does the same to its `[.]` in the week.

## Installing

Until it's in the community plugin directory:

1. Download `main.js`, `manifest.json` and `styles.css` from the [latest release](../../releases/latest).
2. Put them in `<your vault>/.obsidian/plugins/checkbox-actions/`.
3. Enable **Checkbox Actions** in *Settings → Community plugins*.

Or install with [BRAT](https://github.com/TfTHacker/obsidian42-brat) using this repository's URL.

## Notes

- Tasks are matched across notes by their text (ignoring the backlink). If you reword a copy, its undo and sync stop applying to it — harmlessly.
- `Cmd+Z` replays side effects only in the editor where you ran the action, while that note stays open.
- In Reading view there's no editor to act in, so the plugin disables clicks on `[.]`, `[>]` and `[<]` there to keep notes in sync.

## License

[MIT](LICENSE)
