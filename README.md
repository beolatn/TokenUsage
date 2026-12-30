# Token Usage

Token Usage is an Obsidian plugin that tracks Claude Code token consumption from locally stored session files.

Instead of relying on API access or external dashboards, Token Usage reads Claude Code's local JSONL files and displays real-time token statistics directly inside Obsidian — broken down by type, time range, and model.

**[Full documentation & manual](https://www.langeatn.de/media/token-usage/)** — installation, data sources & transparency, core concepts, settings reference, and an FAQ, all on one searchable page (English, German, French, Spanish, Italian).

> **For power users:** Token Usage tracking is machine-wide by default (see [How It Works](#how-it-works)), but the **[Vault Breakdown](#vault-breakdown)** splits that back down by working directory, and since 3.0 the **[Project Tree](#project-tree)** goes down to every folder Claude worked in inside your vault. So you can see exactly which client, project, or vault consumed how many tokens and when. Export it as a standalone Markdown report or CSV to hand to a client as a usage/billing reference.

---

## Features

- **Project tree** (since 3.0): set a project folder, and every step Claude takes is assigned to the folder it worked in, down to the deepest subfolder. A Projects tab in the dashboard with 7 days, 30 days, All or your own dates, the estimated time with Claude, the status from your project note, and a CSV (see [Project Tree](#project-tree))
- **Vault breakdown for power users**: see exactly which vault consumed how many tokens and when, exportable as a standalone Markdown report for client billing (see [Vault Breakdown](#vault-breakdown))
- **Reports page** (since 3.0): dashboard, Markdown report, vaults report and CSV on a page of their own in the sidebar, each explained, with its location in your vault and when it was last created
- **Limits tab and limit history** (since 3.0): your 5-hour windows on a timeline with official readings and limit hits, and the daily archive keeps them after Claude Code has deleted its logs
- **Compactions count** (since 3.0): the summaries Claude Code writes when a conversation gets long are requests of their own and are now included in every total
- **Mini view** (since 3.0): only the three rings, for a sidebar shared with many plugins
- Live sidebar panel with token breakdown across five time ranges
- Separate display of all four token types: Input, Output, Cache Write (C.Write), Cache Read (C.Read)
- Anchored 5-hour window matching how Anthropic actually meters: it opens with your first message and runs exactly five hours; a new one only starts once that span has elapsed, in fixed chained blocks regardless of pauses, and independently of the weekly reset
- Context sub-labels under each section title — shows scope at a glance ("Anchored window · counts toward rate limit", "Started yesterday · spans multiple days", "Calendar day · since midnight"), by calendar day (since 2.6)
- Logarithmic scale for minibar widths — keeps all four token types visually proportional even across large magnitude differences
- Spike warning — amber badge when today's usage is ≥ 2× your personal recent average (window follows your Claude data retention setting)
- Collapsible sections — the sections on the Today page fold individually, state persists across refreshes
- **Percentages only from Anthropic** (since 2.5) — the 5-hour and week rings show a limit percentage only when Anthropic reported it, with the time of the reading (optional feed, see below). Without it you see counted tokens, the time to the reset, and the span at which your 5-hour window has filled up so far
- **Activity heatmap of your billing week** — one row per calendar day, one cell per two hours, each cell measured against your own usual 2-hour block. Collapsible, with an Active Days panel beside it
- **Two limits, no invented third** — Anthropic enforces a 5-hour window and a weekly cap. There is no daily limit, so the Today figure is not a quota; it compares you against your own recent average per active day
- **The weekly reset calibrates itself** — the weekly cap resets at a moment that differs per account. The plugin takes it from the feed or from your own weekly-limit message, follows daylight saving, and says in Settings where the value came from
- Rate limit tracking — session and weekly limit hits auto-detected from local JSONL files, with the span of your 5-hour hits and a 6-week billing chart in the dashboard
- Model distribution — usage split by Haiku, Sonnet, Opus, and Fable
- HTML dashboard with charts over up to 12 months, model donut, top sessions table, cache efficiency analysis, and rate limit history
- Markdown report export directly into your vault
- Daily archive — compact Markdown summaries written to your vault, so long-term trends survive Claude Code's own 30-day cleanup. Backfills automatically on first install and after any gap, completes days that were cut short, and never lets a day shrink (since 2.6)
- **All tokens since recording began** (since 2.6) — a dashboard card with the total since the first day the plugin has data for, split by token type, with responses and active days, and an honest note on how far back it can reach
- Adjustable Claude data retention — read and set `cleanupPeriodDays` directly from Settings, no manual JSON editing
- **CSV export, two ways** — from the Reports page in the sidebar into a configurable vault folder, or via the command palette. Four files (vaults overview, daily detail, key figures, project tree), RFC 4180 with a UTF-8 BOM so Excel opens them correctly on the first try. International format (comma, decimal point) by default, or semicolon with decimal comma for Excel set to a European language (setting on the Reports page). The dashboard additionally offers a browser download
- **Activity calendar over two months** instead of one, so the start of a month is no longer a nearly empty grid
- Built-in Help panel with a 24-entry glossary and cost reference, including "What counts toward a limit", "Activity heatmap", "Weekly reset", "Compaction", "Project tree" and "Archive & long-term data"
- "← Back" button in the header returns from the glossary to the data view
- Language selection — English, German, French, Italian, and Spanish (community translations welcome)
- **Date format** (since 2.6.1) — numeric dates day first (31/12/2026, default), ISO 8601 (2026-12-31) or month first (12/31/2026), independent of the language
- Command Palette integration for all major actions
- No API key required — reads local files only
- Local-first and privacy-friendly
- Machine-wide by design — reads from a single global location (`~/.claude/projects/`), independent of which Obsidian vault is open. Numbers reflect all Claude Code usage on your machine, not just this vault (broken back down per vault/project — see above)

---

## Why Token Usage?

As Claude Code usage grows, understanding where tokens actually go becomes important for both cost awareness and workflow optimization.

Most existing solutions require organization-level API access or live in separate dashboards outside your daily workflow.

Claude Code already stores detailed usage information locally in JSONL session files. Those files contain all token data, timestamps, session identifiers, and model information.

Token Usage brings those insights directly into Obsidian, where many users already manage their projects, notes, and knowledge base.

Anthropic doesn't publish its limits in tokens. Up to 2.1, Token Usage estimated them from your own limit hits. Measured against the official percentages, that estimate turned out far too imprecise for the 5-hour window (36 points off on average), because how fast a window fills depends mostly on how much context a session carries, which the local logs cannot tell reliably. So since 2.5 the rule is simple: a percentage for a limit is shown only when it comes from Anthropic, always with the time of the reading. Between two readings the week is carried forward from the last official value and labelled as projected. Everything else is counted from your own logs, with one exception since 3.0: the time with Claude in the Projects tab is an estimate and always marked with ≈.

What the plugin can say from your own data is shown as what it is: the span of token counts at which your 5-hour window has filled up so far. It is wide, and that is the point.

---

## How It Works

Token Usage scans Claude Code session files stored at `~/.claude/projects/` and extracts token data from every recorded interaction.

Example JSONL entry:

```json
{
  "input_tokens": 3,
  "cache_creation_input_tokens": 16926,
  "cache_read_input_tokens": 0,
  "output_tokens": 252
}
```

The plugin aggregates all four token fields across sessions and time ranges. All calculations run locally on your device.

A live file watcher picks up new activity as Claude Code writes it: the first response after a quiet spell shows up within a second, and while a session is busy the sidebar refreshes at most every 30 seconds. Each log is parsed once and then only read where it grew, so a refresh stays fast even with a long history (since 2.5.1). A configurable fallback polling interval runs in parallel. Since 3.0 the sidebar skips the calculation entirely when nothing has changed.

**Compactions** (since 3.0): when a conversation gets long, Claude Code replaces its history with a summary. Writing that summary is a request of its own, and Anthropic names compaction as one reason usage grows. Claude Code keeps these requests in a separate file next to the session (`subagents/model-calls`). I only noticed that file with Claude Code 2.1.346, and Anthropic says little about it. Token Usage reads it and counts compactions in every total. If its format changes, nothing is counted from it rather than guessed.

**This directory is global, not per-vault.** `~/.claude/projects/` lives in your user profile, outside any Obsidian vault, and contains one subfolder per working directory Claude Code has ever been run in. Token Usage reads all of them and aggregates the totals. This means:

- Switching between Obsidian vaults has no effect on the numbers: they come from Claude Code's logs, so the same totals show up no matter which vault is open. The only thing the plugin looks at in your vault is the [Project Tree](#project-tree), and there only file paths and the frontmatter fields `status`, `type` and `tu-project`, never the text of your notes.
- If you use Claude Code in more than one place on this machine (other vaults, plain code repositories, etc.), all of that usage is combined into one number by default. The **Vault Breakdown** below splits that combined number back down per working directory, with no extra setup.

### What is measured (and what isn't)

Because the plugin reads what Claude Code writes to disk, it covers **every way you run Claude Code**: in a terminal, inside Obsidian, in an editor such as VS Code, and the **agent mode built into the Claude desktop app** (which runs Claude Code embedded and writes the same session format to its own location — Token Usage reads that too, since v1.8).

It cannot show **ordinary chat** — the conversations you have in the Claude desktop app or on claude.ai. Those never write token counts to your machine. The only usage signal exposed there is a rounded percentage of your current limit, not the per-request token counts this plugin is built on.

This matters for one figure in particular: the **span of your limit hits** counts the tokens seen when a limit was actually hit. Chat usage draws on the same plan limit but leaves no local trace, which is one reason the span is wide. The official percentages from the optional feed below include everything.

### Optional: official percentages from your status line (since 2.1.0)

Claude Code knows the official rate-limit percentages of your plan, the numbers `/usage` shows. Two small scripts in [`extras/`](extras/) write them to `~/.claude/ratelimit-log.jsonl`. Since 2.5 this file is the only source of limit percentages in Token Usage:

- the 5-hour ring shows the official percentage from a reading taken in the current window, with its time and the tokens counted since. A reading from an earlier window is not shown
- the week ring shows the official percentage, and between two readings carries it forward with your counted tokens, labelled "projected". After a weekly reset without a new reading it carries on from 0% with last week's limit, labelled "projected since reset"
- the 5-hour window starts when the official window starts, even if it was opened outside your logs (claude.ai, another device, another tool), and the weekly reset is taken from the feed to the minute
- if Anthropic clears your limits ahead of time (as with the free reset over the holidays 2026), the plugin sees the percentage fall while the reset time stays the same, and works out the weekly limit only from what came after (since 3.0)

**Which script you need depends on where you work:**

- **In a terminal:** [`ratelimit-statusline.js`](extras/ratelimit-statusline.js) as your Claude Code status line. Free, and readings come in while you work.
- **Inside Obsidian or another client without a status line:** [`ratelimit-poll.js`](extras/ratelimit-poll.js), run on a schedule. Recommended since 2.5: every hour with `--only-when-active` (since 2.5.1; I suggested every 30 minutes before), so it asks only while you work and the 5-hour ring shows an official value most of that time. Each run that asks is a tiny real request; at fixed times it opens a 5-hour window if none is open at that moment. On Windows the guide starts it without a console window (since 2.5.1).

**You need:** a Pro or Max subscription, **Node.js** (check with `node --version`; Claude Code installed with the native installer does not bring it along), a recent Claude Code version, and for the poll the Claude Code CLI.

**The full guide** with step-by-step setup for Windows, macOS and Linux, checks, troubleshooting, privacy and removal: [`extras/README.md`](extras/README.md). Without either script, the rings for the 5-hour window and the week stay grey and show counted tokens and the time to the reset; everything else works the same.

*Updated 10.10.2026: the first version of this section did not mention Node.js and offered only the status line, which does not run in clients like Obsidian. Both are added.*

---

## Vault Breakdown

*See exactly which vault consumed how many tokens, and when, exportable for billing. For projects inside a vault, see [Project Tree](#project-tree) below.*

Every JSONL entry Claude Code writes already carries a `cwd` field — the exact working directory the request ran in. Token Usage uses that to break the machine-wide totals (see above) back down by vault, with no extra setup.

**Two levels, shown in different places on purpose:**

- **Vault (root)** — the working directory a session actually started in. This is what the Dashboard and sidebar show: one row per vault, no further breakdown. A single session's `cwd` can drift during the session itself (e.g. a tool call briefly working inside a subfolder) — Token Usage tracks the session's *start* directory as the stable vault anchor, so that drift never splits one vault's usage into multiple rows or misrepresents how many days you actually worked in it.
- **Sub-folder** — the finer-grained, individual `cwd` values seen within a vault. This level is deliberately **not** shown in the Dashboard (it reflects incidental `cwd` drift, not real per-topic effort, and gets noisy fast) — it only appears in the `Vault_Token_Usage_Projects.md` export's "Sub-folder Detail" section, for power users who want to dig further (e.g. pull it into Excel).

**Display name:** just the last folder of the path (e.g. `Thats_Me`), not the full path — kept deliberately simple. If you use more than one Claude Code working directory sharing the same folder name, their usage is combined under that shared name.

**Where to see it:**

- **Dashboard → Vaults tab** — an overview table (vault, total tokens, % of the whole, active days, first/last active date) plus a day-by-vault detail table that follows the header's period dropdown, same as the rest of the dashboard. Both tables are vault-level only. Click any column header to sort by it (click again to reverse). See [Dashboard](#dashboard) below.
- **`Vault_Token_Usage_Projects.md` export** — a standalone Markdown report with the same vault-level overview and daily-detail tables, plus an additional "Sub-folder Detail" section with the sub-folder breakdown per vault. Written into your vault via the "Create Token Usage vaults report" command or the button on the Reports page, at the path set there. Handy to hand to a client as a usage/billing reference, separate from your personal `Token Usage Report.md`.

**History:** the per-vault (and per-sub-folder) breakdown is written into the same daily archive files (see [Archive](#archive) below) as a nested `byRoot:` block in the frontmatter, so it survives beyond your Claude data retention window exactly like the rest of the archive, with no separate backfill step needed.

---

## Project Tree

*New in 3.0, started by a question from Jeff Shurtliff in [issue #3](https://github.com/beolatn/TokenUsage/issues/3): which project did my tokens go into?*

A vault shows where Claude Code was started. Inside a vault, the work usually spreads over many projects. The project tree follows it there.

**Setup:** set **Project folder** in Settings (several folders separated by commas). Token Usage suggests one from your vault, one click takes it over. Without a project folder nothing is assigned and nothing project-related is written.

**How steps are assigned:**

- Every subfolder and note in the project folder becomes a node, down to the deepest subfolder. Each node shows its own tokens and the total including its subfolders.
- Each step Claude takes (one request to the API) goes to the folder it worked in: files written count before files read, and of those the deepest common folder wins. A step without a path, such as answer text, belongs where the step before it did. Before the first file access, the note linked in your prompt decides.
- Steps that touch several projects at once show as **Cross-project**. Work that cannot be placed shows as **Unassigned**, for example Claude Code started in a code folder outside your vault.
- Notes outside the project folder join a project with `tu-project: Name` in their frontmatter.
- Folders you moved or renamed since are found again by their name if exactly one folder of that name exists today, and are marked as merged.
- Compactions belong to the work they summarised.

**What the split is based on:** everything that moves a project counts for it, research, reading and discussing as much as writing code or text. The Projects tab also says what each placement rests on, in the tile "What is the split based on?":

- **Direct**: Claude changed a file of the project in that step or carried on right after such a step, or you linked the project note in your prompt.
- **From context**: Claude read in the project, answered before touching a file, or the session works mainly in this project. These steps belong to the project just as fully, only the kind of evidence differs. A row where this is more than half shows "from context".
- **Open**: steps in several projects at once (Cross-project) or without a file in your project folder (Unassigned).

The direct share follows the way you work. Hands-on work with many changes gives a high share, research and planning a lower one. Both count the same, both are your project.

**% of total** in the table is the share of all tokens (or time) within the selected timeframe, subfolders included. Rows inside each other overlap, so only rows on the same level add up to the row above them. The separator "Outside the tree" shows the open share, the same figure as in the tile.

**Where to see it:**

- **Dashboard → Projects tab**: the tree as a ranking for 7 days, 30 days, All or **Custom** with your own dates, by tokens or by the estimated time with Claude. That time is the sum of the gaps under 15 minutes between log entries, always marked with ≈, because your own work without Claude is not in the logs. The status comes from the project's folder note (a note named like its folder) or from a note in the folder with `type: project`; nothing is guessed from other notes. A click on a project opens its profile with key figures, weeks, calendar, models, latest sessions and the notes written most.
- **Project tree CSV**: level, path, own and total in separate columns, from the Reports page, the dashboard or the command "Export project tree CSV".
- **Daily archive**: with a project folder set, every day file keeps the tokens per folder in a `byProject:` block, under a random device ID, so the Projects tab reaches back further than Claude Code keeps its logs.

**What is read:** from your vault only file paths and the frontmatter fields `status`, `type` and `tu-project`, never the text of your notes. In Claude Code's logs the tree looks at the file paths in Claude's tool calls and at the notes you linked in a prompt. It keeps those paths and the token counts, never what you wrote.

**Honest limits:** the tree follows where Claude worked, not what you meant. What should count separately needs its own folder or `tu-project`. Before your logs begin, the Projects tab only has what the archive kept from 3.0 on; sessions, models and notes come from the logs only.

---

## Screenshots

![Token Usage dashboard](docs/screenshot.png)

*The dashboard in 3.0, with sample data and the optional feed: percentages only from Anthropic, the week projected from the last official value.*

![Projects tab with the project tree](docs/screenshot-projects.png)

*The new Projects tab in 3.0, with sample data: tokens per project down to the deepest subfolder, what the split is based on, and % of total within the selected timeframe.*

---

## What You See in the Sidebar

The sidebar is organised as an icon rail with five pages: **Today**, **Calendar**, **Analytics**, **Reports** (since 3.0) and **Settings**. The sections below live on the Today page; the 7-day and N-day figures sit on Analytics as KPI tiles with sparklines, where 7 days are today and the six days before (since 3.0, see the changelog) and N is the report period. The header holds only refresh, the mini view switch and help.

**Mini view** (since 3.0): for a sidebar shared with many plugins, the small button in the header (or Settings → Sidebar view) shows only the three rings for the 5-hour window, today and this week, with the same header, rail and footer.

### Current 5h Window

The current anchored 5-hour window — the period Anthropic actually meters. It opens with your first message and runs exactly five hours; a new window only starts once that span has fully elapsed, chained in fixed five-hour blocks regardless of how much idle time falls in between. This is a real window with a real start time, not a sum of the last five hours — and it is independent of the weekly reset, which runs on its own schedule and does not also start a fresh 5-hour window. Shows Input, Output, C.Write, and C.Read as separate rows; the plugin counts Input and Output against the limit (officially, cache writes count as well, see the 2.1.0 changelog). Sub-label: "Anchored window · counts toward rate limit".

### This Session / Today

Two time-range sections, each showing the same four token rows. A small logarithmic bar next to each value keeps all token types visually readable even when magnitudes differ by orders of magnitude (e.g. Input at a few hundred vs C.Read in the millions).

**This Session** and **Today** carry a dynamic sub-label explaining their scope:

- **This Session** — shows the session start time ("Started today at 09:27", "Started yesterday", or a date for older sessions). "Started yesterday" goes by the calendar day. The addition "· spans multiple days" appears only when the session has responses on at least two calendar days (since 2.6). A session in Claude Code can span multiple calendar days — so "This Session" may be larger than "Today". This is expected.
- **Today** — always shows "Calendar day · since midnight".

These three views — Current 5h Window, This Session, and Today — are independent cuts through the same data. They do not automatically nest inside each other. See the [help page](https://www.langeatn.de/media/token-usage/) for a full explanation.

### Models (last 7 days)

A stacked percentage bar showing the model distribution across the past 7 days, colored by model family:

| Model | Color |
|---|---|
| Haiku | Teal |
| Sonnet | Blue |
| Opus | Pink |
| Fable | Violet |
| Other | Gray |

Model colours deliberately avoid green, amber, and red. In this plugin those three mean good, warning, and critical — a colour either identifies something or judges it, never both.

### C.Write and C.Read

Cache Write (C.Write) and Cache Read (C.Read) are shown as separate rows throughout the sidebar because they have very different cost implications:

- **C.Write** (aqua) — 1.25× the input price for a 5-minute cache, 2× for a 1-hour cache. In my own logs about 90% of the cache writes from Claude Code on a subscription were the 1-hour kind, while subagents wrote 5-minute caches. Hover over a C.Write row to see the split for that period (since 2.1.0).
- **C.Read** (violet) — 0.1× the input price on most models, 0.05× on Opus and Sonnet 5.5 and 5.6, 0.025× on Fable 5.1 and 5.2 (Anthropic pricing page, December 2026).

Those are cost ratios. For the limits, measurements against the official percentages show that cache writes clearly count toward the 5-hour window and cache reads a little; the 2.0.0 statement that neither counts was wrong (see the 2.1.0 changelog). The plugin's own figures still count input and output only. Thanks to a hint in the Obsidian forum for the 1-hour versus 5-minute distinction.

The ratio C.Read ÷ C.Write is the Reuse Factor. A high value means the same context is being reused efficiently across many requests.

---

## Dashboard

The "Open dashboard" button on the sidebar's Reports page (or the command "Open Token Usage dashboard") generates a self-contained HTML report and opens it in your default browser.

The dashboard includes:

- **Summary cards** — total tokens, requests, active days, and average tokens per active day, all scaled to your selected Report period (30 days / 60 days / 6 months / 12 months)
- **Daily stacked bar chart** — input, output, and cache tokens by day across the full Report period, blending live session data with the daily archive for anything older than your Claude data retention
- **Cache efficiency section** — line chart with C.Write and C.Read across the full Report period, Reuse Factor card, and a dynamic interpretation of your usage pattern
- **Model distribution donut** — share of each model family over your live data window (recent days, not the full Report period — the archive stores aggregates, not individual requests)
- **Request size histogram** — distribution of tokens per individual request, live data window only, same reason
- **Top sessions table** — the 10 most token-intensive sessions by date and title (the short title Claude Code writes itself), live data window only, same reason
- **Vaults tab** — token usage broken down by vault: an overview (which vault, total tokens, share of the whole, active days, first/last active date) plus a day-by-vault detail table for the selected Report period. See [Vault Breakdown](#vault-breakdown) above.
- **Projects tab** (since 3.0) — the project tree as a ranking with 7 days, 30 days, All or Custom, tokens or estimated time with Claude, status and a profile per project. See [Project Tree](#project-tree) above.
- **Limits tab** (since 3.0) — your 5-hour windows as blocks on a timeline, coloured by the highest official reading, with readings, limit hits, a table and where every figure comes from (counted from your logs or read from Anthropic). An answer in plain words on top, for example "In the last 7 days: 9 windows, 1 of them reached the 5-hour limit". Hits are counted per window, because Claude Code often reports the same hit several times. Days before 3.0 or after their logs were gone carry totals only.

- **Since recording began** (since 2.6) — a card at the end of the dashboard page with all tokens since the first day the plugin has data for: all tokens, counted tokens (input and output), responses, active days, and the four token types, exact numbers on hover. It is not tied to the Report period. The note beside it says how far back it can reach: only as far as Claude Code's logs (`cleanupPeriodDays`) and the daily archive go. Days Claude Code deleted before the archive saw them are missing, as are days with the archive switched off, and two computers writing into the same archive are not added up

- **CSV Export menu** in the header, next to the tabs — downloads the vaults overview, the daily detail matrix, the key figures (since 2.6 including nine rows "... since recording began") or, since 3.0, the project tree, in the CSV format set on the Reports page. These go to your browser's download folder, because a page opened in a browser cannot choose a target directory. For files written straight into your vault, use the Reports page in the sidebar instead; the menu says so at the point where you click

The dashboard draws its charts with Chart.js. Your browser loads that library from the public CDN jsDelivr when you open the page; none of your usage data is sent with it. Once your browser has cached it, the dashboard also works offline.

---

## Help Panel

The "?" button in the sidebar header toggles between the data view and a built-in glossary. A "← Back" button appears in the header while the glossary is open — click it to return to the data view without hunting for the "?" button again.

The glossary explains:

- What a token is
- The difference between Input and Output
- What C.Write and C.Read mean and why they matter
- How to read the Reuse Factor
- What the anchored 5-hour window represents and why the countdown shows a tilde (~)
- **What counts toward a limit** — the two real limits, why there is no daily one, what counts (input, output, and cache writes clearly) and why percentages come from Anthropic only
- **How to read the activity heatmap** — why it spans eight rows, and what the colours compare against
- **Exporting your data** — the four CSV files, the two routes, where each one writes, and the format
- **The weekly reset** — where the plugin takes your reset from and how it follows daylight saving
- How the three time views (5-hour window, This Session, Today) relate to each other
- **Your limit hits and the span** — why there is no estimated limit any more
- How the model colors map to model families
- How sessions are counted
- What is and is not measured
- **Compaction** — why the summaries Claude Code writes count, and where they come from (since 3.0)
- **Project tree** — the project folder, how steps are assigned, and what is read (since 3.0)
- The archive and long-term data, including the limit history and the device ID (since 3.0)
- Approximate API cost reference per model — costs, not limits

A link at the bottom of the glossary opens the full documentation page at [langeatn.de/media/token-usage/](https://www.langeatn.de/media/token-usage/) in your browser — installation, data sources & transparency, core concepts, the archive, the dashboard, every setting, pricing, and an FAQ, all on one searchable page. The page is available in English, German, French, Spanish and, since 2.5, Italian, each with the same sections.

---

## Report

The "Create Token Usage report" command (also available as "Create report" on the sidebar's Reports page) writes a Markdown report file to your vault. The report covers:

- Last action with all four token types
- The current 5-hour window
- Current session and today
- 7-day summary and a summary over your Report period (30 days, 60 days, 6 months or 12 months, set on the Reports page)
- Model distribution over 7 days
- Cache efficiency over your Report period
- A 7-day overview, one row per day

The report path is set on the Reports page.

---

## Archive

Claude Code deletes its own session files automatically (30 days by default, configurable via `cleanupPeriodDays`). Once a day's file is gone, no plugin can read it — so Token Usage keeps its own compact, long-term record.

Every day you use Claude Code, the plugin writes one small Markdown file to `Token Usage Archive/` in your vault: YAML frontmatter with the day's totals (input, output, cache write, cache read, calls, sessions, model distribution) plus a short human-readable table. It never stores your actual conversations — aggregates only.

On every refresh, the plugin checks all days still available in Claude Code's local files and backfills any day that doesn't have an archive entry yet. This covers a first install (your existing history gets archived immediately) and reopening after Obsidian was closed for a while (any gap gets filled in, as long as Claude Code hasn't already deleted it).

Each file is named after the local calendar day it holds (`2026-11-25.md` holds 25 November) and carries the marker `dateBasis: local`. Up to 2.5 the plugin filed every day one day too early in most time zones; on its first start, 2.6 moves existing files to the right day once and tells you how many it moved (see the 2.6.0 changelog).

A past day is written again whenever Claude Code's logs hold more responses for it than the archive, so a day that was cut short (for example because Obsidian was closed before its last refresh) gets completed. It is never written with fewer, so a day never shrinks. For the same reason the archive also counts for days Claude Code still keeps, if it holds more responses than the logs, for example after a conversation was deleted.

**Limit history** (since 3.0): up to 2.6.1 the archive kept only day totals, so once Claude Code deleted its logs, the history of your limits was gone. That was a gap in my archive. Every day file now also keeps the tokens per hour, every 5-hour window that opened that day (start, reset, tokens per model, official readings, hits), every limit hit, every official reading, and cache writes split into 1 hour and 5 minutes, marked with `limitDetail` in the frontmatter and as a readable table below. Past days get these details on the first run as long as their logs are complete; day totals do not change. With the feed, every official reading is also copied unchanged into `Limits/` inside the archive folder, one file per month and computer, append only. With the archive switched off there are no copies either.

**Projects** (since 3.0): with a project folder set, every day file also gets a `byProject:` block with the tokens per folder, see [Project Tree](#project-tree).

**Device ID** (since 3.0): to tell computers apart, the project rows and the copies in `Limits/` carry a random ID of 12 characters from `~/.claude/token-usage-device.json`, never the name of your computer. It lives next to Claude Code's logs and not in the plugin settings, because those sit in the vault and a synced vault would give two computers the same ID. The file is only created when a project folder is set or the feed is copied. Blocks written by other computers stay as they are.

The archive is a record per computer. If two computers write into the same vault, a sync service may leave a second copy of a day (such as `2026-11-05-Laptop.md`); the regular file counts, and for a past day the computer with more responses wins. The plugin does not add two computers together.

The archive is on by default and can be turned off in Settings, along with the folder path. See [Known Behavior](#known-behavior) for the honest limit on how far back this can reach.

**The dashboard and report read the archive back**, not just write to it. A "Report period" setting (30 days / 60 days / 6 months / 12 months) controls how far back the daily trend chart, cache-efficiency line, and summary cards go. Anything within your Claude data retention comes from live session files; anything older is filled in from the daily archive automatically — no manual switching between sources. Since a longer period can span vacations, gaps, or quiet weeks, the "Active days" card always shows how many of the selected days actually had usage, and the average-tokens figure is computed per active day, not per calendar day, so a slow month never distorts the number.

---


## Installation

### Community Plugin Directory (recommended)

1. Open Obsidian Settings → Community Plugins
2. Search for **Token Usage**
3. Install and enable

### Manual Installation

1. Download the latest release assets: `main.js`, `manifest.json`, `styles.css`
2. Create the folder `<vault>/.obsidian/plugins/token-usage/`
3. Copy the three files into that folder
4. Restart Obsidian
5. Enable **Token Usage** under Settings → Community Plugins

---

## Usage

After enabling the plugin:

1. Click the activity icon in the left sidebar to open the Token Usage panel.
2. Use Claude Code normally — the panel updates automatically whenever a new response is recorded.
3. Open the Reports page in the panel's icon rail and click **Open dashboard** for the HTML dashboard.
4. Click **?** to toggle the built-in glossary.

No additional setup, API keys, or cloud services required.

---

## Command Palette

| Command | Action |
|---|---|
| Open Token Usage | Opens the sidebar panel |
| Create Token Usage report | Writes a Markdown report to your vault |
| Open Token Usage dashboard | Generates and opens the HTML dashboard |
| Create Token Usage vaults report | Writes the per-vault breakdown as a separate Markdown file to your vault |
| Export all CSV files | Writes all four CSV files into your configured export folder in the vault |
| Export vaults CSV | Writes the per-vault overview as CSV |
| Export daily detail CSV | Writes the day × vault matrix as CSV |
| Export key figures CSV | Writes the dashboard key figures as CSV |
| Export project tree CSV | Writes the project tree (7 days, 30 days, all) as CSV, needs a project folder |
| Show what's new | Re-opens the highlights popup for the installed version |

---

## Settings

The order below matches the order on the settings page.

| Setting | Default | Description |
|---|---|---|
| Language | English | Display language for the plugin UI. Switches immediately without restart. Available: English, Deutsch, Français, Italiano, Español |
| Date format | Day first | How numeric dates are shown in the sidebar, the settings, the Markdown reports and the dashboard: Day first (31/12/2026), ISO 8601 (2026-12-31) or Month first (12/31/2026). Independent of the language. The report and the dashboard use it the next time they are created. Daily archive file names, frontmatter, CSV exports and times (24 h) stay as they are |
| Sidebar view | Full view | Full view shows every page. Mini view shows only the three rings (5h window, today, this week), for a sidebar shared with many plugins. The small button in the sidebar header switches too (since 3.0) |
| Weekly reset | detected automatically | The weekday and hour at which your weekly cap resets. The plugin reads this out of your own session history; the status line says whether the value was detected or set by hand. Only worth touching if detection has nothing to go on yet |
| Enable daily archive | On | Automatically writes a daily Markdown summary to your vault. Turn off if you don't want the plugin creating files |
| Claude data retention (days) | 30 | Reads and writes `cleanupPeriodDays` directly in Claude Code's own settings.json. A backup (.bak) is created automatically before each change |
| Auto-refresh interval (seconds) | 30 | Fallback polling interval in addition to the live file watcher |

**File locations**

| Setting | Default | Description |
|---|---|---|
| Archive folder in vault | Token Usage Archive | Vault-relative folder for the daily archive files |
| Project folder | empty | Vault-relative folder whose subfolders and notes are your projects, several separated by commas. Token Usage suggests one from your vault ("Use suggestion"). Empty: no project tree (since 3.0) |

**On the Reports page** (since 3.0; these used to be on the settings page)

| Setting | Default | Description |
|---|---|---|
| Report period | 30 days | How far back the dashboard and the reports look: 30 days, 60 days, 6 months, or 12 months. Also sets the longer tile group on Analytics. Beyond your Claude data retention, filled in from the daily archive |
| Dashboard file | Token Usage Dashboard.html | Vault-relative path for the generated HTML dashboard |
| Report file | Token Usage Report.md | Vault-relative path for the generated Markdown report |
| Vaults report file | Vault_Token_Usage_Projects.md | Vault-relative path for the per-vault breakdown, a separate file from the main report |
| CSV folder | Token Usage Exports | Vault-relative folder for CSV files written from the Reports page or the command palette. Does not affect the dashboard's own downloads, which go to your browser's download folder |
| CSV format | International | International (comma, decimal point) or Excel European (semicolon, decimal comma). Applies to the Reports page, the commands and the dashboard's downloads |

---

## Privacy

Token Usage is built with a local-first philosophy.

- None of your usage data is sent to external services
- No telemetry
- No API keys required
- No cloud processing
- All calculations are performed locally on your device

Your Claude Code usage data stays on your machine.

**The one request that goes out:** when you open the HTML dashboard, your browser loads the chart library Chart.js from the public CDN jsDelivr. As with any website, jsDelivr sees your IP address, but none of your usage data.

**What the plugin reads:** Claude Code's logs and, if you set it up, the feed with the official percentages, both under `~/.claude/`. From the logs it keeps token counts, times, models, session IDs, the short session titles Claude Code writes itself, and file paths, never what you wrote. In your vault it looks at file paths and the frontmatter fields `status`, `type` and `tu-project`, only for the project tree, never the text of your notes. Since 3.0.1 it lists only what is inside your project folder, plus folder names while it suggests one.

**What the plugin writes:** in your vault, the daily archive, the reports, the dashboard and the CSV files, each where you set it. Outside your vault only two things: `~/.claude/token-usage-device.json` with a random device ID (since 3.0, only once a project folder is set or the feed is copied), and the `cleanupPeriodDays` key in Claude Code's `settings.json`, only when you change Claude data retention in Settings, with a `.bak` copy made first.

---

## Known Behavior

**Claude Code updates may briefly affect historical data.**

Token Usage reads the JSONL files that Claude Code writes locally. When Anthropic ships a Claude Code update that changes how session data is recorded or how internal telemetry is counted, historical values in the 30-day view may temporarily show anomalies.

I review Anthropic's release notes with each Claude Code update and adapt the plugin where needed, and before every release a format check compares my own current logs with the known structure. Significant compatibility changes are documented in the changelog. Not every change is announced: the separate file for compactions, for example, I only noticed with Claude Code 2.1.346.

---

**Version number in the sidebar footer shows an outdated version after an update.**

This is not a code bug. Obsidian caches the loaded plugin manifest in memory. Toggling the plugin off and on may not fully reinitialize the manifest object. Fix: perform a full Obsidian restart after updating the plugin files. The correct version will display after restart.

**The weekly consumption chart uses your own billing week boundary.**

The weekly cap resets at a weekday and hour that differs per account, so there is no single correct boundary to hard-code. Up to v1.9.0 the plugin assumed Sunday 18:00 Europe/Berlin, which was right for exactly one timezone and silently wrong everywhere else. Since v2.0.0 it reads your reset hour out of your own session history and aligns the chart to that; Settings shows whether the value was detected or set by hand.

Weeks in which the weekly rate limit was reached are highlighted. Token counts in the rate limits table show the full billing-week total for weekly hits and the 5-hour window total for session hits — these are the metrics that correspond directly to each limit type.

---

**The 5-hour reset countdown may differ from Claude's own display.**

The footer shows "Claude 5h resets in: ~Xh Ym". The tilde (~) is intentional — it signals an approximation. Claude Code writes session data to local files after each response completes, not at the moment you send your first message. A long first response (context loading, file reading) can take 10 to 25 minutes before anything is written to the log. The plugin's countdown therefore starts from the first recorded timestamp, which may lag behind the actual session start. For the precise reset time, check the plan usage section in Claude Code or on claude.ai. With the optional feed, the plugin takes the start of the window from the official reading instead.

---

**The archive backfills, but only what still exists on disk.**

Claude Code deletes its own session files automatically — 30 days by default, or whatever you've set for `cleanupPeriodDays`. The plugin's archive (a small Markdown summary per day, written to a folder in your vault — see [Archive](#archive) above) exists to survive that deletion. Every time the plugin refreshes, it checks all days still available locally and backfills any day that doesn't have an archive file yet — including a first install (it archives your existing history immediately) and reopening after Obsidian was closed for a while. Since 2.6 it also completes a past day whose archive file holds fewer responses than the logs.

The limit is physical, not a bug: the archive can only save what's still on disk at the moment it runs. If Obsidian stays closed longer than your retention period, the days in between are deleted by Claude Code before the plugin ever gets a chance to see them, and that gap is unrecoverable. If you use Obsidian less than daily, increase "Claude data retention (days)" in Settings to widen the safety margin.

---

**Platform support: Windows, macOS, and Linux all work the same way.**

The core of the plugin — reading `~/.claude/projects/`, writing the archive, generating reports — has always been platform-neutral (Node's `os.homedir()` resolves correctly everywhere), regardless of what OS you're on. The one platform-specific code path, the Claude Desktop Agent Mode session finder added in v1.8.0, is a Windows-only necessity: the Windows desktop app runs its embedded Claude Code inside an MSIX app-container sandbox that virtualises the filesystem, so Agent Mode sessions physically land somewhere other than the ordinary `~/.claude/projects/`. macOS and Linux have no equivalent sandboxing layer — Agent Mode sessions there (where the feature exists) are expected to land directly in the same `~/.claude/projects/` the plugin already reads, needing no extra code. See [Data Sources & Transparency](https://www.langeatn.de/media/token-usage/#data-sources) in the full documentation for the exact breakdown per platform.

---

## Contributing

Contributions, bug reports, feature requests, and suggestions are welcome.

1. Fork the repository
2. Create a feature branch
3. Commit your changes
4. Open a pull request

---

## Support

If you encounter a problem or have an idea for improvement, please open an issue in the GitHub repository.

Full documentation, glossary, and manual — installation, data sources & transparency, core concepts, settings reference, FAQ, all searchable on one page: [langeatn.de/media/token-usage/](https://www.langeatn.de/media/token-usage/)

---

## License

MIT License — see the [LICENSE](LICENSE) file for details.

---

## Acknowledgments

- [Obsidian](https://obsidian.md)
- [Anthropic Claude Code](https://claude.ai/code)
- The Obsidian Plugin Community

---

## Changelog

### v3.0.1 — January 2027

A small update between the monthly ones: a wrong date in the reports, and what Obsidian's automated review pointed out about 3.0.0. Your token numbers do not change.

**Fixed**

- **Wrong date in the `updated` property of both Markdown reports.** The report and the vaults report wrote it as `30/12/2026, 10:27:11`. If `updated` is a **Date** or **Date & time** property in your vault, Obsidian showed 20 December 2030. It is now local time in ISO format, `2026-12-30T10:27:11`, and both types show the right day. The date format setting does not change it. When I added that setting in 2.6.1, I left `updated` as it was, although it never was an ISO date. Create a report again and its date is right. If you read this property in a query or a script, note the new format. Thanks to Jeff Shurtliff ([@jeffshurtliff](https://github.com/jeffshurtliff)) for the precise report in [issue #5](https://github.com/beolatn/TokenUsage/issues/5)

**Changed**

- **The project tree no longer asks for every file in your vault.** It now starts at your project folder and lists only what is inside. The suggestion for a project folder looks at folder names only, level by level, and stops at the first match. I had said the tree could not work without the full list. That was wrong
- **A `package.json` in the repository.** Obsidian's review looks for a build script. Nothing gets built here: `main.js` is the source and the file you install. `npm run build` only checks its syntax and leaves it unchanged

**Removed**

- **Reading the name of your computer.** 3.0.0 did this in one place, to rename files that only my own test builds ever wrote, and only with the feed for the official percentages. The name was never stored or sent. The code did not belong in the release, and the README did not mention it. The automated review by Obsidian pointed it out. Computers are still told apart by the random device ID

### v3.0.0 — December 2026

My thank-you at the end of the year, and the biggest update so far. It started with a question from Jeff Shurtliff ([@jeffshurtliff](https://github.com/jeffshurtliff)) in [issue #3](https://github.com/beolatn/TokenUsage/issues/3): which project did my tokens go into? The answer became a project tree. Along the way came a Reports page, a Limits tab, a limit history in the daily archive and a mini view. I had announced this as 2.7, and the version number grew with the scope. Two things to know before you update: your totals may rise a little, because compactions now count, and "7 Days" counted one day too many until now. That was my mistake.

**Added**

- **Project tree.** A new setting, **Project folder**, names the folder whose subfolders and notes are your projects. Token Usage suggests one from your vault; without a folder nothing is assigned. Every subfolder becomes a node, down to the deepest one, with its own tokens and the total including its subfolders. Each step Claude takes goes to the folder it worked in, files written before files read. Steps across several projects show as Cross-project, work that cannot be placed as Unassigned. Notes outside the folder join a project with `tu-project: Name` in their frontmatter, and folders you moved since are found again by their name. From your vault Token Usage reads only file paths and the frontmatter fields status, type and tu-project, never the text of your notes, and for the tree it keeps only token counts and paths from the logs
- **Projects tab in the dashboard.** The tree as a ranking for 7 days, 30 days, All or **Custom** with your own dates, by tokens or by the time with Claude. That time is an estimate from the gaps between log entries and always marked with ≈. Everything that moves a project counts for it, research as much as writing, and the tile "What is the split based on?" shows what the placement rests on: direct (a file of the project changed, or the project note linked), from context (reading and discussing in the project) and open. The status comes from the project's folder note or from a note in the folder with `type: project`. A click on a project opens its profile with key figures, calendar, models, sessions and the notes written most
- **Reports page.** A new entry in the rail for the dashboard, the Markdown report, the vaults report and CSV, each explained in one sentence, with its location in your vault and when it was last created
- **CSV.** A new format, **Excel, European** (semicolon, decimal comma), for Excel with German, French, Italian or Spanish settings; **International** stays the default. It applies to the sidebar and to the dashboard downloads. A fourth file, **Project tree**, has level, path, own and total in separate columns, also with the new command "Export project tree CSV"
- **Limits tab in the dashboard.** Your 5-hour windows on a timeline, coloured by the highest official reading, with readings, limit hits, a table and where every figure comes from: counted from your logs or read from Anthropic
- **More in the daily archive.** Up to 2.6.1 the archive kept only day totals, so once Claude Code deleted its logs, the history of your limits was gone. That was a gap in my archive. Every day file now also keeps the tokens per hour, every 5-hour window, every limit hit and every official reading, and with a project folder set the tokens per folder. Past days get this on the first run as long as their logs are complete; day totals do not change. With the feed, every official reading is also copied unchanged into a `Limits` folder in the archive. To tell computers apart, the archive uses a random ID in `~/.claude/token-usage-device.json`, never the name of your computer
- **Mini view** for a crowded sidebar: only the three rings, switched with the new setting **Sidebar view** or the small button in the header

**Changed**

- **Compactions count.** When a conversation gets long, Claude Code replaces its history with a summary. Writing that summary is a request of its own, and Anthropic names compaction as one reason usage grows. Claude Code keeps these requests in a separate file. I only noticed it with Claude Code 2.1.346, and Anthropic says little about it. Token Usage now reads it and counts them in every total. A box on Analytics shows what compaction used in the last 7 days, and the glossary explains it. Your totals may rise a little because of this
- **The header holds only refresh, the mini view switch and help.** Dashboard, report and CSV moved to the Reports page, together with the report period and their locations from Settings
- **What meant vaults is now called Vaults.** The dashboard tab that showed your vaults was called Projects. It is called Vaults now, and so are the commands "Create Token Usage vaults report" and "Export vaults CSV", in all five languages. Command IDs, file names and CSV columns stay the same, so your hotkeys and anything built on the files keep working
- **Faster.** Without new data the sidebar no longer recalculates; on my machine with 76,200 responses a refresh takes 16 ms instead of 776 ms, and a full rebuild 248 ms instead of 445 ms

**Fixed**

- **"7 Days" counted eight calendar days,** from midnight seven days ago, while the chart next to it showed seven, and "Avg / active day" divided the eight-day total by the active days of seven. That was my mistake. "7 Days" is now today plus the six days before
- **The report period choice was in English in every language** ("30 days", "6 months"), in Settings since 2.6.1. I missed that. It now shows in your language, on the Reports page
- **A reset ahead of time was not recognised.** When Anthropic clears your limits early, as with the free reset over the holidays, your usage drops but the reset times stay the same. Token Usage only looked at the reset time, so it divided the tokens of the whole week by the small new percentage, and the weekly limit it worked out came out far too high. I only noticed when Anthropic offered that reset. With the feed, Token Usage now sees the percentage fall and works out the limit from what came after. The Limits tab shows between which readings it happened
- **Cache prices for the new models.** Cache reads cost 0.05× on Opus 5.6 and Sonnet 5.6 as well, and 0.025× on Fable 5.2. The glossary and the help page now say so, and the price example in the glossary uses Sonnet 5.6 instead of the older $3 and $15
- **"No network requests" was not quite right.** When you open the HTML dashboard, your browser loads the chart library Chart.js from the public CDN jsDelivr. The README said so, the help page and the project page did not. None of your usage data is sent with it, but the sentence was wrong, and that was my mistake. All pages now name it

**Known limits**

- The file in which Claude Code keeps compactions is not documented and can change without notice. If it does, nothing is counted from it rather than guessed
- The project tree follows where Claude worked, not what you meant. Work in a code folder outside your project folder shows as Unassigned and stays visible under Vaults
- Before your logs begin, the Projects tab only has what the archive kept from 3.0 on
- With several computers, update all of them: a computer still on 2.6.1 drops the project rows of the other when it rewrites a day. Adding up several computers is on the roadmap ([issue #4](https://github.com/beolatn/TokenUsage/issues/4))
- The limit history reaches back only as far as your logs did on the first run. Official percentages need the feed (setup on the help page)
- While Anthropic counts usage differently for a time, such as half over the holidays until 3 January 2027, the weekly limit worked out from the feed is higher. In the week after, the projection can be too low until a new reading corrects it

### v2.6.1 — December 2026

A new setting for how numeric dates are shown. Read month first, 01/12 is 12 January, while the plugin means 1 December. Thanks to Jeff Shurtliff ([@jeffshurtliff](https://github.com/jeffshurtliff)) for suggesting this in [issue #2](https://github.com/beolatn/TokenUsage/issues/2), with every place a date shows up already listed.

**Added**

- **Date format setting,** right below Language and independent of it: **Day first** (31/12/2026, the default), **ISO 8601** (2026-12-31) or **Month first** (12/31/2026). It applies to the sidebar (This Session subtitle, calendar tooltip, day names in the timeline), the settings (weekly reset date), the Markdown report and vault report, and all three dashboard tabs: snapshot time, daily charts, weekly chart, top sessions, rate limits, the 7-day overview, last action and first and last active per project. The report and the dashboard use it the next time they are created
- **With the default nothing changes.** Every date looks exactly as before, including the few places that follow the language setting. We checked this character for character against the previous output in six time zones
- **What stays as it is:** daily archive file names, the frontmatter `date` and `updated` fields, CSV exports, day note keys and sorting. Times stay 24 h, and dates written with a month name, such as the first day in "Since recording began", are unambiguous and unchanged

### v2.6.0 — December 2026

The daily archive filed every day one day too early. That was our mistake, and it is the main fix in this release. On top: archive days that were cut short are completed, the dashboard shows all tokens since recording began, and the subtitle under This Session is right now. If more than one computer writes into the same vault, update all of them: a computer still on 2.5 keeps filing days one day early, and the two versions get in each other's way.

**Fixed**

- **Archive days were filed one day too early.** The plugin named each archive file after the UTC date of local midnight. East of UTC that is still the day before, so the file for 25 November was called `2026-11-24.md`. When reading the archive back, the plugin took the date in the file as UTC midnight, which west of UTC is the evening before. In every time zone except UTC+0, every day older than Claude Code keeps its logs therefore showed one day early in the dashboard, the report and the calendar. With Claude Code's default of 30 days, that was everything older than a month. That was our mistake. Archive files are now named after the local day and carry a marker that says so. On its first start, 2.6 moves your existing files to the day they really hold, newest first, and tells you how many it moved. The move can be interrupted at any point without losing a day; the next start simply carries on. The oldest file of every run of consecutive days is left over with its contents already copied a day on; it goes to the trash, as set in Obsidian, and is not deleted for good. Files with a different name, such as a second copy left by a sync service, are not touched. We checked the move in eight time zones over two years and on a copy of our own archive: every day landed on the right date
- **Archive days that were cut short stayed short.** Up to 2.5 a past day was final as soon as its archive file existed. If Claude Code wrote more for that day after the last refresh, for example with Obsidian already closed, the rest was missing for good. On our own machine one day held 1,866 tokens in the archive and 146,078 in the logs. Now a past day is written again whenever the logs hold more responses for it than the archive, and never when they hold fewer, so a day never shrinks
- **The archive now counts inside the log window too, if it holds more.** Up to 2.5 the plugin took only the logs for every day Claude Code still keeps, even when they were incomplete, for example because a conversation was deleted. On our machine one day had 43 responses in the archive and none left in the logs. Now the source with more responses counts, in the dashboard, the report, the calendar and the sidebar total
- **The subtitle under This Session was often wrong.** "spans multiple days" showed for every session that started before today, even if it ended on the same day. And "Started yesterday" was worked out in hours back from midnight, so a session from yesterday afternoon showed a date, and one from the afternoon before showed "yesterday". Now "Started yesterday" goes by the calendar day, and "spans multiple days" only shows when the session has responses on at least two calendar days, in all five languages
- **The report could carry the previous day's date** between midnight and 1 a.m., for the same reason as the archive. The `date:` field of the report and the vault report is now the local date
- **Two copies of the same archive day:** if a sync service left a second file for a day, for example when two computers write to the same vault, the plugin counted whichever it read last. Now the regular file counts. The archive stays an archive per computer: if two computers write into it, the one with more responses wins for a past day; the plugin does not add them up

**Added**

- **All tokens since recording began,** as a card at the end of the dashboard page: all tokens, counted tokens (input and output), responses and active days, then input, output, cache write and cache read, with the exact number on hover and the date of the first day with data. The total only reaches back as far as Claude Code's logs (`cleanupPeriodDays`) and the plugin's daily archive do; days Claude Code deleted before the archive saw them are missing, and so are days with the archive switched off. The card says so right next to the figures. Both key figures CSV exports have the same figures in nine new rows "... since recording began"

### v2.5.1 — November 2026

A patch for two mistakes of ours: the sidebar made Obsidian freeze while Claude Code was busy, and our poll guide for Windows opened a console window every 30 minutes.

**Fixed**

- **Obsidian froze for seconds while Claude Code was busy.** On every refresh the sidebar read and parsed all session logs in Claude Code's retention window again, on Obsidian's main thread, and smaller files even twice. The file watcher started such a refresh after every write to the session log, and a busy session writes many times a minute. On our own machine (245 log files, 1.1 GB, 120 days of retention) one refresh took about four seconds and came every four to six seconds, so Obsidian stood still most of the time. The longer your history and the busier your session, the worse it got, and with Claude Code running inside Obsidian it was at its worst. That was our mistake, and we had not noticed it before. Now each log is parsed once and kept in memory: unchanged files are not read again, and a log that grew is read only from where the last read stopped. Measured on the same machine: about 110 ms per refresh instead of four seconds. Only the first refresh after starting Obsidian still reads everything, once
- **Our Windows guide for the poll opened a console window on every run.** The Task Scheduler commands started `node.exe` directly. `node.exe` is a console program, so Windows opened a window every time, with the recommended variant every 30 minutes, even on runs that asked nothing. The guide now starts it through `conhost.exe --headless`, which keeps the window away, and has one block that switches an existing task over without changing anything else. We tested this on Windows 11. Microsoft does not document this switch, and some security software reports hidden console starts as suspicious; for that case the plain start stays in the guide

**Changed**

- **While a session is busy, the sidebar refreshes at most every 30 seconds.** Up to 2.5.0 every write restarted a short wait of 0.6 seconds, so a busy session set off one refresh after another. The first response after a quiet spell still shows up after 0.6 seconds; while writes keep coming, the next refresh follows at the latest 30 seconds after the previous one and includes everything written until then. The refresh button and the interval in the settings are not throttled
- **The settings text no longer says the file watcher reacts immediately to every response,** in all five languages. With the 30-second limit that is no longer true; it now says "within 30 seconds at the latest". The help page says the same
- **Every hour is enough for the poll that runs only while you work.** We recommended every 30 minutes. That is twice the requests for a reading that is at most half an hour fresher. The guide, the cron line, the script header and the help page now say every hour

### v2.5.0 — October 2026

Percentages now come from Anthropic only. This is the biggest change since 2.0, and it starts with a decision of ours that was wrong. The version jumps from 2.1 to 2.5 to make that visible.

**Changed**

- **Percentages come from Anthropic only.** Up to 2.1, Token Usage estimated a percentage for the 5-hour window and for the week, either from your own limit hits or extrapolated from the feed. We put that estimate next to the official figures for eleven days. For the 5-hour window it was off by 36 points on average, and at the moment a window was officially full, our ring stood anywhere between 61 and 217 percent (our own measurement, 37 readings, 6 to 17 October 2026). How fast a window fills up depends heavily on how much context a session carries along, and the local logs cannot tell that reliably. The rings suggested a precision they never had. That was our decision, and it was wrong. From 2.5 on, one simple rule applies: we only show a percentage for a limit when it comes from Anthropic, together with the time it was read. For that you need the feed (setup on the help page). We make one exception for the week: between two readings we carry the last official figure forward with your counted tokens and label it as such, because the weekly limit proved stable in the same measurement (1.2 points off on average). Without the feed you see what we know for certain: your tokens in the current window and in the week, the time until the reset, and the range at which your 5-hour window has filled up so far
- **The Today ring shows a multiple, not a percentage.** "1.5x your usual day" instead of "150%", so every percentage on screen either comes from Anthropic or is a labelled weekly projection from an Anthropic value
- **The heatmap measures each cell against your own usual 2-hour block** (the average of your active 2-hour blocks over the stored days, named under the grid). Up to 2.1 it was measured against the estimated 5-hour limit, which no longer exists
- **The span instead of an estimate.** Under the rings: "Your 5h window has filled up after 51K to 316K so far (102 limit hits)". It replaces the old line "5h limit estimated at X, median of n hits" and shows how wide that range really is
- **Dashboard and CSV exports follow the same rule.** The budget panels, the overall zone, the Limit Health card and the week bar use official values only; without them the panels show counted tokens and the time to the reset. The rows for estimated limits in both CSV exports are replaced by the official values with the time of the reading, the labelled weekly projection, the weekly limit the feed implies, and the span

**Security**

- **The dashboard put folder and model names into the page unescaped.** The project name in the dashboard is the last folder of the working directory a session started in. A crafted folder name, for example of a cloned repository, could have run script inside the dashboard page in your browser; a model name containing `</script>` could break the whole page. The dashboard opens as a local file in the browser, without access to your other files or to Obsidian, but such a script could have sent the dashboard figures elsewhere. All names are now escaped, the sort headers no longer carry names in inline handlers, and the embedded data can no longer close its script block. We found this in our own security check in October 2026, have no indication it was ever used, and added a test that runs the real dashboard with crafted names. The sidebar inside Obsidian was not affected: it never put names into HTML
- **CSV exports neutralise formulas.** A text cell starting with =, +, - or @ (for example a folder name) would have been run as a formula by Excel or LibreOffice. Such cells now start with an apostrophe; plain numbers stay as they are
- **The release workflow pins its actions to fixed commits** instead of version tags that can be moved, and no longer keeps a token in the checkout

**Fixed**

- **The weekly reset was an hour off after the switch to winter time.** Anthropic resets at a fixed moment in UTC. The plugin stored it as a local weekday and hour, so after the clocks changed every week boundary sat an hour off for half the year. The reset now comes from the feed or from your weekly-limit message as an exact moment, and the week steps on from there. A reset you set by hand stays in local time. The dashboard also no longer assumes Sunday 16:00 UTC for everyone, which was one account's schedule
- **Usage credits inflated the weekly limit derived from the feed.** With usage credits, work goes on after the weekly limit. The plugin divided those extra tokens by the 100% reading, so the derived limit grew with every credit token. Readings at or above 100%, and anything after them in the same week, are no longer used; a week at 100% shows the official value without carrying it forward
- **The CSS lint note about `:has` from the community review is gone.** We promised this fix for 2.1 in the forum and missed it twice
- **The glossary still said cache does not count toward a limit.** That contradicted our own 2.1.0 correction, in the entry "Cost overview", in all five languages. Corrected
- **The trend lines of the 7-day tiles on the Analytics page were flat.** The tiles read a daily figure that the 7-day series never delivered: Calls and Active Days from the start, Total and Avg per active day since 2.0. The 30-day tiles were not affected. We only noticed it on the new store screenshots for 2.5; the 2.0 screenshots already showed it

**New**

- **Further official windows are shown when Anthropic reports them,** for example a separate weekly limit for one model. Both feed scripts now record such windows; the plugin estimates nothing for them
- **The poll script tries once more after a timeout.** A scheduled run right after the computer wakes from sleep often has no network yet
- **The poll script can run only while you work.** With `--only-when-active` it asks only if Claude Code wrote to its logs in the last 20 minutes. A 5-hour window is open then anyway, so the script practically never opens one itself and can run every 30 minutes. With three fixed polls a day the 5-hour ring stayed grey most of the time; we noticed that in our own test before the release
- **A hint under the rings when there is no feed,** with a link to the setup
- **Percentage and tokens, explained.** The tooltips of the 5-hour and weekly rings and the note above the Dashboard panels now say why the two do not match directly: the tokens count input and output, Anthropic also counts the context a session sends along
- **The help page is rebuilt and now also in Italian.** One layout for English, German, French, Spanish and Italian, the same sections in every language, a contents bar beside the text. Up to 2.1 the German and French pages lacked four sections, the Spanish page was a shorter text of its own, and all pages still named the model colours from before 2.0

**Known limits**

- Without the feed there are no limit percentages at all. In clients without a status line, such as Obsidian, readings come from the scheduled poll, which is a tiny real request each time and opens a 5-hour window if none is open
- With a poll at fixed times, a few times a day, the 5-hour ring is grey most of the time: a 5-hour reading only counts inside the window it was taken in. The poll only while you work (see New) avoids that
- In 2.1.0 we listed as open whether 1-hour and 5-minute cache writes weigh differently on the limit. It stayed unmeasurable: in every segment up to 17 October the cache writes were practically all of the 1-hour kind. Since 2.5 the plugin estimates no limits, so this question no longer affects any figure it shows

### v2.1.0 — October 2026

Six things in this plugin were wrong, and two of them were claims we made ourselves in the 2.0.0 notes below. All six are corrected here. Your numbers will change after updating, mostly downward, and this is why.

**Corrections**

- **Long responses were counted many times over.** Claude Code writes a single response to its session log once per content block, and for long streamed output up to about 75 times, each line repeating the full token counts of that one response. The plugin added up every line, so one reply of 7.7K output tokens showed up as roughly 580K. In a measured 30-minute stretch the sidebar displayed 1.31M tokens against a real 70K: the 5-hour ring jumped to 448%, Today to 330%, This Week to 114%, although nothing out of the ordinary had happened. Each response is now counted exactly once, identified by its message ID and request ID, and the line with the highest output count wins. Short replies were affected too, at about a factor of two, so your figures may be a little lower after updating. Because the 5-hour estimate is derived from the same counts, it may shift slightly as well
- **Subagent work was never counted.** When Claude Code runs subagents (the Agent tool), it writes their work into a subfolder of the session. The plugin never looked there, so those tokens were missing from every figure. On our own data that was 0.7% of the last 30 days, but up to 47K tokens inside a single 5-hour window that hit its limit. Subagent logs are now read and counted with the session they belong to
- **Cache does count. We were wrong about this in 2.0.0.** The 2.0.0 notes say cache reads and writes do not count toward a limit, "verified against 80+ observed limit hits". That analysis ran on the inflated totals of the first error above, so it could not show what it claimed. Measured since against the official percentages Claude Code reports: cache writes clearly count toward the 5-hour window, cache reads a little. One example from our own data: a long session that had to rebuild its cache after a pause took 17% of a fresh window on just 4.4K input and output tokens. The plugin's figures still count input and output only, so the official percentage can run ahead of them, most of all at the start of a window. The glossary entry and help section "What counts toward a limit" are rewritten
- **The weekly estimate could sit far too low.** It is the lowest week that ever hit the weekly cap. On our own data that was 1.14M tokens against about 2.7M implied by the official percentages, and the sidebar showed 141% while Claude Code said 61%. Cache use that the plugin does not count also drives you into the cap, so a week can end at a low token figure. Without the new status line feed (below) the estimate still comes from your hits, and the help says plainly that it can be too low. With the feed, the official figure is used
- **"29-day average" was not what we computed.** The 2.0.0 notes and the dashboard say Today is compared against your 29-day average. Since 1.7 the plugin has in fact used every day Claude Code keeps on disk (your retention setting). The labels now say so; the calculation stays
- **Cache prices in the help were incomplete and partly out of date.** We wrote that a cache write costs about 1.25× the input price. That is the 5-minute cache; the 1-hour cache costs 2×, and it is the usual kind for Claude Code on a subscription (about 90% in our own logs). Cache reads cost 0.05× rather than 0.1× on Opus 5.5 and Sonnet 5.5. The price table on the help page also lacked the newest models and still called the Sonnet 5 price introductory. A user in the Obsidian forum pointed out the 1-hour cache in October, and we promised this correction for 2.1. Glossary, README and help now follow the official pricing page as of October 2026

**Changed**

- **The Today ring is neutral grey.** There is no daily limit, and green, amber and red next to two real limits read like a warning. A busy day is a change in how you work, not a risk. The dashboard panel names the multiple instead ("2.5x your usual day")

**New**

- **Optional: limits anchored on the official percentages.** Claude Code passes the official 5-hour and weekly percentages to any status line script. A small script shipped with this release (`extras/ratelimit-statusline.js`) shows them in your status line and logs them on your machine. When that log exists, the 5-hour window starts when the official window starts, and both limit rings show exactly the official percentage at every reading, then count on with your tokens until the next one. Without the script nothing changes. Setup: see the help page, section "Official percentages from your status line", or the README section of the same name
- **Glossary entry "Today ring"**, and "What counts toward a limit" rewritten, in all five languages
- **C.Write tooltip with the 1-hour and 5-minute split.** Hover over any C.Write row to see how much of it was written for one hour and how much for five minutes. We looked at splitting the row itself and decided against it: the sidebar has no room for a fifth row, and the plugin does not compute costs

**Known limits**

- Between two readings the plugin adds input and output only. A cache rebuild (new chat, expired cache) appears with the next reading
- Archived days older than your retention window keep their old figures: the logs needed to recount them no longer exist. Days still inside the window are rewritten once after updating
- Whether 1-hour and 5-minute cache writes weigh differently on the limit is still open. In every segment we could measure, the cache writes were all of the 1-hour kind, so a separate weight for the 5-minute kind cannot be determined yet. We keep measuring

### v2.0.0 — October 2026

Three things this plugin believed about Anthropic's rate limits were wrong. All three are corrected here, which is why your numbers may look different after updating.

**Corrections**

- **There is no daily limit.** Earlier versions measured Today against "a fair daily share" of the weekly cap — a number the plugin invented by dividing the weekly limit by seven. Anthropic enforces no such limit, so that comparison held a real day against an imaginary budget. Today is now shown against your own 29-day average per active day: it claims no quota, it tells you whether today is busier or quieter than usual. *(Partly wrong: it was never 29 days but every stored day. Corrected in 2.1.0.)*
- **The 5-hour window is anchored, not rolling.** It opens with your first message and runs exactly five hours; a new window only starts once that span has fully elapsed, chained in fixed blocks regardless of pauses in between. Previous versions summed "the last five hours from now", which at a window turnover mixed the tail of the old window with the head of the new one — a figure that belonged to neither, precisely when you most wanted to see that your budget had reset
- **Only input and output count toward a limit.** Cache reads and cache writes do not. This was verified against 80+ observed limit hits rather than assumed: a weighted model was tested, and the weights that best explained the real data were zero for both cache types. The resulting median 5-hour budget matches what users actually observe. *(Wrong: the analysis ran on double-counted totals, and cache writes do count. Corrected in 2.1.0.)*

**New**

- **Activity heatmap built around your billing week** — one row per calendar day, twelve 2-hour bubbles per row, spanning your actual weekly window from reset hour to reset hour. Because that window touches eight calendar dates, the view shows eight rows, with the cells outside the window visibly inactive. Collapsible, with an Active Days panel beside it
- **The weekly reset detects itself.** The weekly limit resets at an hour that differs per account. The plugin now calibrates that hour from your own session history instead of asking you to guess it, and says in Settings whether the value was detected or set by hand
- **CSV export, two ways** — from the sidebar header into a configurable vault folder, or via the command palette. Three files (projects, daily detail, key figures), RFC 4180 with a UTF-8 BOM so Excel opens them correctly on the first try
- **5-hour estimate with a usual band** — the sidebar and the dashboard show the median and the middle half of your observed hits (for example "usually between 214K and 364K"), and the CSV export carries both ends. The estimate itself is now measured inside the anchored 5-hour windows, the same way the gauge counts, so the two are directly comparable; numbers may therefore shift slightly after updating. *(Removed in 2.5.0: measured against the official values, the estimate was off by 36 points on average. Percentages now come from Anthropic only.)*
- **Calendar shows two months** instead of one, so the start of a month is no longer a nearly empty grid
- **Spanish** — the plugin UI and the full glossary are now available in Spanish, alongside English, German, French, and Italian

**Changed**

- **New look** — the colour world has been rebuilt around one rule: a colour either identifies a token type or signals status, never both. Previously the same green could mean "output tokens" in one panel and "you are fine" in the next
- **The Classic sidebar has been removed.** What was opt-in as "NextGen" is now simply the sidebar; the Sidebar appearance setting is gone

### v1.9.0 — September 2026

- **Dashboard: Limit Hero banner** — the empirical session, daily-pacing, and weekly limit estimates now get a prominent banner at the very top of the dashboard, above the KPI cards, instead of being buried in a KPI card and a data table further down
- **Sidebar: Limit Pulse (NextGen)** — the same Today-vs-fair-daily-share and this-week-vs-estimated-weekly-limit numbers now sit at the very top of the Today page too, so you see them the moment you open the sidebar, no dashboard needed. Same underlying calculation as the Dashboard's Limit Hero — the two can never show different numbers
- **Activity calendar: bigger hover target** — the tooltip now lives on the whole day cell, not just the small colored dot, making it much easier to hit with the mouse
- **Activity calendar: per-day notes** — click any day to add a short personal note about that day's usage. Purely local, stored in plugin settings, shown as a small marker on the day and in its tooltip

- **Cross-platform clarity** — Token Usage already worked fully on macOS and Linux: the core session reading has always been platform-neutral (`~/.claude/projects/` via Node's `os.homedir()`), no code change was needed there
- **Agent Mode discovery correctly scoped to Windows** — the Claude Desktop Agent Mode session finder added in v1.8.0 turned out to be a Windows-only necessity, since only the Windows app runs its embedded Claude Code inside an MSIX sandbox that virtualises the filesystem. On macOS/Linux, Agent Mode sessions already land in the same standard `~/.claude/projects/` location the plugin already reads — no extra path guessing needed or added there
- Removed a briefly-added, unverified Windows-Store-style path guess for macOS, replaced with a documented, evidence-based platform boundary in the code (see [claude-dev.tools/docs/log-locations](https://claude-dev.tools/docs/log-locations) for the underlying reference)
- Documentation updated with an explicit note on where session data lives per platform

### v1.8.0 — September 2026

- **Activity calendar** (NextGen sidebar) — a month grid pinned to the bottom of every rail page, one colored dot per day sized against your own recent daily average (green below, amber around, red for a 2×+ spike). Navigate back through your history; toggle it off under Settings → Activity calendar
- **Claude desktop app usage now counts** — the agent mode built into the desktop app runs Claude Code and writes the same JSONL session logs to its own location; the plugin now reads those too, so that consumption no longer goes missing from your totals and rate-limit estimates. A one-time archive rebuild on first launch backfills the affected days
- **Dashboard: expandable sub-project detail** — the Projects view stays one row per vault by default; tick "Show sub-project detail" to expand any vault and see its per-subfolder token split inline, not only in the Markdown export
- **Clearer scope** — a new "What is measured" glossary entry and dashboard note make explicit that the plugin covers Claude Code everywhere, but not ordinary Claude chat (which writes no local token counts)
- **Manual** — a chapter-by-chapter guide is taking shape at [langeatn.de/media/token-usage/manual/](https://www.langeatn.de/media/token-usage/manual/); the outline is live, content fills in over the coming releases

### v1.7.1 — September 2026

- **NextGen sidebar** (opt-in, Settings → Sidebar appearance, Classic sidebar unchanged by default) — icon rail navigation (Today / Overview / Settings), a 7-day activity heatmap, and colored KPI tiles with trend sparklines
- **Vault Token Usage Controlling** — the Dashboard's new Projects view breaks token usage down by vault and sub-project, so you can track and compare consumption across multiple vaults (e.g. separate client workspaces) from one place. Sortable overview and day-by-vault detail tables (click any column header, "today first" default), plus a standalone `Vault_Token_Usage_Projects.md` export for billing
- **Redesigned Dashboard** — 5 KPI cards (weekly forecast, limit health, cache efficiency, daily velocity, focus score), a week status bar with on-track forecast, a period dropdown (30/60/180/360 days), and a new Reports tab
- **Historical reporting beyond 30 days** — daily usage is now archived directly in your vault, so 60/90+ day views keep working even after Claude Code rolls off its own local logs
- **Configurable Claude data retention** — control how long the original session log files are kept on disk, right from the plugin settings
- **In-app "What's new" popup** — after updating, a short summary of the latest changes appears once. Reopen it anytime via Command Palette → "Show what's new"

### v1.6.0 — August 2026

- **Multilingual UI** — English, German, and French. Language dropdown in Settings switches immediately without restart. French translation reviewed by a native speaker.
- **Settings button (⚙)** in the sidebar header — opens the plugin settings tab directly without navigating through the Obsidian menu
- **Rate limit auto-detection** — session and weekly limit hits are now read automatically from Claude Code's local JSONL files. No manual button needed. The plugin detects the exact moment a limit was reached and which type it was (session vs. weekly)
- **Dashboard: Rate limits section** — table of all detected limit events with the relevant token metric at the time of the hit (5h window for session limits, full billing-week total for weekly limits), plus empirical estimates for session and weekly limit thresholds derived from your own usage history
- **Dashboard: Weekly consumption chart** — 6-week bar chart aligned to Claude's billing week boundary (Sunday 18:00 → Sunday 18:00 Europe/Berlin), with visual highlight for weeks where the weekly limit was reached
- **Spike warning** — amber badge next to Today when daily consumption is ≥ 2× your personal 29-day average (active days only)
- **Last Action chips** — four colored chips (In / Out / C.Wr / C.Rd) replace the plain-text row in the Last Action section, consistent with the minibar color scheme throughout the sidebar
- **Collapsible sections** — all five time-range sections can be collapsed individually with a click. State persists across data refreshes
- **Window cleared indicator** — shows "Window cleared · full 5h available" in green when the 5h window is empty but activity was recorded in the past 6 hours
- **Bugfix** — zero-token entries are now filtered from the 5h window and no longer affect the countdown or display

### v1.5.0 — August 2026

- **Context sub-labels** under each section title — shows exactly what each time range covers at a glance ("Rolling window · counts toward rate limit", session start time, "Calendar day · since midnight")
- **← Back button** in the glossary header — returns to the data view without hunting for the ? button
- **Logarithmic minibar scale** — all four token types (Input, Output, C.Write, C.Read) stay visually readable even across large magnitude differences
- **Sticky header** — logo and buttons stay pinned when the panel is small or scrolled
- **Bugfix** — C.Write bar was invisible due to a missing CSS class (`.au-bar-purple`)
- **New glossary entry** — "The three time views" explains how Last 5 Hour Session, This Session, and Today are independent cuts through the same data
- **GitHub artifact attestations** — release assets are now cryptographically signed

### v1.4.1 — August 2026

- Redesigned logo header with SVG chart icon and gradient text
- Built-in glossary panel — toggle with the ? button, explains all token concepts and includes an approximate cost reference
- HTML dashboard — 30-day charts, model donut, top sessions table, cache efficiency analysis
- C.Write and C.Read split into separate rows throughout the sidebar
- 7-day stacked model distribution bar (Haiku / Sonnet / Opus / Fable)
- Help page at langeatn.de/media/token-usage/ (English and German, auto-detected)

### v1.0.0 – v1.0.2 — July 2026

- Initial release
- Live file watcher on active Claude Code session
- Token breakdown across Last Action, This Session, Today, 7 Days, 30 Days
- Fallback polling interval (configurable)
- Approved and listed in the Obsidian Community Plugin Directory

---

Built to answer a simple question:

**"Where did all my tokens actually go?"**
