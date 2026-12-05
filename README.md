> 欢迎 QQ 群 1014985431 沟通交流、反馈 bug、提交需求。

# Task Manager for SiYuan (`sy-task-manage`)

Documents, calendar, kanban, table and Gantt — one shared source of tasks.

![Task Manager](screenshots/overview.png)

## What's new in 0.3.5

- **GTD smart lists** — Today, Inbox and Upcoming on the first row; Anytime, Someday and Logbook under **More**, each with counts.
- **Inline task quick edit** — hover a task row and click the edit icon to change title, status, priority, date, project and Someday without opening the full dialog.
- **Someday** — a new state for tasks you are not scheduling yet; available in create/edit, the context menu and quick edit.
- **Layout cleanup** — primary three smart lists plus More reduce first-screen clutter; Statistics moved after Tasks/Projects; More is now a lightweight text menu.
- **Unified dropdowns** — every dropdown now uses the project-picker style popover with groups, highlighting, checkmarks and keyboard support instead of native select overlays.

<details>
<summary>0.3.4 and earlier</summary>

- **Category management** — add, rename, recolor, delete and reorder categories from the category header.
- **Project category and status** — category dropdown with custom input; project status can be active, paused or done.
- **Filter new tasks by category** — choose a category, then a project in it.
- **Check-ins in their own sidebar** — round-based, multiple check-ins, moods, colors, units and a separate calendar.
- **Mankeep birthdays & anniversaries** — yearly with per-view visibility.
- **Block picker** — block search, references, new heading or document binding.
- **Support the developer** — appreciation QR code at the bottom.

</details>

## Quick start

1. **Install** — search for “Task Manager” in the SiYuan marketplace, install and enable it. A task icon appears in the sidebar.
2. **Create** — use quick add in the sidebar, or click `+` for all fields; you can also use **Block menu → Plugins → Set as task** in a document.
3. **Switch views** — use the top view switcher to open Kanban, Calendar, Gantt or Table.

> Quick add only creates a task. Use `+` when you need a project, note or document binding.

## Smart lists

The sidebar is organized by frequency of use:

- **Today** — due today and overdue
- **Inbox** — tasks without a project
- **Upcoming** — scheduled in the next 30 days
- **Anytime** — no date, available whenever
- **Someday** — intentionally not scheduled yet
- **Logbook** — completed tasks

Today, Inbox and Upcoming stay visible; Anytime, Someday and Logbook live under **More** to keep the first screen calm. Every list shows a count.

## The document is the source

Tasks are bound to document blocks. Document, calendar, kanban, table and Gantt are different entries to the same task data:

- A task block under a date heading appears on that date in the calendar
- Dragging a task in the calendar moves the block to the new date heading
- Editing, moving or deleting a bound block updates every view

<p align="center"><img src="screenshots/document-sync.png" width="90%" alt="Document and views stay in sync"></p>

## Multiple views, one data set

<p align="center"><img src="screenshots/four-views.png" width="92%" alt="Document, calendar, kanban and Gantt"></p>

| View | Best for |
| --- | --- |
| Calendar | Schedule by date, drag to reschedule, select multiple days |
| Kanban | Move tasks through todo / doing / done / abandoned |
| Table | See fields together, multi-select and bulk changes |
| Gantt | Project timeline and multi-day planning |

## Features

### Core

- **Tasks and projects** — create, edit, complete, abandon and search tasks; group projects by category.
- **GTD smart lists** — Today, Inbox, Upcoming, Anytime, Someday and Logbook.
- **Inline quick edit** — change title, status, priority, date, project and Someday directly from a task row.
- **Document integration** — bind any block as a task; title edits, block moves and deletes update every view; creating from calendar/kanban writes into the project document.
- **Subtasks** — add subtasks with progress; when the parent is bound, they become a task list under the parent block and stay in sync with document checkboxes.
- **Quick add** — type a title and press Enter; natural dates such as “tomorrow 10:00” are supported.
- **Auto collection** — new task-list items under a date heading can become tasks automatically; H5/H6 heading collection is optional and only applies to documents bound to a project.

### Views

- **Calendar** — month/week/list; lunar dates; drag to reschedule, resize multi-day tasks, complete from an event.
- **Kanban** — four columns with drag-and-drop status changes, category and project filters.
- **Table** — multi-select, bulk complete/reopen, bulk project/date changes and bulk delete.
- **Gantt** — search, sort, status and completion filters; drag bars to shift dates.

### Productivity

- **Reminders** — on time, 5/10/15/30 minutes before, or 1/2 hours before; in-app feedback plus a system notification attempt. Catch-up after long periods offline is limited.
- **Pomodoro** — 25-minute focus sessions with automatic 5/15-minute breaks, pause/resume and per-task counts.
- **Statistics** — task, project and pomodoro summaries; task-completion and pomodoro heatmaps support 30 days, 90 days, 6 months and 12 months, default to 12 months, and can be filtered by project.
- **Check-ins** — a separate Check-in sidebar icon with daily/weekly/monthly frequency, interval, target quantity per round and unit, start/end dates, streaks, a 7-day history and optional block binding; one click completes one round; a separate Check-in calendar is included. The sidebar can be disabled in Settings.
- **Mankeep birthdays & anniversaries** — read birthdays and anniversaries from Mankeep and repeat them yearly; choose whether they appear in calendar, kanban, table or Gantt in Settings.
- **Repeating tasks** — daily, weekly, monthly or yearly with interval and end date.

### Data and display

- **Import/export** — JSON backup and restore; legacy task-plugin import is supported.
- **Privacy mode** — masks task and project names in calendar and kanban; the sidebar and table still show plain text.
- **Settings** — click the settings gear on the marketplace plugin card.

## Installation

### Marketplace

Open *Settings → Marketplace*, search for **事项管理** (Task Manager), install and enable it.

### Manual

Download `package.zip` from the latest GitHub release and extract it into:

```text
{workspace}/data/plugins/sy-task-manage/
```

Then enable the plugin in *Settings → Marketplace → Downloaded*.

## Usage

### Create a task

- **Quick add** — type a title in the sidebar and press Enter; creates a task only
- **Full create** — click `+` to set project, date, time, reminder and note; you can also bind a block ID, paste a block reference or create a document and bind it
- **From a document** — use **Block menu → Plugins → Set as task** to bind the task to that block

### Quick edit

Hover a task row and click the pencil icon to open the inline editor:

- Change title
- Switch status, priority and project
- Change the start date
- Toggle **Someday**
- Open **Edit task** for notes, subtasks and other full fields

Changing the date of a bound task also moves its block in the document.

### Bind a document block

Click a task title to jump to its block; click elsewhere in the row for the full editor; hover and click the pencil for quick edit. Task title and date stay in sync with the block.

### Switch views

- **Calendar** — month, week and list; drag to reschedule or select multiple days
- **Kanban** — drag cards between statuses; filter by project or category
- **Table** — multi-select and bulk complete, reopen, change project/date or delete
- **Gantt** — view the timeline and drag bars to move dates

### Check-ins

Click the separate **Check-in** icon in the left dock and click `+` to create a check-in. Click the circle each day to check in; the row shows target progress, the streak and last seven days. When editing, set frequency, interval, start/end dates and optionally bind a document block. **Check-in calendar** opens a separate calendar, independent of the task calendar. Right-click a check-in there to mark success, failure, partial completion, edit the day's data or view statistics.

When a block is bound, each check-in writes a record into the document with time, success/not-met and count.

### Subtasks

Add subtasks in the task dialog. When the parent is bound to a document block, subtasks become a task list in the document and checkboxes sync both ways.

Settings → Tasks & documents → Subtask parent style supports Auto, H5 or H6; the H5/H6 buttons in the subtask section convert only the current parent.

### Reminders, Pomodoro and document mentions

- Set start/end time and a reminder offset while creating or editing a task
- Hover a task row to start a Pomodoro
- Type `@name` in a document to insert a contact link
- Type `@today` / `@tomorrow` / `@2026-11-18` to insert a date heading; the typed `@date` text is removed automatically

## Use with Mankeep

[Mankeep](https://github.com/ccztao/siyuan-mankeep) is the companion contact/relationship manager for SiYuan. This plugin reads contact documents from Mankeep:

- Type `@name` in a task to link a contact
- Type `@name` in a document to insert a contact link
- Keep contacts, dates and tasks together in the same document

The two plugins are designed to work together and are recommended as a pair.

In **Settings → Mankeep birthdays & anniversaries**, choose whether they appear in the calendar, kanban, table or Gantt view.

## Requirements

- SiYuan **3.1.0** or newer (desktop and web).
- Optional: a notebook named **Mankeep** or **人脉** containing contact documents for `@` mentions.

## Data

Tasks, projects and settings are stored in SiYuan's plugin data directory. Use **Settings → Data** to import/export JSON or import legacy task-plugin data.

## License

MIT. See [LICENSE](LICENSE).

## Support the developer

If Task Manager has been helpful, you are welcome to scan the code and buy me a coffee. Thank you for your support.

![Appreciation QR code](https://gcore.jsdelivr.net/gh/ccztao/sy-task-manage@main/screenshots/appreciation.jpg)
