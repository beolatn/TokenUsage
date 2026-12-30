'use strict';

var obsidian = require('obsidian');
// Node.js `fs` is required here because Claude Code's session data lives outside
// the Obsidian vault, at ~/.claude/projects/ (JSONL files).
// The Obsidian vault API only provides access to files inside the vault, so it
// cannot be used to read these session files. fs is used only for files in ~/.claude
// (and Claude Desktop's agent-mode logs): reading the logs and the rate-limit feed, writing
// Claude Code's cleanupPeriodDays setting on request and the plugin's own device ID file
// (see DEVICE_ID_PATH). All vault reads and writes go through the Obsidian API as expected.
const fs   = require('fs');
const path = require('path');
const os   = require('os');

// ── Constants ────────────────────────────────────────────────────
const VIEW_TYPE  = 'token-usage-view';
const CLAUDE_DIR = path.join(os.homedir(), '.claude', 'projects');
const HELP_URL   = 'https://www.langeatn.de/media/token-usage/';
const CLAUDE_SETTINGS_PATH   = path.join(os.homedir(), '.claude', 'settings.json');
const DEFAULT_RETENTION_DAYS = 30; // Anthropic's own default when cleanupPeriodDays is unset
// Optional feed of the OFFICIAL rate-limit percentages (09.10.2026). Claude Code keeps no local
// record of them, but hands them to a status line script on every refresh. A small user-installed
// status line (plus an optional scheduled poll) appends one JSON line per reading:
//   {"ts":<ms>,"h5":{"pct":71,"resets":<s>},"wk":{"pct":61,"resets":<s>}}
// When the file exists, the limits are anchored on these readings; without it the plugin falls
// back to its own estimates from observed limit hits, exactly as before.
const RATELIMIT_FEED_PATH    = path.join(os.homedir(), '.claude', 'ratelimit-log.jsonl');
// Device ID (2.7). Random, never the computer's name (promise in GitHub issue #4). It lives next to
// Claude Code's logs and not in the plugin settings: those sit inside the vault, and a vault synced
// between two computers would hand both the same ID. Logs and ID stay or go together, so a device
// never counts the same day twice under two IDs.
const DEVICE_ID_PATH         = path.join(os.homedir(), '.claude', 'token-usage-device.json');

// Claude Desktop "Agent Mode" (v1.8) — the desktop app runs Claude Code embedded and writes the
// exact same JSONL session format, but into its own isolated HOME instead of ~/.claude. Without
// this second source that usage is invisible to the plugin even though the data is right there.
// Layout below the anchor: <workspace>/<session>/local_<uuid>/.claude/projects/<cwd>/<id>.jsonl
const AGENT_MODE_DIRNAME = 'local-agent-mode-sessions';
// One-shot archive rebuild after adding the agent-mode source. Past archive files are treated as
// final (see _archiveDays), so days already archived would keep their old, too-low totals and the
// numbers would visibly drop again once such a day ages out of the live window. Bumping this tag
// re-writes every day still covered by live data, exactly once. See settings.archiveRebuildDone.
// Bumped for 2.1.0 (09.10.2026): two counting fixes change past days too. Responses written
// several times into the log were counted several times (now once), and subagent logs were never
// read (now included). Days older than the live window cannot be recomputed and keep their figures.
// Bumped for 2.6 (25.11.2026): archive files were named after the UTC date of local midnight, one
// day early east of UTC. The 2.6 run moves every older file to the local day it really holds
// (_migrateArchiveDates). Users who never ran 2.1.0 still get that rewrite as well.
const ARCHIVE_REBUILD_TAG    = '2.6.0-local-dates';
const ARCHIVE_REBUILD_TAG_21 = '2.1.0-dedup-subagents';

// Reads Claude Code's own retention window from ~/.claude/settings.json so the plugin's
// read depth matches what the user actually configured (v1.7). Falls back to Anthropic's
// documented default (30) if the file is missing, unreadable, or the value is invalid —
// never throws, never blocks a refresh.
function readCleanupPeriodDays() {
  try {
    if (!fs.existsSync(CLAUDE_SETTINGS_PATH)) return DEFAULT_RETENTION_DAYS;
    const raw = JSON.parse(fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8'));
    const val = raw && raw.cleanupPeriodDays;
    if (typeof val === 'number' && Number.isInteger(val) && val >= 1) return val;
    return DEFAULT_RETENTION_DAYS;
  } catch (e) {
    return DEFAULT_RETENTION_DAYS;
  }
}

// Writes cleanupPeriodDays into ~/.claude/settings.json (v1.7 Teil 2). Touches only that one
// key — every other field in the file is read back and preserved as-is. A .bak copy of the
// previous file content is written first (only if the file already existed), so a bad write
// or an unrelated Anthropic schema change can always be undone by hand. Returns true/false,
// never throws — the caller decides how to surface failure to the user.
function writeCleanupPeriodDays(days) {
  try {
    let settings = {};
    if (fs.existsSync(CLAUDE_SETTINGS_PATH)) {
      const raw = fs.readFileSync(CLAUDE_SETTINGS_PATH, 'utf8');
      fs.writeFileSync(CLAUDE_SETTINGS_PATH + '.bak', raw, 'utf8');
      settings = JSON.parse(raw);
    }
    settings.cleanupPeriodDays = days;
    fs.writeFileSync(CLAUDE_SETTINGS_PATH, JSON.stringify(settings, null, 2), 'utf8');
    return true;
  } catch (e) {
    return false;
  }
}

// Models are the THIRD colour role (v2.0), next to token types and status. Four distinct hues
// rather than one ramp (Björn, 30.09.2026): model colours only ever appear inside clearly
// bounded, separately labelled figures — the model bar and the stacked daily chart — so the
// collision with token colours that a ramp was meant to avoid does not actually arise, and
// four hues stay far more legible in a stacked bar than four steps of one colour would.
// Hues picked from Björn's reference image; deliberately no green, yellow or red among them,
// so they can never be mistaken for a traffic-light verdict.
// The ORDER matters and is not cosmetic: these same four hues fail colour-blindness
// separation in other arrangements (blue beside violet measures ΔE 5.6 for deuteranopia —
// effectively the same colour). In this order every adjacent pair clears the gates.
const MODEL_COLORS = {
  Haiku:  '#0D9488',   // Teal
  Sonnet: '#4A90E2',   // Blue
  Opus:   '#EC4899',   // Pink
  Fable:  '#A855F7',   // Violet
  Other:  '#6B7280',   // Neutral
};

const DEFAULT_SETTINGS = {
  refreshSeconds: 30,
  reportPath:     'Token Usage Report.md',
  vaultReportPath: 'Vault_Token_Usage_Projects.md',
  dashboardPath:  'Token Usage Dashboard.html',
  archivePath:    'Token Usage Archive',
  csvPath:        'Token Usage Exports',
  // 2.7: CSV format. 'intl' (comma, decimal point, the format up to 2.6.1) or 'excel-eu' (semicolon,
  // decimal comma), for Excel set to German, French, Italian or Spanish (Björn, 18.12.2026: the
  // international version comes first, with a setting to change it).
  csvFormat:      'intl',
  archiveEnabled: true,
  reportPeriodDays: 30,
  language:       'en',
  // 2.6.1: how numeric dates are shown, 'dmy' (day first, the format before 2.6.1), 'iso' or 'mdy'.
  dateFormat:     'dmy',
  // 2.7: 'full' (default, unchanged for everyone who sets nothing) or 'mini' (three rings only).
  // Deliberately not the old name sidebarMode, which may still sit in data.json from 1.x.
  sidebarView:    'full',
  // 2.7: vault-relative folders whose subfolders and notes form the project tree. Empty = no
  // project tree; the plugin then only suggests a folder (Björn, 14.12.2026), it assigns nothing.
  projectFolders: [],
  // sidebarMode removed in v2.0 — Classic is gone, NextGen is the only sidebar. The stale
  // 'classic'/'nextgen' value in existing users' data.json is simply ignored from here on;
  // no migration needed because nothing reads the field any more.
  // Tracks the last plugin version the user has seen the "What's new" popup for.
  // null = never recorded yet. See AnthropicUsagePlugin._maybeShowWhatsNew().
  lastSeenVersion: null,
  // Which one-shot archive rebuild has already run. null = none yet.
  // Compared against ARCHIVE_REBUILD_TAG in _archiveDays().
  archiveRebuildDone: null,
  // calendarVisible removed in v2.0 — the calendar has its own rail page, so there is nothing
  // to toggle. A leftover `true`/`false` in an existing data.json is simply ignored.
  // Weekly reset calibration (v2.0). Anthropic sets the weekly reset per account; `/usage` in
  // Claude Code reports yours. null = never calibrated, in which case the plugin falls back to
  // Sunday 18:00 local and says so, rather than pretending the default is your actual schedule.
  weeklyResetDay:    null,  // 0 = Sunday … 6 = Saturday
  weeklyResetHour:   null,  // local hour, 0–23
  weeklyResetSetAt:  null,  // ISO timestamp of the calibration, shown back to the user
  weeklyResetSource: null,  // 'feed' = official feed (2.5), 'auto' = weekly-limit message, 'manual' = user set it
  weeklyResetFrom:   null,  // timestamp of the hit or feed reading it was read from (feed/auto only)
  weeklyResetAt:     null,  // 2.5: one real reset instant in ms (feed/auto only), keeps the week UTC-exact
  // Per-day free-text notes on the activity calendar (v1.9), keyed by 'YYYY-MM-DD'. Purely
  // local, never read by anything else in the plugin — a personal annotation layer only.
  dailyComments: {},
};

// Logo SVG — TU monogram (v2.0, Björn's design). Replaces the old bar-chart icon, which was a
// generic analytics symbol; the monogram is an actual mark of its own and stays recognisable
// down to 16px, which the rail needs. The T carries the "good" green, the U runs warning-yellow
// into critical-red: the traffic light IS the brand, so the logo says what the plugin measures.
// Drawn as strokes rather than filled letterforms so it needs no font and scales cleanly.
// The monogram LEADS the lockup and the wordmark is secondary — that is the hierarchy in
// Björn's logo design (30.09.2026), where a large TU sits above a smaller "Token Usage".
// So the mark is deliberately about twice the height of the text beside it (24 × 14.7 against
// a 10px wordmark), not sized down to match it. The exact value is tuned so it sits inside the
// lockup's border with a little air rather than filling it edge to edge.
//
// The viewBox is trimmed to the drawing itself (0.4 2.6 23.3 14.3) rather than a round
// 0 0 24 20: with the stroke width counted in, the glyphs span y 2.6–16.9, so the round box
// carried 2.6 of padding above and 3.1 below — a built-in, uneven margin that tilted the mark
// against anything placed next to it.
//
// display:block matters. An SVG defaults to inline, and an inline box sits on a text baseline
// with descender space reserved underneath it — which silently pushes the mark upward inside
// its container. As a block it has no baseline of its own, so the flex centring is the only
// thing positioning it.
const LOGO_SVG = `<svg width="24" height="14.7" viewBox="0.4 2.6 23.3 14.3" fill="none" aria-hidden="true" style="flex-shrink:0;display:block">
  <defs>
    <linearGradient id="tuU" x1="14.3" y1="3" x2="22.3" y2="16" gradientUnits="userSpaceOnUse">
      <stop offset="0" stop-color="#FAB219"/>
      <stop offset="1" stop-color="#D03B3B"/>
    </linearGradient>
  </defs>
  <path d="M1.8 4 H10.8 M6.3 4 V15.5" stroke="#0CA30C" stroke-width="2.8" stroke-linecap="round"/>
  <path d="M14.3 4 V11.5 A4 4 0 0 0 22.3 11.5 V4" stroke="url(#tuU)" stroke-width="2.8" stroke-linecap="round"/>
</svg>`;

// Glossary entries shown in the help panel
const HELP_SECTIONS = [
  {
    title: 'Tokens',
    body:  'The unit Claude bills for. Every word, punctuation mark, and space in a message is split into tokens: roughly 4 characters or ¾ of a word each. Both your input AND Claude\'s response are counted separately.',
  },
  {
    title: 'Input & Output',
    body:  'Input = everything you send (message + conversation history + system prompt). Output = everything Claude writes back. Output tokens typically cost 3–5× more than input tokens.',
  },
  {
    title: 'C.Write: Cache Write',
    body:  'When Claude processes a long context for the first time, it stores ("writes") it into a prompt cache. There are two kinds, priced differently: a 5-minute cache write costs 1.25× the input price, a 1-hour cache write costs 2×. In my own logs about 90% of the cache writes from Claude Code on a subscription were the 1-hour kind, while subagents wrote 5-minute caches. Hover over the C.Write row to see the split for that period. Cache writes also count toward the 5-hour limit (see "What counts toward a limit").',
  },
  {
    title: 'C.Read: Cache Read',
    body:  'Any follow-up request that reuses the same cached context is served at a fraction of the input price: 0.1× on most models, 0.05× on Opus and Sonnet 5.5 and 5.6, 0.025× on Fable 5.1 and 5.2 (Anthropic pricing page, December 2026). A high C.Read value means you are working efficiently with the same material.',
  },
  {
    title: 'C.Write vs C.Read: what the ratio tells you',
    body:  'Reuse Factor = C.Read ÷ C.Write. High ratio → deep focus, same context across many requests. Low ratio → exploratory mode, constant context switches.\n\n≥ 8×  Deep focus: excellent cache return.\n3–8×  Balanced: focused work with some variety.\n1–3×  Exploratory: frequent new context.\n< 1×  Minimal reuse: mostly independent short sessions.',
  },
  {
    title: '5h Window',
    body:  'Anchored 5-hour window matching Claude\'s rate-limit period. It opens with your first message and runs exactly five hours. A new window only begins once that span has fully elapsed: windows are chained in fixed five-hour blocks; a pause in the middle of one does not start a fresh window, and working without a break does not keep one open past its five hours. It is not a rolling "last five hours". This is independent of the weekly reset: the weekly cap resets on its own schedule and does not force a new 5-hour window to start at the same time.\n"Claude 5h resets in: ~Xh Ym" counts down to the end of the open window.\n~ = approximation: session files are written after each response completes, not at session start. May lag 10–25 min. For the precise time, check Claude Code or claude.ai.',
  },
  {
    title: 'What counts toward a limit',
    // Rewritten 09.10.2026 (Björn): the old text said cache never counts and limits come from hits
    // only. Measurements against the official percentages contradict the first, the status line
    // feed changes the second. Same rewrite in all five languages.
    body:  'Anthropic enforces two limits and nothing else: the 5-hour window above, and a weekly cap that resets at a fixed weekday and hour. There is no daily limit, so the Today ring is not a quota (see "Today ring").\n\nInput and output tokens count. Cache is not free either: measurements against the official percentages (October 2026) indicate that cache writes clearly count and cache reads count a little. The figures in this plugin count input and output only.\n\nSince 2.5, Token Usage shows a percentage for a limit only when it comes from Anthropic, always with the time of the reading. That needs the feed, a small file with the official percentages (~/.claude/ratelimit-log.jsonl, setup on the help page). Between two readings the week is carried forward with your counted tokens and labelled "projected". The 5-hour window is not, because how fast it fills depends mostly on how much context a session carries, and the local logs cannot tell that reliably. Without the feed you see counted tokens, the time to the reset and the span at which your 5-hour window has filled up so far.',
  },
  {
    title: 'Today ring',
    body:  'There is no daily limit. Anthropic only limits the 5-hour window and the week. The Today ring compares what you have used today with your own average per active day, taken over every day Claude Code keeps on disk (your data retention setting), and shows it as a multiple: 2.0x means you are working twice as much as usual today, nothing more. That is why the ring stays grey: a busy day is a change in how you work, not a warning. How close you are to a limit is shown only by the rings for the 5-hour window and the week, and only with an official value.',
  },
  {
    title: 'Activity heatmap',
    body:  'The grid on the Today page covers your current billing week. One row per calendar day, one cell per two hours, twelve cells a day.\n\nIt spans eight rows, not seven: a week running from, say, Sunday 17:00 to the next Sunday 17:00 touches eight calendar dates, so the first and last rows are deliberately partial. Cells outside the window are drawn as empty outlines, which makes the boundary of your cycle visible.\n\nColour compares each cell with your own usual 2-hour block: the average of all 2-hour blocks with activity over the stored days (the figure is named under the grid). Low is under half of that, medium up to it, high up to twice, red more than twice. Up to 2.1 the cells were measured against an estimated 5-hour limit, which no longer exists. Shading within a band shows where inside it a cell sits.\n\nThree kinds of nothing are kept apart: outside the window (outline only), not yet reached (faint), and genuinely no activity (filled). Only the last one says anything about how your week went.\n\nBeside the grid, Active days counts the days of this billing week with any activity.',
  },
  {
    title: 'Exporting your data',
    body:  'Four CSV files: the vaults overview, the day-by-vault matrix, the key figures and the project tree. Two ways to get them, and they land in different places.\n\nReports page in the sidebar: the plugin writes the files into your vault, into the CSV folder set on that page. The same exports are in the command palette under "Export".\n\nCSV Export menu in the dashboard: the dashboard is a browser page, so it hands the file to your browser, and the browser decides where it goes, usually your Downloads folder. A web page cannot choose a target folder; that is a browser rule, not a missing feature.\n\nThe format on the Reports page applies to both. International (comma, decimal point) works everywhere. Excel, European (semicolon, decimal comma) is for Excel with German, French, Italian or Spanish settings, which otherwise puts everything into one column. Dates stay ISO in both. The project tree needs a project folder (see "Project tree"). Everything is generated locally, nothing is uploaded.',
  },
  {
    title: 'Weekly reset',
    body:  'The weekly limit resets at a fixed moment that differs per account. Everything week-shaped depends on it: the week ring, the forecast and the heatmap.\n\nYou normally do not have to set this. With the feed, the plugin takes the exact reset from the official reading. Without it, it reads the reset from the message Claude writes when you hit a weekly limit. Either way Settings shows a green check and where the value came from. Anthropic\'s reset is fixed in UTC, so its local clock time moves by an hour when daylight saving changes. Since 2.5 a detected reset follows that automatically. Until a reset has been detected, the plugin assumes Sunday 18:00 and says so.\n\nYou can set it by hand under Settings → Weekly reset. A manual setting wins and stays in local time: automatic detection will not overwrite it, it only confirms it.',
  },
  {
    title: 'The three time views',
    body:  'Three independent cuts through the same data: they do not nest automatically.\n\nLast 5 Hour Session: the anchored window described above. Counts toward your usage limit.\n\nThis Session: all entries with the current session ID, regardless of calendar date. A Claude Code session can span multiple days. If you started a session yesterday and are still in it today, This Session will show more tokens than Today. That is expected: the session accumulates across calendar boundaries.\n\nToday: calendar day since midnight, regardless of which session the tokens came from.\n\nThe sub-label under each title shows its exact scope at a glance. Full explanation at langeatn.de/media/token-usage/',
  },
  {
    title: 'Your limit hits and the span',
    body:  'Anthropic does not publish the limits in tokens. Up to 2.1, Token Usage estimated them from your own limit hits. I put that estimate next to the official percentages for eleven days in October 2026: for the 5-hour window it was off by 36 points on average, and when a window was officially full the ring stood anywhere between 61 and 217 percent. That is why there is no estimated limit any more.\n\nWhat stays is the span: the lowest and the highest token count (input + output, from the window start up to the hit) at which your 5-hour window has filled up so far. It shows how wide the range really is. With the feed the window start comes from Anthropic. Without it, it is rebuilt from your logs and can be a few minutes off if claude.ai or another device opened the window.',
  },
  {
    title: 'The sidebar',
    body:  'An icon rail on the left switches between five pages.\n\nOverview: three rings (5h window, today, this week), the activity heatmap for the current billing week, your last action, and the token breakdown. The rings for the 5-hour window and the week carry a percentage only when it comes from Anthropic, with the time of the reading. Without one they stay grey and show counted tokens and the time to the reset. The Today ring shows a multiple of your usual day. Everything here is from today or the current week; anything covering a longer span lives elsewhere by design.\n\nCalendar: the last two months as month grids.\n\nAnalytics: the 7-day and N-day summaries as colored KPI tiles with trend sparklines, the model distribution and, when there was one, a box for compaction. 7 days are today and the six days before; N is the report period.\n\nReports: dashboard, Markdown report, vaults report and CSV, each with its location in your vault and when it was last created. The report period and the CSV format are set here as well.\n\nSettings: the same settings as the Obsidian settings tab, without leaving the sidebar.\n\nIn the header: the arrow forces an immediate refresh, ⊟ switches to the mini view with only the three rings (⊞ switches back, as does Settings → Sidebar view), and ? opens this help.\n\nEach of Today\'s four token rows carries a compact verdict marker: a green dot when close to your own recent average, an amber arrow when running noticeably higher. The comparison window follows your Claude data retention setting, not a fixed number of days.',
  },
  {
    title: 'Activity calendar',
    body:  'The Calendar page in the icon rail shows the last two months side by side. Two rather than one, because at the start of a month a single grid would show only a handful of usable days and hide exactly the run-up you are looking for. The arrows move the pair further back, as far as the archive reaches; the calendar never goes into the future.\n\nEach past day carries a colored dot sized against your own recent daily average: green below average, amber around it, red for a spike (2x or more). Days with no activity have no dot. Click any day to add a private note: it is stored in the plugin settings, never in your session data.',
  },
  {
    title: 'Models',
    body:  'Haiku: fastest, cheapest, great for quick tasks.\nSonnet: balanced capability and cost.\nOpus: most capable in the Opus line.\nFable: Anthropic\'s most capable released model, highest cost.\n\nThe colored bar under the 7-day chart shows which model you actually used most in the last 7 days.',
  },
  {
    title: 'Sessions',
    body:  'Each Claude Code workspace project session has a unique ID. One session = one continuous conversation context. The dashboard Top Sessions table ranks sessions by total token volume across your configured read window (30 days by default).',
  },
  {
    title: 'Vault Token Usage Controlling',
    body:  'If you use Claude Code across more than one Obsidian vault (separate vaults per client, or a personal vault alongside a work vault), the HTML dashboard\'s Vaults tab breaks total token usage down by vault, and by sub-folder within a vault whenever your working directory changed during a session.\n\nEach vault gets its own row: total tokens, share of overall usage, active days, and first/last active day. A day-by-vault detail table shows the same breakdown per calendar day, and a standalone Vault_Token_Usage_Projects.md export (Reports page or Command Palette) is built for spreadsheets: useful for splitting costs across clients or projects when billing.\n\nVaults show where Claude Code was started. For tokens per project inside a vault, see "Project tree".',
  },
  {
    title: 'Sub-folder detail',
    body:  'The dashboard Vaults tab lists one row per vault by default. Tick "Show sub-folder detail" above the table to give every vault with sub-folder activity an expander: open it to see that vault\'s per-subfolder token split inline (label, tokens, share of the vault). Sorting still applies to the vault rows; the sub-rows stay grouped under their vault. The same breakdown is also in the Vault_Token_Usage_Projects.md export.',
  },
  {
    title: 'Project tree',
    body:  'Set a project folder (Settings → Project folder; Token Usage suggests one from your vault) and every subfolder and note in it becomes a project, as a tree down to the deepest subfolder. Each node shows its own tokens and the total including its subfolders. Without a project folder nothing is assigned.\n\nEach step Claude takes, one request to the API, goes to the folder it worked in: files written count before files read, and of those the deepest common folder wins. A step without a path, such as answer text, belongs where the step before it did. Steps that touch several projects at once show as Cross-project, work that cannot be placed as Unassigned, for example Claude Code started in a code folder outside your vault. Notes outside the folder join a project with tu-project: Name in their frontmatter. Folders you moved are found again by their name if exactly one folder of that name exists today.\n\nEverything that moves a project counts for it, research, reading and discussing as much as writing code or text. The dashboard also says what each placement rests on. Direct: Claude changed a file of the project in that step or carried on right after such a step, or you linked the project note in your prompt. From context: Claude read in the project, answered before touching a file, or the session works mainly in this project. These steps belong to the project just as fully, only the kind of evidence differs. Open: steps in several projects at once or without a file in your project folder. The direct share follows the way you work: hands-on work with many changes gives a high share, research and planning a lower one. Both count the same, both are your project. The column % of total in the table is the share of all tokens (or time) in the selected timeframe, subfolders included. Rows inside each other overlap, so only rows on the same level add up to the row above them.\n\nThe Projects tab of the dashboard shows the tree for 7 days, 30 days, All or Custom, by tokens or by the estimated time with Claude (the gaps under 15 minutes between log entries, always marked with ≈). The status comes from the project\'s folder note or from a note in the folder with type: project. The project tree CSV has the same figures. From your vault only file paths and the frontmatter fields status, type and tu-project are read, never the text of your notes. For the tree, only token counts and paths are kept from the logs, never what you wrote.',
  },
  {
    title: 'What is measured',
    body:  'This plugin reads what Claude Code writes to disk, so it covers every way you run Claude Code: in a terminal, inside Obsidian, in an editor like VS Code, and the agent mode built into the Claude desktop app. All of it lands in the same numbers.\n\nWhat it cannot show is ordinary chat: the conversations you have in the Claude desktop app or on claude.ai. Those never write token counts to your machine; the only usage signal available there is a rounded percentage of your current limit, not the actual token counts this plugin is built on.\n\nSo if a day feels busier than the figures suggest, that is usually the reason: your chat usage counts against the same plan limit, but leaves no local trace to measure. It is also one reason why the span of your limit hits is wide, and why only the official percentages say where you really stand.',
  },
  {
    title: 'Compaction',
    body:  'When a conversation gets long, Claude Code replaces its history with a summary: automatically, with /compact, or after a longer break. Writing that summary is a request of its own. Claude reads the whole conversation once more, mostly from the prompt cache, and writes a few thousand tokens of summary. Anthropic\'s documentation names compaction as one reason usage grows.\n\nClaude Code logs them in a separate file next to the session (subagents/model-calls). I only noticed that file with Claude Code 2.1.346, and Anthropic says little about it. Since 3.0 this plugin reads that file and counts compactions in every total, like any other request: 5-hour window, today, week, archive, dashboard. Analytics shows how many there were in the last 7 days and what they cost.\n\nAnthropic has not documented that file format. If it changes, the plugin counts nothing from it rather than guessing. Older compactions count as long as Claude Code still keeps their files.',
  },
  {
    title: 'Archive & long-term data',
    body:  'Claude Code deletes its own session files automatically: 30 days by default, or whatever you set under cleanupPeriodDays in Settings. Without a copy elsewhere, anything older than that is gone for good.\n\nThe archive solves this: every day you use Claude Code, the plugin writes a small summary file to Token Usage Archive/ in your vault: aggregated totals only, never your actual conversations. Every time you open Obsidian, it checks all the days still available and fills in any day that doesn\'t have a file yet, including gaps from being closed for a while.\n\nSince 3.0 every day file also keeps the tokens per hour, every 5-hour window, every limit hit and every official reading, so the Limits tab of the dashboard can still show them after Claude Code has deleted its logs. With a project folder set, it also keeps the tokens per folder for the Projects tab. With the feed, the official readings are copied unchanged into a Limits folder inside the archive. To tell computers apart, the project rows and these copies carry a random device ID from ~/.claude/token-usage-device.json, never the name of your computer.\n\nThe honest limit: the archive can only save what still exists at the moment you open the app. If Obsidian stays closed longer than your retention period, the days in between are gone before the plugin ever gets a chance to see them: no way around that without running continuously. Increase the retention (Settings → Claude data retention) if you open Obsidian less than daily, to give the plugin a wider safety margin.',
  },
  {
    title: 'Cost overview (approximate, USD)',
    body:  'Input:        ~$2 / 1M tokens (Sonnet 5.6)\nOutput:       ~$10 / 1M tokens\nCache Write:  ~$2.50 / 1M tokens (5 min), ~$4 (1 hour)\nCache Read:   ~$0.10 / 1M tokens (−95%)\n\nActual pricing depends on your plan and model. These figures illustrate why a high Reuse Factor reduces costs significantly.\n\nCost and limits are two different things, but cache is part of both: cache writes clearly count toward the limits and cache reads a little (see "What counts toward a limit"). An earlier version of this text said cache does not count at all. That was wrong and is corrected in 2.5.',
  },
];

// ── i18n ─────────────────────────────────────────────────────────

let _lang = 'en';

function t(key, ...args) {
  const s = STRINGS[_lang]?.[key] ?? STRINGS.en[key];
  return typeof s === 'function' ? s(...args) : (s !== undefined ? s : key);
}

const STRINGS = {
  en: {
    loading:          'Loading...',
    lastAction:       'Last Action',
    chipIn:           'In',
    chipOut:          'Out',
    chipCWr:          'C.Wr',
    chipCRd:          'C.Rd',
    startedYesterday: 'Started yesterday',
    startedDate:      (d) => `Started ${d}`,
    spansDays:        'spans multiple days',
    startedToday:     (t) => `Started today at ${t}`,
    thisSession:      'This Session',
    today:            'Today',
    calendarDay:      'Calendar day · since midnight',
    sevenDays:        '7 Days',
    thirtyDays:       (n) => `${n} Days`,
    periodDays:       (n) => `${n} days`,
    periodMonths:     (n) => `${n} months`,
    resetsIn:         (d) => `Claude 5h resets in: ~${d}`,
    glossaryTitle:    'Glossary & Concepts',
    glossarySub:      'What every value means and how they relate',
    helpLink:         '↗ Full documentation on langeatn.de',
    heatmapTitle:     'Activity Heatmap',
    heatmapCycle:     (range) => `Your billing week · ${range}`,
    timelineSub:      (v) => `One cell = 2 hours, measured against your usual 2-hour block (${v}, average of your active blocks). Red is more than twice that.`,
    heatLegendVhigh:  'Very high',
    heatLegendHigh:   'High',
    heatLegendMedium: 'Medium',
    heatLegendLow:    'Low',
    heatLegendEmpty:  'No activity',
    models:           'Models (last 7 days)',
    compactTitle:     'Compaction (last 7 days)',
    compactLine:      (n, c, cr) => `${n} ${n === 1 ? 'summary' : 'summaries'} · ${c} counted · ${cr} cache read`,
    compactTip:       (n, c, cr, cw) => `${n} compaction requests\nCounted (input + output): ${c}\nCache read: ${cr}\nCache write: ${cw}`,
    compactNote:      'Already included in every total. Summarizing a long conversation is a request of its own and counts toward your usage. More in the glossary (?) under "Compaction".',
    last5h:           'Current 5h Window',
    waiting:          'Waiting for next request...',
    anchoredWindow:   'Anchored window · counts toward rate limit',
    backBtn:          '← Back',
    spikeAvg:         (r) => `↑ ${r}× avg`,
    windowCleared:    'Window cleared · full 5h available',
    noData:           'Token Usage: No data yet.',
    reportCreated:    'Token Usage report created.',
    reportFailed:     'Report failed: ',
    vaultReportCreated: 'Vaults report created.',
    vaultReportFailed:  'Vault report failed: ',
    dashOpened:       'Dashboard opened in browser.',
    dashFailed:       'Dashboard failed: ',
    rowInput:         'Input',
    rowOutput:        'Output',
    rowCWrite:        'C.Write',
    cwSplitTip:       (h1, m5) => `Cache writes: ${h1} for 1 hour (2x input price), ${m5} for 5 minutes (1.25x)`,
    rowCRead:         'C.Read',
    settingLang:      'Language',
    settingLangDesc:  'Display language for the plugin UI. Takes effect immediately.',
    settingDateFormat:     'Date format',
    settingDateFormatDesc: 'How numeric dates are shown in the sidebar, the report and the dashboard. The report and the dashboard use it the next time they are created. Daily archive file names, frontmatter and CSV exports stay as they are.',
    dateFmtDmy: 'Day first',
    dateFmtIso: 'ISO 8601',
    dateFmtMdy: 'Month first',
    settingSidebarView:     'Sidebar view',
    settingSidebarViewDesc: 'Full view shows every page. Mini view shows only the three rings of "Right Now" (5h window, today, this week), for a sidebar shared with many other plugins. The small button in the sidebar header switches too.',
    sidebarFull: 'Full view',
    sidebarMini: 'Mini view',
    toMiniTip:   'Switch to mini view',
    toFullTip:   'Switch to full view',
    miniMenuTip: 'Dashboard, report and CSV export',
    settingRefresh:   'Auto-refresh interval (seconds)',
    settingRefreshDesc: 'Fallback polling interval. The file watcher picks up new Claude responses by itself, within 30 seconds at the latest. This is only the backup.',
    settingReport:    'Report path in vault',
    settingReportDesc: 'Vault-relative path: the file lives inside your vault folder, right alongside your notes, and is overwritten on every click. Use the button to open its location.',
    settingVaultReport:    'Vault report path in vault',
    settingVaultReportDesc: 'Vault-relative path for the per-vault usage breakdown: a separate file from the main report, handy to hand to clients as a usage/billing reference. Use the button to open its location.',
    settingDash:      'Dashboard path in vault',
    settingDashDesc:  'Vault-relative path: the file lives inside your vault folder, regenerated on every click and then opened in your default browser. Use the button to open its location.',
    settingArchive:        'Archive folder in vault',
    settingArchiveDesc:    'Vault-relative folder: lives inside your vault folder for daily usage summaries, one small Markdown file per day (aggregates only, never raw session content). Lets you keep long-term trends even after Claude Code deletes the original session files. Use the button to open its location.',
    activeDaysTitle:  'Active days',
    activeDaysSub:    'this billing week',
    csvBtnTitle:      'Export CSV files into your vault',
    csvMenuTarget:    (f) => `Writes into: ${f}`,
    csvMenuAll:       'All four files',
    csvMenuProjects:  'Vaults overview',
    csvMenuDaily:     'Daily detail',
    csvMenuKpis:      'Key figures',
    settingCsv:       'CSV export folder in vault',
    settingCsvDesc:   'Vault-relative folder for CSV exports. Run one of the "Export … CSV" commands from the command palette and the files land here. The Dashboard also offers the same exports, but those are browser downloads and go wherever your browser puts them: a web page cannot choose a folder.',
    settingProjects:     'Project folder',
    settingProjectsDesc: 'Vault-relative folder whose subfolders and notes are your projects, several separated by commas. Token Usage assigns the tokens of every step to the folder Claude worked in, as a tree down to the deepest subfolder. Only file paths and the frontmatter fields status, type and tu-project are read, never the text of your notes. Empty: no project tree.',
    settingProjectsHint: (f) => `Suggestion from your vault: ${f}`,
    settingProjectsUse:  'Use suggestion',
    csvNoData:        'No data to export yet: open the Token Usage sidebar first.',
    csvFolderFailed:  (f) => `Could not create the export folder: ${f}`,
    csvWritten:       (n, f) => `${n} CSV file(s) written to ${f}`,
    settingArchiveEnabled:     'Enable daily archive',
    settingArchiveEnabledDesc: 'Writes a daily summary file automatically. Turn off if you don\'t want the plugin creating files in your vault.',
    settingReportPeriod:     'Report period',
    settingReportPeriodDesc: 'How far back the dashboard and report look. Beyond your Claude data retention, this is filled in from the daily archive: recent days stay live, older ones come from Token Usage Archive/.',
    verdictHigh:      (d) => `Higher than your ${d}-day average for this type, worth a glance.`,
    verdictNormal:    (d) => `Close to your ${d}-day average for this type.`,
    tileTotal:        'Total',
    tileCalls:        'Calls',
    tileActiveDays:   'Active days',
    tileAvgPerDay:    'Avg / active day',
    railOverview:     'Overview',
    railAnalytics:    'Analytics',
    railCalendar:     'Calendar',
    railSettings:     'Settings',
    railReports:      'Reports',
    repIntro:         'Everything the plugin can write or open for you. Files in your vault are overwritten on every run.',
    repPeriodDesc:    'How far back the dashboard and the reports look. Also sets the longer tile group on Analytics. Older days come from the daily archive.',
    repDashTitle:     'Dashboard',
    repDashDesc:      'Charts and tables in your browser: limits, vaults, projects, sessions. A snapshot, built new each time you open it.',
    repDashBtn:       'Open dashboard',
    repReportTitle:   'Markdown report',
    repReportDesc:    'The key figures as a note in your vault, readable in Obsidian and easy to link.',
    repReportBtn:     'Create report',
    repVaultTitle:    'Vaults report',
    repVaultDesc:     'Tokens per vault and sub-folder as a note of its own, handy for billing several clients.',
    repVaultBtn:      'Create vaults report',
    repCsvTitle:      'CSV export',
    repCsvDesc:       'Tables for Excel or LibreOffice, written into a folder in your vault. The dashboard offers the same files as browser downloads.',
    repFile:          'File in vault',
    repFolder:        'Folder in vault',
    repNever:         'Not created yet',
    settingCsvFormat: 'Format',
    csvFormatIntl:    'International (comma, 1.5)',
    csvFormatEu:      'Excel, European (semicolon, 1,5)',
    repCsvFormatDesc: 'International works everywhere. Choose European if Excel puts everything into one column, as it does with German, French, Italian or Spanish settings.',
    csvMenuPtree:     'Project tree',
    settingMovedNote: 'Report period and the locations of dashboard, reports and CSV are now on the Reports page (icon in the rail).',
    repLast:          (w) => `Last created: ${w}`,
    settingReset:     'Weekly reset',
    settingResetDesc: 'One-off setup: run /usage in Claude Code, read when your weekly limit resets, and set it here. Anthropic assigns this per account: it is not the same for everyone. Until you do, the plugin assumes Sunday 18:00 and every week-based figure may be off.',
    settingResetAuto: (d) => `Detected automatically from your weekly-limit hit on ${d}, no setup needed. Change it below only if it looks wrong.`,
    settingResetFeed: (d) => `Taken from the official feed (reading of ${d}), exact to the minute and correct across daylight-saving changes: no setup needed. A value you set below replaces it only until it matches the feed again.`,
    settingResetDone: (d) => `Set manually on ${d}. Update it if your reset ever moves (for example after a daylight-saving change).`,
    calSun: 'Sunday', calMon: 'Monday', calTue: 'Tuesday', calWed: 'Wednesday',
    calThu: 'Thursday', calFri: 'Friday', calSat: 'Saturday',
    settingSource:    (p) => `Source: ${p}, no API key required.`,
    settingCleanup:     'Claude data retention (days)',
    settingCleanupDesc: 'Controls how long Claude Code keeps session files. Default: 30 days. For long-term controlling (cost trends, contract comparisons) recommended: 90–180 days. Writes directly to Claude Code\'s settings.json; a backup (.bak) is created automatically before each change.',
    settingPathsHeading: 'File locations',
    settingShowInFolder: 'Show in folder',
    settingShowInFolderFailed: 'Could not open the file manager for this path: ',
    cleanupSaved:  (n) => `Retention updated: Claude Code will now keep session files for ${n} days.`,
    cleanupFailed: 'Failed to update retention: ',
    archiveBackfilled: (n) => `Token Usage archived ${n} days of history.`,
    archiveDatesFixed: (n) => `Token Usage moved ${n} archive days to their correct date. They were filed one day too early until now.`,
    calPrev:          'Previous month',
    calNext:          'Next month',
    calNoteTitle:     (d) => `Note: ${d}`,
    calNotePlaceholder: 'Add a note about this day\'s usage (optional)...',
    calNoteSave:      'Save',
    calNoteDelete:    'Delete note',
    calNoteCancel:    'Cancel',
    calNoteAdd:       'Click to add a note',
    calNoteEdit:      'Click to edit note',
    limitPulseTitle:    'Right Now',
    limitPulse5h:       '5h Window',
    limitPulseToday:    'Today',
    limitPulseWeek:     'This Week',
    pulseRead:          (tm) => `as of ${tm}`,
    pulseSince:         (v) => `+${v} since`,
    pulseProjected:     'projected',
    pulseOfficialAt:    (p, tm) => `official ${p}% at ${tm}`,
    pulseSinceReset:    'projected since reset',
    pulseResetIn:       (v) => `resets in ${v}`,
    pulseNoReading5h:   'no reading in this window yet',
    pulseNoReadingWk:   'no reading this week yet',
    pulseNoFeed:        'no official value',
    pulseReached:       'limit reached',
    pulseUsual:         (x) => `${x}x your usual day`,
    pulseSpan:          (lo, hi, n) => `Your 5h window has filled up after ${lo} to ${hi} so far (${n} limit hits).`,
    pulseSpanOne:       (v) => `Your 5h window has filled up once so far, after ${v}.`,
    pulseSpanTipFeed:   'Counted input + output from the window start Anthropic reported up to each limit hit. How fast a window fills depends mostly on how much context a session carries.',
    pulseSpanTipLogs:   'Counted input + output from the window start rebuilt from your logs up to each limit hit. If claude.ai or another device opened the window, the start can be a few minutes off.',
    pulseFeedHint:      'Official percentages need the feed.',
    pulseFeedLink:      'How to set it up',
    pulseTip5h:         (p, tm, v) => `Official ${p}% at ${tm}. Within a window it can only rise, so it is a lower bound. Counted since: ${v}.`,
    pulseTipWkProjected: (p, tm, v, lim) => `Official ${p}% at ${tm}, carried forward with ${v} counted since, against the weekly limit the feed implies (~${lim}).`,
    pulseTipWkSinceReset: (lim) => `No reading since the weekly reset yet. Carried forward from 0% with last week's limit (~${lim}).`,
    pulseTipWkOfficial: (p, tm) => `Official ${p}% at ${tm}.`,
    pulseTipCounted:    'Counted: input and output. Anthropic also counts the context a session sends along, so percentage and tokens do not match directly.',
    pulseTipNoFeed:     'Counted tokens only. Token Usage shows a percentage for a limit only when it comes from Anthropic, via the feed.',
    pulseTipToday:      'Your usual day is your average per active day. Anthropic has no daily limit.',
    pulseMoreWeekly:    (n, p, tm) => `${n} weekly limit: ${p}% (official, as of ${tm})`,
    pulseMore:          (n, p, tm) => `${n}: ${p}% (official, as of ${tm})`,
    helpSections:     HELP_SECTIONS,
  },
  de: {
    loading:          'Laden...',
    lastAction:       'Letzte Aktion',
    chipIn:           'In',
    chipOut:          'Out',
    chipCWr:          'C.Wr',
    chipCRd:          'C.Rd',
    startedYesterday: 'Gestern begonnen',
    startedDate:      (d) => `Begonnen am ${d}`,
    spansDays:        'über mehrere Tage',
    startedToday:     (t) => `Heute begonnen um ${t}`,
    thisSession:      'Diese Session',
    today:            'Heute',
    calendarDay:      'Kalendertag · seit Mitternacht',
    sevenDays:        '7 Tage',
    thirtyDays:       (n) => `${n} Tage`,
    periodDays:       (n) => `${n} Tage`,
    periodMonths:     (n) => `${n} Monate`,
    resetsIn:         (d) => `Claude 5h-Fenster wird zurückgesetzt in: ~${d}`,
    glossaryTitle:    'Glossar & Konzepte',
    glossarySub:      'Was jeder Wert bedeutet und wie sie zusammenhängen',
    helpLink:         '↗ Vollständige Dokumentation auf langeatn.de',
    heatmapTitle:     'Aktivitäts-Heatmap',
    heatmapCycle:     (range) => `Dein Abrechnungszyklus · ${range}`,
    timelineSub:      (v) => `Eine Zelle = 2 Stunden, gemessen an deinem üblichen 2-Stunden-Block (${v}, Schnitt deiner aktiven Blöcke). Rot ist mehr als das Doppelte.`,
    heatLegendVhigh:  'Sehr hoch',
    heatLegendHigh:   'Hoch',
    heatLegendMedium: 'Mittel',
    heatLegendLow:    'Niedrig',
    heatLegendEmpty:  'Keine Aktivität',
    models:           'Modelle (in den letzten 7 Tagen)',
    compactTitle:     'Kompaktierung (in den letzten 7 Tagen)',
    compactLine:      (n, c, cr) => `${n} ${n === 1 ? 'Zusammenfassung' : 'Zusammenfassungen'} · ${c} gezählt · ${cr} Cache Read`,
    compactTip:       (n, c, cr, cw) => `${n} Kompaktierungsanfragen\nGezählt (Input + Output): ${c}\nCache Read: ${cr}\nCache Write: ${cw}`,
    compactNote:      'Ist in allen Summen schon enthalten. Ein langes Gespräch zusammenzufassen ist eine eigene Anfrage und zählt zu deiner Nutzung. Mehr im Glossar (?) unter „Kompaktierung".',
    last5h:           'Aktuelles 5-Stunden-Fenster',
    waiting:          'Warte auf nächste Anfrage...',
    anchoredWindow:   'Verankertes Fenster · zählt zum Rate-Limit',
    backBtn:          '← Zurück',
    spikeAvg:         (r) => `↑ ${r}× Ø`,
    noData:           'Token Usage: Noch keine Daten.',
    reportCreated:    'Token-Usage-Report erstellt.',
    reportFailed:     'Report fehlgeschlagen: ',
    vaultReportCreated: 'Vault-Report erstellt.',
    vaultReportFailed:  'Vault-Report fehlgeschlagen: ',
    windowCleared:    'Fenster zurückgesetzt · volle 5h verfügbar',
    dashOpened:       'Dashboard im Browser geöffnet.',
    dashFailed:       'Dashboard fehlgeschlagen: ',
    rowInput:         'Input',
    rowOutput:        'Output',
    rowCWrite:        'C.Write',
    cwSplitTip:       (h1, m5) => `Cache Writes: ${h1} für 1 Stunde (2x Input-Preis), ${m5} für 5 Minuten (1,25x)`,
    rowCRead:         'C.Read',
    settingLang:      'Sprache',
    settingLangDesc:  'Anzeigesprache für die Plugin-Oberfläche. Funktioniert ohne Neustart.',
    settingDateFormat:     'Datumsformat',
    settingDateFormatDesc: 'So erscheinen Datumsangaben in Ziffern in der Seitenleiste, im Report und im Dashboard. Report und Dashboard übernehmen es beim nächsten Erstellen. Dateinamen im täglichen Archiv, Frontmatter und CSV-Exporte bleiben unverändert.',
    dateFmtDmy: 'Tag zuerst',
    dateFmtIso: 'ISO 8601',
    dateFmtMdy: 'Monat zuerst',
    settingSidebarView:     'Seitenleiste',
    settingSidebarViewDesc: 'Die Vollansicht zeigt alle Seiten. Die Miniansicht zeigt nur die drei Ringe aus "Aktueller Stand" (5h-Fenster, heute, diese Woche), für eine Seitenleiste, die du dir mit vielen anderen Plugins teilst. Der kleine Knopf in der Kopfzeile der Seitenleiste schaltet ebenfalls um.',
    sidebarFull: 'Vollansicht',
    sidebarMini: 'Miniansicht',
    toMiniTip:   'Zur Miniansicht wechseln',
    toFullTip:   'Zur Vollansicht wechseln',
    miniMenuTip: 'Dashboard, Report und CSV-Export',
    settingRefresh:   'Automatisches Aktualisierungsintervall (in Sekunden)',
    settingRefreshDesc: 'Fallback-Abfrageintervall. Der Datei-Watcher erkennt neue Claude-Antworten von selbst, spätestens nach 30 Sekunden. Dies ist nur die Absicherung. Normalerweise muss hier nichts geändert werden.',
    settingReport:    'Report-Pfad im Vault',
    settingReportDesc: 'Vault-relativer Pfad: die Datei liegt in deinem Vault-Ordner, direkt neben deinen Notizen, und wird bei jeder erneuten Ausführung überschrieben. Über den Button öffnest du den Ablageort.',
    settingVaultReport:    'Vault-Report-Pfad im Vault',
    settingVaultReportDesc: 'Vault-relativer Pfad für die Aufschlüsselung nach Vault: eine eigene Datei getrennt vom Hauptreport, praktisch als Nutzungs-/Abrechnungsreferenz für Kunden. Über den Button öffnest du den Ablageort.',
    settingDash:      'Dashboard-Pfad im Vault',
    settingDashDesc:  'Vault-relativer Pfad: die Datei liegt in deinem Vault-Ordner, wird bei jeder Ausführung neu generiert und im Standardbrowser geöffnet. Über den Button öffnest du den Ablageort.',
    settingArchive:        'Archiv-Ordner im Vault',
    settingArchiveDesc:    'Vault-relativer Ordner: liegt in deinem Vault-Ordner, für tägliche Nutzungs-Zusammenfassungen, eine kleine Markdown-Datei pro Tag (nur Aggregate, nie Rohinhalte der Sessions). Ermöglicht Langzeit-Trends, auch nachdem Claude Code die ursprünglichen Session-Dateien gelöscht hat. Über den Button öffnest du den Ablageort.',
    activeDaysTitle:  'Aktive Tage',
    activeDaysSub:    'in dieser Abrechnungswoche',
    csvBtnTitle:      'CSV-Dateien in deinen Vault exportieren',
    csvMenuTarget:    (f) => `Schreibt nach: ${f}`,
    csvMenuAll:       'Alle vier Dateien',
    csvMenuProjects:  'Vault-Übersicht',
    csvMenuDaily:     'Tagesdetail',
    csvMenuKpis:      'Kennzahlen',
    settingCsv:       'CSV-Export-Ordner im Vault',
    settingCsvDesc:   'Vault-relativer Ordner für CSV-Exporte. Einen der "Export … CSV"-Befehle aus der Befehlspalette ausführen, dann landen die Dateien hier. Das Dashboard bietet dieselben Exporte ebenfalls an, das sind aber Browser-Downloads und landen dort, wo dein Browser sie ablegt: eine Webseite kann keinen Ordner wählen.',
    settingProjects:     'Projektordner',
    settingProjectsDesc: 'Vault-relativer Ordner, dessen Unterordner und Notizen deine Projekte sind, mehrere mit Komma getrennt. Token Usage ordnet die Tokens jedes Schritts dem Ordner zu, in dem Claude gearbeitet hat, als Baum bis zum tiefsten Unterordner. Gelesen werden nur Dateipfade und die Frontmatter-Felder status, type und tu-project, nie der Text deiner Notizen. Leer: kein Projektbaum.',
    settingProjectsHint: (f) => `Vorschlag aus deinem Vault: ${f}`,
    settingProjectsUse:  'Vorschlag übernehmen',
    csvNoData:        'Noch keine Daten zum Exportieren: öffne zuerst die Token-Usage-Seitenleiste.',
    csvFolderFailed:  (f) => `Export-Ordner konnte nicht angelegt werden: ${f}`,
    csvWritten:       (n, f) => `${n} CSV-Datei(en) geschrieben nach ${f}`,
    settingArchiveEnabled:     'Tägliches Archiv aktivieren',
    settingArchiveEnabledDesc: 'Schreibt automatisch eine tägliche Zusammenfassungsdatei. Ausschalten, wenn das Plugin keine Dateien im Vault anlegen soll.',
    settingReportPeriod:     'Berichtszeitraum',
    settingReportPeriodDesc: 'Wie weit Dashboard und Report zurückblicken. Über die eingestellte Claude-Datenaufbewahrung hinaus wird aus dem täglichen Archiv aufgefüllt: aktuelle Tage bleiben live, ältere kommen aus Token Usage Archive/.',
    verdictHigh:      (d) => `Höher als dein ${d}-Tage-Durchschnitt für diesen Typ, einen Blick wert.`,
    verdictNormal:    (d) => `Nahe an deinem ${d}-Tage-Durchschnitt für diesen Typ.`,
    tileTotal:        'Gesamt',
    tileCalls:        'Aufrufe',
    tileActiveDays:   'Aktive Tage',
    tileAvgPerDay:    'Ø / aktivem Tag',
    railOverview:     'Übersicht',
    railAnalytics:    'Auswertung',
    railCalendar:     'Kalender',
    railSettings:     'Einstellungen',
    railReports:      'Reports',
    repIntro:         'Alles, was das Plugin für dich schreiben oder öffnen kann. Dateien im Vault werden bei jedem Lauf überschrieben.',
    repPeriodDesc:    'Wie weit Dashboard und Reports zurückblicken. Bestimmt auch die längere Kachelgruppe auf der Seite Auswertung. Ältere Tage kommen aus dem Tagesarchiv.',
    repDashTitle:     'Dashboard',
    repDashDesc:      'Diagramme und Tabellen im Browser: Limits, Vaults, Projekte, Sessions. Eine Momentaufnahme, bei jedem Öffnen neu gebaut.',
    repDashBtn:       'Dashboard öffnen',
    repReportTitle:   'Markdown-Report',
    repReportDesc:    'Die wichtigsten Zahlen als Notiz im Vault, lesbar in Obsidian und leicht zu verlinken.',
    repReportBtn:     'Report erstellen',
    repVaultTitle:    'Vault-Report',
    repVaultDesc:     'Tokens je Vault und Unterordner als eigene Notiz, praktisch für die Abrechnung mehrerer Kunden.',
    repVaultBtn:      'Vault-Report erstellen',
    repCsvTitle:      'CSV-Export',
    repCsvDesc:       'Tabellen für Excel oder LibreOffice, geschrieben in einen Ordner im Vault. Das Dashboard bietet dieselben Dateien als Browser-Download.',
    repFile:          'Datei im Vault',
    repFolder:        'Ordner im Vault',
    repNever:         'Noch nicht erstellt',
    settingCsvFormat: 'Format',
    csvFormatIntl:    'International (Komma, 1.5)',
    csvFormatEu:      'Excel europäisch (Semikolon, 1,5)',
    repCsvFormatDesc: 'International funktioniert überall. Europäisch wählen, wenn Excel alles in eine Spalte packt, wie bei deutscher, französischer, italienischer oder spanischer Einstellung.',
    csvMenuPtree:     'Projektbaum',
    settingMovedNote: 'Berichtszeitraum und die Speicherorte von Dashboard, Reports und CSV stehen jetzt auf der Seite Reports (Symbol in der Leiste).',
    repLast:          (w) => `Zuletzt erstellt: ${w}`,
    settingReset:     'Wöchentlicher Reset',
    settingResetDesc: 'Einmalige Einrichtung: Führe /usage in Claude Code aus, lies ab, wann dein Wochenlimit zurückgesetzt wird, und trag es hier ein. Anthropic legt das pro Konto fest: es ist nicht für alle gleich. Bis dahin nimmt das Plugin Sonntag 18:00 an, und jede wochenbezogene Zahl kann daneben liegen.',
    settingResetAuto: (d) => `Automatisch erkannt aus deinem Wochenlimit-Treffer vom ${d}, keine Einrichtung nötig. Nur ändern, falls es falsch aussieht.`,
    settingResetFeed: (d) => `Aus dem offiziellen Feed übernommen (Ablesung vom ${d}), minutengenau und auch nach einer Zeitumstellung richtig: keine Einrichtung nötig. Ein Wert, den du unten setzt, gilt, bis er wieder zum Feed passt.`,
    settingResetDone: (d) => `Am ${d} manuell gesetzt. Anpassen, falls sich dein Reset verschiebt (etwa nach einer Zeitumstellung).`,
    calSun: 'Sonntag', calMon: 'Montag', calTue: 'Dienstag', calWed: 'Mittwoch',
    calThu: 'Donnerstag', calFri: 'Freitag', calSat: 'Samstag',
    settingSource:    (p) => `Quelle: ${p}, kein API-Schlüssel erforderlich.`,
    settingCleanup:     'Claude-Datenaufbewahrung (Tage)',
    settingCleanupDesc: 'Steuert wie lange Claude Code Session-Dateien behält. Standard: 30 Tage. Für Langzeit-Controlling (Kostentrends, Vertragsvergleiche) empfohlen: 90–180 Tage. Schreibt direkt in Claude Codes settings.json; vor jeder Änderung wird automatisch ein Backup (.bak) angelegt.',
    settingPathsHeading: 'Speicherorte',
    settingShowInFolder: 'Im Explorer/Finder anzeigen',
    settingShowInFolderFailed: 'Konnte den Dateimanager für diesen Pfad nicht öffnen: ',
    cleanupSaved:  (n) => `Aufbewahrung aktualisiert: Claude Code behält Session-Dateien jetzt ${n} Tage.`,
    cleanupFailed: 'Aktualisierung fehlgeschlagen: ',
    archiveBackfilled: (n) => `Token Usage hat ${n} Tage Historie archiviert.`,
    archiveDatesFixed: (n) => `Token Usage hat ${n} Archivtage auf ihr richtiges Datum verschoben. Bisher standen sie einen Tag zu früh.`,
    calPrev:          'Vorheriger Monat',
    calNext:          'Nächster Monat',
    calNoteTitle:     (d) => `Notiz: ${d}`,
    calNotePlaceholder: 'Notiz zum Tagesverbrauch hinzufügen (optional)...',
    calNoteSave:      'Speichern',
    calNoteDelete:    'Notiz löschen',
    calNoteCancel:    'Abbrechen',
    calNoteAdd:       'Klicken, um eine Notiz hinzuzufügen',
    calNoteEdit:      'Klicken, um die Notiz zu bearbeiten',
    limitPulseTitle:    'Aktueller Stand',
    limitPulse5h:       '5h-Fenster',
    limitPulseToday:    'Heute',
    limitPulseWeek:     'Diese Woche',
    pulseRead:          (tm) => `Stand ${tm}`,
    pulseSince:         (v) => `+${v} seitdem`,
    pulseProjected:     'hochgerechnet',
    pulseOfficialAt:    (p, tm) => `offiziell ${p}% um ${tm}`,
    pulseSinceReset:    'hochgerechnet seit Reset',
    pulseResetIn:       (v) => `Reset in ${v}`,
    pulseNoReading5h:   'noch keine Ablesung in diesem Fenster',
    pulseNoReadingWk:   'noch keine Ablesung diese Woche',
    pulseNoFeed:        'kein offizieller Wert',
    pulseReached:       'Limit erreicht',
    pulseUsual:         (x) => `${x}x dein üblicher Tag`,
    pulseSpan:          (lo, hi, n) => `Bei dir war das 5h-Fenster bisher nach ${lo} bis ${hi} voll (${n} Limit-Treffer).`,
    pulseSpanOne:       (v) => `Bei dir war das 5h-Fenster bisher einmal voll, nach ${v}.`,
    pulseSpanTipFeed:   'Gezählt Input + Output vom Fensterstart laut Anthropic bis zum jeweiligen Limit-Treffer. Wie schnell ein Fenster voll ist, hängt vor allem davon ab, wie viel Kontext eine Sitzung mitschleppt.',
    pulseSpanTipLogs:   'Gezählt Input + Output vom Fensterstart, rekonstruiert aus deinen Logs, bis zum jeweiligen Limit-Treffer. Hat claude.ai oder ein anderes Gerät das Fenster geöffnet, kann der Start einige Minuten abweichen.',
    pulseFeedHint:      'Offizielle Prozente gibt es mit dem Feed.',
    pulseFeedLink:      'So richtest du ihn ein',
    pulseTip5h:         (p, tm, v) => `Offiziell ${p}% um ${tm}. Im Fenster kann der Wert nur steigen, er ist also eine Untergrenze. Seitdem gezählt: ${v}.`,
    pulseTipWkProjected: (p, tm, v, lim) => `Offiziell ${p}% um ${tm}, weitergerechnet mit ${v}, die seitdem gezählt wurden, gegen das Wochenlimit, das der Feed ergibt (~${lim}).`,
    pulseTipWkSinceReset: (lim) => `Seit dem Wochen-Reset noch keine Ablesung. Ab 0% hochgerechnet mit dem Limit der Vorwoche (~${lim}).`,
    pulseTipWkOfficial: (p, tm) => `Offiziell ${p}% um ${tm}.`,
    pulseTipCounted:    'Gezählt werden Input und Output. Den mitgeschickten Kontext rechnet Anthropic mit, deshalb passen Prozent und Tokens nicht direkt zusammen.',
    pulseTipNoFeed:     'Nur gezählte Tokens. Token Usage zeigt einen Prozentwert für ein Limit nur, wenn er von Anthropic kommt, über den Feed.',
    pulseTipToday:      'Dein üblicher Tag ist dein Schnitt pro aktivem Tag. Ein Tageslimit gibt es bei Anthropic nicht.',
    pulseMoreWeekly:    (n, p, tm) => `${n}-Wochenlimit: ${p}% (offiziell, Stand ${tm})`,
    pulseMore:          (n, p, tm) => `${n}: ${p}% (offiziell, Stand ${tm})`,
    helpSections: [
      {
        title: 'Token',
        body:  'Die Einheit, die Claude berechnet. Jedes Wort, Satzzeichen und Leerzeichen in einer Nachricht wird in Token aufgeteilt: etwa 4 Zeichen oder ¾ eines Wortes. Sowohl deine Eingabe ALS AUCH Claudes Antwort werden dabei separat gezählt.',
      },
      {
        title: 'Input & Output',
        body:  'Input = alles was du sendest (Nachricht + Gesprächsverlauf + System-Prompt). Output = alles was Claude zurückschreibt. Output-Tokens kosten typischerweise 3–5× mehr als Input-Tokens.',
      },
      {
        title: 'C.Write: Cache Write',
        body:  'Wenn Claude einen langen Kontext zum ersten Mal verarbeitet, speichert ("schreibt") er ihn in einen Prompt-Cache. Es gibt zwei Arten mit unterschiedlichem Preis: Ein 5-Minuten-Cache-Write kostet 1,25× des Input-Preises, ein 1-Stunden-Cache-Write 2×. In meinen eigenen Logs waren rund 90 % der Cache Writes von Claude Code im Abo die 1-Stunden-Art, Subagenten schrieben 5-Minuten-Caches. Fahr mit der Maus über die C.Write-Zeile, dann siehst du die Aufteilung für den Zeitraum. Cache Writes zählen außerdem auf das 5-Stunden-Limit (siehe "Was auf ein Limit einzahlt").',
      },
      {
        title: 'C.Read: Cache Read',
        body:  'Jede Folgeanfrage, die denselben gecachten Kontext wiederverwendet, kostet nur einen Bruchteil des Input-Preises: 0,1× bei den meisten Modellen, 0,05× bei Opus und Sonnet 5.5 und 5.6, 0,025× bei Fable 5.1 und 5.2 (Preisseite von Anthropic, Dezember 2026). Ein hoher C.Read-Wert bedeutet effizientes Arbeiten mit gleichbleibendem Material.',
      },
      {
        title: 'C.Write vs. C.Read: was das Verhältnis aussagt',
        body:  'Wiederverwendungsfaktor = C.Read ÷ C.Write. Hoher Faktor → Tiefenfokus, gleicher Kontext über viele Anfragen. Niedriger Faktor → Erkundungsmodus, häufige Kontextwechsel.\n\n≥ 8×  Tiefenfokus: ausgezeichnete Cache-Rendite.\n3–8×  Ausgewogen: fokussiertes Arbeiten mit etwas Abwechslung.\n1–3×  Erkundend: häufig neuer Kontext.\n< 1×  Minimale Wiederverwendung: meist unabhängige Kurzsessions.',
      },
      {
        title: '5-Stunden-Fenster',
        body:  'Ein verankertes 5-Stunden-Fenster passend zu Claudes Rate-Limit-Zeitraum. Es öffnet mit deiner ersten Nachricht und läuft dann exakt fünf Stunden. Ein neues Fenster beginnt erst, wenn diese Zeitspanne vollständig abgelaufen ist: die Fenster sind in festen Fünf-Stunden-Blöcken verkettet; eine Pause mittendrin startet kein neues, und durchgängiges Arbeiten hält eines nicht über seine fünf Stunden hinaus offen. Es ist kein gleitendes "die letzten fünf Stunden". Das ist unabhängig vom Wochen-Reset: Das Wochenlimit setzt sich nach seinem eigenen Zeitplan zurück und erzwingt dabei kein neues 5-Stunden-Fenster.\n"Claude 5h-Fenster wird zurückgesetzt in: ~Xh Ym" zählt bis zum Ende des offenen Fensters herunter.\n~ = Näherungswert: Session-Dateien werden nach jeder abgeschlossenen Antwort geschrieben, nicht beim Start. Kann 10–25 Min. verzögert sein. Den genauen Zeitpunkt findest du in Claude Code oder auf claude.ai.',
      },
      {
        title: 'Was auf ein Limit einzahlt',
        body:  'Anthropic setzt zwei Limits durch und sonst keins: das 5-Stunden-Fenster oben und ein Wochenlimit, das an einem festen Wochentag zu einer festen Uhrzeit zurückgesetzt wird. Ein Tageslimit gibt es nicht, der Heute-Ring ist deshalb kein Kontingent (siehe "Der Heute-Ring").\n\nInput- und Output-Tokens zählen. Cache ist aber nicht umsonst: Messungen gegen die offiziellen Prozentwerte (Oktober 2026) deuten darauf hin, dass Cache Writes deutlich mitzählen und Cache Reads ein wenig. Die Zahlen im Plugin zählen nur Input und Output.\n\nSeit 2.5 zeigt Token Usage einen Prozentwert für ein Limit nur, wenn er von Anthropic kommt, immer mit der Uhrzeit der Ablesung. Dafür brauchst du den Feed, eine kleine Datei mit den offiziellen Prozentwerten (~/.claude/ratelimit-log.jsonl, Anleitung in der Hilfe). Zwischen zwei Ablesungen wird die Woche mit deinen gezählten Tokens weitergerechnet und als "hochgerechnet" gekennzeichnet. Das 5-Stunden-Fenster nicht: Wie schnell es voll ist, hängt vor allem davon ab, wie viel Kontext eine Sitzung mitschleppt, und das lässt sich aus den lokalen Logs nicht verlässlich ablesen. Ohne Feed siehst du gezählte Tokens, die Zeit bis zum Reset und die Spanne, in der dein 5-Stunden-Fenster bisher voll war.',
      },
      {
        title: 'Der Heute-Ring',
        body:  'Für den Tag gibt es kein Limit. Anthropic begrenzt nur das 5-Stunden-Fenster und die Woche. Der Heute-Ring vergleicht deinen heutigen Verbrauch mit deinem eigenen Schnitt pro aktivem Tag, gerechnet über alle Tage, die Claude Code aufbewahrt (deine Einstellung zur Datenaufbewahrung), und zeigt ihn als Vielfaches: 2,0x heißt, dass du heute doppelt so viel arbeitest wie sonst, mehr nicht. Deshalb bleibt der Ring grau: Ein voller Tag ist eine geänderte Arbeitsweise, keine Warnung. Wie nah du an einem Limit bist, zeigen nur die Ringe für das 5-Stunden-Fenster und die Woche, und nur mit offiziellem Wert.',
      },
      {
        title: 'Aktivitäts-Heatmap',
        body:  'Das Raster auf der Seite Heute zeigt deine laufende Abrechnungswoche. Eine Zeile je Kalendertag, eine Zelle je zwei Stunden, zwölf Zellen pro Tag.\n\nEs hat acht Zeilen, nicht sieben: Eine Woche von zum Beispiel Sonntag 17:00 bis zum nächsten Sonntag 17:00 berührt acht Kalendertage, die erste und die letzte Zeile sind deshalb bewusst Teiltage. Zellen außerhalb des Fensters sind nur als leere Rahmen gezeichnet, das macht die Grenze deines Zyklus sichtbar.\n\nDie Farbe vergleicht jede Zelle mit deinem eigenen üblichen 2-Stunden-Block: dem Schnitt aller 2-Stunden-Blöcke mit Aktivität über die gespeicherten Tage (der Wert steht unter dem Raster). Niedrig ist unter der Hälfte davon, mittel bis dahin, hoch bis zum Doppelten, rot mehr als das Doppelte. Bis 2.1 wurden die Zellen an einem geschätzten 5-Stunden-Limit gemessen, das es nicht mehr gibt. Die Tonabstufung innerhalb einer Stufe zeigt, wo darin ein Wert sitzt.\n\nDrei Arten von Nichts bleiben getrennt: außerhalb des Fensters (nur Rahmen), noch nicht erreicht (blass) und wirklich keine Aktivität (gefüllt). Nur das Letzte sagt etwas darüber aus, wie deine Woche lief.\n\nNeben dem Raster zählt "Aktive Tage" die Tage dieser Abrechnungswoche mit Aktivität.',
      },
      {
        title: 'Daten exportieren',
        body:  'Vier CSV-Dateien: die Vault-Übersicht, die Tag-mal-Vault-Matrix, die Kennzahlen und der Projektbaum. Zwei Wege dorthin, und sie landen an verschiedenen Orten.\n\nSeite Reports in der Seitenleiste: Das Plugin schreibt die Dateien in deinen Vault, in den CSV-Ordner, der auf dieser Seite steht. Dieselben Exporte liegen in der Befehlspalette unter "Export".\n\nCSV-Export-Menü im Dashboard: Das Dashboard ist eine Browser-Seite, übergibt die Datei also dem Browser, und der entscheidet über den Ablageort, üblicherweise dein Download-Ordner. Eine Webseite kann keinen Zielordner wählen; das ist eine Browser-Regel, keine fehlende Funktion.\n\nDas Format auf der Seite Reports gilt für beide Wege. International (Komma, Dezimalpunkt) funktioniert überall. Excel europäisch (Semikolon, Dezimalkomma) ist für Excel mit deutscher, französischer, italienischer oder spanischer Einstellung, das sonst alles in eine Spalte schreibt. Datumsangaben bleiben in beiden ISO. Der Projektbaum braucht einen Projektordner (siehe "Projektbaum"). Alles entsteht lokal, nichts wird hochgeladen.',
      },
      {
        title: 'Wöchentlicher Reset',
        body:  'Das Wochenlimit wird zu einem festen Zeitpunkt zurückgesetzt, je Konto unterschiedlich. Alles Wochenbezogene hängt daran: der Wochen-Ring, die Prognose und die Heatmap.\n\nNormalerweise musst du hier nichts einstellen. Mit Feed übernimmt das Plugin den genauen Reset aus der offiziellen Ablesung. Ohne Feed liest es ihn aus der Meldung, die Claude bei einem Wochenlimit-Treffer schreibt. In beiden Fällen zeigen die Einstellungen einen grünen Haken und woher der Wert stammt. Der Reset von Anthropic liegt fest in UTC, seine Ortszeit verschiebt sich deshalb bei der Zeitumstellung um eine Stunde. Seit 2.5 folgt ein erkannter Reset dem automatisch. Solange noch kein Reset erkannt wurde, nimmt das Plugin Sonntag 18:00 an und sagt das auch.\n\nVon Hand geht es unter Settings → Wöchentlicher Reset. Eine manuelle Einstellung gewinnt und bleibt in Ortszeit: Die automatische Erkennung überschreibt sie nicht, sie bestätigt sie nur.',
      },
      {
        title: 'Die drei unterschiedlichen Zeitansichten in der Übersicht',
        body:  'Es gibt drei unabhängige Ausschnitte aus denselben Daten: sie sind nicht automatisch ineinander verschachtelt.\n\nDie Letzte 5-Stunden-Session: das verankerte Fenster von oben. Zählt zu deinem Nutzungslimit.\n\nDiese Session: alle Einträge mit der aktuellen Session-ID, unabhängig vom Kalenderdatum. Eine Claude Code Session kann mehrere Tage umfassen. Wenn du eine Session gestern begonnen hast und heute noch darin weiterarbeitest, zeigt "Diese Session" mehr Tokens als "Heute". Das ist so gewollt und designt: die Session akkumuliert über Kalendergrenzen hinweg.\n\nHeute: Kalendertag seit Mitternacht, unabhängig davon, aus welcher Session die Token stammen.\n\nDie Beschreibung unter jedem Titel zeigt den genauen Geltungsbereich auf einen Blick. Du findest eine vollständige Erklärung auf langeatn.de/media/token-usage/',
      },
      {
        title: 'Deine Limit-Treffer und die Spanne',
        body:  'Anthropic veröffentlicht die Limits nicht in Tokens. Bis 2.1 hat Token Usage sie aus deinen eigenen Limit-Treffern geschätzt. Ich habe diese Schätzung im Oktober 2026 elf Tage lang gegen die offiziellen Prozentwerte gelegt: Beim 5-Stunden-Fenster lag sie im Schnitt 36 Punkte daneben, und in dem Moment, in dem ein Fenster offiziell voll war, stand der Ring irgendwo zwischen 61 und 217 Prozent. Deshalb gibt es kein geschätztes Limit mehr.\n\nGeblieben ist die Spanne: die niedrigste und die höchste Tokenzahl (Input + Output, vom Fensterstart bis zum Treffer), bei der dein 5-Stunden-Fenster bisher voll war. Sie zeigt, wie breit der Bereich wirklich ist. Mit Feed kommt der Fensterstart von Anthropic. Ohne Feed wird er aus deinen Logs rekonstruiert und kann um einige Minuten abweichen, wenn claude.ai oder ein anderes Gerät das Fenster geöffnet hat.',
      },
      {
        title: 'Die Seitenleiste',
        body:  'Eine Icon-Leiste links wechselt zwischen fünf Seiten.\n\nÜbersicht: drei Ringe (5h-Fenster, Heute, diese Woche), die Aktivitäts-Heatmap der laufenden Abrechnungswoche, deine letzte Aktion und die Token-Aufschlüsselung. Die Ringe für das 5-Stunden-Fenster und die Woche tragen einen Prozentwert nur, wenn er von Anthropic kommt, mit der Uhrzeit der Ablesung. Ohne bleiben sie grau und zeigen gezählte Tokens und die Zeit bis zum Reset. Der Heute-Ring zeigt ein Vielfaches deines üblichen Tages. Alles hier stammt von heute oder aus der laufenden Woche; alles mit längerem Zeitraum liegt bewusst woanders.\n\nKalender: die letzten zwei Monate als Monatsraster.\n\nAuswertung: die 7-Tage- und N-Tage-Zusammenfassungen als farbige KPI-Kacheln mit Trend-Sparklines, die Modellverteilung und, wenn es eine gab, ein Kasten zur Kompaktierung. 7 Tage sind heute und die sechs Tage davor, N ist der Berichtszeitraum.\n\nReports: Dashboard, Markdown-Report, Vault-Report und CSV, jeweils mit dem Ort in deinem Vault und dem Zeitpunkt der letzten Erstellung. Berichtszeitraum und CSV-Format stellst du ebenfalls hier ein.\n\nEinstellungen: dieselben Einstellungen wie im Obsidian-Einstellungstab, ohne die Seitenleiste zu verlassen.\n\nIm Kopfbereich: Der Pfeil aktualisiert sofort, ⊟ schaltet in die Miniansicht mit nur den drei Ringen (⊞ schaltet zurück, ebenso Einstellungen → Seitenleiste), und ? öffnet diese Hilfe.\n\nJede der vier Token-Zeilen im Heute-Bereich trägt eine kompakte Verdict-Markierung: ein grüner Punkt, wenn der Wert nahe an deinem eigenen aktuellen Durchschnitt liegt, ein gelber Pfeil, wenn er deutlich darüber liegt. Das Vergleichsfenster richtet sich nach deiner eingestellten Claude-Datenaufbewahrung, nicht nach einer festen Anzahl Tage.',
      },
      {
        title: 'Aktivitätskalender',
        body:  'Die Kalender-Seite in der Icon-Leiste zeigt die letzten zwei Monate untereinander. Zwei statt einem, weil ein einzelnes Raster am Monatsanfang nur eine Handvoll brauchbarer Tage zeigt und genau den Anlauf verbirgt, den man dort sucht. Die Pfeile verschieben das Paar weiter zurück, so weit das Archiv reicht; in die Zukunft geht der Kalender nie.\n\nJeder vergangene Tag trägt einen farbigen Punkt, gewichtet gegen deinen eigenen jüngsten Tagesdurchschnitt: grün darunter, gelb um den Schnitt herum, rot bei einem Ausschlag (2x oder mehr). Tage ohne Aktivität haben keinen Punkt. Ein Klick auf einen Tag legt eine private Notiz an: sie liegt in den Plugin-Einstellungen, nie in deinen Session-Daten.',
      },
      {
        title: 'Modelle',
        body:  'Haiku: schnellstes, günstigstes Modell, ideal für schnelle Aufgaben.\nSonnet: ausgewogenes Verhältnis aus Leistung und Kosten.\nOpus: leistungsstarkes Modell in der Opus-Linie.\nFable: Anthropics leistungsfähigstes veröffentlichtes Modell, höchste Kosten.\n\nDer farbige Balken unter dem 7-Tage-Diagramm zeigt, welches Modell du in den letzten 7 Tagen am häufigsten genutzt hast.',
      },
      {
        title: 'Sessions',
        body:  'Jede Claude Code Workspace-Projektsession hat eine eindeutige ID. Eine Session = ein kontinuierlicher Gesprächskontext. Die Top-Sessions-Tabelle im Dashboard ordnet Sessions nach dem Gesamt-Token-Volumen des eingestellten Lesezeitraums (standardmäßig 30 Tage).',
      },
      {
        title: 'Vault Token Usage Controlling',
        body:  'Wenn du Claude Code über mehr als ein Obsidian-Vault hinweg nutzt (getrennte Vaults pro Kunde, oder ein privates Vault neben einem Arbeits-Vault), schlüsselt der Reiter Vaults im HTML-Dashboard den gesamten Token-Verbrauch nach Vault auf, und innerhalb eines Vaults zusätzlich nach Unterordner, wann immer sich dein Arbeitsverzeichnis innerhalb einer Session geändert hat.\n\nJedes Vault bekommt eine eigene Zeile: Gesamt-Tokens, Anteil am Gesamtverbrauch, aktive Tage sowie erster und letzter aktiver Tag. Eine Tag-für-Vault-Detailtabelle zeigt dieselbe Aufschlüsselung pro Kalendertag, und ein eigenständiger Vault_Token_Usage_Projects.md-Export (Seite Reports oder Befehlspalette) ist für Tabellenkalkulationen gedacht: nützlich, um Kosten bei der Abrechnung auf Kunden oder Projekte aufzuteilen.\n\nVaults zeigen, wo Claude Code gestartet wurde. Für Tokens je Projekt innerhalb eines Vaults siehe "Projektbaum".',
      },
      {
        title: 'Unterordner-Detail',
        body:  'Der Reiter Vaults im Dashboard zeigt standardmäßig eine Zeile pro Vault. Setze oben über der Tabelle den Haken bei "Show sub-folder detail", dann bekommt jedes Vault mit Unterordner-Aktivität ein Aufklapp-Symbol: geöffnet zeigt es die Token-Aufteilung nach Unterordner direkt in der Tabelle (Bezeichnung, Tokens, Anteil am Vault). Die Sortierung wirkt weiterhin nur auf die Vault-Zeilen; die Unterzeilen bleiben unter ihrem Vault gruppiert. Dieselbe Aufschlüsselung steht auch im Vault_Token_Usage_Projects.md-Export.',
      },
      {
        title: 'Projektbaum',
        body:  'Setze einen Projektordner (Einstellungen → Projektordner, Token Usage schlägt einen aus deinem Vault vor), und jeder Unterordner und jede Notiz darin wird ein Projekt, als Baum bis zum tiefsten Unterordner. Jeder Knoten zeigt seine eigenen Tokens und die Summe mit allen Unterordnern. Ohne Projektordner wird nichts zugeordnet.\n\nJeder Schritt von Claude, also jede Anfrage an die API, geht an den Ordner, in dem er gearbeitet hat: Geschriebene Dateien zählen vor gelesenen, und von ihnen gewinnt der tiefste gemeinsame Ordner. Ein Schritt ohne Pfad, etwa Antworttext, gehört dorthin, wo der Schritt davor hingehörte. Schritte, die mehrere Projekte zugleich anfassen, stehen unter Cross-project, Arbeit, die sich nicht zuordnen lässt, unter Unassigned, zum Beispiel wenn Claude Code in einem Code-Ordner außerhalb deines Vaults gestartet wurde. Notizen außerhalb des Ordners kommen mit tu-project: Name im Frontmatter zu einem Projekt. Verschobene Ordner werden über ihren Namen wiedergefunden, wenn es heute genau einen Ordner mit diesem Namen gibt.\n\nAlles, was ein Projekt voranbringt, zählt für das Projekt, Recherche, Lesen und Besprechen genauso wie Code oder Text schreiben. Das Dashboard sagt zusätzlich, worauf jede Zuordnung beruht. Direct: Claude hat in diesem Schritt eine Datei des Projekts geändert oder direkt nach so einem Schritt weitergearbeitet, oder du hast die Projektnotiz in deine Frage gelegt. From context: Claude hat im Projekt gelesen, vor dem ersten Dateizugriff geantwortet, oder die Sitzung arbeitet hauptsächlich in diesem Projekt. Diese Schritte gehören genauso voll zum Projekt, nur die Art des Belegs ist eine andere. Open: Schritte in mehreren Projekten zugleich oder ohne Datei in deinem Projektordner. Wie hoch der direkte Anteil ist, folgt deiner Arbeitsweise: Umsetzung mit vielen Änderungen ergibt einen hohen Anteil, Recherche und Planung einen niedrigeren. Beides zählt gleich, beides ist dein Projekt. Die Spalte % of total in der Tabelle ist der Anteil an allen Tokens (oder an der Zeit) im gewählten Zeitraum, Unterordner eingeschlossen. Zeilen, die ineinander stecken, überlappen sich, deshalb ergeben nur Zeilen derselben Ebene zusammen die Zeile darüber.\n\nDer Reiter Projects im Dashboard zeigt den Baum für 7 Tage, 30 Tage, alles oder Custom, nach Tokens oder nach der geschätzten Zeit mit Claude (die Abstände unter 15 Minuten zwischen Log-Einträgen, immer mit ≈ markiert). Der Status kommt aus der Ordnernotiz des Projekts oder aus einer Notiz im Ordner mit type: project. Die CSV Projektbaum hat dieselben Zahlen. Aus deinem Vault werden nur Dateipfade und die Frontmatter-Felder status, type und tu-project gelesen, nie der Text deiner Notizen. Aus den Logs bleiben für den Baum nur Tokenzahlen und Pfade, nie was du geschrieben hast.',
      },
      {
        title: 'Was gemessen wird',
        body:  'Dieses Plugin liest, was Claude Code auf die Festplatte schreibt. Damit ist jede Art erfasst, wie du Claude Code nutzt: im Terminal, in Obsidian, in einem Editor wie VS Code sowie im Agent-Modus der Claude-Desktop-App. All das fließt in dieselben Zahlen ein.\n\nNicht zeigen kann es den normalen Chat: also die Gespräche in der Claude-Desktop-App oder auf claude.ai. Dort werden keine Token-Werte auf deinem Rechner gespeichert; verfügbar ist dort nur ein gerundeter Prozentwert deiner aktuellen Auslastung, nicht die tatsächlichen Token-Zahlen, auf denen dieses Plugin aufbaut.\n\nWenn ein Tag also voller wirkt als die Zahlen vermuten lassen, ist das meist der Grund: Dein Chat-Verbrauch zählt auf dasselbe Limit, hinterlässt lokal aber keine messbare Spur. Das ist auch ein Grund, warum die Spanne deiner Limit-Treffer so breit ist und warum nur die offiziellen Prozentwerte sagen, wo du wirklich stehst.',
      },
      {
        title: 'Kompaktierung',
        body:  'Wird ein Gespräch lang, ersetzt Claude Code den Verlauf durch eine Zusammenfassung: automatisch, mit /compact oder nach einer längeren Pause. Diese Zusammenfassung zu schreiben ist eine eigene Anfrage. Claude liest das ganze Gespräch noch einmal, größtenteils aus dem Prompt-Cache, und schreibt einige tausend Tokens Zusammenfassung. Anthropics Dokumentation nennt die Kompaktierung als einen Grund, warum die Nutzung steigt.\n\nClaude Code legt sie in einer eigenen Datei neben der Session ab (subagents/model-calls). Bemerkt habe ich diese Datei erst mit Claude Code 2.1.346, und Anthropic gibt dazu wenig preis. Seit 3.0 liest dieses Plugin die Datei und zählt Kompaktierungen in jeder Summe mit, wie jede andere Anfrage: 5-Stunden-Fenster, heute, Woche, Archiv, Dashboard. Die Auswertung zeigt, wie viele es in den letzten 7 Tagen waren und was sie gekostet haben.\n\nAnthropic hat dieses Dateiformat nicht dokumentiert. Ändert es sich, zählt das Plugin daraus nichts, statt zu raten. Ältere Kompaktierungen zählen mit, solange Claude Code ihre Dateien noch aufbewahrt.',
      },
      {
        title: 'Archiv & Langzeit-Daten',
        body:  'Claude Code löscht seine eigenen Session-Dateien automatisch: standardmäßig nach 30 Tagen, oder nach dem was du unter cleanupPeriodDays in den Settings eingestellt hast. Ohne eine Kopie an anderer Stelle ist alles Ältere endgültig weg.\n\nDas Archiv löst das: an jedem Tag, an dem du Claude Code nutzt, schreibt das Plugin eine kleine Zusammenfassungsdatei nach Token Usage Archive/ in deinem Vault: nur aggregierte Summen, nie deine tatsächlichen Gespräche. Jedes Mal wenn du Obsidian öffnest, prüft es alle noch verfügbaren Tage und füllt jeden Tag nach, der noch keine Datei hat: auch Lücken durch eine Zeit, in der das Plugin nicht lief.\n\nSeit 3.0 behält jede Tagesdatei auch die Tokens je Stunde, jedes 5h-Fenster, jeden Limit-Treffer und jede offizielle Ablesung, damit der Reiter Limits im Dashboard sie auch dann noch zeigt, wenn Claude Code seine Logs gelöscht hat. Mit gesetztem Projektordner behält sie außerdem die Tokens je Ordner für den Reiter Projects. Mit Feed werden die offiziellen Ablesungen unverändert in einen Ordner Limits im Archiv kopiert. Um Rechner auseinanderzuhalten, tragen die Projektzeilen und diese Kopien eine zufällige Gerätekennung aus ~/.claude/token-usage-device.json, nie den Namen deines Rechners.\n\nDie ehrliche Grenze: das Archiv kann nur retten, was zum Zeitpunkt des Öffnens noch existiert. Bleibt Obsidian länger geschlossen als der eingestellte Aufbewahrungszeitraum, sind die dazwischenliegenden Tage bereits weg, bevor das Plugin überhaupt eine Chance hatte hinzuschauen: daran führt ohne durchgehenden Betrieb kein Weg vorbei. Erhöhe die Aufbewahrung (Settings → Claude data retention), wenn du Obsidian seltener als täglich öffnest, um dem Plugin mehr Sicherheitsspielraum zu geben.',
      },
      {
        title: 'Kostenübersicht (ungefähr, USD)',
        body:  'Input:        ~2 $ / 1M Token (Sonnet 5.6)\nOutput:       ~10 $ / 1M Token\nCache Write:  ~2,50 $ / 1M Token (5 Min.), ~4 $ (1 Std.)\nCache Read:   ~0,10 $ / 1M Token (−95 %)\n\nDie tatsächlichen Preise hängen von deinem Plan und Modell ab. Diese Werte verdeutlichen, warum ein hoher Wiederverwendungsfaktor die Kosten erheblich senkt.\n\nKosten und Limits sind zweierlei, aber Cache gehört zu beidem: Cache Writes zählen deutlich auf die Limits und Cache Reads ein wenig (siehe "Was auf ein Limit einzahlt"). Eine frühere Fassung dieses Textes sagte, Cache zähle gar nicht. Das war falsch und ist in 2.5 korrigiert.',
      },
    ],
  },
  fr: {
    loading:          'Chargement...',
    lastAction:       'Dernière action',
    chipIn:           'In',
    chipOut:          'Out',
    chipCWr:          'C.Wr',
    chipCRd:          'C.Rd',
    startedYesterday: 'Démarrée hier',
    startedDate:      (d) => `Démarrée le ${d}`,
    spansDays:        's\'étend sur plusieurs jours',
    startedToday:     (time) => `Démarrée aujourd'hui à ${time}`,
    thisSession:      'Cette session',
    today:            'Aujourd\'hui',
    calendarDay:      'Jour calendaire · depuis minuit',
    sevenDays:        '7 jours',
    thirtyDays:       (n) => `${n} jours`,
    periodDays:       (n) => `${n} jours`,
    periodMonths:     (n) => `${n} mois`,
    resetsIn:         (d) => `Réinitialisation des 5 h de Claude dans : ~${d}`,
    glossaryTitle:    'Glossaire et concepts',
    glossarySub:      'Ce que signifie chaque valeur et comment elles sont liées',
    helpLink:         '↗ Documentation complète sur langeatn.de',
    heatmapTitle:     "Carte d'activité",
    heatmapCycle:     (range) => `Votre cycle de facturation · ${range}`,
    timelineSub:      (v) => `Une case = 2 heures, mesurée par rapport à votre bloc habituel de 2 heures (${v}, moyenne de vos blocs actifs). Le rouge correspond à plus du double.`,
    heatLegendVhigh:  'Très élevé',
    heatLegendHigh:   'Élevé',
    heatLegendMedium: 'Moyen',
    heatLegendLow:    'Faible',
    heatLegendEmpty:  'Aucune activité',
    models:           'Modèles (7 derniers jours)',
    compactTitle:     'Compaction (7 derniers jours)',
    compactLine:      (n, c, cr) => `${n} ${n === 1 ? 'résumé' : 'résumés'} · ${c} comptés · ${cr} lus du cache`,
    compactTip:       (n, c, cr, cw) => `${n} requêtes de compaction\nComptés (entrée + sortie) : ${c}\nLecture du cache : ${cr}\nÉcriture du cache : ${cw}`,
    compactNote:      'Déjà inclus dans tous les totaux. Résumer une longue conversation est une requête à part entière et compte dans votre utilisation. Plus de détails dans le glossaire (?) sous « Compaction ».',
    last5h:           'Fenêtre de 5 h en cours',
    waiting:          'En attente de la prochaine requête...',
    anchoredWindow:   'Fenêtre ancrée · prise en compte dans la limite de débit',
    backBtn:          '← Retour',
    spikeAvg:         (r) => `↑ ${r}× moy.`,
    windowCleared:    'Fenêtre réinitialisée · 5 h entièrement disponibles',
    noData:           'Token Usage : pas encore de données.',
    reportCreated:    'Rapport Token Usage créé.',
    reportFailed:     'Échec du rapport : ',
    vaultReportCreated: 'Rapport des vaults créé.',
    vaultReportFailed:  'Échec du rapport vault : ',
    dashOpened:       'Tableau de bord ouvert dans le navigateur.',
    dashFailed:       'Échec du tableau de bord : ',
    rowInput:         'Input',
    rowOutput:        'Output',
    rowCWrite:        'C.Write',
    cwSplitTip:       (h1, m5) => `Écritures de cache : ${h1} pour 1 heure (2x le prix d’entrée), ${m5} pour 5 minutes (1,25x)`,
    rowCRead:         'C.Read',
    settingLang:      'Langue',
    settingLangDesc:  'Langue d\'affichage de l\'interface du plugin. Prend effet immédiatement.',
    settingDateFormat:     'Format de date',
    settingDateFormatDesc: 'Affichage des dates en chiffres dans la barre latérale, le rapport et le tableau de bord. Le rapport et le tableau de bord l\'appliquent à leur prochaine création. Les noms de fichiers de l\'archive quotidienne, le frontmatter et les exports CSV restent inchangés.',
    dateFmtDmy: 'Jour d\'abord',
    dateFmtIso: 'ISO 8601',
    dateFmtMdy: 'Mois d\'abord',
    settingSidebarView:     'Barre latérale',
    settingSidebarViewDesc: 'La vue complète affiche toutes les pages. La vue mini n\'affiche que les trois anneaux de « Situation actuelle » (fenêtre de 5 h, aujourd\'hui, cette semaine), pour une barre latérale partagée avec beaucoup d\'autres plugins. Le petit bouton dans l\'en-tête de la barre latérale bascule aussi.',
    sidebarFull: 'Vue complète',
    sidebarMini: 'Vue mini',
    toMiniTip:   'Passer à la vue mini',
    toFullTip:   'Passer à la vue complète',
    miniMenuTip: 'Tableau de bord, rapport et export CSV',
    settingRefresh:   'Intervalle d\'actualisation automatique (secondes)',
    settingRefreshDesc: 'Intervalle d\'interrogation de secours. La surveillance des fichiers détecte d\'elle-même les nouvelles réponses de Claude, au plus tard après 30 secondes. Ceci n\'est que la solution de secours.',
    settingReport:    'Chemin du rapport dans le vault',
    settingReportDesc: 'Chemin relatif au vault : le fichier se trouve dans votre dossier de vault, juste à côté de vos notes, et est remplacé à chaque clic. Utilisez le bouton pour ouvrir son emplacement.',
    settingVaultReport:    'Chemin du rapport vault dans le vault',
    settingVaultReportDesc: 'Chemin relatif au vault pour la répartition par vault : un fichier séparé du rapport principal, pratique à remettre aux clients comme référence d\'utilisation/de facturation. Utilisez le bouton pour ouvrir son emplacement.',
    settingDash:      'Chemin du tableau de bord dans le vault',
    settingDashDesc:  'Chemin relatif au vault : le fichier se trouve dans votre dossier de vault, régénéré à chaque clic puis ouvert dans votre navigateur par défaut. Utilisez le bouton pour ouvrir son emplacement.',
    settingArchive:        'Dossier d\'archive dans le vault',
    settingArchiveDesc:    'Dossier relatif au vault : se trouve dans votre dossier de vault, pour les résumés quotidiens d\'utilisation, un petit fichier Markdown par jour (agrégats uniquement, jamais le contenu brut des sessions). Permet de conserver les tendances à long terme même après la suppression des fichiers de session d\'origine par Claude Code. Utilisez le bouton pour ouvrir son emplacement.',
    activeDaysTitle:  'Jours actifs',
    activeDaysSub:    'cette semaine de facturation',
    csvBtnTitle:      'Exporter les fichiers CSV dans votre vault',
    csvMenuTarget:    (f) => `Écrit dans : ${f}`,
    csvMenuAll:       'Les quatre fichiers',
    csvMenuProjects:  'Vue des vaults',
    csvMenuDaily:     'Détail quotidien',
    csvMenuKpis:      'Indicateurs clés',
    settingCsv:       'Dossier d\'export CSV dans le vault',
    settingCsvDesc:   'Dossier relatif au vault pour les exports CSV. Lancez une des commandes « Export … CSV » depuis la palette de commandes et les fichiers arrivent ici. Le tableau de bord propose les mêmes exports, mais ce sont des téléchargements du navigateur : ils vont là où votre navigateur les place, une page web ne peut pas choisir un dossier.',
    settingProjects:     'Dossier des projets',
    settingProjectsDesc: 'Dossier relatif au vault dont les sous-dossiers et les notes sont vos projets, plusieurs séparés par des virgules. Token Usage attribue les tokens de chaque étape au dossier dans lequel Claude a travaillé, sous forme d\'arborescence jusqu\'au sous-dossier le plus profond. Seuls les chemins des fichiers et les champs de frontmatter status, type et tu-project sont lus, jamais le texte de vos notes. Vide : pas d\'arborescence de projets.',
    settingProjectsHint: (f) => `Suggestion tirée de votre vault : ${f}`,
    settingProjectsUse:  'Utiliser la suggestion',
    csvNoData:        'Aucune donnée à exporter pour le moment : ouvrez d\'abord la barre latérale Token Usage.',
    csvFolderFailed:  (f) => `Impossible de créer le dossier d'export : ${f}`,
    csvWritten:       (n, f) => `${n} fichier(s) CSV écrit(s) dans ${f}`,
    settingArchiveEnabled:     'Activer l\'archive quotidienne',
    settingArchiveEnabledDesc: 'Écrit automatiquement un fichier récapitulatif quotidien. Désactivez si vous ne souhaitez pas que le plugin crée des fichiers dans votre vault.',
    settingReportPeriod:     'Période du rapport',
    settingReportPeriodDesc: 'Jusqu\'où le tableau de bord et le rapport remontent. Au-delà de votre conservation des données Claude, la période est complétée depuis l\'archive quotidienne : les jours récents restent en direct, les plus anciens proviennent de Token Usage Archive/.',
    verdictHigh:      (d) => `Plus élevé que votre moyenne sur ${d} jours pour ce type, à surveiller.`,
    verdictNormal:    (d) => `Proche de votre moyenne sur ${d} jours pour ce type.`,
    tileTotal:        'Total',
    tileCalls:        'Appels',
    tileActiveDays:   'Jours actifs',
    tileAvgPerDay:    'Moy. / jour actif',
    railOverview:     'Aperçu',
    railAnalytics:    'Analyse',
    railCalendar:     'Calendrier',
    railSettings:     'Paramètres',
    railReports:      'Reports',
    repIntro:         'Tout ce que le plugin peut écrire ou ouvrir pour vous. Les fichiers du vault sont écrasés à chaque exécution.',
    repPeriodDesc:    'Jusqu\'où remontent le tableau de bord et les rapports. Règle aussi le groupe de tuiles le plus long sur la page Analyse. Les jours plus anciens viennent de l\'archive quotidienne.',
    repDashTitle:     'Tableau de bord',
    repDashDesc:      'Graphiques et tableaux dans votre navigateur : limites, vaults, projets, sessions. Un instantané, reconstruit à chaque ouverture.',
    repDashBtn:       'Ouvrir le tableau de bord',
    repReportTitle:   'Rapport Markdown',
    repReportDesc:    'Les chiffres clés sous forme de note dans votre vault, lisible dans Obsidian et facile à lier.',
    repReportBtn:     'Créer le rapport',
    repVaultTitle:    'Rapport des vaults',
    repVaultDesc:     'Les tokens par vault et sous-dossier dans une note à part, pratique pour facturer plusieurs clients.',
    repVaultBtn:      'Créer le rapport des vaults',
    repCsvTitle:      'Export CSV',
    repCsvDesc:       'Des tableaux pour Excel ou LibreOffice, écrits dans un dossier de votre vault. Le tableau de bord propose les mêmes fichiers en téléchargement.',
    repFile:          'Fichier dans le vault',
    repFolder:        'Dossier dans le vault',
    repNever:         'Pas encore créé',
    settingCsvFormat: 'Format',
    csvFormatIntl:    'International (virgule, 1.5)',
    csvFormatEu:      'Excel européen (point-virgule, 1,5)',
    repCsvFormatDesc: 'International fonctionne partout. Choisissez européen si Excel met tout dans une seule colonne, comme avec des réglages allemands, français, italiens ou espagnols.',
    csvMenuPtree:     'Arborescence des projets',
    settingMovedNote: 'La période du rapport et les emplacements du tableau de bord, des rapports et des CSV se trouvent maintenant sur la page Reports (icône dans la barre).',
    repLast:          (w) => `Dernière création : ${w}`,
    settingReset:     'Réinitialisation hebdomadaire',
    settingResetDesc: 'Configuration unique : lancez /usage dans Claude Code, relevez le moment où votre limite hebdomadaire est réinitialisée et indiquez-le ici. Anthropic le définit par compte : ce n\'est pas le même pour tout le monde. En attendant, le plugin suppose dimanche 18:00 et toute valeur hebdomadaire peut être fausse.',
    settingResetAuto: (d) => `Détecté automatiquement à partir de votre dépassement hebdomadaire du ${d}, aucune configuration requise. À modifier seulement si cela semble incorrect.`,
    settingResetFeed: (d) => `Repris du flux officiel (relevé du ${d}), exact à la minute et correct même après un changement d\'heure : aucune configuration requise. Une valeur réglée ci-dessous s\'applique jusqu\'à ce qu\'elle corresponde de nouveau au flux.`,
    settingResetDone: (d) => `Défini manuellement le ${d}. À mettre à jour si votre réinitialisation change (par exemple après un changement d\'heure).`,
    calSun: 'Dimanche', calMon: 'Lundi', calTue: 'Mardi', calWed: 'Mercredi',
    calThu: 'Jeudi', calFri: 'Vendredi', calSat: 'Samedi',
    settingSource:    (p) => `Source : ${p}, aucune clé API requise.`,
    settingCleanup:     'Conservation des données Claude (jours)',
    settingCleanupDesc: 'Détermine combien de temps Claude Code conserve les fichiers de session. Par défaut : 30 jours. Pour un suivi à long terme (tendances de coûts, comparaisons de contrats), recommandé : 90 à 180 jours. Écrit directement dans le fichier settings.json de Claude Code ; une sauvegarde (.bak) est créée automatiquement avant chaque modification.',
    settingPathsHeading: 'Emplacements des fichiers',
    settingShowInFolder: 'Afficher dans le dossier',
    settingShowInFolderFailed: 'Impossible d\'ouvrir le gestionnaire de fichiers pour ce chemin : ',
    cleanupSaved:  (n) => `Conservation mise à jour : Claude Code conservera les fichiers de session pendant ${n} jours.`,
    cleanupFailed: 'Échec de la mise à jour : ',
    archiveBackfilled: (n) => `Token Usage a archivé ${n} jours d'historique.`,
    archiveDatesFixed: (n) => `Token Usage a déplacé ${n} jours d'archive à leur bonne date. Jusqu'ici, ils étaient classés un jour trop tôt.`,
    calPrev:          'Mois précédent',
    calNext:          'Mois suivant',
    calNoteTitle:     (d) => `Note : ${d}`,
    calNotePlaceholder: 'Ajouter une note sur la consommation de ce jour (facultatif)...',
    calNoteSave:      'Enregistrer',
    calNoteDelete:    'Supprimer la note',
    calNoteCancel:    'Annuler',
    calNoteAdd:       'Cliquez pour ajouter une note',
    calNoteEdit:      'Cliquez pour modifier la note',
    limitPulseTitle:    'Situation actuelle',
    limitPulse5h:       'Fenêtre 5h',
    limitPulseToday:    'Aujourd\'hui',
    limitPulseWeek:     'Cette semaine',
    pulseRead:          (tm) => `relevé ${tm}`,
    pulseSince:         (v) => `+${v} depuis`,
    pulseProjected:     'extrapolé',
    pulseOfficialAt:    (p, tm) => `officiel ${p}% à ${tm}`,
    pulseSinceReset:    'extrapolé depuis la réinitialisation',
    pulseResetIn:       (v) => `réinitialisation dans ${v}`,
    pulseNoReading5h:   'pas encore de relevé dans cette fenêtre',
    pulseNoReadingWk:   'pas encore de relevé cette semaine',
    pulseNoFeed:        'pas de valeur officielle',
    pulseReached:       'limite atteinte',
    pulseUsual:         (x) => `${x}x votre journée habituelle`,
    pulseSpan:          (lo, hi, n) => `Jusqu'ici, votre fenêtre de 5h était pleine après ${lo} à ${hi} (${n} dépassements).`,
    pulseSpanOne:       (v) => `Jusqu'ici, votre fenêtre de 5h a été pleine une fois, après ${v}.`,
    pulseSpanTipFeed:   `Entrée + sortie comptées depuis le début de fenêtre indiqué par Anthropic jusqu'à chaque dépassement. La vitesse à laquelle une fenêtre se remplit dépend surtout du contexte qu'une session transporte.`,
    pulseSpanTipLogs:   `Entrée + sortie comptées depuis le début de fenêtre reconstitué à partir de vos journaux jusqu'à chaque dépassement. Si claude.ai ou un autre appareil a ouvert la fenêtre, le début peut différer de quelques minutes.`,
    pulseFeedHint:      'Les pourcentages officiels nécessitent le flux.',
    pulseFeedLink:      'Comment le configurer',
    pulseTip5h:         (p, tm, v) => `Officiel ${p}% à ${tm}. Dans une fenêtre, la valeur ne peut que monter : c'est donc un minimum. Compté depuis : ${v}.`,
    pulseTipWkProjected: (p, tm, v, lim) => `Officiel ${p}% à ${tm}, prolongé avec ${v} comptés depuis, par rapport à la limite hebdomadaire déduite du flux (~${lim}).`,
    pulseTipWkSinceReset: (lim) => `Aucun relevé depuis la réinitialisation hebdomadaire. Extrapolé à partir de 0% avec la limite de la semaine précédente (~${lim}).`,
    pulseTipWkOfficial: (p, tm) => `Officiel ${p}% à ${tm}.`,
    pulseTipCounted:    `Comptés : entrée et sortie. Anthropic compte aussi le contexte qu'une session envoie avec chaque requête, donc pourcentage et tokens ne correspondent pas directement.`,
    pulseTipNoFeed:     `Tokens comptés uniquement. Token Usage n'affiche un pourcentage de limite que s'il vient d'Anthropic, via le flux.`,
    pulseTipToday:      `Votre journée habituelle est votre moyenne par jour actif. Anthropic n'a pas de limite journalière.`,
    pulseMoreWeekly:    (n, p, tm) => `Limite hebdomadaire ${n} : ${p}% (officiel, relevé ${tm})`,
    pulseMore:          (n, p, tm) => `${n} : ${p}% (officiel, relevé ${tm})`,
    helpSections: [
      {
        title: 'Jetons',
        body:  'L\'unité facturée par Claude. Chaque mot, signe de ponctuation et espace d\'un message est divisé en jetons : environ 4 caractères ou ¾ de mot chacun. Votre saisie ET la réponse de Claude sont comptées séparément.',
      },
      {
        title: 'Input & Output',
        body:  'Input = tout ce que vous envoyez (message + historique de la conversation + prompt système). Output = tout ce que Claude renvoie. Les tokens Output coûtent généralement 3 à 5× plus cher que les tokens Input.',
      },
      {
        title: 'C.Write : Cache Write',
        body:  'Lorsque Claude traite un long contexte pour la première fois, il le stocke (« écrit ») dans un cache de prompt. Il en existe deux types, facturés différemment : une écriture de cache de 5 minutes coûte 1,25× le prix d\'Input, une écriture de cache d\'1 heure coûte 2×. Dans mes propres journaux, environ 90 % des écritures de cache de Claude Code sur un abonnement étaient du type 1 heure, tandis que les sous-agents écrivaient des caches de 5 minutes. Survolez la ligne C.Write pour voir la répartition sur la période. Les écritures de cache comptent aussi pour la limite de 5 heures (voir « Ce qui compte pour une limite »).',
      },
      {
        title: 'C.Read : Cache Read',
        body:  'Toute requête de suivi qui réutilise le même contexte mis en cache ne coûte qu\'une fraction du prix d\'Input : 0,1× sur la plupart des modèles, 0,05× sur Opus et Sonnet 5.5 et 5.6, 0,025× sur Fable 5.1 et 5.2 (page de tarifs d\'Anthropic, décembre 2026). Une valeur C.Read élevée indique que vous travaillez efficacement avec le même contenu.',
      },
      {
        title: 'C.Write vs C.Read : ce que le ratio indique',
        body:  'Facteur de réutilisation = C.Read ÷ C.Write. Ratio élevé → concentration approfondie, même contexte pour de nombreuses requêtes. Ratio faible → mode exploratoire, changements constants de contexte.\n\n≥ 8×  Concentration approfondie : excellent rendement du cache.\n3–8×  Équilibré : travail ciblé avec une certaine variété.\n1–3×  Exploratoire : nouveau contexte fréquent.\n< 1×  Réutilisation minimale : principalement de courtes sessions indépendantes.',
      },
      {
        title: 'Fenêtre de 5 h',
        body:  'Fenêtre ancrée de 5 heures correspondant à la période de limitation de débit de Claude. Elle s\'ouvre avec votre premier message et dure exactement cinq heures. Une nouvelle fenêtre ne commence qu\'une fois ce délai entièrement écoulé : les fenêtres s\'enchaînent par blocs fixes de cinq heures ; une pause au milieu n\'en déclenche pas une nouvelle, et travailler sans interruption n\'en maintient pas une ouverte au-delà de ses cinq heures. Ce n\'est pas une fenêtre glissante des « cinq dernières heures ». Ceci est indépendant de la réinitialisation hebdomadaire : le plafond hebdomadaire se réinitialise selon son propre calendrier et ne force pas le démarrage d\'une nouvelle fenêtre de 5 heures au même moment.\n« Réinitialisation des 5 h de Claude dans : ~Xh Ym » décompte jusqu\'à la fin de la fenêtre ouverte.\n~ = approximation : les fichiers de session sont écrits après la fin de chaque réponse, et non au début de la session. Un décalage de 10 à 25 min est possible. Pour l\'heure exacte, consultez Claude Code ou claude.ai.',
      },
      {
        title: 'Ce qui compte pour une limite',
        body:  'Anthropic applique deux limites et rien d\'autre : la fenêtre de 5 heures ci-dessus et une limite hebdomadaire qui se réinitialise à un jour et une heure fixes. Il n\'y a pas de limite journalière, l\'anneau Aujourd\'hui n\'est donc pas un quota (voir « L\'anneau Aujourd\'hui »).\n\nLes tokens d\'entrée et de sortie comptent. Le cache n\'est pas gratuit non plus : des mesures par rapport aux pourcentages officiels (octobre 2026) indiquent que les écritures en cache comptent nettement et les lectures un peu. Les chiffres de ce plugin ne comptent que l\'entrée et la sortie.\n\nDepuis la 2.5, Token Usage n\'affiche un pourcentage de limite que s\'il vient d\'Anthropic, toujours avec l\'heure du relevé. Il faut pour cela le flux, un petit fichier avec les pourcentages officiels (~/.claude/ratelimit-log.jsonl, configuration sur la page d\'aide). Entre deux relevés, la semaine est prolongée avec vos tokens comptés et marquée « extrapolé ». La fenêtre de 5 heures ne l\'est pas, car la vitesse à laquelle elle se remplit dépend surtout du contexte qu\'une session transporte, ce que les journaux locaux ne permettent pas de lire de façon fiable. Sans flux, vous voyez les tokens comptés, le temps jusqu\'à la réinitialisation et la fourchette dans laquelle votre fenêtre de 5 heures a été pleine jusqu\'ici.',
      },
      {
        title: 'L\'anneau Aujourd\'hui',
        body:  'Il n\'y a pas de limite journalière. Anthropic ne limite que la fenêtre de 5 heures et la semaine. L\'anneau Aujourd\'hui compare votre consommation du jour à votre propre moyenne par jour actif, calculée sur tous les jours que Claude Code conserve (votre réglage de conservation des données), et l\'affiche comme un multiple : 2,0x signifie que vous travaillez deux fois plus que d\'habitude aujourd\'hui, rien de plus. C\'est pourquoi l\'anneau reste gris : une journée chargée est un changement de rythme, pas un avertissement. Seuls les anneaux de la fenêtre de 5 heures et de la semaine montrent à quel point vous êtes proche d\'une limite, et seulement avec une valeur officielle.',
      },
      {
        title: 'Carte thermique d\'activité',
        body:  'La grille de la page Aujourd\'hui couvre votre semaine de facturation en cours. Une ligne par jour civil, une case par tranche de deux heures, douze cases par jour.\n\nElle compte huit lignes, pas sept : une semaine allant par exemple du dimanche 17:00 au dimanche suivant 17:00 touche huit dates, la première et la dernière ligne sont donc volontairement partielles. Les cases hors de la fenêtre sont dessinées comme de simples contours, ce qui rend visible la limite de votre cycle.\n\nLa couleur compare chaque case à votre propre bloc habituel de 2 heures : la moyenne de tous les blocs de 2 heures avec activité sur les jours conservés (la valeur est indiquée sous la grille). Faible signifie moins de la moitié, moyen jusqu\'à ce niveau, élevé jusqu\'au double, rouge plus du double. Jusqu\'à la 2.1, les cases étaient mesurées par rapport à une limite de 5 heures estimée, qui n\'existe plus. La nuance à l\'intérieur d\'une couleur indique où se situe la case dans sa tranche.\n\nTrois sortes de vide restent distinctes : hors de la fenêtre (contour seul), pas encore atteint (pâle) et réellement aucune activité (plein). Seule la dernière dit quelque chose sur le déroulement de votre semaine.\n\nÀ côté de la grille, Jours actifs compte les jours de cette semaine de facturation avec de l\'activité.',
      },
      {
        title: 'Exporter vos données',
        body:  'Quatre fichiers CSV : la vue des vaults, la matrice jour par vault, les indicateurs clés et l\'arborescence des projets. Deux chemins pour les obtenir, et ils n\'arrivent pas au même endroit.\n\nPage Reports de la barre latérale : le plugin écrit les fichiers dans votre vault, dans le dossier CSV indiqué sur cette page. Les mêmes exports se trouvent dans la palette de commandes sous « Export ».\n\nMenu CSV Export du tableau de bord : le tableau de bord est une page de navigateur, il confie donc le fichier à votre navigateur, qui décide où il va, en général votre dossier Téléchargements. Une page web ne peut pas choisir de dossier cible ; c\'est une règle du navigateur, pas une fonction manquante.\n\nLe format choisi sur la page Reports vaut pour les deux. International (virgule, point décimal) fonctionne partout. Excel européen (point-virgule, virgule décimale) est destiné à Excel en paramètres allemands, français, italiens ou espagnols, qui sinon met tout dans une seule colonne. Les dates restent au format ISO dans les deux cas. L\'arborescence des projets nécessite un dossier des projets (voir « Arborescence des projets »). Tout est généré localement, rien n\'est envoyé.',
      },
      {
        title: 'Réinitialisation hebdomadaire',
        body:  'La limite hebdomadaire se réinitialise à un moment fixe, différent selon le compte. Tout ce qui concerne la semaine en dépend : l\'anneau de la semaine, la prévision et la carte thermique.\n\nEn général, vous n\'avez rien à régler. Avec le flux, le plugin reprend la réinitialisation exacte du relevé officiel. Sans flux, il la lit dans le message que Claude écrit lorsque vous atteignez la limite hebdomadaire. Dans les deux cas, les réglages affichent une coche verte et l\'origine de la valeur. La réinitialisation d\'Anthropic est fixée en UTC, son heure locale se décale donc d\'une heure au changement d\'heure. Depuis la 2.5, une réinitialisation détectée suit automatiquement. Tant qu\'aucune réinitialisation n\'a été détectée, le plugin suppose dimanche 18:00 et le signale.\n\nVous pouvez la régler à la main sous Settings → Réinitialisation hebdomadaire. Un réglage manuel l\'emporte et reste en heure locale : la détection automatique ne l\'écrase pas, elle le confirme seulement.',
      },
      {
        title: 'Les trois vues temporelles',
        body:  'Trois découpages indépendants des mêmes données : ils ne sont pas automatiquement imbriqués.\n\nDernière session de 5 heures : la fenêtre ancrée décrite plus haut. Elle est prise en compte dans votre limite d\'utilisation.\n\nCette session : toutes les entrées portant l\'ID de la session actuelle, quelle que soit la date. Une session Claude Code peut s\'étendre sur plusieurs jours. Si vous avez commencé une session hier et la poursuivez aujourd\'hui, Cette session affichera plus de tokens qu\'Aujourd\'hui. C\'est normal : la session s\'accumule au-delà des limites calendaires.\n\nAujourd\'hui : jour calendaire depuis minuit, indépendamment de la session d\'origine des tokens.\n\nLe sous-libellé sous chaque titre indique immédiatement son périmètre exact. Explication complète sur langeatn.de/media/token-usage/',
      },
      {
        title: 'Vos dépassements et la fourchette',
        body:  'Anthropic ne publie pas les limites en tokens. Jusqu\'à la 2.1, Token Usage les estimait à partir de vos propres dépassements. J\'ai comparé cette estimation aux pourcentages officiels pendant onze jours en octobre 2026 : pour la fenêtre de 5 heures, elle s\'écartait en moyenne de 36 points, et au moment où une fenêtre était officiellement pleine, l\'anneau affichait entre 61 et 217 %. C\'est pourquoi il n\'y a plus de limite estimée.\n\nCe qui reste, c\'est la fourchette : le nombre de tokens le plus bas et le plus élevé (entrée + sortie, du début de la fenêtre jusqu\'au dépassement) auquel votre fenêtre de 5 heures a été pleine jusqu\'ici. Elle montre à quel point l\'écart est réellement large. Avec le flux, le début de la fenêtre vient d\'Anthropic. Sans flux, il est reconstitué à partir de vos journaux et peut différer de quelques minutes si claude.ai ou un autre appareil a ouvert la fenêtre.',
      },
      {
        title: 'La barre latérale',
        body:  'Une barre d\'icônes à gauche permet de passer entre cinq pages.\n\nAperçu : trois anneaux (fenêtre 5h, aujourd\'hui, cette semaine), la carte thermique d\'activité de la semaine de facturation en cours, votre dernière action et la répartition des tokens. Les anneaux de la fenêtre de 5 heures et de la semaine n\'affichent un pourcentage que s\'il vient d\'Anthropic, avec l\'heure du relevé. Sinon ils restent gris et montrent les tokens comptés et le temps jusqu\'à la réinitialisation. L\'anneau Aujourd\'hui affiche un multiple de votre journée habituelle. Tout ici provient d\'aujourd\'hui ou de la semaine en cours ; ce qui couvre une période plus longue se trouve volontairement ailleurs.\n\nCalendrier : les deux derniers mois sous forme de grilles mensuelles.\n\nAnalyse : les synthèses sur 7 jours et sur N jours sous forme de tuiles KPI colorées avec courbes de tendance, la répartition des modèles et, s\'il y en a eu, un encadré sur la compaction. 7 jours, c\'est aujourd\'hui et les six jours précédents ; N est la période du rapport.\n\nReports : tableau de bord, rapport Markdown, rapport des vaults et CSV, chacun avec son emplacement dans votre vault et la date de sa dernière création. La période du rapport et le format CSV se règlent aussi ici.\n\nParamètres : les mêmes réglages que dans l\'onglet des paramètres d\'Obsidian, sans quitter la barre latérale.\n\nDans l\'en-tête : la flèche force une actualisation immédiate, ⊟ passe à la vue mini avec seulement les trois anneaux (⊞ revient à la vue complète, tout comme Paramètres → Barre latérale), et ? ouvre cette aide.\n\nChacune des quatre lignes de tokens d\'Aujourd\'hui porte un repère compact : un point vert lorsque la valeur est proche de votre moyenne récente, une flèche ambre lorsqu\'elle est nettement plus élevée. La fenêtre de comparaison suit votre réglage de conservation des données Claude, pas un nombre de jours fixe.',
      },
      {
        title: 'Calendrier d\'activité',
        body:  'La page Calendrier dans la barre d\'icônes affiche les deux derniers mois l\'un sous l\'autre. Deux plutôt qu\'un, car en début de mois une seule grille ne montre qu\'une poignée de jours utiles et masque précisément la montée en charge que l\'on cherche. Les flèches déplacent la paire vers le passé, aussi loin que l\'archive le permet ; le calendrier ne va jamais dans le futur.\n\nChaque jour passé porte une pastille colorée, pondérée par rapport à votre propre moyenne quotidienne récente : vert en dessous, ambre autour, rouge pour un pic (2x ou plus). Les jours sans activité n\'ont pas de pastille. Un clic sur un jour ajoute une note privée : elle est stockée dans les réglages du plugin, jamais dans vos données de session.',
      },
      {
        title: 'Modèles',
        body:  'Haiku : le plus rapide et le moins cher, idéal pour les tâches rapides.\nSonnet : équilibre entre capacités et coût.\nOpus : le plus performant de la gamme Opus.\nFable : le modèle publié le plus performant d\'Anthropic, au coût le plus élevé.\n\nLa barre colorée sous le graphique sur 7 jours indique le modèle que vous avez réellement le plus utilisé au cours des 7 derniers jours.',
      },
      {
        title: 'Sessions',
        body:  'Chaque session de projet dans un espace de travail Claude Code possède un ID unique. Une session = un contexte de conversation continu. Le tableau Top Sessions du tableau de bord classe les sessions selon le volume total de tokens sur la période de lecture configurée (30 jours par défaut).',
      },
      {
        title: 'Vault Token Usage Controlling',
        body:  'Si vous utilisez Claude Code sur plusieurs vaults Obsidian (un vault distinct par client, ou un vault personnel à côté d\'un vault professionnel), l\'onglet Vaults du tableau de bord HTML répartit le total des tokens consommés par vault, et par sous-dossier au sein d\'un vault chaque fois que votre répertoire de travail a changé pendant une session.\n\nChaque vault obtient sa propre ligne : total de tokens, part de la consommation globale, jours actifs, ainsi que premier et dernier jour d\'activité. Un tableau de détail jour par vault affiche la même répartition par jour calendaire, et un export autonome Vault_Token_Usage_Projects.md (page Reports ou palette de commandes) est conçu pour les tableurs : utile pour répartir les coûts entre clients ou projets lors de la facturation.\n\nLes vaults montrent où Claude Code a été lancé. Pour les tokens par projet à l\'intérieur d\'un vault, voir « Arborescence des projets ».',
      },
      {
        title: 'Détail par sous-dossier',
        body:  'L\'onglet Vaults du tableau de bord affiche par défaut une ligne par vault. Cochez « Show sub-folder detail » au-dessus du tableau : chaque vault ayant de l\'activité dans des sous-dossiers reçoit alors une flèche de dépliage qui montre, directement dans le tableau, la répartition des tokens par sous-dossier (libellé, tokens, part du vault). Le tri continue de s\'appliquer aux lignes de vault ; les sous-lignes restent regroupées sous leur vault. La même répartition figure aussi dans l\'export Vault_Token_Usage_Projects.md.',
      },
      {
        title: 'Arborescence des projets',
        body:  'Définissez un dossier des projets (Paramètres → Dossier des projets ; Token Usage en propose un à partir de votre vault) : chaque sous-dossier et chaque note qu\'il contient devient un projet, sous forme d\'arborescence jusqu\'au sous-dossier le plus profond. Chaque nœud affiche ses propres tokens et le total avec ses sous-dossiers. Sans dossier des projets, rien n\'est attribué.\n\nChaque étape de Claude, c\'est-à-dire chaque requête à l\'API, est attribuée au dossier dans lequel elle a travaillé : les fichiers écrits comptent avant les fichiers lus, et parmi eux le dossier commun le plus profond l\'emporte. Une étape sans chemin, comme le texte d\'une réponse, va là où allait l\'étape précédente. Les étapes qui touchent plusieurs projets à la fois apparaissent sous Cross-project, le travail impossible à attribuer sous Unassigned, par exemple quand Claude Code a été lancé dans un dossier de code hors de votre vault. Les notes hors du dossier rejoignent un projet avec tu-project: Nom dans leur frontmatter. Les dossiers déplacés sont retrouvés par leur nom s\'il existe aujourd\'hui exactement un dossier de ce nom.\n\nTout ce qui fait avancer un projet compte pour lui, la recherche, la lecture et la discussion autant que l\'écriture de code ou de texte. Le tableau de bord indique aussi sur quoi repose chaque attribution. Direct : Claude a modifié un fichier du projet dans cette étape ou a continué juste après une telle étape, ou vous avez lié la note du projet dans votre demande. From context : Claude a lu dans le projet, a répondu avant de toucher un fichier, ou la session travaille surtout dans ce projet. Ces étapes appartiennent tout autant au projet, seule la nature de l\'indice change. Open : étapes dans plusieurs projets à la fois ou sans fichier dans votre dossier de projets. La part directe suit votre façon de travailler : une mise en œuvre avec beaucoup de modifications donne une part élevée, la recherche et la planification une part plus basse. Les deux comptent autant, les deux sont votre projet. La colonne % of total du tableau est la part de tous les tokens (ou du temps) sur la période choisie, sous-dossiers compris. Les lignes imbriquées se recoupent, seules les lignes d\'un même niveau s\'additionnent pour donner la ligne du dessus.\n\nL\'onglet Projects du tableau de bord montre l\'arborescence sur 7 jours, 30 jours, All ou Custom, par tokens ou par temps estimé avec Claude (les écarts de moins de 15 minutes entre les entrées du journal, toujours marqués ≈). Le statut vient de la note de dossier du projet ou d\'une note du dossier avec type: project. Le CSV Arborescence des projets contient les mêmes chiffres. Depuis votre vault, seuls les chemins de fichiers et les champs de frontmatter status, type et tu-project sont lus, jamais le texte de vos notes. Pour l\'arborescence, seuls les nombres de tokens et les chemins sont conservés, jamais ce que vous avez écrit.',
      },
      {
        title: 'Ce qui est mesuré',
        body:  'Ce plugin lit ce que Claude Code écrit sur le disque. Toutes les façons d\'utiliser Claude Code sont donc couvertes : dans un terminal, dans Obsidian, dans un éditeur comme VS Code, ainsi que le mode agent intégré à l\'application de bureau Claude. Tout cela alimente les mêmes chiffres.\n\nCe qu\'il ne peut pas montrer, c\'est le chat classique : les conversations menées dans l\'application de bureau ou sur claude.ai. Aucun décompte de tokens n\'y est enregistré sur votre machine ; le seul indicateur disponible est un pourcentage arrondi de votre limite actuelle, et non les valeurs réelles sur lesquelles repose ce plugin.\n\nSi une journée vous semble donc plus chargée que ne le suggèrent les chiffres, c\'est généralement l\'explication : votre usage du chat compte dans la même limite, mais ne laisse aucune trace mesurable en local. C\'est aussi une raison pour laquelle la fourchette de vos dépassements est large, et pour laquelle seuls les pourcentages officiels disent où vous en êtes vraiment.',
      },
      {
        title: 'Compaction',
        body:  'Quand une conversation devient longue, Claude Code remplace son historique par un résumé : automatiquement, avec /compact ou après une longue pause. Écrire ce résumé est une requête à part entière. Claude relit toute la conversation, en grande partie depuis le cache de prompt, et écrit quelques milliers de tokens de résumé. La documentation d\'Anthropic cite la compaction comme l\'une des raisons pour lesquelles l\'utilisation augmente.\n\nClaude Code les enregistre dans un fichier séparé, à côté de la session (subagents/model-calls). Je n\'ai remarqué ce fichier qu\'avec Claude Code 2.1.346, et Anthropic en dit peu de choses. Depuis la 3.0, ce plugin lit ce fichier et compte les compactions dans chaque total, comme toute autre requête : fenêtre de 5 heures, aujourd\'hui, semaine, archive, tableau de bord. La page Analyse montre combien il y en a eu sur les 7 derniers jours et ce qu\'elles ont coûté.\n\nAnthropic n\'a pas documenté ce format de fichier. S\'il change, le plugin n\'en compte rien plutôt que de deviner. Les compactions plus anciennes sont comptées tant que Claude Code conserve leurs fichiers.',
      },
      {
        title: 'Archive et données à long terme',
        body:  'Claude Code supprime automatiquement ses propres fichiers de session : 30 jours par défaut, ou selon la valeur définie sous cleanupPeriodDays dans les paramètres. Sans copie ailleurs, tout ce qui est plus ancien disparaît définitivement.\n\nL\'archive résout ce problème : chaque jour où vous utilisez Claude Code, le plugin écrit un petit fichier récapitulatif dans Token Usage Archive/ de votre vault : uniquement des totaux agrégés, jamais vos conversations réelles. Chaque fois que vous ouvrez Obsidian, il vérifie tous les jours encore disponibles et complète tout jour qui n\'a pas encore de fichier, y compris les écarts dus à une période où le plugin n\'était pas actif.\n\nDepuis la 3.0, chaque fichier quotidien conserve aussi les tokens par heure, chaque fenêtre de 5 heures, chaque dépassement et chaque relevé officiel, pour que l\'onglet Limits du tableau de bord puisse encore les afficher une fois que Claude Code a supprimé ses journaux. Si un dossier des projets est défini, il conserve aussi les tokens par dossier pour l\'onglet Projects. Avec le flux, les relevés officiels sont copiés tels quels dans un dossier Limits de l\'archive. Pour distinguer les ordinateurs, les lignes de projet et ces copies portent un identifiant d\'appareil aléatoire tiré de ~/.claude/token-usage-device.json, jamais le nom de votre ordinateur.\n\nLa limite honnête : l\'archive ne peut sauvegarder que ce qui existe encore au moment où vous ouvrez l\'application. Si Obsidian reste fermé plus longtemps que votre période de conservation, les jours intermédiaires disparaissent avant même que le plugin ait eu la chance de les voir : impossible d\'y remédier sans une exécution continue. Augmentez la conservation (Paramètres → Claude data retention) si vous ouvrez Obsidian moins d\'une fois par jour, pour donner au plugin une marge de sécurité plus large.',
      },
      {
        title: 'Aperçu des coûts (approximatif, USD)',
        body:  'Input:        ~2 $ / 1 M de tokens (Sonnet 5.6)\nOutput:       ~10 $ / 1 M de tokens\nCache Write:  ~2,50 $ / 1 M de tokens (5 min), ~4 $ (1 h)\nCache Read:   ~0,10 $ / 1 M de tokens (−95 %)\n\nLe tarif réel dépend de votre forfait et du modèle. Ces chiffres illustrent pourquoi un facteur de réutilisation élevé réduit considérablement les coûts.\n\nCoût et limites sont deux choses distinctes, mais le cache intervient dans les deux : les écritures en cache comptent nettement pour les limites et les lectures un peu (voir « Ce qui compte pour une limite »). Une version précédente de ce texte affirmait que le cache ne comptait pas du tout. C\'était faux, c\'est corrigé dans la 2.5.',
      },
    ],
  },
  it: {
    loading:          'Caricamento...',
    lastAction:       'Ultima azione',
    chipIn:           'In',
    chipOut:          'Out',
    chipCWr:          'C.Wr',
    chipCRd:          'C.Rd',
    startedYesterday: 'Avviata ieri',
    startedDate:      (d) => `Avviata il ${d}`,
    spansDays:        'si estende su più giorni',
    startedToday:     (time) => `Avviata oggi alle ${time}`,
    thisSession:      'Questa sessione',
    today:            'Oggi',
    calendarDay:      'Giorno di calendario · da mezzanotte',
    sevenDays:        '7 giorni',
    thirtyDays:       (n) => `${n} giorni`,
    periodDays:       (n) => `${n} giorni`,
    periodMonths:     (n) => `${n} mesi`,
    resetsIn:         (d) => `Le 5 ore di Claude si azzerano tra: ~${d}`,
    glossaryTitle:    'Glossario e concetti',
    glossarySub:      'Cosa significa ogni valore e come essi sono collegati',
    helpLink:         '↗ Documentazione completa su langeatn.de',
    heatmapTitle:     'Mappa di attività',
    heatmapCycle:     (range) => `Il tuo ciclo di fatturazione · ${range}`,
    timelineSub:      (v) => `Una cella = 2 ore, misurata rispetto al tuo blocco tipico di 2 ore (${v}, media dei tuoi blocchi attivi). Il rosso è più del doppio.`,
    heatLegendVhigh:  'Molto alto',
    heatLegendHigh:   'Alto',
    heatLegendMedium: 'Medio',
    heatLegendLow:    'Basso',
    heatLegendEmpty:  'Nessuna attività',
    models:           'Modelli (ultimi 7 giorni)',
    compactTitle:     'Compattazione (ultimi 7 giorni)',
    compactLine:      (n, c, cr) => `${n} ${n === 1 ? 'riassunto' : 'riassunti'} · ${c} contati · ${cr} letti dalla cache`,
    compactTip:       (n, c, cr, cw) => `${n} richieste di compattazione\nContati (input + output): ${c}\nLettura cache: ${cr}\nScrittura cache: ${cw}`,
    compactNote:      'Già incluso in tutti i totali. Riassumere una conversazione lunga è una richiesta a sé e conta nel tuo utilizzo. Altro nel glossario (?) alla voce «Compattazione».',
    last5h:           'Finestra di 5 ore corrente',
    waiting:          'In attesa della prossima richiesta...',
    anchoredWindow:   'Finestra ancorata · conteggiata nel limite di utilizzo',
    backBtn:          '← Indietro',
    spikeAvg:         (r) => `↑ ${r}× media`,
    windowCleared:    'Finestra azzerata · 5 ore completamente disponibili',
    noData:           'Token Usage: nessun dato disponibile sull\'utilizzo.',
    reportCreated:    'Report sull\'utilizzo del token creato.',
    reportFailed:     'Creazione del report non riuscita: ',
    vaultReportCreated: 'Report dei vault creato.',
    vaultReportFailed:  'Creazione del report vault non riuscita: ',
    dashOpened:       'Dashboard aperta nel browser.',
    dashFailed:       'Apertura della dashboard non riuscita: ',
    rowInput:         'Input',
    rowOutput:        'Output',
    rowCWrite:        'C.Write',
    cwSplitTip:       (h1, m5) => `Scritture di cache: ${h1} per 1 ora (2x il prezzo di input), ${m5} per 5 minuti (1,25x)`,
    rowCRead:         'C.Read',
    settingLang:      'Lingua',
    settingLangDesc:  'Lingua di visualizzazione per l\'interfaccia del plugin. Ha effetto immediato.',
    settingDateFormat:     'Formato data',
    settingDateFormatDesc: 'Come vengono mostrate le date in cifre nella barra laterale, nel report e nella dashboard. Report e dashboard lo applicano alla prossima creazione. I nomi dei file dell\'archivio giornaliero, il frontmatter e le esportazioni CSV restano invariati.',
    dateFmtDmy: 'Prima il giorno',
    dateFmtIso: 'ISO 8601',
    dateFmtMdy: 'Prima il mese',
    settingSidebarView:     'Barra laterale',
    settingSidebarViewDesc: 'La vista completa mostra tutte le pagine. La vista mini mostra solo i tre anelli di "Situazione attuale" (finestra di 5 h, oggi, questa settimana), per una barra laterale condivisa con molti altri plugin. Anche il piccolo pulsante nell\'intestazione della barra laterale cambia vista.',
    sidebarFull: 'Vista completa',
    sidebarMini: 'Vista mini',
    toMiniTip:   'Passa alla vista mini',
    toFullTip:   'Passa alla vista completa',
    miniMenuTip: 'Dashboard, report ed esportazione CSV',
    settingRefresh:   'Intervallo di aggiornamento automatico (secondi)',
    settingRefreshDesc: 'Intervallo di polling di riserva. Il monitoraggio dei file rileva da solo le nuove risposte di Claude, al più tardi dopo 30 secondi. Questa è solo la soluzione di riserva.',
    settingReport:    'Percorso del report nel vault',
    settingReportDesc: 'Percorso relativo al vault: il file si trova nella cartella del tuo vault, accanto alle tue note, e viene sovrascritto a ogni clic. Usa il pulsante per aprirne la posizione.',
    settingVaultReport:    'Percorso del report vault nel vault',
    settingVaultReportDesc: 'Percorso relativo al vault per la ripartizione per vault: un file separato dal report principale, utile da consegnare ai clienti come riferimento di utilizzo/fatturazione. Usa il pulsante per aprirne la posizione.',
    settingDash:      'Percorso della dashboard nel vault',
    settingDashDesc:  'Percorso relativo al vault: il file si trova nella cartella del tuo vault, rigenerato a ogni clic e quindi aperto nel browser predefinito. Usa il pulsante per aprirne la posizione.',
    settingArchive:        'Cartella archivio nel vault',
    settingArchiveDesc:    'Cartella relativa al vault: si trova nella cartella del tuo vault, per i riepiloghi giornalieri di utilizzo, un piccolo file Markdown al giorno (solo aggregati, mai il contenuto grezzo delle sessioni). Consente di mantenere le tendenze a lungo termine anche dopo che Claude Code elimina i file di sessione originali. Usa il pulsante per aprirne la posizione.',
    activeDaysTitle:  'Giorni attivi',
    activeDaysSub:    'in questa settimana di fatturazione',
    csvBtnTitle:      'Esporta i file CSV nel tuo vault',
    csvMenuTarget:    (f) => `Scrive in: ${f}`,
    csvMenuAll:       'Tutti e quattro i file',
    csvMenuProjects:  'Panoramica vault',
    csvMenuDaily:     'Dettaglio giornaliero',
    csvMenuKpis:      'Indicatori chiave',
    settingCsv:       'Cartella di esportazione CSV nel vault',
    settingCsvDesc:   'Cartella relativa al vault per le esportazioni CSV. Esegui uno dei comandi «Export … CSV» dalla palette dei comandi e i file arrivano qui. Anche la dashboard offre le stesse esportazioni, ma sono download del browser e finiscono dove li mette il browser: una pagina web non può scegliere una cartella.',
    settingProjects:     'Cartella dei progetti',
    settingProjectsDesc: 'Cartella relativa al vault le cui sottocartelle e note sono i tuoi progetti, più cartelle separate da virgole. Token Usage assegna i token di ogni passaggio alla cartella in cui Claude ha lavorato, come albero fino alla sottocartella più profonda. Vengono letti solo i percorsi dei file e i campi del frontmatter status, type e tu-project, mai il testo delle tue note. Vuoto: nessun albero dei progetti.',
    settingProjectsHint: (f) => `Suggerimento dal tuo vault: ${f}`,
    settingProjectsUse:  'Usa il suggerimento',
    csvNoData:        'Nessun dato da esportare: apri prima la barra laterale Token Usage.',
    csvFolderFailed:  (f) => `Impossibile creare la cartella di esportazione: ${f}`,
    csvWritten:       (n, f) => `${n} file CSV scritti in ${f}`,
    settingArchiveEnabled:     'Abilita archivio giornaliero',
    settingArchiveEnabledDesc: 'Scrive automaticamente un file di riepilogo giornaliero. Disattiva se non vuoi che il plugin crei file nel tuo vault.',
    settingReportPeriod:     'Periodo del report',
    settingReportPeriodDesc: 'Fino a quando indietro guardano dashboard e report. Oltre la conservazione dei dati Claude impostata, il periodo viene completato dall\'archivio giornaliero: i giorni recenti restano live, quelli più vecchi provengono da Token Usage Archive/.',
    verdictHigh:      (d) => `Più alto della tua media di ${d} giorni per questo tipo, vale la pena controllare.`,
    verdictNormal:    (d) => `Vicino alla tua media di ${d} giorni per questo tipo.`,
    tileTotal:        'Totale',
    tileCalls:        'Chiamate',
    tileActiveDays:   'Giorni attivi',
    tileAvgPerDay:    'Media / giorno attivo',
    railOverview:     'Panoramica',
    railAnalytics:    'Analisi',
    railCalendar:     'Calendario',
    railSettings:     'Impostazioni',
    railReports:      'Reports',
    repIntro:         'Tutto ciò che il plugin può scrivere o aprire per te. I file nel vault vengono sovrascritti a ogni esecuzione.',
    repPeriodDesc:    'Fino a quando indietro guardano la dashboard e i report. Imposta anche il gruppo di riquadri più lungo in Analisi. I giorni più vecchi vengono dall\'archivio giornaliero.',
    repDashTitle:     'Dashboard',
    repDashDesc:      'Grafici e tabelle nel browser: limiti, vault, progetti, sessioni. Un\'istantanea, ricostruita a ogni apertura.',
    repDashBtn:       'Apri la dashboard',
    repReportTitle:   'Report Markdown',
    repReportDesc:    'Le cifre chiave come nota nel vault, leggibile in Obsidian e facile da collegare.',
    repReportBtn:     'Crea il report',
    repVaultTitle:    'Report dei vault',
    repVaultDesc:     'I token per vault e sottocartella in una nota a parte, utile per fatturare a più clienti.',
    repVaultBtn:      'Crea il report dei vault',
    repCsvTitle:      'Esportazione CSV',
    repCsvDesc:       'Tabelle per Excel o LibreOffice, scritte in una cartella del vault. La dashboard offre gli stessi file come download del browser.',
    repFile:          'File nel vault',
    repFolder:        'Cartella nel vault',
    repNever:         'Non ancora creato',
    settingCsvFormat: 'Formato',
    csvFormatIntl:    'Internazionale (virgola, 1.5)',
    csvFormatEu:      'Excel europeo (punto e virgola, 1,5)',
    repCsvFormatDesc: 'Internazionale funziona ovunque. Scegli europeo se Excel mette tutto in una colonna, come con le impostazioni tedesche, francesi, italiane o spagnole.',
    csvMenuPtree:     'Albero dei progetti',
    settingMovedNote: 'Il periodo del report e i percorsi di dashboard, report e CSV ora si trovano nella pagina Reports (icona nella barra).',
    repLast:          (w) => `Ultima creazione: ${w}`,
    settingReset:     'Reset settimanale',
    settingResetDesc: 'Configurazione una tantum: esegui /usage in Claude Code, leggi quando viene azzerato il tuo limite settimanale e impostalo qui. Anthropic lo assegna per account: non è uguale per tutti. Fino ad allora il plugin presume domenica 18:00 e ogni valore settimanale può essere errato.',
    settingResetAuto: (d) => `Rilevato automaticamente dal tuo superamento settimanale del ${d}, nessuna configurazione necessaria. Modificalo solo se sembra sbagliato.`,
    settingResetFeed: (d) => `Preso dal feed ufficiale (lettura del ${d}), preciso al minuto e corretto anche dopo il cambio dell\'ora: nessuna configurazione necessaria. Un valore impostato qui sotto vale finché non coincide di nuovo con il feed.`,
    settingResetDone: (d) => `Impostato manualmente il ${d}. Aggiornalo se il reset cambia (per esempio dopo il cambio dell\'ora).`,
    calSun: 'Domenica', calMon: 'Lunedì', calTue: 'Martedì', calWed: 'Mercoledì',
    calThu: 'Giovedì', calFri: 'Venerdì', calSat: 'Sabato',
    settingSource:    (p) => `Fonte: ${p}, nessuna chiave API richiesta.`,
    settingCleanup:     'Conservazione dei dati Claude (giorni)',
    settingCleanupDesc: 'Determina per quanto tempo Claude Code conserva i file di sessione. Predefinito: 30 giorni. Per il controllo a lungo termine (andamento dei costi, confronto dei piani) consigliato: 90–180 giorni. Scrive direttamente nel file settings.json di Claude Code; prima di ogni modifica viene creato automaticamente un backup (.bak).',
    settingPathsHeading: 'Percorsi dei file',
    settingShowInFolder: 'Mostra nella cartella',
    settingShowInFolderFailed: 'Impossibile aprire il gestore file per questo percorso: ',
    cleanupSaved:  (n) => `Conservazione aggiornata: Claude Code conserverà i file di sessione per ${n} giorni.`,
    cleanupFailed: 'Aggiornamento non riuscito: ',
    archiveBackfilled: (n) => `Token Usage ha archiviato ${n} giorni di cronologia.`,
    archiveDatesFixed: (n) => `Token Usage ha spostato ${n} giorni dell'archivio alla data corretta. Finora erano registrati un giorno prima.`,
    calPrev:          'Mese precedente',
    calNext:          'Mese successivo',
    calNoteTitle:     (d) => `Nota: ${d}`,
    calNotePlaceholder: 'Aggiungi una nota sul consumo di oggi (facoltativo)...',
    calNoteSave:      'Salva',
    calNoteDelete:    'Elimina nota',
    calNoteCancel:    'Annulla',
    calNoteAdd:       'Clicca per aggiungere una nota',
    calNoteEdit:      'Clicca per modificare la nota',
    limitPulseTitle:    'Situazione attuale',
    limitPulse5h:       'Finestra 5h',
    limitPulseToday:    'Oggi',
    limitPulseWeek:     'Questa settimana',
    pulseRead:          (tm) => `lettura ${tm}`,
    pulseSince:         (v) => `+${v} da allora`,
    pulseProjected:     'proiettato',
    pulseOfficialAt:    (p, tm) => `ufficiale ${p}% alle ${tm}`,
    pulseSinceReset:    'proiettato dal reset',
    pulseResetIn:       (v) => `reset tra ${v}`,
    pulseNoReading5h:   'ancora nessuna lettura in questa finestra',
    pulseNoReadingWk:   'ancora nessuna lettura questa settimana',
    pulseNoFeed:        'nessun valore ufficiale',
    pulseReached:       'limite raggiunto',
    pulseUsual:         (x) => `${x}x la tua giornata tipica`,
    pulseSpan:          (lo, hi, n) => `Finora la tua finestra di 5h era piena dopo un valore tra ${lo} e ${hi} (${n} limiti raggiunti).`,
    pulseSpanOne:       (v) => `Finora la tua finestra di 5h si è riempita una volta, dopo ${v}.`,
    pulseSpanTipFeed:   `Input + output contati dall'inizio della finestra indicato da Anthropic fino a ogni limite raggiunto. La velocità con cui una finestra si riempie dipende soprattutto da quanto contesto una sessione si porta dietro.`,
    pulseSpanTipLogs:   `Input + output contati dall'inizio della finestra ricostruito dai tuoi log fino a ogni limite raggiunto. Se claude.ai o un altro dispositivo ha aperto la finestra, l'inizio può differire di qualche minuto.`,
    pulseFeedHint:      'Le percentuali ufficiali richiedono il feed.',
    pulseFeedLink:      'Come configurarlo',
    pulseTip5h:         (p, tm, v) => `Ufficiale ${p}% alle ${tm}. In una finestra il valore può solo salire, quindi è un minimo. Contati da allora: ${v}.`,
    pulseTipWkProjected: (p, tm, v, lim) => `Ufficiale ${p}% alle ${tm}, proseguito con ${v} contati da allora, rispetto al limite settimanale che risulta dal feed (~${lim}).`,
    pulseTipWkSinceReset: (lim) => `Nessuna lettura dal reset settimanale. Proiettato da 0% con il limite della settimana precedente (~${lim}).`,
    pulseTipWkOfficial: (p, tm) => `Ufficiale ${p}% alle ${tm}.`,
    pulseTipCounted:    `Contati: input e output. Anthropic conta anche il contesto che una sessione invia con ogni richiesta, quindi percentuale e token non coincidono direttamente.`,
    pulseTipNoFeed:     'Solo token contati. Token Usage mostra una percentuale di limite solo se viene da Anthropic, tramite il feed.',
    pulseTipToday:      'La tua giornata tipica è la tua media per giorno attivo. Anthropic non ha un limite giornaliero.',
    pulseMoreWeekly:    (n, p, tm) => `Limite settimanale ${n}: ${p}% (ufficiale, lettura ${tm})`,
    pulseMore:          (n, p, tm) => `${n}: ${p}% (ufficiale, lettura ${tm})`,
    helpSections: [
      {
        title: 'Token',
        body:  'L\'unità fatturata da Claude. Ogni parola, segno di punteggiatura e spazio in un messaggio viene suddiviso in token: circa 4 caratteri o ¾ di parola ciascuno. Sia il tuo input SIA la risposta di Claude vengono conteggiati separatamente.',
      },
      {
        title: 'Input & Output',
        body:  'Input = tutto ciò che invii (messaggio + cronologia della conversazione + prompt di sistema). Output = tutto ciò che Claude restituisce. I token Output costano in genere dalle 3 alle 5 volte i token input.',
      },
      {
        title: 'C.Write: Cache Write',
        body:  'Quando Claude elabora per la prima volta un contesto lungo, lo memorizza («scrive») in una cache del prompt. Ne esistono due tipi, con prezzi diversi: una scrittura di cache da 5 minuti costa 1,25 volte il prezzo dell\'input, una da 1 ora costa 2 volte. Nei miei log, circa il 90 % delle scritture di cache di Claude Code in abbonamento era del tipo da 1 ora, mentre i subagenti scrivevano cache da 5 minuti. Passa il mouse sulla riga C.Write per vedere la ripartizione nel periodo. Le scritture di cache contano anche per il limite di 5 ore (vedi «Cosa conta per un limite»).',
      },
      {
        title: 'C.Read: Cache Read',
        body:  'Ogni richiesta successiva che riutilizza lo stesso contesto memorizzato nella cache costa solo una frazione del prezzo dell\'input: 0,1 volte sulla maggior parte dei modelli, 0,05 volte su Opus e Sonnet 5.5 e 5.6, 0,025 volte su Fable 5.1 e 5.2 (pagina dei prezzi di Anthropic, dicembre 2026). Un valore C.Read elevato indica che stai lavorando in modo efficiente con lo stesso materiale.',
      },
      {
        title: 'C.Write vs C.Read: cosa indica il rapporto',
        body:  'Fattore di riutilizzo = C.Read ÷ C.Write. Rapporto elevato → concentrazione profonda, stesso contesto per molte richieste. Rapporto basso → modalità esplorativa, continui cambi di contesto.\n\n≥ 8×  Concentrazione profonda: rendimento eccellente della cache.\n3–8×  Bilanciato: lavoro mirato con una certa varietà.\n1–3×  Esplorativo: nuovo contesto frequente.\n< 1×  Riutilizzo minimo: perlopiù brevi sessioni indipendenti.',
      },
      {
        title: 'Finestra di 5 ore',
        body:  'Finestra ancorata di 5 ore, corrispondente al periodo di rate limit di Claude. Si apre con il primo messaggio e dura esattamente cinque ore. Una nuova finestra inizia solo quando questo intervallo è trascorso del tutto: le finestre sono concatenate in blocchi fissi di cinque ore; una pausa a metà non ne avvia una nuova, e lavorare senza interruzioni non ne mantiene una aperta oltre le sue cinque ore. Non è una finestra mobile delle «ultime cinque ore». Questo è indipendente dal reset settimanale: il tetto settimanale si azzera secondo il proprio calendario e non forza l\'avvio di una nuova finestra di 5 ore nello stesso momento.\n«Al prossimo reset mancano: ~Xh Ym» conta alla rovescia fino alla fine della finestra aperta.\n~ = approssimazione: i file di sessione vengono scritti dopo il completamento di ogni risposta, non all\'avvio della sessione. Può esserci un ritardo di 10–25 minuti. Per l\'orario preciso, controlla Claude Code o claude.ai.',
      },
      {
        title: 'Cosa conta per un limite',
        body:  'Anthropic applica due limiti e nient\'altro: la finestra di 5 ore qui sopra e un limite settimanale che si azzera in un giorno e a un\'ora fissi. Non esiste un limite giornaliero, quindi l\'anello Oggi non è una quota (vedi «L\'anello Oggi»).\n\nContano i token di input e output. Neanche la cache è gratuita: misurazioni rispetto alle percentuali ufficiali (ottobre 2026) indicano che le scritture in cache contano chiaramente e le letture un po\'. I numeri di questo plugin contano solo input e output.\n\nDalla 2.5, Token Usage mostra una percentuale di limite solo se viene da Anthropic, sempre con l\'ora della lettura. Per questo serve il feed, un piccolo file con le percentuali ufficiali (~/.claude/ratelimit-log.jsonl, configurazione nella pagina di aiuto). Tra due letture la settimana viene proseguita con i tuoi token contati e indicata come «proiettato». La finestra di 5 ore no, perché la velocità con cui si riempie dipende soprattutto da quanto contesto una sessione si porta dietro, e i log locali non lo dicono in modo affidabile. Senza feed vedi i token contati, il tempo al reset e l\'intervallo in cui la tua finestra di 5 ore si è riempita finora.',
      },
      {
        title: 'L\'anello Oggi',
        body:  'Non esiste un limite giornaliero. Anthropic limita solo la finestra di 5 ore e la settimana. L\'anello Oggi confronta il consumo di oggi con la tua media per giorno attivo, calcolata su tutti i giorni che Claude Code conserva (la tua impostazione di conservazione dei dati), e lo mostra come multiplo: 2,0x significa che oggi lavori il doppio del solito, niente di più. Per questo l\'anello resta grigio: una giornata intensa è un cambiamento nel modo di lavorare, non un avviso. Quanto sei vicino a un limite lo mostrano solo gli anelli della finestra di 5 ore e della settimana, e solo con un valore ufficiale.',
      },
      {
        title: 'Mappa di attività',
        body:  'La griglia della pagina Oggi copre la tua settimana di fatturazione in corso. Una riga per giorno di calendario, una cella ogni due ore, dodici celle al giorno.\n\nHa otto righe, non sette: una settimana che va per esempio da domenica 17:00 alla domenica successiva 17:00 tocca otto date, quindi la prima e l\'ultima riga sono volutamente parziali. Le celle fuori dalla finestra sono disegnate come semplici contorni, così il confine del tuo ciclo resta visibile.\n\nIl colore confronta ogni cella con il tuo blocco tipico di 2 ore: la media di tutti i blocchi di 2 ore con attività sui giorni conservati (il valore è indicato sotto la griglia). Basso è meno della metà, medio fino a quel valore, alto fino al doppio, rosso più del doppio. Fino alla 2.1 le celle venivano misurate rispetto a un limite di 5 ore stimato, che non esiste più. La sfumatura all\'interno di un colore indica dove si trova la cella nella sua fascia.\n\nTre tipi di vuoto restano distinti: fuori dalla finestra (solo contorno), non ancora raggiunto (tenue) e davvero nessuna attività (pieno). Solo l\'ultimo dice qualcosa su come è andata la tua settimana.\n\nAccanto alla griglia, Giorni attivi conta i giorni di questa settimana di fatturazione con attività.',
      },
      {
        title: 'Esportare i dati',
        body:  'Quattro file CSV: la panoramica dei vault, la matrice giorno per vault, gli indicatori chiave e l\'albero dei progetti. Due strade per ottenerli, e non finiscono nello stesso posto.\n\nPagina Reports nella barra laterale: il plugin scrive i file nel tuo vault, nella cartella CSV indicata in quella pagina. Gli stessi export si trovano nella palette dei comandi sotto "Export".\n\nMenu CSV Export della dashboard: la dashboard è una pagina del browser, quindi passa il file al browser, che decide dove salvarlo, di solito la cartella Download. Una pagina web non può scegliere una cartella di destinazione; è una regola del browser, non una funzione mancante.\n\nIl formato scelto nella pagina Reports vale per entrambe le strade. Internazionale (virgola, punto decimale) funziona ovunque. Excel europeo (punto e virgola, virgola decimale) è per Excel con impostazioni tedesche, francesi, italiane o spagnole, che altrimenti mette tutto in una colonna. Le date restano in formato ISO in entrambi i casi. L\'albero dei progetti richiede una cartella dei progetti (vedi "Albero dei progetti"). Tutto viene generato in locale e non viene caricato nulla.',
      },
      {
        title: 'Reset settimanale',
        body:  'Il limite settimanale si azzera in un momento fisso, diverso per ogni account. Tutto ciò che riguarda la settimana dipende da questo: l\'anello della settimana, la previsione e la mappa di attività.\n\nDi norma non devi impostare nulla. Con il feed, il plugin prende il reset esatto dalla lettura ufficiale. Senza feed, lo legge dal messaggio che Claude scrive quando raggiungi il limite settimanale. In entrambi i casi le impostazioni mostrano una spunta verde e da dove viene il valore. Il reset di Anthropic è fisso in UTC, quindi la sua ora locale si sposta di un\'ora al cambio dell\'ora. Dalla 2.5 un reset rilevato segue automaticamente. Finché non è stato rilevato alcun reset, il plugin presume domenica 18:00 e lo dice.\n\nPuoi impostarlo a mano in Settings → Reset settimanale. Un\'impostazione manuale ha la precedenza e resta in ora locale: il rilevamento automatico non la sovrascrive, la conferma soltanto.',
      },
      {
        title: 'Le tre viste temporali',
        body:  'Tre viste indipendenti sugli stessi dati: non sono automaticamente annidate.\n\nUltima sessione di 5 ore: la finestra ancorata descritta sopra. Conta ai fini del limite di utilizzo.\n\nQuesta sessione: tutte le voci con l\'ID della sessione corrente, indipendentemente dalla data di calendario. Una sessione di Claude Code può durare più giorni. Se hai iniziato una sessione ieri e la stai ancora usando oggi, Questa sessione mostrerà più token di Oggi. È previsto: la sessione si accumula oltre i confini del calendario.\n\nOggi: giorno di calendario da mezzanotte, indipendentemente dalla sessione da cui provengono i token.\n\nIl sottotitolo sotto ogni titolo mostra subito l\'ambito esatto. Spiegazione completa su langeatn.de/media/token-usage/',
      },
      {
        title: 'I tuoi limiti raggiunti e l\'intervallo',
        body:  'Anthropic non pubblica i limiti in token. Fino alla 2.1, Token Usage li stimava dai tuoi limiti raggiunti. Ho confrontato questa stima con le percentuali ufficiali per undici giorni a ottobre 2026: per la finestra di 5 ore si discostava in media di 36 punti, e nel momento in cui una finestra era ufficialmente piena l\'anello segnava tra il 61 e il 217 per cento. Per questo non c\'è più un limite stimato.\n\nResta l\'intervallo: il numero di token più basso e più alto (input + output, dall\'inizio della finestra fino al limite) a cui la tua finestra di 5 ore si è riempita finora. Mostra quanto è davvero ampio. Con il feed l\'inizio della finestra viene da Anthropic. Senza feed viene ricostruito dai tuoi log e può differire di qualche minuto se claude.ai o un altro dispositivo ha aperto la finestra.',
      },
      {
        title: 'La barra laterale',
        body:  'Una barra di icone a sinistra passa tra cinque pagine.\n\nPanoramica: tre anelli (finestra 5h, oggi, questa settimana), la mappa di calore della settimana di fatturazione in corso, la tua ultima azione e la ripartizione dei token. Gli anelli della finestra di 5 ore e della settimana mostrano una percentuale solo se viene da Anthropic, con l\'ora della lettura. Altrimenti restano grigi e mostrano i token contati e il tempo al reset. L\'anello Oggi mostra un multiplo della tua giornata tipica. Tutto qui proviene da oggi o dalla settimana in corso; ciò che copre un periodo più lungo si trova volutamente altrove.\n\nCalendario: gli ultimi due mesi come griglie mensili.\n\nAnalisi: i riepiloghi a 7 giorni e a N giorni come riquadri KPI colorati con mini grafici di tendenza, la distribuzione dei modelli e, se ce n\'è stata una, un riquadro sulla compattazione. 7 giorni sono oggi e i sei giorni precedenti; N è il periodo del report.\n\nReports: dashboard, report Markdown, report dei vault e CSV, ciascuno con la sua posizione nel vault e il momento dell\'ultima creazione. Anche il periodo del report e il formato CSV si impostano qui.\n\nImpostazioni: le stesse impostazioni della scheda impostazioni di Obsidian, senza lasciare la barra laterale.\n\nNell\'intestazione: la freccia forza un aggiornamento immediato, ⊟ passa alla vista mini con solo i tre anelli (⊞ torna indietro, come anche Impostazioni → Barra laterale) e ? apre questa guida.\n\nCiascuna delle quattro righe di token in Oggi porta un indicatore compatto: un punto verde quando il valore è vicino alla tua media recente, una freccia ambra quando è nettamente più alto. La finestra di confronto segue la tua impostazione di conservazione dei dati Claude, non un numero fisso di giorni.',
      },
      {
        title: 'Calendario attività',
        body:  'La pagina Calendario nella barra di icone mostra gli ultimi due mesi uno sotto l\'altro. Due invece di uno, perché a inizio mese una sola griglia mostrerebbe pochi giorni utili e nasconderebbe proprio la rincorsa che si sta cercando. Le frecce spostano la coppia più indietro, fin dove arriva l\'archivio; il calendario non va mai nel futuro.\n\nOgni giorno passato ha un punto colorato, ponderato rispetto alla tua media giornaliera recente: verde sotto la media, ambra intorno ad essa, rosso per un picco (2x o più). I giorni senza attività non hanno punto. Un clic su un giorno aggiunge una nota privata: è salvata nelle impostazioni del plugin, mai nei tuoi dati di sessione.',
      },
      {
        title: 'Modelli',
        body:  'Haiku: il più veloce e conveniente, ideale per attività rapide.\nSonnet: equilibrio tra capacità e costo.\nOpus: il più capace della linea Opus.\nFable: il modello pubblicato più capace di Anthropic, con il costo più elevato.\n\nLa barra colorata sotto il grafico dei 7 giorni mostra quale modello hai effettivamente utilizzato di più negli ultimi 7 giorni.',
      },
      {
        title: 'Sessioni',
        body:  'Ogni sessione di progetto in uno spazio di lavoro Claude Code ha un ID univoco. Una sessione = un contesto di conversazione continuo. La tabella Top Sessions della dashboard ordina le sessioni in base al volume totale di token nel periodo di lettura configurato (30 giorni per impostazione predefinita).',
      },
      {
        title: 'Vault Token Usage Controlling',
        body:  'Se utilizzi Claude Code su più vault Obsidian (vault separati per cliente, oppure un vault personale accanto a uno di lavoro), la scheda Vaults della dashboard HTML suddivide il consumo totale di token per vault, e per sottocartella all\'interno di un vault ogni volta che la directory di lavoro è cambiata durante una sessione.\n\nOgni vault ottiene una propria riga: token totali, quota sul consumo complessivo, giorni attivi e primo/ultimo giorno di attività. Una tabella di dettaglio giorno per vault mostra la stessa suddivisione per giorno di calendario, e un export autonomo Vault_Token_Usage_Projects.md (pagina Reports o palette dei comandi) è pensato per i fogli di calcolo: utile per ripartire i costi tra clienti o progetti in fase di fatturazione.\n\nI vault mostrano dove è stato avviato Claude Code. Per i token per progetto all\'interno di un vault, vedi "Albero dei progetti".',
      },
      {
        title: 'Dettaglio sottocartelle',
        body:  'La scheda Vaults della dashboard mostra per impostazione predefinita una riga per vault. Spunta "Show sub-folder detail" sopra la tabella: ogni vault con attività in sottocartelle riceve una freccia di espansione che mostra, direttamente nella tabella, la suddivisione dei token per sottocartella (etichetta, token, quota sul vault). L\'ordinamento continua ad applicarsi alle righe di vault; le sottorighe restano raggruppate sotto il loro vault. La stessa suddivisione è disponibile anche nell\'export Vault_Token_Usage_Projects.md.',
      },
      {
        title: 'Albero dei progetti',
        body:  'Imposta una cartella dei progetti (Impostazioni → Cartella dei progetti; Token Usage ne propone una dal tuo vault) e ogni sottocartella e nota al suo interno diventa un progetto, come albero fino alla sottocartella più profonda. Ogni nodo mostra i propri token e il totale con le sottocartelle. Senza cartella dei progetti non viene assegnato nulla.\n\nOgni passo di Claude, cioè ogni richiesta all\'API, va alla cartella in cui ha lavorato: i file scritti contano prima di quelli letti, e tra questi vince la cartella comune più profonda. Un passo senza percorso, come il testo di una risposta, va dove era andato il passo precedente. I passi che toccano più progetti insieme compaiono sotto Cross-project, il lavoro che non si può assegnare sotto Unassigned, per esempio quando Claude Code è stato avviato in una cartella di codice fuori dal tuo vault. Le note fuori dalla cartella entrano in un progetto con tu-project: Nome nel frontmatter. Le cartelle spostate vengono ritrovate tramite il nome, se oggi esiste esattamente una cartella con quel nome.\n\nTutto ciò che fa avanzare un progetto conta per il progetto, la ricerca, la lettura e la discussione quanto la scrittura di codice o testo. La dashboard indica anche su cosa si basa ogni assegnazione. Direct: Claude ha modificato un file del progetto in quel passo o ha proseguito subito dopo un passo del genere, oppure hai collegato la nota del progetto nella tua richiesta. From context: Claude ha letto nel progetto, ha risposto prima di toccare un file, oppure la sessione lavora soprattutto in questo progetto. Questi passi appartengono al progetto allo stesso modo, cambia solo il tipo di indizio. Open: passi in più progetti insieme o senza file nella tua cartella dei progetti. La quota diretta segue il tuo modo di lavorare: un lavoro operativo con molte modifiche dà una quota alta, ricerca e pianificazione una più bassa. Contano allo stesso modo, sono entrambi il tuo progetto. La colonna % of total della tabella è la quota di tutti i token (o del tempo) nel periodo scelto, sottocartelle comprese. Le righe annidate si sovrappongono, quindi solo le righe dello stesso livello sommate danno la riga sopra.\n\nLa scheda Projects della dashboard mostra l\'albero per 7 giorni, 30 giorni, All o Custom, per token o per tempo stimato con Claude (gli intervalli sotto i 15 minuti tra le voci del log, sempre segnati con ≈). Lo stato viene dalla nota della cartella del progetto o da una nota nella cartella con type: project. Il CSV Albero dei progetti ha gli stessi numeri. Dal tuo vault vengono letti solo i percorsi dei file e i campi del frontmatter status, type e tu-project, mai il testo delle tue note. Per l\'albero, dai log restano solo i numeri di token e i percorsi, mai quello che hai scritto.',
      },
      {
        title: 'Cosa viene misurato',
        body:  'Questo plugin legge ciò che Claude Code scrive su disco. Sono quindi coperti tutti i modi in cui usi Claude Code: nel terminale, in Obsidian, in un editor come VS Code e nella modalità agente integrata nell\'app desktop di Claude. Tutto confluisce negli stessi numeri.\n\nCiò che non può mostrare è la chat normale: le conversazioni nell\'app desktop o su claude.ai. Lì nessun conteggio di token viene salvato sul tuo computer; l\'unico segnale disponibile è una percentuale arrotondata del limite attuale, non i valori reali su cui si basa questo plugin.\n\nQuindi, se una giornata sembra più intensa di quanto suggeriscano i numeri, di solito il motivo è questo: il consumo in chat incide sullo stesso limite, ma non lascia alcuna traccia misurabile in locale. È anche uno dei motivi per cui l\'intervallo dei tuoi limiti raggiunti è ampio, e per cui solo le percentuali ufficiali dicono dove ti trovi davvero.',
      },
      {
        title: 'Compattazione',
        body:  'Quando una conversazione diventa lunga, Claude Code sostituisce la cronologia con un riassunto: automaticamente, con /compact o dopo una pausa più lunga. Scrivere quel riassunto è una richiesta a sé. Claude rilegge tutta la conversazione, in gran parte dalla cache del prompt, e scrive qualche migliaio di token di riassunto. La documentazione di Anthropic indica la compattazione come uno dei motivi per cui l\'utilizzo cresce.\n\nClaude Code le registra in un file separato accanto alla sessione (subagents/model-calls). Ho notato questo file solo con Claude Code 2.1.346, e Anthropic ne dice poco. Dalla 3.0 questo plugin legge quel file e conta le compattazioni in ogni totale, come qualsiasi altra richiesta: finestra di 5 ore, oggi, settimana, archivio, dashboard. La pagina Analisi mostra quante ce ne sono state negli ultimi 7 giorni e quanto sono costate.\n\nAnthropic non ha documentato questo formato di file. Se cambia, il plugin non ne conta nulla invece di tirare a indovinare. Le compattazioni più vecchie contano finché Claude Code ne conserva i file.',
      },
      {
        title: 'Archivio e dati a lungo termine',
        body:  'Claude Code elimina automaticamente i propri file di sessione: 30 giorni per impostazione predefinita, oppure il valore impostato in cleanupPeriodDays nelle impostazioni. Senza una copia altrove, tutto ciò che è più vecchio scompare definitivamente.\n\nL\'archivio risolve questo problema: ogni giorno in cui usi Claude Code, il plugin scrive un piccolo file di riepilogo in Token Usage Archive/ nel tuo vault: solo totali aggregati, mai le tue conversazioni reali. Ogni volta che apri Obsidian, controlla tutti i giorni ancora disponibili e completa qualsiasi giorno privo di file, comprese le lacune dovute a un periodo in cui il plugin non era attivo.\n\nDalla 3.0 ogni file giornaliero conserva anche i token per ora, ogni finestra di 5 ore, ogni limite raggiunto e ogni lettura ufficiale, così la scheda Limits della dashboard può mostrarli anche dopo che Claude Code ha cancellato i suoi log. Con una cartella dei progetti impostata conserva anche i token per cartella per la scheda Projects. Con il feed, le letture ufficiali vengono copiate senza modifiche in una cartella Limits dentro l\'archivio. Per distinguere i computer, le righe dei progetti e queste copie portano un ID dispositivo casuale da ~/.claude/token-usage-device.json, mai il nome del tuo computer.\n\nIl limite onesto: l\'archivio può salvare solo ciò che esiste ancora al momento dell\'apertura dell\'app. Se Obsidian resta chiuso più a lungo del periodo di conservazione impostato, i giorni intermedi scompaiono prima ancora che il plugin abbia la possibilità di vederli: non c\'è modo di aggirare questo limite senza un\'esecuzione continua. Aumenta la conservazione (Impostazioni → Claude data retention) se apri Obsidian meno di una volta al giorno, per dare al plugin un margine di sicurezza più ampio.',
      },
      {
        title: 'Panoramica dei costi (approssimativa, USD)',
        body:  'Input:        ~2 $ / 1 M di token (Sonnet 5.6)\nOutput:       ~10 $ / 1 M di token\nCache Write:  ~2,50 $ / 1 M di token (5 min), ~4 $ (1 ora)\nCache Read:   ~0,10 $ / 1 M di token (−95%)\n\nIl prezzo effettivo dipende dal tuo piano e dal modello. Questi valori mostrano perché un fattore di riutilizzo elevato riduce significativamente i costi.\n\nCosto e limiti sono due cose diverse, ma la cache rientra in entrambi: le scritture in cache contano chiaramente per i limiti e le letture un po\' (vedi «Cosa conta per un limite»). Una versione precedente di questo testo diceva che la cache non contava affatto. Era sbagliato ed è corretto nella 2.5.',
      },
    ],
  },
  // Spanish (Björn, 03.10.2026) — machine-assisted translation, reviewed for the terms that
  // carry meaning rather than word-for-word: "ventana de 5 horas", "semana de facturación",
  // "token" stays English as it does in every other language here.
  es: {
    loading:          'Cargando...',
    lastAction:       'Última acción',
    chipIn:           'Ent',
    chipOut:          'Sal',
    chipCWr:          'C.Esc',
    chipCRd:          'C.Lec',
    startedYesterday: 'Comenzó ayer',
    startedDate:      (d) => `Comenzó el ${d}`,
    spansDays:        'abarca varios días',
    startedToday:     (t) => `Comenzó hoy a las ${t}`,
    thisSession:      'Esta sesión',
    today:            'Hoy',
    calendarDay:      'Día natural · desde medianoche',
    sevenDays:        '7 días',
    thirtyDays:       (n) => `${n} días`,
    periodDays:       (n) => `${n} días`,
    periodMonths:     (n) => `${n} meses`,
    resetsIn:         (d) => `La ventana de 5 h de Claude se reinicia en: ~${d}`,
    glossaryTitle:    'Glosario y conceptos',
    glossarySub:      'Qué significa cada valor y cómo se relacionan',
    helpLink:         '↗ Documentación completa en langeatn.de',
    heatmapTitle:     'Mapa de actividad',
    heatmapCycle:     (range) => `Tu ciclo de facturación · ${range}`,
    timelineSub:      (v) => `Una celda = 2 horas, medida frente a tu bloque habitual de 2 horas (${v}, media de tus bloques activos). El rojo es más del doble.`,
    heatLegendVhigh:  'Muy alto',
    heatLegendHigh:   'Alto',
    heatLegendMedium: 'Medio',
    heatLegendLow:    'Bajo',
    heatLegendEmpty:  'Sin actividad',
    models:           'Modelos (últimos 7 días)',
    compactTitle:     'Compactación (últimos 7 días)',
    compactLine:      (n, c, cr) => `${n} ${n === 1 ? 'resumen' : 'resúmenes'} · ${c} contados · ${cr} leídos de la caché`,
    compactTip:       (n, c, cr, cw) => `${n} solicitudes de compactación\nContados (entrada + salida): ${c}\nLectura de caché: ${cr}\nEscritura de caché: ${cw}`,
    compactNote:      'Ya incluido en todos los totales. Resumir una conversación larga es una solicitud propia y cuenta para tu uso. Más en el glosario (?) en «Compactación».',
    last5h:           'Ventana de 5 h actual',
    waiting:          'Esperando la siguiente petición...',
    anchoredWindow:   'Ventana anclada · cuenta para el límite de uso',
    backBtn:          '← Volver',
    spikeAvg:         (r) => `↑ ${r}× media`,
    windowCleared:    'Ventana reiniciada · 5 h completas disponibles',
    noData:           'Token Usage: todavía no hay datos.',
    reportCreated:    'Informe de Token Usage creado.',
    reportFailed:     'Error al crear el informe: ',
    vaultReportCreated: 'Informe de vaults creado.',
    vaultReportFailed:  'Error al crear el informe del vault: ',
    dashOpened:       'Panel abierto en el navegador.',
    dashFailed:       'Error al abrir el panel: ',
    rowInput:         'Entrada',
    rowOutput:        'Salida',
    rowCWrite:        'C.Escritura',
    cwSplitTip:       (h1, m5) => `Escrituras de caché: ${h1} durante 1 hora (2x el precio de entrada), ${m5} durante 5 minutos (1,25x)`,
    rowCRead:         'C.Lectura',
    settingLang:      'Idioma',
    settingLangDesc:  'Idioma de la interfaz del plugin. Se aplica de inmediato.',
    settingDateFormat:     'Formato de fecha',
    settingDateFormatDesc: 'Cómo se muestran las fechas en cifras en la barra lateral, el informe y el panel. El informe y el panel lo aplican la próxima vez que se crean. Los nombres de archivo del archivo diario, el frontmatter y las exportaciones CSV no cambian.',
    dateFmtDmy: 'Día primero',
    dateFmtIso: 'ISO 8601',
    dateFmtMdy: 'Mes primero',
    settingSidebarView:     'Barra lateral',
    settingSidebarViewDesc: 'La vista completa muestra todas las páginas. La vista mini solo muestra los tres anillos de "Situación actual" (ventana de 5 h, hoy, esta semana), para una barra lateral compartida con muchos otros plugins. El pequeño botón en la cabecera de la barra lateral también cambia de vista.',
    sidebarFull: 'Vista completa',
    sidebarMini: 'Vista mini',
    toMiniTip:   'Cambiar a la vista mini',
    toFullTip:   'Cambiar a la vista completa',
    miniMenuTip: 'Panel, informe y exportación CSV',
    settingRefresh:   'Intervalo de actualización automática (segundos)',
    settingRefreshDesc: 'Intervalo de sondeo de reserva. El vigilante de archivos detecta por sí solo las nuevas respuestas de Claude, a más tardar en 30 segundos. Esto es solo el respaldo.',
    settingReport:    'Ruta del informe en el vault',
    settingReportDesc: 'Ruta relativa al vault: el archivo vive dentro de tu carpeta del vault, junto a tus notas, y se sobrescribe con cada clic. Usa el botón para abrir su ubicación.',
    settingVaultReport:    'Ruta del informe de vaults en el vault',
    settingVaultReportDesc: 'Ruta relativa al vault para el desglose de uso por vault: un archivo aparte del informe principal, útil para entregar a clientes como referencia de uso o facturación. Usa el botón para abrir su ubicación.',
    settingDash:      'Ruta del panel en el vault',
    settingDashDesc:  'Ruta relativa al vault: el archivo vive dentro de tu carpeta del vault, se regenera con cada clic y se abre en tu navegador predeterminado. Usa el botón para abrir su ubicación.',
    settingArchive:        'Carpeta de archivo en el vault',
    settingArchiveDesc:    'Carpeta relativa al vault: vive dentro de tu carpeta del vault y guarda resúmenes diarios de uso, un pequeño archivo Markdown por día (solo agregados, nunca el contenido de las sesiones). Permite conservar tendencias a largo plazo incluso después de que Claude Code borre los archivos de sesión originales. Usa el botón para abrir su ubicación.',
    activeDaysTitle:  'Días activos',
    activeDaysSub:    'en esta semana de facturación',
    csvBtnTitle:      'Exportar archivos CSV a tu vault',
    csvMenuTarget:    (f) => `Escribe en: ${f}`,
    csvMenuAll:       'Los cuatro archivos',
    csvMenuProjects:  'Resumen de vaults',
    csvMenuDaily:     'Detalle diario',
    csvMenuKpis:      'Indicadores clave',
    settingCsv:       'Carpeta de exportación CSV en el vault',
    settingCsvDesc:   'Carpeta relativa al vault para las exportaciones CSV. Ejecuta uno de los comandos «Export … CSV» desde la paleta de comandos y los archivos acaban aquí. El panel ofrece las mismas exportaciones, pero esas son descargas del navegador y van donde el navegador las deje: una página web no puede elegir carpeta.',
    settingProjects:     'Carpeta de proyectos',
    settingProjectsDesc: 'Carpeta relativa al vault cuyas subcarpetas y notas son tus proyectos, varias separadas por comas. Token Usage asigna los tokens de cada paso a la carpeta en la que trabajó Claude, como árbol hasta la subcarpeta más profunda. Solo se leen las rutas de los archivos y los campos del frontmatter status, type y tu-project, nunca el texto de tus notas. Vacío: sin árbol de proyectos.',
    settingProjectsHint: (f) => `Sugerencia de tu vault: ${f}`,
    settingProjectsUse:  'Usar la sugerencia',
    csvNoData:        'Todavía no hay datos para exportar: abre primero la barra lateral de Token Usage.',
    csvFolderFailed:  (f) => `No se pudo crear la carpeta de exportación: ${f}`,
    csvWritten:       (n, f) => `${n} archivo(s) CSV escritos en ${f}`,
    settingArchiveEnabled:     'Activar archivo diario',
    settingArchiveEnabledDesc: 'Escribe automáticamente un archivo de resumen diario. Desactívalo si no quieres que el plugin cree archivos en tu vault.',
    settingReportPeriod:     'Periodo del informe',
    settingReportPeriodDesc: 'Hasta dónde miran hacia atrás el panel y el informe. Más allá de tu retención de datos de Claude, esto se completa desde el archivo diario: los días recientes siguen en vivo, los antiguos vienen de Token Usage Archive/.',
    verdictHigh:      (d) => `Más alto que tu media de ${d} días para este tipo, merece un vistazo.`,
    verdictNormal:    (d) => `Cerca de tu media de ${d} días para este tipo.`,
    tileTotal:        'Total',
    tileCalls:        'Llamadas',
    tileActiveDays:   'Días activos',
    tileAvgPerDay:    'Media / día activo',
    railOverview:     'Resumen',
    railAnalytics:    'Analíticas',
    railCalendar:     'Calendario',
    railSettings:     'Ajustes',
    railReports:      'Reports',
    repIntro:         'Todo lo que el plugin puede escribir o abrir por ti. Los archivos del vault se sobrescriben en cada ejecución.',
    repPeriodDesc:    'Hasta dónde miran atrás el dashboard y los informes. También fija el grupo de mosaicos más largo en Analíticas. Los días más antiguos vienen del archivo diario.',
    repDashTitle:     'Dashboard',
    repDashDesc:      'Gráficos y tablas en tu navegador: límites, vaults, proyectos, sesiones. Una instantánea, reconstruida cada vez que lo abres.',
    repDashBtn:       'Abrir el dashboard',
    repReportTitle:   'Informe Markdown',
    repReportDesc:    'Las cifras clave como nota en tu vault, legible en Obsidian y fácil de enlazar.',
    repReportBtn:     'Crear informe',
    repVaultTitle:    'Informe de vaults',
    repVaultDesc:     'Los tokens por vault y subcarpeta en una nota aparte, práctico para facturar a varios clientes.',
    repVaultBtn:      'Crear informe de vaults',
    repCsvTitle:      'Exportación CSV',
    repCsvDesc:       'Tablas para Excel o LibreOffice, escritas en una carpeta de tu vault. El dashboard ofrece los mismos archivos como descargas del navegador.',
    repFile:          'Archivo en el vault',
    repFolder:        'Carpeta en el vault',
    repNever:         'Aún no creado',
    settingCsvFormat: 'Formato',
    csvFormatIntl:    'Internacional (coma, 1.5)',
    csvFormatEu:      'Excel europeo (punto y coma, 1,5)',
    repCsvFormatDesc: 'Internacional funciona en todas partes. Elige europeo si Excel pone todo en una sola columna, como con la configuración alemana, francesa, italiana o española.',
    csvMenuPtree:     'Árbol de proyectos',
    settingMovedNote: 'El periodo del informe y las ubicaciones del dashboard, los informes y los CSV están ahora en la página Reports (icono en la barra).',
    repLast:          (w) => `Última creación: ${w}`,
    settingReset:     'Reinicio semanal',
    settingResetDesc: 'Configuración única: ejecuta /usage en Claude Code, mira cuándo se reinicia tu límite semanal e indícalo aquí. Anthropic lo asigna por cuenta: no es igual para todos. Hasta que lo hagas, el plugin supone domingo a las 18:00 y cualquier cifra semanal puede estar desviada.',
    settingResetAuto: (d) => `Detectado automáticamente a partir de tu límite semanal alcanzado el ${d}, no hace falta configurar nada. Cámbialo abajo solo si parece incorrecto.`,
    settingResetFeed: (d) => `Tomado del feed oficial (lectura del ${d}), exacto al minuto y correcto también tras un cambio de hora: no hace falta configurar nada. Un valor que fijes abajo vale hasta que vuelva a coincidir con el feed.`,
    settingResetDone: (d) => `Establecido manualmente el ${d}. Actualízalo si tu reinicio cambia (por ejemplo tras un cambio de hora).`,
    calSun: 'Domingo', calMon: 'Lunes', calTue: 'Martes', calWed: 'Miércoles',
    calThu: 'Jueves', calFri: 'Viernes', calSat: 'Sábado',
    settingSource:    (p) => `Fuente: ${p}, no se necesita clave de API.`,
    settingCleanup:     'Retención de datos de Claude (días)',
    settingCleanupDesc: 'Controla cuánto tiempo conserva Claude Code los archivos de sesión. Por defecto: 30 días. Para control a largo plazo (tendencias de coste, comparación de contratos) se recomiendan 90–180 días. Escribe directamente en el settings.json de Claude Code; se crea automáticamente una copia (.bak) antes de cada cambio.',
    settingPathsHeading: 'Ubicaciones de archivos',
    settingShowInFolder: 'Mostrar en la carpeta',
    settingShowInFolderFailed: 'No se pudo abrir el explorador de archivos para esta ruta: ',
    cleanupSaved:  (n) => `Retención actualizada: Claude Code conservará ahora los archivos de sesión durante ${n} días.`,
    cleanupFailed: 'Error al actualizar la retención: ',
    archiveBackfilled: (n) => `Token Usage archivó ${n} días de historial.`,
    archiveDatesFixed: (n) => `Token Usage movió ${n} días del archivo a su fecha correcta. Hasta ahora figuraban un día antes.`,
    calPrev:          'Mes anterior',
    calNext:          'Mes siguiente',
    calNoteTitle:     (d) => `Nota: ${d}`,
    calNotePlaceholder: 'Añade una nota sobre el uso de este día (opcional)...',
    calNoteSave:      'Guardar',
    calNoteDelete:    'Eliminar nota',
    calNoteCancel:    'Cancelar',
    calNoteAdd:       'Haz clic para añadir una nota',
    calNoteEdit:      'Haz clic para editar la nota',
    limitPulseTitle:    'Situación actual',
    limitPulse5h:       'Ventana 5 h',
    limitPulseToday:    'Hoy',
    limitPulseWeek:     'Esta semana',
    pulseRead:          (tm) => `lectura ${tm}`,
    pulseSince:         (v) => `+${v} desde entonces`,
    pulseProjected:     'proyectado',
    pulseOfficialAt:    (p, tm) => `oficial ${p}% a las ${tm}`,
    pulseSinceReset:    'proyectado desde el reinicio',
    pulseResetIn:       (v) => `reinicio en ${v}`,
    pulseNoReading5h:   'aún no hay lectura en esta ventana',
    pulseNoReadingWk:   'aún no hay lectura esta semana',
    pulseNoFeed:        'sin valor oficial',
    pulseReached:       'límite alcanzado',
    pulseUsual:         (x) => `${x}x tu día habitual`,
    pulseSpan:          (lo, hi, n) => `Hasta ahora tu ventana de 5 h se llenó tras entre ${lo} y ${hi} (${n} límites alcanzados).`,
    pulseSpanOne:       (v) => `Hasta ahora tu ventana de 5 h se llenó una vez, tras ${v}.`,
    pulseSpanTipFeed:   'Entrada + salida contadas desde el inicio de ventana que indica Anthropic hasta cada límite alcanzado. Lo rápido que se llena una ventana depende sobre todo de cuánto contexto arrastra una sesión.',
    pulseSpanTipLogs:   'Entrada + salida contadas desde el inicio de ventana reconstruido a partir de tus registros hasta cada límite alcanzado. Si claude.ai u otro dispositivo abrió la ventana, el inicio puede variar unos minutos.',
    pulseFeedHint:      'Los porcentajes oficiales necesitan el feed.',
    pulseFeedLink:      'Cómo configurarlo',
    pulseTip5h:         (p, tm, v) => `Oficial ${p}% a las ${tm}. Dentro de una ventana solo puede subir, así que es un mínimo. Contado desde entonces: ${v}.`,
    pulseTipWkProjected: (p, tm, v, lim) => `Oficial ${p}% a las ${tm}, continuado con ${v} contados desde entonces, frente al límite semanal que resulta del feed (~${lim}).`,
    pulseTipWkSinceReset: (lim) => `Aún no hay lectura desde el reinicio semanal. Proyectado desde 0% con el límite de la semana anterior (~${lim}).`,
    pulseTipWkOfficial: (p, tm) => `Oficial ${p}% a las ${tm}.`,
    pulseTipCounted:    'Contado: entrada y salida. Anthropic también cuenta el contexto que una sesión envía con cada solicitud, así que porcentaje y tokens no coinciden directamente.',
    pulseTipNoFeed:     'Solo tokens contados. Token Usage muestra un porcentaje de límite solo si viene de Anthropic, a través del feed.',
    pulseTipToday:      'Tu día habitual es tu media por día activo. Anthropic no tiene límite diario.',
    pulseMoreWeekly:    (n, p, tm) => `Límite semanal de ${n}: ${p}% (oficial, lectura ${tm})`,
    pulseMore:          (n, p, tm) => `${n}: ${p}% (oficial, lectura ${tm})`,
    helpSections: [
      {
        title: 'Tokens',
        body:  'La unidad que Claude factura. Cada palabra, signo de puntuación y espacio de un mensaje se divide en tokens: aproximadamente 4 caracteres o 3/4 de palabra cada uno. Se cuentan por separado TANTO lo que envías COMO la respuesta de Claude.',
      },
      {
        title: 'Entrada y salida',
        body:  'Entrada = todo lo que envías (mensaje + historial de la conversación + prompt del sistema). Salida = todo lo que Claude escribe de vuelta. Los tokens de salida suelen costar entre 3 y 5 veces más que los de entrada.',
      },
      {
        title: 'C.Escritura: escritura en caché',
        body:  'Cuando Claude procesa por primera vez un contexto largo, lo guarda («escribe») en una caché de prompts. Hay dos tipos con precios distintos: una escritura de caché de 5 minutos cuesta 1,25× el precio de entrada, una de 1 hora cuesta 2×. En mis propios registros, cerca del 90 % de las escrituras de caché de Claude Code con suscripción fueron del tipo de 1 hora, mientras que los subagentes escribían cachés de 5 minutos. Pasa el ratón por la fila C.Escritura para ver el reparto del periodo. Las escrituras de caché también cuentan para el límite de 5 horas (ver «Qué cuenta para un límite»).',
      },
      {
        title: 'C.Lectura: lectura de caché',
        body:  'Cualquier petición posterior que reutilice el mismo contexto en caché cuesta solo una fracción del precio de entrada: 0,1× en la mayoría de los modelos, 0,05× en Opus y Sonnet 5.5 y 5.6, 0,025× en Fable 5.1 y 5.2 (página de precios de Anthropic, diciembre de 2026). Un valor alto de C.Lectura significa que estás trabajando de forma eficiente con el mismo material.',
      },
      {
        title: 'C.Escritura vs C.Lectura: qué dice la proporción',
        body:  'Factor de reutilización = C.Lectura ÷ C.Escritura. Proporción alta → concentración profunda, el mismo contexto en muchas peticiones. Proporción baja → modo exploratorio, cambios constantes de contexto.\n\n≥ 8×  Concentración profunda: excelente rendimiento de la caché.\n3–8×  Equilibrado: trabajo enfocado con algo de variedad.\n1–3×  Exploratorio: contexto nuevo con frecuencia.\n< 1×  Reutilización mínima: sobre todo sesiones cortas independientes.',
      },
      {
        title: 'Ventana de 5 horas',
        body:  'Ventana anclada de 5 horas que corresponde al periodo de límite de uso de Claude. Se abre con tu primer mensaje y dura exactamente cinco horas. Una nueva ventana empieza solo cuando ese plazo ha transcurrido por completo: las ventanas se encadenan en bloques fijos de cinco horas; una pausa a mitad de camino no abre una nueva, y trabajar sin interrupción no mantiene una abierta más allá de sus cinco horas. No es una ventana móvil de «las últimas cinco horas». Esto es independiente del reinicio semanal: el tope semanal se reinicia según su propio calendario y no obliga a que empiece una nueva ventana de 5 horas en ese mismo momento.\n«La ventana de 5 h de Claude se reinicia en: ~Xh Ym» cuenta atrás hasta el final de la ventana abierta.\n~ = aproximación: los archivos de sesión se escriben al completarse cada respuesta, no al iniciarse la sesión. Puede haber un retraso de 10 a 25 min. Para la hora exacta, consulta Claude Code o claude.ai.',
      },
      {
        title: 'Qué cuenta para un límite',
        body:  'Anthropic aplica dos límites y nada más: la ventana de 5 horas de arriba y un límite semanal que se reinicia en un día y una hora fijos. No hay límite diario, así que el anillo Hoy no es una cuota (ver «El anillo Hoy»).\n\nCuentan los tokens de entrada y salida. La caché tampoco es gratis: mediciones frente a los porcentajes oficiales (octubre de 2026) indican que las escrituras en caché cuentan claramente y las lecturas un poco. Las cifras de este plugin cuentan solo entrada y salida.\n\nDesde la 2.5, Token Usage muestra un porcentaje de límite solo si viene de Anthropic, siempre con la hora de la lectura. Para eso necesitas el feed, un pequeño archivo con los porcentajes oficiales (~/.claude/ratelimit-log.jsonl, configuración en la página de ayuda). Entre dos lecturas la semana se continúa con tus tokens contados y se marca como «proyectado». La ventana de 5 horas no, porque lo rápido que se llena depende sobre todo de cuánto contexto arrastra una sesión, y los registros locales no lo dicen de forma fiable. Sin feed ves los tokens contados, el tiempo hasta el reinicio y el rango en el que tu ventana de 5 horas se ha llenado hasta ahora.',
      },
      {
        title: 'El anillo Hoy',
        body:  'No hay límite diario. Anthropic solo limita la ventana de 5 horas y la semana. El anillo Hoy compara lo que has usado hoy con tu propia media por día activo, calculada sobre todos los días que Claude Code conserva (tu ajuste de retención de datos), y lo muestra como múltiplo: 2,0x significa que hoy trabajas el doble de lo habitual, nada más. Por eso el anillo se queda gris: un día intenso es un cambio en tu forma de trabajar, no un aviso. Lo cerca que estás de un límite solo lo muestran los anillos de la ventana de 5 horas y de la semana, y solo con un valor oficial.',
      },
      {
        title: 'Mapa de actividad',
        body:  'La cuadrícula de la página Hoy cubre tu semana de facturación en curso. Una fila por día natural, una celda cada dos horas, doce celdas por día.\n\nTiene ocho filas, no siete: una semana que va por ejemplo del domingo 17:00 al domingo siguiente 17:00 toca ocho fechas, así que la primera y la última fila son parciales a propósito. Las celdas fuera de la ventana se dibujan solo como contornos, lo que hace visible el límite de tu ciclo.\n\nEl color compara cada celda con tu propio bloque habitual de 2 horas: la media de todos los bloques de 2 horas con actividad en los días guardados (el valor aparece bajo la cuadrícula). Bajo es menos de la mitad, medio hasta ese valor, alto hasta el doble, rojo más del doble. Hasta la 2.1 las celdas se medían frente a un límite de 5 horas estimado, que ya no existe. El matiz dentro de un color indica dónde se sitúa la celda en su franja.\n\nTres tipos de vacío se mantienen separados: fuera de la ventana (solo contorno), aún no alcanzado (tenue) y realmente sin actividad (relleno). Solo el último dice algo sobre cómo fue tu semana.\n\nJunto a la cuadrícula, Días activos cuenta los días de esta semana de facturación con actividad.',
      },
      {
        title: 'Exportar tus datos',
        body:  'Cuatro archivos CSV: el resumen de vaults, la matriz día por vault, los indicadores clave y el árbol de proyectos. Dos caminos para obtenerlos, y acaban en sitios distintos.\n\nPágina Reports de la barra lateral: el plugin escribe los archivos en tu vault, en la carpeta CSV indicada en esa página. Las mismas exportaciones están en la paleta de comandos, en "Export".\n\nMenú CSV Export del dashboard: el dashboard es una página del navegador, así que entrega el archivo al navegador, y este decide dónde se guarda, normalmente en tu carpeta de descargas. Una página web no puede elegir una carpeta de destino; es una regla del navegador, no una función que falte.\n\nEl formato elegido en la página Reports vale para ambos caminos. Internacional (coma, punto decimal) funciona en todas partes. Excel europeo (punto y coma, coma decimal) es para Excel con configuración alemana, francesa, italiana o española, que si no pone todo en una sola columna. Las fechas siguen en formato ISO en ambos casos. El árbol de proyectos necesita una carpeta de proyectos (ver "Árbol de proyectos"). Todo se genera en local y no se sube nada.',
      },
      {
        title: 'Reinicio semanal',
        body:  'El límite semanal se reinicia en un momento fijo que varía según la cuenta. Todo lo semanal depende de él: el anillo de la semana, la previsión y el mapa de actividad.\n\nNormalmente no tienes que configurar nada. Con el feed, el plugin toma el reinicio exacto de la lectura oficial. Sin feed, lo lee del mensaje que Claude escribe cuando alcanzas el límite semanal. En ambos casos los ajustes muestran una marca verde y de dónde viene el valor. El reinicio de Anthropic está fijado en UTC, así que su hora local se desplaza una hora con el cambio de horario. Desde la 2.5 un reinicio detectado lo sigue automáticamente. Mientras no se haya detectado ningún reinicio, el plugin supone domingo 18:00 y lo indica.\n\nPuedes fijarlo a mano en Ajustes → Reinicio semanal. Un ajuste manual tiene prioridad y se queda en hora local: la detección automática no lo sobrescribe, solo lo confirma.',
      },
      {
        title: 'Las tres vistas temporales',
        body:  'Tres cortes independientes de los mismos datos: no están anidados automáticamente.\n\nÚltima sesión de 5 horas: la ventana anclada descrita arriba. Cuenta para tu límite de uso.\n\nEsta sesión: todas las entradas con el ID de sesión actual, sin importar la fecha. Una sesión de Claude Code puede abarcar varios días. Si empezaste ayer y sigues en ella hoy, «Esta sesión» mostrará más tokens que «Hoy». Es lo esperado: la sesión acumula más allá de los límites del calendario.\n\nHoy: día natural desde medianoche, sin importar de qué sesión vengan los tokens.\n\nLa descripción bajo cada título muestra su alcance exacto de un vistazo. Explicación completa en langeatn.de/media/token-usage/',
      },
      {
        title: 'Tus límites alcanzados y el rango',
        body:  'Anthropic no publica los límites en tokens. Hasta la 2.1, Token Usage los estimaba a partir de tus propios límites alcanzados. Comparé esa estimación con los porcentajes oficiales durante once días en octubre de 2026: en la ventana de 5 horas se desviaba de media 36 puntos, y en el momento en que una ventana estaba oficialmente llena el anillo marcaba entre el 61 y el 217 por ciento. Por eso ya no hay un límite estimado.\n\nLo que queda es el rango: el recuento de tokens más bajo y el más alto (entrada + salida, desde el inicio de la ventana hasta el límite) con el que tu ventana de 5 horas se ha llenado hasta ahora. Muestra lo amplio que es en realidad. Con el feed, el inicio de la ventana viene de Anthropic. Sin feed, se reconstruye a partir de tus registros y puede variar unos minutos si claude.ai u otro dispositivo abrió la ventana.',
      },
      {
        title: 'La barra lateral',
        body:  'Una barra de iconos a la izquierda cambia entre cinco páginas.\n\nResumen: tres anillos (ventana 5 h, hoy, esta semana), el mapa de actividad de la semana de facturación en curso, tu última acción y el desglose de tokens. Los anillos de la ventana de 5 horas y de la semana muestran un porcentaje solo si viene de Anthropic, con la hora de la lectura. Si no, se quedan grises y muestran los tokens contados y el tiempo hasta el reinicio. El anillo Hoy muestra un múltiplo de tu día habitual. Todo aquí es de hoy o de la semana en curso; lo que abarca más tiempo está deliberadamente en otro sitio.\n\nCalendario: los dos últimos meses como cuadrículas mensuales.\n\nAnalíticas: los resúmenes de 7 días y de N días como mosaicos KPI de colores con minigráficos de tendencia, la distribución de modelos y, si la hubo, un recuadro sobre la compactación. 7 días son hoy y los seis días anteriores; N es el periodo del informe.\n\nReports: dashboard, informe Markdown, informe de vaults y CSV, cada uno con su ubicación en tu vault y cuándo se creó por última vez. El periodo del informe y el formato CSV también se ajustan aquí.\n\nAjustes: los mismos ajustes que en la pestaña de configuración de Obsidian, sin salir de la barra lateral.\n\nEn el encabezado: la flecha fuerza una actualización inmediata, ⊟ cambia a la vista mini con solo los tres anillos (⊞ vuelve atrás, igual que Ajustes → Barra lateral) y ? abre esta ayuda.\n\nCada una de las cuatro filas de tokens de Today lleva un marcador compacto: un punto verde cuando el valor está cerca de tu media reciente, una flecha ámbar cuando es claramente más alto. La ventana de comparación sigue tu ajuste de retención de datos de Claude, no un número fijo de días.',
      },
      {
        title: 'Calendario de actividad',
        body:  'La página Calendario de la barra de iconos muestra los dos últimos meses uno debajo del otro. Dos en vez de uno, porque a principios de mes una sola cuadrícula mostraría apenas unos días útiles y ocultaría justo el arranque que se busca. Las flechas desplazan el par hacia atrás, hasta donde llegue el archivo; el calendario nunca va al futuro.\n\nCada día pasado lleva un punto de color ponderado respecto a tu media diaria reciente: verde por debajo, ámbar alrededor, rojo en un pico (2× o más). Los días sin actividad no tienen punto. Un clic en un día añade una nota privada: se guarda en los ajustes del plugin, nunca en tus datos de sesión.',
      },
      {
        title: 'Modelos',
        body:  'Haiku, Sonnet, Opus y Fable tienen precios muy distintos. La barra de modelos muestra qué parte de tus tokens de los últimos 7 días corresponde a cada uno. Si Opus domina el gráfico, ahí está la mayor parte de tu gasto.',
      },
      {
        title: 'Sesiones',
        body:  'Cada sesión de un proyecto de Claude Code tiene un ID único. Una sesión = un contexto de conversación continuo. La tabla de sesiones principales del panel ordena las sesiones por volumen total de tokens dentro de tu ventana de lectura configurada (30 días por defecto).',
      },
      {
        title: 'Control de uso por vault',
        body:  'Claude Code registra en cada petición el directorio de trabajo desde el que se ejecutó. A partir de ahí, el plugin agrupa el uso por vault y por subcarpeta: útil para facturar a varios clientes o para ver qué área de trabajo consume realmente tu presupuesto.\n\nEl panel muestra la vista por vault; la exportación Markdown separada añade el detalle por subcarpeta.\n\nLos vaults muestran dónde se inició Claude Code. Para los tokens por proyecto dentro de un vault, ver "Árbol de proyectos".',
      },
      {
        title: 'Detalle de subcarpetas',
        body:  'Dentro de un vault, el plugin distingue además las subcarpetas desde las que se ejecutaron las peticiones. La casilla del panel controla solo la legibilidad en pantalla: las exportaciones CSV y Markdown incluyen siempre el detalle completo.',
      },
      {
        title: 'Árbol de proyectos',
        body:  'Elige una carpeta de proyectos (Ajustes → Carpeta de proyectos; Token Usage te propone una de tu vault) y cada subcarpeta y nota que contenga se convierte en un proyecto, en forma de árbol hasta la subcarpeta más profunda. Cada nodo muestra sus propios tokens y el total con sus subcarpetas. Sin carpeta de proyectos no se asigna nada.\n\nCada paso de Claude, es decir, cada solicitud a la API, va a la carpeta en la que trabajó: los archivos escritos cuentan antes que los leídos, y de ellos gana la carpeta común más profunda. Un paso sin ruta, como el texto de una respuesta, va donde fue el paso anterior. Los pasos que tocan varios proyectos a la vez aparecen como Cross-project, el trabajo que no se puede asignar como Unassigned, por ejemplo cuando Claude Code se inició en una carpeta de código fuera de tu vault. Las notas fuera de la carpeta se unen a un proyecto con tu-project: Nombre en su frontmatter. Las carpetas que moviste se encuentran de nuevo por su nombre si hoy existe exactamente una carpeta con ese nombre.\n\nTodo lo que hace avanzar un proyecto cuenta para él, la investigación, la lectura y la conversación tanto como escribir código o texto. El dashboard indica además en qué se basa cada asignación. Direct: Claude cambió un archivo del proyecto en ese paso o siguió justo después de un paso así, o enlazaste la nota del proyecto en tu pregunta. From context: Claude leyó en el proyecto, respondió antes de tocar un archivo, o la sesión trabaja sobre todo en este proyecto. Estos pasos pertenecen al proyecto igual que los demás, solo cambia el tipo de indicio. Open: pasos en varios proyectos a la vez o sin archivo en tu carpeta de proyectos. La parte directa sigue tu forma de trabajar: la ejecución con muchos cambios da una parte alta, la investigación y la planificación una más baja. Las dos cuentan igual, las dos son tu proyecto. La columna % of total de la tabla es la parte de todos los tokens (o del tiempo) en el periodo elegido, subcarpetas incluidas. Las filas anidadas se solapan, así que solo las filas del mismo nivel suman la fila de arriba.\n\nLa pestaña Projects del dashboard muestra el árbol para 7 días, 30 días, All o Custom, por tokens o por el tiempo estimado con Claude (los intervalos de menos de 15 minutos entre entradas del log, siempre marcados con ≈). El estado viene de la nota de carpeta del proyecto o de una nota en la carpeta con type: project. El CSV Árbol de proyectos tiene las mismas cifras. De tu vault solo se leen las rutas de archivos y los campos del frontmatter status, type y tu-project, nunca el texto de tus notas. Para el árbol, de los logs solo se guardan cifras de tokens y rutas, nunca lo que escribiste.',
      },
      {
        title: 'Qué se mide',
        body:  'Este plugin lee lo que Claude Code escribe en disco, así que cubre todas las formas de usar Claude Code: en una terminal, dentro de Obsidian, en un editor como VS Code y el modo agente integrado en la aplicación de escritorio de Claude. Todo acaba en los mismos números.\n\nLo que no puede mostrar es el chat normal: las conversaciones en la aplicación de escritorio de Claude o en claude.ai. Esas nunca escriben recuentos de tokens en tu máquina; la única señal de uso disponible allí es un porcentaje redondeado de tu límite actual, no los recuentos reales sobre los que se construye este plugin.\n\nAsí que si un día parece más intenso de lo que sugieren las cifras, esa suele ser la razón: tu uso del chat cuenta para el mismo límite del plan, pero no deja rastro local que medir. También es una de las razones por las que el rango de tus límites alcanzados es amplio, y por las que solo los porcentajes oficiales dicen dónde estás realmente.',
      },
      {
        title: 'Compactación',
        body:  'Cuando una conversación se alarga, Claude Code sustituye su historial por un resumen: automáticamente, con /compact o tras una pausa larga. Escribir ese resumen es una solicitud propia. Claude vuelve a leer toda la conversación, en su mayor parte desde la caché del prompt, y escribe unos miles de tokens de resumen. La documentación de Anthropic menciona la compactación como uno de los motivos por los que aumenta el uso.\n\nClaude Code las guarda en un archivo aparte, junto a la sesión (subagents/model-calls). Solo me di cuenta de ese archivo con Claude Code 2.1.346, y Anthropic dice poco al respecto. Desde la 3.0, este plugin lee ese archivo y cuenta las compactaciones en cada total, como cualquier otra solicitud: ventana de 5 horas, hoy, semana, archivo, dashboard. La página Analíticas muestra cuántas hubo en los últimos 7 días y cuánto costaron.\n\nAnthropic no ha documentado ese formato de archivo. Si cambia, el plugin no cuenta nada de él en lugar de adivinar. Las compactaciones más antiguas cuentan mientras Claude Code conserve sus archivos.',
      },
      {
        title: 'Archivo y datos a largo plazo',
        body:  'Claude Code borra sus propios archivos de sesión automáticamente: 30 días por defecto, o lo que configures en cleanupPeriodDays en Ajustes. Sin una copia en otro sitio, todo lo anterior se pierde definitivamente.\n\nEl archivo resuelve esto: cada día que usas Claude Code, el plugin escribe un pequeño archivo de resumen en Token Usage Archive/ dentro de tu vault: solo totales agregados, nunca tus conversaciones. Cada vez que abres Obsidian, revisa todos los días todavía disponibles y rellena los que aún no tienen archivo, incluidos los huecos por haber estado cerrado un tiempo.\n\nDesde la 3.0 cada archivo diario guarda también los tokens por hora, cada ventana de 5 horas, cada límite alcanzado y cada lectura oficial, para que la pestaña Limits del dashboard pueda mostrarlos aunque Claude Code haya borrado sus logs. Con una carpeta de proyectos definida, guarda además los tokens por carpeta para la pestaña Projects. Con el feed, las lecturas oficiales se copian sin cambios en una carpeta Limits dentro del archivo. Para distinguir ordenadores, las filas de proyecto y estas copias llevan un ID de dispositivo aleatorio de ~/.claude/token-usage-device.json, nunca el nombre de tu ordenador.\n\nEl límite honesto: el archivo solo puede guardar lo que todavía existe en el momento en que abres la aplicación. Si Obsidian permanece cerrado más tiempo que tu periodo de retención, los días intermedios desaparecen antes de que el plugin llegue a verlos: no hay forma de evitarlo sin ejecutarse de forma continua. Aumenta la retención (Ajustes → Retención de datos de Claude) si abres Obsidian menos de una vez al día, para darle un margen más amplio.',
      },
      {
        title: 'Resumen de costes (aproximado, USD)',
        body:  'Entrada:        ~2 $ / 1 M de tokens (Sonnet 5.6)\nSalida:         ~10 $ / 1 M de tokens\nC.Escritura:    ~2,50 $ / 1 M de tokens (5 min), ~4 $ (1 h)\nC.Lectura:      ~0,10 $ / 1 M de tokens (−95 %)\n\nEl precio real depende de tu plan y del modelo. Estas cifras muestran por qué un factor de reutilización alto reduce los costes de forma notable.\n\nCoste y límites son dos cosas distintas, pero la caché forma parte de ambos: las escrituras en caché cuentan claramente para los límites y las lecturas un poco (ver «Qué cuenta para un límite»). Una versión anterior de este texto decía que la caché no contaba en absoluto. Era incorrecto y está corregido en la 2.5.',
      },
    ],
  },
};

// ── Helpers ──────────────────────────────────────────────────────

// intensityColor() removed in v2.0 — its only caller was the Classic bar chart, which is gone.
// The dashboard's twin (intensityColorJs) went the same way once the billing-week bar stopped
// colouring by relative height. heatBandColor() followed on 01.10.2026 with the 4h-block heatmap
// it coloured, and dayHeatBand() on 02.10.2026 with the 30-day grid, when Björn had that removed
// from Analytics. The one surviving heatmap is the weekly 2h grid on Today; its bands live in
// slotHeatBand()/slotShade() and measure against the session-limit estimate, not a daily average.

// Compact progress ring for the sidebar (v2.0). The dashboard has its own ringSvg() inside the
// template literal; this is the Obsidian-side twin, deliberately a separate small function
// rather than a shared one — the two live in different worlds (Node-side DOM vs. browser
// template string) and the dashboard's version carries a glow filter this one does not need at
// 44px. Colour comes in as a CSS variable so the ring follows the theme like everything else.
// `center` (2.5, optional): what stands in the middle instead of "NN%". Built only from numbers
// and fixed strings inside the plugin ("2.5x", "≈23%", "–"), never from log data.
function auRingSvg(pct, cssColor, size, center) {
  const s = size || 44;
  const stroke = 4.5;
  const r = (s - stroke) / 2 - 1;
  const c = 2 * Math.PI * r;
  const dash = (Math.max(0, Math.min(100, pct)) / 100) * c;
  const mid = s / 2;
  return `<svg width="${s}" height="${s}" viewBox="0 0 ${s} ${s}" style="display:block">`
    + `<circle cx="${mid}" cy="${mid}" r="${r}" fill="none" stroke="var(--background-modifier-border)" stroke-width="${stroke}"/>`
    // No arc at all for 0 (2.5): a zero-length arc with round caps draws a dot at the top, which
    // reads like a tiny value on the grey "no official value" ring.
    + (dash > 0.05 ? `<circle cx="${mid}" cy="${mid}" r="${r}" fill="none" stroke="${cssColor}" stroke-width="${stroke}"`
    + ` stroke-dasharray="${dash.toFixed(1)} ${c.toFixed(1)}" stroke-linecap="round"`
    + ` transform="rotate(-90 ${mid} ${mid})"/>` : '')
    + `<text x="${mid}" y="${mid + 3.6}" text-anchor="middle" font-size="11" font-weight="700"`
    + ` fill="var(--text-normal)">${center != null ? center : `${Math.round(pct)}<tspan font-size="7.5">%</tspan>`}</text>`
    + `</svg>`;
}

// Note on the heatmap colours, kept because it still governs the surviving weekly grid: the four
// active steps form an ordinal ramp (cold to hot), read by position in the sequence rather than
// identified in isolation — so they may sit closer together than the three-colour traffic light,
// where each colour has to be recognisable on its own.
const FIVE_H = 5 * 3_600_000;

// ── CSV, Node side (02.10.2026) ──────────────────────────────────────────────────────────
// Deliberate twins of csvCell()/csvFrom() inside the dashboard template literal, not shared
// with them — same reasoning as sparklineSvgNG vs sparklineSvg. The dashboard pair lives in a
// template string where every backslash needs doubling; these do not, and keeping them apart
// means neither has to carry the other's escaping rules.
//
// RFC 4180: quote a field only when it contains a quote, a comma or a line break, and escape
// an inner quote by doubling it.
//
// 2.5 (security check 27.10.2026): a text cell that starts with = + - @ or a tab/CR would be run
// as a formula by Excel and LibreOffice. Folder labels end up in these files, so such a cell gets
// a leading apostrophe (OWASP "CSV injection"). Plain numbers, also as strings like "-5" or
// "12.5%", stay as they are, because spreadsheets read those as numbers, not formulas.
function csvSafeText(s) {
  return (/^[=+\-@\t\r]/.test(s) && !/^[-+]?\d+([.,]\d+)?%?$/.test(s)) ? "'" + s : s;
}
// 2.7: `eu` = Excel European (semicolon between fields, decimal comma in numbers with a fraction).
// A field holding the delimiter of either format is quoted, so both formats stay valid RFC 4180.
function csvCellNode(v, eu) {
  if (v === null || v === undefined) return '';
  // Numbers are never quoted: the decimal comma of the European format is not its delimiter.
  if (typeof v === 'number') return eu && !Number.isInteger(v) ? String(v).replace('.', ',') : String(v);
  const s = csvSafeText(String(v));
  return /[",;\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvFromNode(rows, fmt) {
  const eu = fmt === 'excel-eu';
  return rows.map(r => r.map(c => csvCellNode(c, eu)).join(eu ? ';' : ',')).join('\r\n');
}
// Byte-order mark, so Excel reads the file as UTF-8 — vault and folder names routinely carry
// umlauts, which become mojibake without it.
const CSV_BOM = '﻿';
function csvIsoNode(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
}

// Reconstructs Anthropic's anchored 5-hour windows from activity (02.10.2026).
// A window opens with the first entry that is not already inside an open window, and runs
// exactly five hours. Returns every window in the given entries, oldest first.
// `entries` may be in any order — it is sorted here rather than at every call site.
//
// `anchors` (optional, 09.10.2026): official windows from the status line feed, see
// feedWindowAnchors(). Where an entry falls inside one, that window's real start and end are used
// instead of the reconstruction. Windows opened outside the logs (a poll, claude.ai, another
// device) are invisible to the reconstruction, which then starts the window at the first LOGGED
// entry. On 09.10. that put the plugin's window six minutes late (11:56 instead of 11:50) and
// left 37K tokens out of the gauge.
function windows5h(entries, anchors) {
  const asc = (entries || []).slice().sort((a, b) => a.timestamp - b.timestamp);
  const anc = anchors || [];
  const out = [];
  let cur = null;
  let ai = 0;
  for (const e of asc) {
    // Anchors are sorted and do not overlap, entries ascend: one pointer is enough.
    while (ai < anc.length && anc[ai].end <= e.timestamp) ai++;
    const a = (ai < anc.length && anc[ai].start <= e.timestamp) ? anc[ai] : null;
    if (a) {
      if (!cur || cur.start !== a.start) {
        // A reconstructed window cannot officially run into a known one; cut it where it starts.
        if (cur && !cur.official && cur.end > a.start) cur.end = a.start;
        cur = { start: a.start, end: a.end, tokens: 0, count: 0, official: true };
        out.push(cur);
      }
    } else if (!cur || e.timestamp >= cur.end) {
      cur = { start: e.timestamp, end: e.timestamp + FIVE_H, tokens: 0, count: 0 };
      out.push(cur);
    }
    cur.tokens += billedEntry(e);
    cur.count++;
  }
  return out;
}

// The window that is open right now, or null if the last one has already expired.
// With the feed, an official window can be open without a single logged entry in it yet (opened by
// a poll or on claude.ai). It is returned with 0 tokens, so the countdown shows the real reset.
function currentWindow5h(entries, now, anchors) {
  const all = windows5h(entries, anchors);
  const last = all[all.length - 1];
  const a = (anchors || []).find(x => x.start <= now && now < x.end);
  if (a) return (last && last.start === a.start) ? last : { start: a.start, end: a.end, tokens: 0, count: 0, official: true };
  return (last && now < last.end) ? last : null;
}

// Reads the optional feed of official percentages (see RATELIMIT_FEED_PATH). Never throws: a
// missing or broken file simply means "no feed", and every caller falls back to the estimates.
// `resets` is converted from seconds to milliseconds here, once, so nothing downstream mixes units.
function readRateLimitFeed(sinceMs) {
  try {
    if (!fs.existsSync(RATELIMIT_FEED_PATH)) return [];
    const conv = (w) => (w && typeof w.pct === 'number' && typeof w.resets === 'number' && w.resets > 0)
      ? { pct: w.pct, resets: w.resets < 1e12 ? w.resets * 1000 : w.resets } : null;
    const out = [];
    for (const line of fs.readFileSync(RATELIMIT_FEED_PATH, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      let o;
      try { o = JSON.parse(line); } catch (e) { continue; }
      if (!o || typeof o.ts !== 'number' || o.session === 'test') continue;
      if (sinceMs && o.ts < sinceMs) continue;
      const r = { ts: o.ts, h5: conv(o.h5), wk: conv(o.wk) };
      // 2.7: who took the reading (statusline or poll) and with which model, kept for the archive.
      if (typeof o.source === 'string' || typeof o.session === 'string') r.src = o.source || o.session;
      if (typeof o.model === 'string') r.model = o.model;
      // 2.5: further windows Anthropic reports (for example a separate weekly limit for one
      // model, Claude Code changelog 2.1.283), written by the 2.5 scripts under "more".
      if (o.more && typeof o.more === 'object') {
        for (const k of Object.keys(o.more)) { const c = conv(o.more[k]); if (c) (r.more = r.more || {})[k] = c; }
      }
      if (r.h5 || r.wk) out.push(r);
    }
    return out.sort((a, b) => a.ts - b.ts);
  } catch (e) {
    return [];
  }
}

// One official 5h window per distinct reset moment in the feed, oldest first. Two resets within
// 15 minutes of each other are treated as the same window (guards against a reading that drifted).
// Since 3.0 an anchor also carries `early`, the last early reset seen inside it (see earlyResets()).
function feedWindowAnchors(feed) {
  const h5 = (feed || []).filter(r => r.h5);
  const resets = [...new Set(h5.map(r => r.h5.resets))].sort((a, b) => a - b);
  const out = [];
  for (const end of resets) {
    const prev = out[out.length - 1];
    if (prev && end - prev.end < 15 * 60_000) continue;
    out.push({ start: end - FIVE_H, end });
  }
  for (const a of out) {
    const er = earlyResets(h5.filter(r => r.h5.resets >= a.end && r.h5.resets - a.end < 15 * 60_000), 'h5');
    if (er.length) a.early = er[er.length - 1];
  }
  return out;
}

// ── Early resets (3.0, 24.12.2026) ──────────────────────────────────────────────────────────
// Anthropic can clear a limit before its reset time: over the holidays 2026 paid plans got one
// free reset to use whenever they liked. It empties the 5h window and the week, and the reset
// times stay as they were, so the reset time alone does not show it. What shows it is the
// percentage: inside one window it only ever rises (310 of Björn's readings from October to
// December, not one drop). So a clear drop with an unchanged reset time is an early reset.
//
// The status line of a second session can report an older, lower value. That one is followed by
// the higher value again, so a drop that is undone within half an hour does not count.
// The exact moment is unknown, it lies between the two readings (`from` and `to`).
const EARLY_RESET_DROP    = 5;
const EARLY_RESET_CONFIRM = 30 * 60_000;

// rs: readings of ONE window, oldest first. key: 'h5' or 'wk'.
function earlyResets(rs, key) {
  const out = [];
  for (let i = 1; i < rs.length; i++) {
    const before = rs[i - 1][key].pct, after = rs[i][key].pct;
    if (before - after < EARLY_RESET_DROP) continue;
    let undone = false;
    for (let j = i + 1; j < rs.length && rs[j].ts - rs[i].ts <= EARLY_RESET_CONFIRM; j++) {
      if (rs[j][key].pct >= before - 1) { undone = true; break; }
    }
    if (!undone) out.push({ index: i, from: rs[i - 1].ts, to: rs[i].ts, before, after });
  }
  return out;
}

// ── Limit details for the daily archive (2.7, Björn 09.12.2026) ─────────────────────────────
// "So genau wie irgend möglich und mit allen Details sichern": Claude Code deletes its logs after
// cleanupPeriodDays and nobody keeps Anthropic's percentages, so without this the history of the
// limits is lost (on 09.12. the 5h windows of August could no longer be measured). Per archived
// day this keeps the hourly token buckets, every 5h window that OPENED that day (with its full
// totals, also past midnight), every limit hit and every official reading. Only counts, times and
// percentages, never conversation content (S-6.2).
const LIMIT_DETAIL_VERSION = 1;

// Local time with its UTC offset, e.g. 2026-12-09T08:12:05+01:00, so an archived moment stays
// exact across DST and when the archive is read in another timezone.
function isoLocal(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, '0');
  const off = -d.getTimezoneOffset();
  const a = Math.abs(off);
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    + `${off >= 0 ? '+' : '-'}${p(Math.floor(a / 60))}:${p(a % 60)}`;
}

// entries: usage entries (any order), feed: readRateLimitFeed() output, hits: rateLimitEvents.
// Returns Map(localDayTs -> { hours, windows, hits, readings }).
function archiveLimitDetails(entries, feed, hits) {
  const out = new Map();
  const dayOf = (ts) => {
    const d = dayStart(new Date(ts));
    if (!out.has(d)) out.set(d, { hours: {}, windows: [], hits: [], readings: [] });
    return out.get(d);
  };
  const asc = (entries || []).slice().sort((a, b) => a.timestamp - b.timestamp);
  feed = feed || [];

  // Hourly buckets, local clock hour (on the night clocks go back, both 02:00 hours share a bucket).
  for (const e of asc) {
    const h = String(entryHour(e)).padStart(2, '0');
    const hours = dayOf(entryDay(e)).hours;
    const b = hours[h] || (hours[h] = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, calls: 0 });
    b.input += e.usage.input_tokens; b.output += e.usage.output_tokens;
    b.cacheCreate += e.usage.cache_creation_input_tokens; b.cacheRead += e.usage.cache_read_input_tokens;
    b.calls++;
  }

  // 5h windows: the same anchoring as the sidebar (windows5h), plus official windows from the feed
  // that hold readings but no logged response (opened by a poll, claude.ai or another device).
  const anchors = feedWindowAnchors(feed);
  const wins = windows5h(asc, anchors).map(w => ({ start: w.start, end: w.end, official: !!w.official }));
  for (const a of anchors) {
    if (wins.some(w => w.start === a.start)) continue;
    if (feed.some(r => r.h5 && r.ts >= a.start && r.ts < a.end)) wins.push({ start: a.start, end: a.end, official: true });
  }
  wins.sort((a, b) => a.start - b.start);
  let i = 0;
  for (const w of wins) {
    const x = { start: isoLocal(w.start), end: isoLocal(w.end), official: w.official,
      input: 0, output: 0, cacheCreate: 0, cacheRead: 0, calls: 0, models: {} };
    while (i < asc.length && asc[i].timestamp < w.start) i++;
    for (let j = i; j < asc.length && asc[j].timestamp < w.end; j++) {
      const e = asc[j];
      x.input += e.usage.input_tokens; x.output += e.usage.output_tokens;
      x.cacheCreate += e.usage.cache_creation_input_tokens; x.cacheRead += e.usage.cache_read_input_tokens;
      x.calls++;
      const f = modelFamily(e.model);
      x.models[f] = (x.models[f] || 0) + e.usage.input_tokens + e.usage.output_tokens;
    }
    const rs = feed.filter(r => r.h5 && r.ts >= w.start && r.ts < w.end);
    if (rs.length) {
      x.readings = rs.length;
      x.firstPct = rs[0].h5.pct; x.firstAt = isoLocal(rs[0].ts);
      x.lastPct = rs[rs.length - 1].h5.pct; x.lastAt = isoLocal(rs[rs.length - 1].ts);
      x.maxPct = Math.max(...rs.map(r => r.h5.pct));
      // 3.0: the limit was cleared inside this window, first and last reading do not belong together.
      const er = earlyResets(rs, 'h5');
      if (er.length) {
        const l = er[er.length - 1];
        x.earlyReset = { from: isoLocal(l.from), to: isoLocal(l.to), before: l.before, after: l.after };
      }
    }
    const wh = (hits || []).filter(h => h.type !== 'weekly' && h.timestamp >= w.start && h.timestamp < w.end);
    if (wh.length) { x.hits = wh.length; x.hitAt = isoLocal(Math.min(...wh.map(h => h.timestamp))); }
    dayOf(w.start).windows.push(x);
  }

  // Limit hits, exact duplicates (same moment and type) once.
  const seen = new Set();
  for (const h of (hits || []).slice().sort((a, b) => a.timestamp - b.timestamp)) {
    const k = h.timestamp + '|' + h.type;
    if (seen.has(k)) continue;
    seen.add(k);
    const x = { at: isoLocal(h.timestamp), type: h.type };
    if (h.reset) x.reset = h.reset;
    dayOf(h.timestamp).hits.push(x);
  }

  // Every official reading.
  for (const r of feed) {
    const x = { at: isoLocal(r.ts) };
    if (r.src) x.source = r.src;
    if (r.model) x.model = r.model;
    if (r.h5) { x.h5 = r.h5.pct; x.h5Resets = isoLocal(r.h5.resets); }
    if (r.wk) { x.wk = r.wk.pct; x.wkResets = isoLocal(r.wk.resets); }
    if (r.more) { x.more = {}; for (const k of Object.keys(r.more)) x.more[k] = { pct: r.more[k].pct, resets: isoLocal(r.more[k].resets) }; }
    dayOf(r.ts).readings.push(x);
  }
  return out;
}

// Band for a 5h window against the observed session limit (02.10.2026). Different edges from
// dayHeatBand on purpose: there, 1x is an ordinary day and 2x is a spike. Here, 1x means the
// window hit the wall and work stopped — so the top band has to arrive at 100%, not at 200%.
function windowHeatBand(ratio) {
  if (ratio <= 0)  return 'empty';
  if (ratio < 0.5) return 'low';
  if (ratio < 0.8) return 'medium';
  if (ratio < 1)   return 'high';
  return             'veryhigh';
}

// Band for one 2-hour slot (02.10.2026, Björn's bubble grid; reference changed in 2.5).
//
// Up to 2.1 a slot was measured against the ESTIMATED 5h limit ("full burn": 40% of a 5h budget
// per 2h slot). That estimate is gone in 2.5 ("percentages from Anthropic only"), so the slot is
// now measured against the user's OWN usual 2-hour block (mean of all active 2h blocks over all
// stored days before today, i.e. Claude Code's retention), the same idea as the Today ring: half
// of usual, usual, twice usual, beyond.
//
// Still not relative to the busiest slot of the week — that would make the busiest slot red every
// week, including a quiet one. Same trap as the week bar on 01.10.: relative height wearing
// traffic-light colours.
const SLOT_EDGES = [0.5, 1, 2];

function slotHeatBand(slotTokens, usualSlot) {
  if (slotTokens <= 0 || !usualSlot) return slotTokens > 0 ? 'low' : 'empty';
  const pace = slotTokens / usualSlot;
  if (pace < SLOT_EDGES[0]) return 'low';
  if (pace < SLOT_EDGES[1]) return 'medium';
  if (pace < SLOT_EDGES[2]) return 'high';
  return                      'veryhigh';
}

// Shading INSIDE a band (02.10.2026, Björn: the mockup varies the tones within each colour).
// Returns 0.70–1.00: where the value sits between its band's own edges. The band still carries
// the meaning and is the thing the legend names; the shade adds resolution within it, which
// matters because a band is a wide bucket — two cells both called "high" can be 1.6x apart.
//
// Safe to add because it is monotonic and never crosses a band edge: more tokens always means
// more solid, and no shade of one band can be mistaken for another band. It would NOT be safe to
// map the shade to "share of the busiest cell this week", which is the relative-height trap the
// week bar fell into on 01.10.
function slotShade(slotTokens, usualSlot) {
  if (slotTokens <= 0 || !usualSlot) return 1;
  const pace = slotTokens / usualSlot;
  const lo = pace < SLOT_EDGES[0] ? 0 : pace < SLOT_EDGES[1] ? SLOT_EDGES[0]
           : pace < SLOT_EDGES[2] ? SLOT_EDGES[1] : SLOT_EDGES[2];
  // The top band is open-ended; twice its lower edge counts as its maximum.
  const hi = pace < SLOT_EDGES[0] ? SLOT_EDGES[0] : pace < SLOT_EDGES[1] ? SLOT_EDGES[1]
           : pace < SLOT_EDGES[2] ? SLOT_EDGES[2] : SLOT_EDGES[2] * 2;
  const k = Math.max(0, Math.min(1, (pace - lo) / (hi - lo)));
  return 0.70 + 0.30 * k;
}

// Overview tiles — KPI-card style (Björn, 01.09.2026, Nachschärfungsliste Punkt 6, scoped down to
// Overview tiles only). Deliberate Node-side port of the Dashboard's sparklineSvg() (browser-only,
// embedded in the giant _dashHtml() template literal, unreachable from the Sidebar's Obsidian-DOM
// render path) — not shared with it, same "deliberate copy" pattern as _statRow/_statRowNextGen.
// Applied via el.innerHTML = svgString, same pattern LOGO_SVG already uses in the sidebar header.
function sparklineSvgNG(values, color, w, h) {
  w = w || 48; h = h || 16;
  if (!values || values.length < 2) return '';
  const max = Math.max(...values), min = Math.min(...values);
  const range = (max - min) || 1;
  const pts = values.map((v, i) => {
    const x = (i / (values.length - 1)) * w;
    const y = h - ((v - min) / range) * h;
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  }).join(' ');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><polyline points="${pts}" fill="none" stroke="${color}" stroke-width="1.3" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
}

// Bar-histogram variant, used only for the "Active Days" tile (Björn: bars, not a line, there).
function sparkBarsSvg(values, color, w, h) {
  w = w || 48; h = h || 16;
  if (!values || values.length === 0) return '';
  const max = Math.max(...values, 1);
  const bw = w / values.length;
  const bars = values.map((v, i) => {
    const bh = Math.max(1, (v / max) * h);
    const x = i * bw;
    return `<rect x="${(x + bw * 0.15).toFixed(1)}" y="${(h - bh).toFixed(1)}" width="${(bw * 0.7).toFixed(1)}" height="${bh.toFixed(1)}" rx="0.5" fill="${color}"/>`;
  }).join('');
  return `<svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">${bars}</svg>`;
}

function fmtTokens(n) {
  if (!n) return '0';
  if (n >= 1_000_000_000) return (n / 1_000_000_000).toFixed(2) + ' B';
  if (n >= 1_000_000)     return (n / 1_000_000).toFixed(2) + ' M';
  if (n >= 1_000)         return (n / 1_000).toFixed(1) + ' K';
  return String(n);
}

// Soft word-wrap for plain-text tooltips (native `title` attributes do not wrap on their
// own): breaks the input into lines of at most maxLen chars, breaking on word boundaries
// where possible so a long day-note doesn't render as one unstructured line (Björn, 24.09.2026).
function wrapText(str, maxLen) {
  const words = String(str).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const word of words) {
    const candidate = line ? line + ' ' + word : word;
    if (candidate.length > maxLen && line) {
      lines.push(line);
      line = word;
    } else {
      line = candidate;
    }
  }
  if (line) lines.push(line);
  return lines.join('\n');
}

function fmtDuration(ms) {
  if (ms <= 0) return '0m';
  const h = Math.floor(ms / 3_600_000);
  const m = Math.floor((ms % 3_600_000) / 60_000);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}
// Same, with days once it is more than one (2.5, for the time to the weekly reset).
function fmtDurationLong(ms) {
  if (ms < 86_400_000) return fmtDuration(ms);
  return `${Math.floor(ms / 86_400_000)}d ${Math.floor((ms % 86_400_000) / 3_600_000)}h`;
}

function dayStart(date) {
  const d = new Date(date); d.setHours(0, 0, 0, 0); return d.getTime();
}
// Local calendar day and hour of a log entry, worked out once per entry (2.7, step 4 phase 2,
// 15.12.2026). Entries live in the parse cache across refreshes, so up to 2.6.1 every refresh
// worked out the same day for the same 76,000 entries several times over (Auffälligkeit 8:
// about a fifth of a full rebuild). Kept under Symbol keys, so JSON (dashboard, CSV) never sees
// them. syncEntryZone() at the start of each refresh invalidates them if the time zone changed.
const E_DAY = Symbol('tuDay'), E_HOUR = Symbol('tuHour'), E_GEN = Symbol('tuGen');
let _entryGen = 0, _entryZone = null;
function syncEntryZone() {
  let z;
  try { z = Intl.DateTimeFormat().resolvedOptions().timeZone + '|' + new Date(2026, 0, 1).getTimezoneOffset() + '|' + new Date(2026, 6, 1).getTimezoneOffset(); }
  catch (e) { z = String(new Date(2026, 0, 1).getTimezoneOffset()); }
  if (z !== _entryZone) { _entryZone = z; _entryGen++; }
}
function _entryMemo(e) {
  if (e[E_GEN] === _entryGen) return;
  const d = new Date(e.timestamp);
  e[E_HOUR] = d.getHours();
  d.setHours(0, 0, 0, 0);
  e[E_DAY] = d.getTime();
  e[E_GEN] = _entryGen;
}
function entryDay(e)  { _entryMemo(e); return e[E_DAY]; }
function entryHour(e) { _entryMemo(e); return e[E_HOUR]; }
function daysAgoTs(n) {
  const d = new Date(); d.setDate(d.getDate() - n); d.setHours(0, 0, 0, 0); return d.getTime();
}
// Local calendar date as YYYY-MM-DD (2.6). Before 2.6 the archive and the report used
// toISOString().slice(0, 10), which is the UTC date: east of UTC local midnight is still the
// previous day in UTC, so every archive file carried the date of the day before.
function localDateStr(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
// Local date and time as YYYY-MM-DDTHH:mm:ss (3.0.1, GitHub issue #5), the form Obsidian stores for
// a "Date & time" property. A "Date" property reads the right day from it as well, so the reports
// need not know which type the vault uses. No offset and no UTC: it is the user's clock.
function localDateTimeStr(date) {
  const d = new Date(date);
  const p = n => String(n).padStart(2, '0');
  return `${localDateStr(d)}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
// Turns an archive file's `date:` value into the local midnight of the day it holds (2.6).
// `isLocal` is true for files written since 2.6 (frontmatter `dateBasis: local`): the date is
// the local day as written. Older files carry the UTC date of the local midnight they were
// written for. That day is either the same calendar date (UTC and west of UTC) or the next
// one (east of UTC), and exactly one of the two maps back to the stored date, also across
// DST changes. Returns null for anything that is not a date.
// Subtitle of "This Session" (2.6). Before 2.6 "yesterday" came from the hours since midnight
// rounded down, so a session from yesterday afternoon showed its date and one from the afternoon
// before showed "yesterday", and "spans multiple days" stood under every session that began
// before today. Now both go by calendar days: yesterday is the calendar day before today, and
// the addition only shows when the session has responses on at least two calendar days.
function sessionSubtitle(startTs, endTs, nowTs) {
  if (!startTs) return '';
  const start    = new Date(startTs);
  const startDay = dayStart(start);
  const todayMid = dayStart(new Date(nowTs));
  if (startDay >= todayMid) {
    return t('startedToday', start.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }));
  }
  const y = new Date(todayMid); y.setDate(y.getDate() - 1);
  const base = startDay === dayStart(y)
    ? t('startedYesterday')
    : t('startedDate', fmtDate(startTs, 'short'));
  const spans = endTs != null && dayStart(new Date(endTs)) !== startDay;
  return spans ? `${base} · ${t('spansDays')}` : base;
}
function archiveDateStr(raw) {
  if (raw instanceof Date) return isNaN(raw.getTime()) ? null : raw.toISOString().slice(0, 10);
  return raw != null ? String(raw).trim().slice(0, 10) : null;
}
function archiveDayTs(raw, isLocal) {
  const s = archiveDateStr(raw);
  const m = s && /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const y = +m[1], mo = +m[2] - 1, da = +m[3];
  const same = new Date(y, mo, da).getTime();
  if (isLocal) return same;
  const next = new Date(y, mo, da + 1).getTime();
  if (new Date(same).toISOString().slice(0, 10) === s) return same;
  if (new Date(next).toISOString().slice(0, 10) === s) return next;
  return same;
}
// Maps the plugin's 2-letter UI language to a BCP-47 locale for Intl date formatting
// (month names, weekday headers in the NextGen calendar). Everything else in the plugin
// still formats with a fixed 'en-GB' on purpose — only the calendar is user-language-aware.
function localeFor(lang) {
  return { en: 'en-GB', de: 'de-DE', fr: 'fr-FR', it: 'it-IT', es: 'es-ES' }[lang] || 'en-GB';
}

// Numeric date format (2.6.1, GitHub issue #2, 01.12.2026). Read as month first, 01/12 is
// 12 January, so numeric dates can now be shown day first (default, the format the plugin has
// always used), as ISO 8601 or month first. Only the display changes: archive file names, the
// frontmatter `date` and `updated` fields (ISO, `updated` since 3.0.1), CSV exports and day-note keys keep their format, and
// times stay 24 h. Dates with a month name are unambiguous and stay as they are. With the
// default, every spot shows exactly what it showed before 2.6.1, including the few that follow
// the language setting. The dashboard script carries its own copy of fmtDate (fD), kept identical.
const DATE_FORMATS = ['dmy', 'iso', 'mdy'];
let _dateFmt = 'dmy';
function setDateFormat(f) { _dateFmt = DATE_FORMATS.includes(f) ? f : 'dmy'; }
function isDefaultDateFormat() { return _dateFmt === 'dmy'; }
// kind 'full' = with year (31/12/2026, 2026-12-31, 12/31/2026),
// kind 'short' = day and month only (31/12, 12-31, 12/31). Local time.
function fmtDate(ts, kind, f) {
  const d  = new Date(ts);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yy = String(d.getFullYear());
  const fm = f || _dateFmt;
  if (fm === 'iso') return kind === 'short' ? `${mm}-${dd}` : `${yy}-${mm}-${dd}`;
  if (fm === 'mdy') return kind === 'short' ? `${mm}/${dd}` : `${mm}/${dd}/${yy}`;
  return kind === 'short' ? `${dd}/${mm}` : `${dd}/${mm}/${yy}`;
}
// Date plus 24 h time: 'full' adds HH:mm:ss (31/12/2026, 14:05:09), 'short' adds HH:mm
// (31/12, 14:05). Same shape en-GB toLocaleString gave before 2.6.1.
function fmtDateTime(ts, kind, f) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  const time = `${p(d.getHours())}:${p(d.getMinutes())}` + (kind === 'short' ? '' : `:${p(d.getSeconds())}`);
  return `${fmtDate(ts, kind, f)}, ${time}`;
}

// When the weekly cap resets. Set by calibration (v2.0) — read from the plugin settings into
// these module-level values on load and on every settings change.
//
// Until 2.0 this was hard-wired to Sunday 16:00 UTC, which is Björn's own reset. That is NOT
// universal: Anthropic assigns the weekly reset per account, and `/usage` in Claude Code
// reports each user's own moment (Björn, 01.10.2026). Every user whose reset falls elsewhere
// was silently getting a billing-week bar, a forecast and a "resets in" countdown built on
// someone else's schedule — wrong without ever looking broken.
//
// Stored and computed in LOCAL time, because that is what `/usage` shows the user. A fixed UTC
// instant would drift against the displayed clock across daylight saving; keeping it local
// means what the user typed is what they see. If Anthropic's reset is UTC-fixed, the hour will
// appear to shift by one after a DST change — which is exactly when the calibration hint
// ("checked on …") should prompt a re-check.
//
// 2.5 (Björn's feed, 20.10.2026): Anthropic's reset IS fixed in UTC. After the switch to winter
// time the feed announced Sunday 17:00 instead of 18:00 local, so a local "Sunday 18:00" put
// every week boundary one hour off for half the year. Whenever the plugin knows one real reset
// instant (from the official feed, or from the date in a weekly-limit message), it now steps
// from that instant in exact seven-day strides (_resetAnchor). Only a hand-set reset stays in
// local time, because that is what the user typed.
let _resetDay  = 0;   // 0 = Sunday … 6 = Saturday
let _resetHour = 18;  // local hour, 0–23
let _resetAnchor = null; // ms, one known reset instant; null = local day/hour as before

function setBillingWeekReset(day, hour, anchorMs) {
  _resetDay  = (typeof day  === 'number' && day  >= 0 && day  <= 6)  ? day  : 0;
  _resetHour = (typeof hour === 'number' && hour >= 0 && hour <= 23) ? hour : 18;
  _resetAnchor = (typeof anchorMs === 'number' && isFinite(anchorMs) && anchorMs > 0) ? anchorMs : null;
}

const _RESET_MONTHS = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];

// Reads the weekly reset straight out of a weekly-limit message, so the plugin calibrates
// itself (v2.0). Claude Code writes the moment in plain text when the cap is hit:
//
//   "You've hit your weekly limit · resets 6pm (Europe/Berlin)"
//   "You've hit your weekly limit · resets Aug 30, 6pm (Europe/Berlin)"
//
// That makes a manual /usage lookup unnecessary for anyone who has ever hit the weekly cap —
// the information was already in data the plugin parses anyway, it just was not being read.
// Verified against Björn's four recorded weekly hits (01.10.2026): all four resolve to Sunday
// 18:00, including a Saturday 23:56 hit whose bare "6pm" has to roll forward to Sunday.
//
// The timezone is captured but NOT used for conversion: the message already states the moment
// in the user's own zone, which is the zone the rest of this calculation works in. The old
// pattern hard-coded "(Europe/Berlin)" and therefore silently failed for every user elsewhere.
function parseWeeklyReset(text, eventTs) {
  const m = String(text || '').match(/resets\s+(.+?)\s*\(([^)]+)\)/i);
  if (!m) return null;
  const when = m[1].trim();

  const hm = when.match(/(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!hm) return null;
  let hour = parseInt(hm[1], 10);
  const ap = hm[3].toLowerCase();
  if (ap === 'pm' && hour !== 12) hour += 12;
  if (ap === 'am' && hour === 12) hour = 0;

  const dm = when.match(/^([A-Za-z]{3})\s+(\d{1,2})/);
  let reset;
  if (dm) {
    const mo = _RESET_MONTHS.indexOf(dm[1].toLowerCase());
    if (mo < 0) return null;
    reset = new Date(new Date(eventTs).getFullYear(), mo, parseInt(dm[2], 10), hour, 0, 0, 0);
  } else {
    // Bare time, no date: the reset is the next occurrence of that hour. A hit late on
    // Saturday saying "6pm" means Sunday 18:00, not the Saturday that has already passed.
    const at = new Date(eventTs);
    reset = new Date(at);
    reset.setHours(hour, 0, 0, 0);
    if (reset <= at) reset.setDate(reset.getDate() + 1);
  }
  return { day: reset.getDay(), hour, tz: m[2].trim(), at: reset.getTime() };
}

function billingWeekStart(tsMs) {
  if (_resetAnchor !== null) {
    const W = 7 * 86_400_000;
    return _resetAnchor + Math.floor((tsMs - _resetAnchor) / W) * W;
  }
  const dt = new Date(tsMs);
  // How many days back to the most recent reset weekday.
  // (local day/hour path, only without a known reset instant)
  let dBack = (dt.getDay() - _resetDay + 7) % 7;
  // Standing exactly on the reset day but before the reset hour means the current week began
  // a full seven days earlier.
  if (dBack === 0 && dt.getHours() < _resetHour) dBack = 7;
  const s = new Date(dt);
  s.setDate(dt.getDate() - dBack);
  s.setHours(_resetHour, 0, 0, 0);
  return s.getTime();
}

// The next weekly reset after tsMs (2.5). 169 hours past the current week's start always lands in
// the following week, whether the week is 168 hours long (UTC anchor, or no DST change) or 167/169
// (local day/hour across a DST change).
function nextWeekReset(tsMs) {
  return billingWeekStart(billingWeekStart(tsMs) + 169 * 3_600_000);
}

// Pure threshold lookup — returns only a semantic key, never a color or CSS class, so the same
// banding logic can back both the sidebar (NextGen, later phase) and the dashboard without the
// two ever drifting into different thresholds for the same concept. `bands` is ascending:
// [{upTo, key}, ...] — first band where value <= upTo wins.
function bandedVerdict(value, bands) {
  for (const b of bands) { if (value <= b.upTo) return b.key; }
  return bands.length ? bands[bands.length - 1].key : 'neutral';
}

// Focus Score (0-100) — how much a usage pattern looks like sustained deep work vs. scattered
// context-switching, from data the plugin already computes. Three weighted components:
//   cache (0.5)      — reuse-factor bands, identical thresholds to the Reuse Factor glossary entry
//   continuity (0.3) — sessions per active day (fewer, longer sessions score higher)
//   depth (0.2)      — average requests per session (more turns per session scores higher)
function computeFocusScore(sessMap, reuseRatio, activeDays, totalReqs) {
  const sessionCount = Object.keys(sessMap || {}).length;
  const cache = reuseRatio >= 8 ? 80 + Math.min(20, (reuseRatio - 8) / 12 * 20)
    : reuseRatio >= 3 ? 50 + (reuseRatio - 3) / 5 * 30
    : reuseRatio >= 1 ? 25 + (reuseRatio - 1) / 2 * 25
    : reuseRatio > 0  ? reuseRatio * 25 : 0;
  const sessionsPerDay    = sessionCount / Math.max(activeDays, 1);
  const continuity        = Math.max(0, Math.min(100, 100 - (sessionsPerDay - 1) * 25));
  const avgReqsPerSession = totalReqs / Math.max(sessionCount, 1);
  const depth              = Math.max(0, Math.min(100, (avgReqsPerSession / 20) * 100));
  const score = Math.round(0.5 * cache + 0.3 * continuity + 0.2 * depth);
  const badge = score >= 80 ? 'Deep Work Mode' : score >= 60 ? 'Focused' : score >= 40 ? 'Balanced' : 'Scattered';
  // Status role (v2.0): the focus score is a verdict, so it wears the status palette, never a
  // token-type colour — the old scale mixed both (green, then the Input blue, then amber).
  // Four distinct steps for four distinct badges. The bottom step stays grey rather than red:
  // "Scattered" is less focus, not a problem to fix, and red would overstate it.
  const color = score >= 80 ? '#0CA30C' : score >= 60 ? '#FAB219' : score >= 40 ? '#EC835A' : '#6B7280';
  return {
    score, badge, color,
    components: { cache: Math.round(cache), continuity: Math.round(continuity), depth: Math.round(depth) },
  };
}

// ── Limit currency (01.10.2026, corrected by measurement 02.10.2026) ─────────────────────
// Every figure that is compared against a rate limit runs through here, so the currency is
// defined once instead of in nineteen scattered sums. That single chokepoint is the lasting
// part of this; the weights themselves took a wrong turn first and are worth recording.
//
// First attempt weighted cache tokens by Anthropic's PRICE ratios (write 1.25x, read 0.10x) on
// the assumption that the rate limit is measured in the same currency as the bill. Björn did
// not believe the resulting numbers — two requests were being reported as ~2M tokens — and he
// was right. The assumption was never tested, although the data to test it was already there.
//
// The test: take every deduplicated session-limit hit (81 of them across Björn's whole history —
// the plugin's own estimate counts fewer, because it only looks back as far as the retention
// window. That is why a hard-coded count must never appear in the UI: it cannot agree with the
// live figure for long, and for a few hours on 02.10. it visibly did not),
// reconstruct the anchored 5h window it happened in, and total that window in each candidate
// currency. The currency Anthropic actually enforces must give the MOST CONSISTENT total at the
// moment the wall is hit — so the one with the lowest coefficient of variation wins.
//
//   input + output          median  308 K   CV 0.464   <- winner
//   weighted 1.25 / 0.10    median 7.22 M   CV 0.726
//   raw, everything         median 38.3 M   CV 0.797
//   input + output + write  median 2.03 M   CV 0.949
//
// A grid search over both weights (0…2.0 for write, 0…0.5 for read) landed on exactly 0.00 and
// 0.00 (Design/Waehrungstest.js).
//
// Correction (29.10.2026): until today this comment concluded from that test that cache tokens
// do not count toward the 5-hour limit at all. That was wrong, and the public texts already said
// so since 2.1.0; only this comment was left behind. The test compared the candidate currencies
// with each other, never with the official percentages. Measured against those (feed, 37
// readings, 6 to 17 October 2026), cache writes clearly count toward the 5-hour window and cache
// reads a little: a weighted figure came within 8.4 points on the 5h window, the input + output
// projection from the feed was 27.5 points off. Example 29.10.2026: 52 % official after only
// 19.9 K input + output, because each of the 23 requests carried about 900 K tokens of context.
//
// The weights stay zero anyway, for a different reason: since 2.5 the plugin shows a limit
// percentage only when it comes from Anthropic, so no displayed percentage depends on them. They
// define what the plugin COUNTS next to a limit (tokens under the rings, the span of limit hits,
// the weekly carry-forward between two official readings). The weighted figure stays a research
// result in Design/Statusline-pruefen.js, not part of the display.
//
// Note this is the counted currency, not a usage total. Cache volume is real and is shown in full
// in the per-type rows (Input / Output / C.Write / C.Read). Because Anthropic counts the context a
// session sends along, the tokens next to a limit do not match its percentage directly, and the
// UI says so (pulseTipCounted in the sidebar, the hero note in the Dashboard, help #rate-limits).
const W_CACHE_WRITE = 0;
const W_CACHE_READ  = 0;

// For an aggregate/day object ({ input, output, cacheCreate, cacheRead }).
function billedOf(a) {
  if (!a) return 0;
  return Math.round(
      (a.input  || 0)
    + (a.output || 0)
    + (a.cacheCreate || 0) * W_CACHE_WRITE
    + (a.cacheRead   || 0) * W_CACHE_READ
  );
}

// For a single raw JSONL entry. Same formula, different field names — deliberately not
// routed through billedOf() via a temporary object, because this one runs inside hot
// reduce() loops over tens of thousands of entries.
function billedEntry(e) {
  const u = (e && e.usage) || {};
  return (u.input_tokens  || 0)
       + (u.output_tokens || 0)
       + (u.cache_creation_input_tokens || 0) * W_CACHE_WRITE
       + (u.cache_read_input_tokens     || 0) * W_CACHE_READ;
}

// Rate-limit estimates (extracted 14.09.2026 from what used to be inline-only in
// _buildDashboard(), so the Sidebar's new Limit Pulse widget can compute the exact same
// sessionEst/weeklyLimitEst numbers as the Dashboard's Limit Hero — one source of truth, the two
// can never drift apart). Dedupes raw rate-limit events (weekly: max 1 per billing week; session:
// 15-min window, since parallel sessions can fire within seconds of each other — oldest kept as
// the causal one each time), then derives the session-limit estimate (min/max/median of the
// anchored 5h-window totals, measured from the window's opening up to each session-limit hit)
// and the weekly-limit estimate (lowest observed
// billing-week total among weeks that actually hit the weekly limit — a conservative lower bound).
// `anchors` (optional, 09.10.2026): official windows from the feed, so a hit inside a window that
// opened outside the logs is measured from the real start, see windows5h().
// Counted tokens (input + output) between two moments of a time-sorted entry list, without
// walking the whole list each time (2.7, step 4 phase 2, 15.12.2026). Up to 2.6.1 every limit
// hit, each of six weeks and each day of the billing week filtered all entries again; with
// 76,000 entries and a hundred hits that was millions of steps per refresh. One running sum per
// list, then two binary searches per question. Same integer sums as before. A list that is not
// sorted ascending (never the case today) falls back to the old filter, so the result can never
// silently go wrong.
const _billedPrefixCache = new WeakMap();
function _billedPrefix(sorted) {
  let p = _billedPrefixCache.get(sorted);
  if (p && p.n === sorted.length) return p;
  const cum = new Float64Array(sorted.length + 1);
  let ok = true;
  for (let i = 0; i < sorted.length; i++) {
    cum[i + 1] = cum[i] + billedEntry(sorted[i]);
    if (i && sorted[i].timestamp < sorted[i - 1].timestamp) ok = false;
  }
  p = { n: sorted.length, cum, ok };
  _billedPrefixCache.set(sorted, p);
  return p;
}
function _firstIndexAtOrAfter(sorted, ts, strict) {
  let lo = 0, hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (strict ? sorted[mid].timestamp <= ts : sorted[mid].timestamp < ts) lo = mid + 1; else hi = mid;
  }
  return lo;
}
// [from, to) when toInclusive is false, [from, to] when true.
function billedBetween(sorted, from, to, toInclusive) {
  const p = _billedPrefix(sorted);
  if (!p.ok) return sorted.filter(e => e.timestamp >= from && (toInclusive ? e.timestamp <= to : e.timestamp < to)).reduce((s, e) => s + billedEntry(e), 0);
  const a = _firstIndexAtOrAfter(sorted, from, false);
  const b = _firstIndexAtOrAfter(sorted, to, !!toInclusive);
  return b > a ? p.cum[b] - p.cum[a] : 0;
}

function computeRateLimitEstimates(rateLimitEvents, entries30sorted, now, anchors) {
  const rlRaw = (rateLimitEvents || []).slice().sort((a, b) => a.timestamp - b.timestamp);
  const rlDeduped = [];
  const seenBillingWeeks = new Set();
  let lastSessionTs = 0;
  for (const ev of rlRaw) {
    if (ev.type === 'weekly') {
      const wk = billingWeekStart(ev.timestamp);
      if (!seenBillingWeeks.has(wk)) { seenBillingWeeks.add(wk); rlDeduped.push(ev); }
    } else {
      if (ev.timestamp - lastSessionTs > 15 * 60_000) { rlDeduped.push(ev); lastSessionTs = ev.timestamp; }
    }
  }
  // Anchored, not sliding (04.10.2026, Björn). Each hit is measured inside the real 5-hour
  // window it happened in: from the moment that window opened up to the hit. This used to look
  // back a flat five hours from the hit, which is the same mistake the gauge had until 02.10.:
  // whenever the previous window had only just closed, the look-back dragged its tail into the
  // sum. On Björn's own data that inflated the median from 290.2K to 341.5K (24 of 85 hits
  // differed by more than 10%), so the ring compared an anchored numerator against an inflated
  // denominator and read about 18% too low. Gauge and estimate must be measured the same way.
  const wins = windows5h(entries30sorted, anchors);
  const HIT_SLACK = 10 * 60_000; // a hit is stamped a little after the last response of its window
  const windowOfHit = (ts) => {
    for (let i = wins.length - 1; i >= 0; i--) {
      if (wins[i].start <= ts) return ts <= wins[i].end + HIT_SLACK ? wins[i] : null;
    }
    return null;
  };
  const rlEvents = rlDeduped.map(ev => {
    const w     = windowOfHit(ev.timestamp);
    // No window found means the hit has no activity behind it inside the retained data
    // (e.g. its window opened before the retention cut-off). Counting it as 0 drops it from the
    // estimate through the > 50K filter below, which is the honest outcome: no data, no vote.
    // Same for a hit after an early reset (3.0): the window then holds more than one filling, and
    // where the second one began is not known exactly.
    const a     = w ? (anchors || []).find(x => x.start === w.start) : null;
    const twice = !!(a && a.early && ev.timestamp >= a.early.to);
    const tok5h = w && !twice ? billedBetween(entries30sorted, w.start, ev.timestamp, true) : 0;
    let tokWeek = 0;
    if (ev.type === 'weekly') {
      const wkStart = billingWeekStart(ev.timestamp);
      tokWeek = billedBetween(entries30sorted, wkStart, ev.timestamp, true);
    }
    return Object.assign({}, ev, { tok5h, tokWeek });
  });
  const sessHits = rlEvents.filter(r => r.type === 'session' && r.tok5h > 50_000);
  // Usual band (Björn, 04.10.2026): the middle half of the hits (25th to 75th percentile, the quartiles).
  // One number suggests a precision the data does not have: the same limit is reached at quite
  // different token totals, because the true budget also depends on model mix and server load.
  // Min and max would be the wrong band, since a single odd hit drags either end far out.
  // Needs a handful of hits to mean anything, so below 5 the band stays null and the UI falls
  // back to the single figure.
  const hitsSorted = sessHits.map(r => r.tok5h).sort((a, b) => a - b);
  const percentile = (p) => {
    const pos = (hitsSorted.length - 1) * p;
    const lo = Math.floor(pos), hi = Math.ceil(pos);
    return hitsSorted[lo] + (hitsSorted[hi] - hitsSorted[lo]) * (pos - lo);
  };
  const sessionEst = sessHits.length > 0 ? {
    n:      sessHits.length,
    min:    hitsSorted[0],
    max:    hitsSorted[hitsSorted.length - 1],
    median: hitsSorted[Math.floor(sessHits.length / 2)],
    bandLow:  sessHits.length >= 5 ? Math.round(percentile(0.25)) : null,
    bandHigh: sessHits.length >= 5 ? Math.round(percentile(0.75)) : null,
  } : null;
  const curWkStart = billingWeekStart(now.getTime());
  const weekBuckets = [];
  for (let i = 5; i >= 0; i--) {
    const wStart = curWkStart - i * 7 * 86_400_000;
    const wEnd   = wStart + 7 * 86_400_000;
    const wTok   = billedBetween(entries30sorted, wStart, wEnd, false);
    const hitWeekly = rlEvents.some(r => r.type === 'weekly' && r.timestamp >= wStart && r.timestamp < wEnd);
    const wLabel = fmtDate(wStart, 'short') + '–' + fmtDate(wEnd - 86_400_000, 'short');
    weekBuckets.push({ label: wLabel, tokens: wTok, hitWeekly });
  }
  const weeklyHitWks = weekBuckets.filter(w => w.hitWeekly && w.tokens > 0);
  // 2.5 (Extra Usage, 20.10.2026): tokens up to the hit (tokWeek), not the whole week. With usage
  // credits work goes on after the hit, and the whole-week total would count those credit tokens
  // as part of the limit. No longer shown anywhere since 2.5 ("percentages from Anthropic only"),
  // kept because it is part of the hit list and must not be wrong if it is ever read again.
  const weeklyHitToks = rlEvents.filter(r => r.type === 'weekly' && r.tokWeek > 0).map(r => r.tokWeek);
  const weeklyLimitEst = weeklyHitToks.length > 0 ? Math.min.apply(null, weeklyHitToks) : null;
  return {
    rlEvents, sessionEst, weeklyLimitEst, weekBuckets,
    weeklyHits:   weeklyHitWks.length,
    totalSession: rlEvents.filter(r => r.type === 'session').length,
    totalWeekly:  rlEvents.filter(r => r.type === 'weekly').length,
  };
}

// Week Status — where the current billing week stands: token totals per 24-hour slice of the week
// so far, a 3-day rolling-average forecast to the end of the user's own billing week (the weekly
// reset from the settings or the feed, not a fixed Sunday 18:00), and an on-track verdict. Since
// 2.5 `weeklyLimitEst` is the token-equivalent of the weekly limit derived from Anthropic's own
// readings (computeOfficialLimits → official.weekLimit), never an estimate from the user's hits.
// Without a feed it is null, and pct/verdict stay null/'neutral'. (Comment corrected in 2.7; up to
// 2.6.1 it still described the pre-2.5 behaviour.)
// `cleared` (3.0): tokens of this week that an early reset took off the limit again. They stay in
// the counted totals, but no longer weigh against the limit.
function computeWeekStatus(entries30sorted, now, weeklyLimitEst, avgDailyFallback, cleared) {
  const off     = cleared || 0;
  const wkStart = billingWeekStart(now.getTime());
  const nowMs   = now.getTime();
  const days = [];
  for (let i = 0; i < 7; i++) {
    const from = wkStart + i * 86_400_000;
    const to   = from + 86_400_000;
    const tokens = billedBetween(entries30sorted, from, to, false);
    const status = to <= nowMs ? 'past' : (from <= nowMs && nowMs < to ? 'current' : 'future');
    days.push({ tokens, status });
  }
  const soFar          = days.reduce((s, x) => s + x.tokens, 0);
  const recentWithData = days.filter(x => x.status !== 'future');
  const last3           = recentWithData.slice(-3);
  const dailyAvg = last3.length > 0
    ? last3.reduce((s, x) => s + x.tokens, 0) / last3.length
    : (avgDailyFallback || 0);
  const remainingDays = days.filter(x => x.status === 'future').length;
  const forecast       = soFar + dailyAvg * remainingDays;
  const pct = weeklyLimitEst ? (Math.max(0, forecast - off) / weeklyLimitEst) * 100 : null;
  const verdict = pct === null ? 'neutral' : bandedVerdict(pct, [
    { upTo: 80,       key: 'good' },
    { upTo: 100,      key: 'warn' },
    { upTo: Infinity, key: 'bad'  },
  ]);
  const daysUntilExhausted = (weeklyLimitEst && dailyAvg > 0)
    ? Math.max(0, (weeklyLimitEst - Math.max(0, soFar - off)) / dailyAvg)
    : null;
  return {
    days, soFar, dailyAvg: Math.round(dailyAvg), remainingDays,
    forecast: Math.round(forecast), pct: pct !== null ? Math.round(pct) : null,
    verdict, weeklyLimitEst, daysUntilExhausted, cleared: Math.round(off),
  };
}

// ── 2.5: percentages come from Anthropic only (Björn, 17./18.10.2026) ─────────────────────────
// Up to 2.1 the plugin estimated a percentage for the 5h window and the week, from the user's own
// limit hits or extrapolated from the feed. Eleven days of feed readings against the plugin
// (06.–17.10.2026, 37 readings) showed the 5h estimate off by 36 points on average; at the moment
// a window was officially full the ring stood anywhere between 61 and 217 percent. How fast a
// window fills depends on how much context a session drags through the cache, which the local
// logs cannot tell reliably. So the rule since 2.5:
//
//   A percentage for a limit is shown only when Anthropic supplied it (the feed), always with the
//   time of the reading. Without one, the plugin shows what it knows for certain: counted tokens,
//   time to the reset, and the span at which the user's own 5h window has filled up so far.
//
// One exception, the week (Björn, 18.10.2026: "Hochrechnung der Woche kann bleiben"): between two
// readings the last official weekly value is carried forward with the tokens counted since, and
// labelled as such. The weekly limit was the one stable quantity in the measurement (1.2 points
// mean deviation). There is no carrying forward for the 5h window.
//
// How old a reading may be goes by relation, not by clock (Björn, 18.10.2026): a 5h reading
// counts only inside the window it was taken in; a weekly reading inside its week. After a weekly
// reset without a new reading the week is carried forward from 0 % with last week's limit,
// labelled "since reset"; without a previous week from the feed it stays grey.
//
// Readings below FEED_MIN_PCT are not used to derive a weekly limit: the feed carries whole
// percents, and at 5 % the rounding alone is worth plus or minus ten percent of the result.
// Readings at or above 100 % are not used either, nor anything after them in the same week
// (2.5, Extra Usage, 20.10.2026): with usage credits work goes on past the limit, and dividing
// those extra tokens by "100 %" would make the derived limit grow with every credit token.
//
// Early reset inside a week (3.0, see earlyResets()): the week falls into parts. In the first one
// the limit is tokens since the week began, divided by the percentage. In a later one it is the
// tokens between its first reading and the newest, divided by the rise in between, which needs no
// exact reset moment. The newest part with a usable limit wins. Up to 2.6.1 the tokens of the
// whole week were divided by the percentage after the reset, so the limit came out far too high.
const FEED_MIN_PCT = 10;
const FEED_WEEK_MS = 7 * 86_400_000;

function computeOfficialLimits(feed, entriesAsc, nowMs) {
  const res = { hasFeed: !!(feed && feed.length), lastReading: null, h5: null, wk: null, weekLimit: null, weekLimitSource: null, weekEarlyReset: null };
  if (!res.hasFeed) return res;
  res.lastReading = feed[feed.length - 1].ts;
  const sumBetween = (from, to) => {
    let s = 0;
    for (const e of entriesAsc) {
      if (e.timestamp <= from) continue;
      if (e.timestamp > to) break;
      s += billedEntry(e);
    }
    return s;
  };

  // ---- 5h: only a reading from the window that is open right now ----------------------------
  let lastH5 = null;
  for (const r of feed) if (r.h5 && (!lastH5 || r.ts > lastH5.ts)) lastH5 = r;
  if (lastH5) {
    const start = lastH5.h5.resets - FIVE_H;
    const open  = start <= nowMs && nowMs < lastH5.h5.resets;
    res.h5 = open
      ? { state: 'official', pct: lastH5.h5.pct, readAt: lastH5.ts, start, resets: lastH5.h5.resets,
          tokSince: sumBetween(Math.max(start, lastH5.ts), nowMs) }
      : { state: 'stale', readAt: lastH5.ts, pct: lastH5.h5.pct };
  }

  // ---- week: limit per week from its own readings, cut at the first reading of 100 % --------
  const byWeek = new Map();
  for (const r of feed) {
    if (!r.wk) continue;
    if (!byWeek.has(r.wk.resets)) byWeek.set(r.wk.resets, []);
    byWeek.get(r.wk.resets).push(r);
  }
  const weeks = [...byWeek.entries()].sort((a, b) => a[0] - b[0]).map(([resets, rs]) => {
    rs.sort((a, b) => a.ts - b.ts);
    const er    = earlyResets(rs, 'wk');
    const parts = [0, ...er.map(x => x.index)].map((first, i, all) => {
      const part    = rs.slice(first, all[i + 1]);           // undefined = to the end
      const from    = i ? part[0].ts : resets - FEED_WEEK_MS;
      const fromPct = i ? part[0].wk.pct : 0;
      const cut     = part.findIndex(r => r.wk.pct >= 100);
      const usable  = (cut < 0 ? part : part.slice(0, cut)).filter(r => r.wk.pct - fromPct >= FEED_MIN_PCT);
      const base    = usable[usable.length - 1] || null;
      const tok     = base ? sumBetween(from, base.ts) : 0;
      return { hitAt: cut >= 0 ? part[cut].ts : null,
        limit: (base && tok > 0) ? Math.round(tok / ((base.wk.pct - fromPct) / 100)) : null };
    });
    return { resets, readings: rs, last: rs[rs.length - 1], hitAt: parts[parts.length - 1].hitAt,
      early: er[er.length - 1] || null, limit: parts.map(p => p.limit).filter(Boolean).pop() || null };
  });
  const cur  = weeks.find(w => w.resets - FEED_WEEK_MS <= nowMs && nowMs < w.resets) || null;
  // Last week's limit: the newest finished week with a usable limit, at most three weeks back.
  const prev = weeks.filter(w => w.resets <= nowMs && w.resets > nowMs - 3 * FEED_WEEK_MS && w.limit).pop() || null;
  res.weekLimit       = (cur && cur.limit) || (prev && prev.limit) || null;
  res.weekLimitSource = (cur && cur.limit) ? 'feed-week' : (prev && prev.limit ? 'feed-lastweek' : null);

  if (cur && cur.early) {
    // What the reset took off: everything counted up to the first reading after it, minus what
    // that reading still showed as used.
    const upTo = sumBetween(cur.resets - FEED_WEEK_MS, cur.early.to);
    res.weekEarlyReset = { from: cur.early.from, to: cur.early.to,
      cleared: Math.max(0, upTo - (res.weekLimit || 0) * cur.early.after / 100) };
  }
  if (cur) {
    const r = cur.last;
    if (r.wk.pct >= 100 || cur.hitAt) {
      // Limit reached this week: show the official figure as it is. Anything after it runs on
      // usage credits and is not part of the weekly limit, so it is not carried forward.
      res.wk = { state: 'official', pct: r.wk.pct, readAt: r.ts, resets: cur.resets, tokSince: 0, reached: true };
    } else {
      const tokSince = sumBetween(r.ts, nowMs);
      const lim = res.weekLimit;
      res.wk = (lim && tokSince > 0)
        ? { state: 'projected', pct: r.wk.pct + tokSince / lim * 100, basePct: r.wk.pct, readAt: r.ts, resets: cur.resets, tokSince }
        : { state: 'official', pct: r.wk.pct, readAt: r.ts, resets: cur.resets, tokSince };
    }
  } else if (prev) {
    // New week, no reading in it yet: from 0 % with last week's limit, labelled "since reset".
    const wkStart = billingWeekStart(nowMs);
    const tok = sumBetween(wkStart, nowMs);
    res.wk = { state: 'sinceReset', pct: tok / prev.limit * 100, resets: wkStart + FEED_WEEK_MS, tokSince: tok };
  } else if (weeks.length) {
    res.wk = { state: 'stale', readAt: weeks[weeks.length - 1].last.ts };
  }

  // ---- further official windows (2.5): the newest reading per window that is still running ----
  const more = new Map();
  for (const r of feed) {
    if (!r.more) continue;
    for (const k of Object.keys(r.more)) {
      const x = r.more[k];
      if (x.resets > nowMs && (!more.has(k) || r.ts > more.get(k).readAt)) more.set(k, { key: k, pct: x.pct, resets: x.resets, readAt: r.ts });
    }
  }
  res.more = [...more.values()];
  return res;
}

// Readable name for a further window from the feed ("seven_day_fable" -> "Fable", weekly).
function moreWindowName(key) {
  const m = /^seven_day_(.+)$/.exec(key || '');
  const raw = m ? m[1] : String(key || '');
  return { name: raw.charAt(0).toUpperCase() + raw.slice(1).replace(/_/g, ' '), weekly: !!m };
}

// Everything limit-shaped in one place, for the sidebar and the Dashboard alike, so the two can
// never show different numbers for the same thing. Since 2.5 there is no estimated limit in here
// any more: official values (with the time of the reading), the labelled weekly projection,
// counted tokens, and the span of the user's own 5h-limit hits.
function computeLimitState(rateLimitEvents, entriesAsc, nowDate, avgDailyFallback, feed) {
  const anchors    = feedWindowAnchors(feed);
  const rlEst      = computeRateLimitEstimates(rateLimitEvents, entriesAsc, nowDate, anchors);
  const official   = computeOfficialLimits(feed, entriesAsc, nowDate.getTime());
  // The span (Björn, 18.10.2026: "Die Spanne ist fein und macht das klarer"): the full range of
  // tokens at which the 5h window was full, not the middle half. With the feed the windows start
  // where Anthropic says they did; without it they are rebuilt from the logs.
  const se         = rlEst.sessionEst;
  const span       = se ? { n: se.n, min: se.min, max: se.max, anchored: anchors.length > 0 } : null;
  const weekStatus = computeWeekStatus(entriesAsc, nowDate, official.weekLimit, avgDailyFallback,
    official.weekEarlyReset && official.weekEarlyReset.cleared);
  return { anchors, rlEst, official, span, weekLimit: official.weekLimit, weekLimitSource: official.weekLimitSource, weekStatus };
}

function aggregate(entries) {
  const r = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, cacheCreate1h: 0, cacheCreate5m: 0, count: 0 };
  for (const e of entries) {
    r.input       += e.usage.input_tokens                || 0;
    r.output      += e.usage.output_tokens               || 0;
    r.cacheCreate += e.usage.cache_creation_input_tokens || 0;
    r.cacheRead   += e.usage.cache_read_input_tokens     || 0;
    r.cacheCreate1h += e.usage.cache_creation_1h || 0;
    r.cacheCreate5m += e.usage.cache_creation_5m || 0;
    r.count++;
  }
  r.billed = billedOf(r);
  return r;
}

// Tooltip for a C.Write row (2.1.0): the split into 1-hour and 5-minute cache writes, which are
// priced differently. Only shown when the log carried the split at all (older logs do not).
function cacheWriteTip(agg) {
  if (!agg || !(agg.cacheCreate1h || agg.cacheCreate5m)) return '';
  return t('cwSplitTip', fmtTokens(agg.cacheCreate1h || 0), fmtTokens(agg.cacheCreate5m || 0));
}

function groupByDay(entries, nDays) {
  const result = [];
  for (let i = nDays - 1; i >= 0; i--) {
    const from = daysAgoTs(i), to = from + 86_400_000;
    const agg  = aggregate(entries.filter(e => e.timestamp >= from && e.timestamp < to));
    result.push({
      label:   new Date(from).toLocaleDateString('en-GB', { weekday: 'short' }).slice(0, 2),
      date:    fmtDate(from, 'full'),
      isToday: i === 0,
      total:   agg.billed,
      input:   agg.input,
      output:  agg.output,
      // 2.5 (28.10.2026): the Analytics tiles read `billed` and `reqs` per day, the same fields
      // periodSeries carries. This 7-day series never had `reqs` (Calls and Active Days sparklines
      // flat since 1.8.0) and lost its input+output reading when the tiles switched to `billed` in
      // 2.0 (Total and Avg sparklines flat since then). Found on the 2.5 listing screenshots.
      billed:  agg.billed,
      reqs:    agg.count,
    });
  }
  return result;
}

function modelFamily(name) {
  const m = (name || '').toLowerCase();
  if (m.includes('haiku'))  return 'Haiku';
  if (m.includes('sonnet')) return 'Sonnet';
  if (m.includes('opus'))   return 'Opus';
  if (m.includes('fable'))  return 'Fable';
  return 'Other';
}

// Vault/project breakdown (Björn, 01.09.2026) — Claude Code stamps every assistant-line JSONL
// entry with `cwd`, the exact working directory the request ran in. All aggregation (live day
// buckets, archive frontmatter, dashboard/export overview) keys by this display label directly,
// applied as early as possible (right where a raw cwd first enters a tally), never by the raw
// cwd string — this is a deliberate simplification over an earlier draft that kept raw-cwd keys
// in the live branch only: that would have made the SAME vault split into two separate rows once
// its data crossed the archive-retention boundary (live days keyed by cwd, archived days keyed by
// label, because archive frontmatter always stores the label for readability — see
// _buildArchiveContent()). Splitting one real vault into two rows is a guaranteed, everyday bug;
// two different vaults colliding on the same last-folder-name is a rare, avoidable-by-renaming
// edge case. Consistent label-keying accepts the latter risk to eliminate the former.
// Same few working directories for tens of thousands of entries: remember each label once
// (2.7, phase 2; measured 15.12.2026 at about a fifth of a full rebuild).
const _vaultLabelCache = new Map();
function vaultLabel(cwd) {
  if (!cwd) return 'Unknown';
  let v = _vaultLabelCache.get(cwd);
  if (v === undefined) {
    v = vaultLabelUncached(cwd);
    if (_vaultLabelCache.size > 5000) _vaultLabelCache.clear();
    _vaultLabelCache.set(cwd, v);
  }
  return v;
}
function vaultLabelUncached(cwd) {
  const norm = String(cwd).replace(/[\\/]+$/, '');
  // Claude Desktop agent mode (v1.8): these sessions run in a generated sandbox whose cwd ends in
  // a technical "outputs" folder, so the generic last-segment rule would file every one of them
  // under a meaningless shared "outputs" row. The anchor folder name is part of the path itself,
  // which makes this checkable here — and because every tally keys through vaultLabel(), the
  // special case covers live data, archived data, dashboard, sidebar and export in one place.
  if (norm.includes(AGENT_MODE_DIRNAME)) return 'Claude Desktop (Agent Mode)';
  const parts = norm.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : 'Unknown';
}

function modelDistribution(entries) {
  const counts = {}, tokens = {};
  for (const e of entries) {
    const f   = modelFamily(e.model);
    counts[f] = (counts[f] || 0) + 1;
    tokens[f] = (tokens[f] || 0) + billedEntry(e);
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return Object.entries(counts)
    .map(([name, count]) => ({ name, count, tokens: tokens[name] || 0, pct: total > 0 ? Math.round(count / total * 100) : 0 }))
    .sort((a, b) => b.count - a.count);
}

// ── Project tree (2.7, phase 3) ───────────────────────────────────
// Which project in the vault a step of Claude's work belongs to. Decided per step (one API call,
// one response), not per prompt: in Björn's logs 320 of 2,601 prompts wrote into more than one
// project, and giving each prompt to one project put almost 13 % of all tokens into the wrong
// one (probe 16.12.2026, see "Release 2.7 Projektauswertung Planung"). Rules:
//   1. A step that touches files goes to the deepest folder they share. Written files count
//      before read ones, read ones before paths in shell commands. Writing is "sure", reading
//      and commands are "estimated".
//   2. A step whose strongest signal spans several projects (or the project folder itself, like
//      a search over all of it) goes to its own row "cross-project", never to a guess.
//   3. A step without a path (answer text, thinking) inherits from the step before it.
//   4. Steps before the first file access: the note linked in the prompt ("sure"), otherwise the
//      node of the first step with a file access ("estimated").
//   5. A prompt without any path and without a linked note: the session's main node
//      ("estimated"), otherwise "unassigned".
// Only paths are kept, never contents: at parse time a step remembers the paths it touched, a
// prompt the note it linked. Which project a path belongs to is decided here, at compute time,
// so changing the project folder setting needs no re-reading of the logs.
const PROJ_WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const PROJ_LINK_RE     = /<(?:linked_content|editor_selection|editor_cursor)\s+path="([^"]+)"/g;
const PROJ_PATH_MAX    = 400;    // longer strings are not paths
const PROJ_CMD_SCAN    = 20_000; // characters of a shell command that are scanned for paths
const PROJ_CMD_MAX     = 30;     // path candidates kept per command
const PROJ_CROSS = '\u0001cross';
const PROJ_NONE  = '\u0001none';
const PROJ_TU    = '\u0001tu:';  // + the value of tu-project
const PROJ_GAP_MS = 15 * 60_000; // "time with Claude": gaps longer than this are breaks

// Parse time: the notes a prompt links (Claudian context tags). Vault-relative, XML-escaped.
function projTurnOf(text) {
  const linked = [];
  PROJ_LINK_RE.lastIndex = 0;
  let m;
  while ((m = PROJ_LINK_RE.exec(text)) && linked.length < 10) linked.push(projIntern(m[1]));
  return { linked };
}

// One copy per distinct path: JSON.parse makes a new string for every line, and the same few
// thousand paths recur tens of thousands of times (Björn's logs, 17.12.2026: 46,000 paths with
// 2.6 million characters).
const _projIntern = new Map();
function projIntern(s) {
  const v = _projIntern.get(s);
  if (v !== undefined) return v;
  if (_projIntern.size > 50_000) _projIntern.clear();
  _projIntern.set(s, s);
  return s;
}
const _projPairs = new Map(); // the same for the [kind, path] pairs themselves
function projPair(kind, p) {
  const k = kind + p;
  let v = _projPairs.get(k);
  if (!v) {
    if (_projPairs.size > 50_000) _projPairs.clear();
    v = [kind, projIntern(p)];
    _projPairs.set(k, v);
  }
  return v;
}

// Parse time: path candidates in a shell command, i.e. quoted strings and bare words with a
// slash or backslash in them. Nothing else of the command is kept (text, heredoc bodies).
function projCmdPaths(cmd, out) {
  const re = /"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s"'`|;&<>()]+)/g;
  const s0 = cmd.length > PROJ_CMD_SCAN ? cmd.slice(0, PROJ_CMD_SCAN) : cmd;
  let m, n = 0;
  while ((m = re.exec(s0)) && n < PROJ_CMD_MAX) {
    const s = m[1] !== undefined ? m[1] : (m[2] !== undefined ? m[2] : m[3]);
    if (!s || s.length > PROJ_PATH_MAX || !/[\\/]/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) continue;
    out.push(projPair('c', s));
    n++;
  }
}

// Parse time: [kind, path] for every path a step's tool calls name. 'w' write, 'r' read
// (Read, Glob, Grep and every other tool with a path), 'c' candidate from a shell command.
function projStepPaths(content) {
  if (!Array.isArray(content)) return null;
  let out = null;
  for (const b of content) {
    if (!b || b.type !== 'tool_use' || !b.input || typeof b.input !== 'object') continue;
    const inp = b.input;
    out = out || [];
    const kind = PROJ_WRITE_TOOLS.has(b.name) ? 'w' : 'r';
    for (const k of ['file_path', 'path', 'notebook_path']) {
      const v = inp[k];
      if (typeof v === 'string' && v && v.length <= PROJ_PATH_MAX) out.push(projPair(kind, v));
    }
    if (typeof inp.command === 'string') projCmdPaths(inp.command, out);
  }
  return out && out.length ? out : null;
}

function projUnescapeXml(s) {
  return s.replace(/&(amp|lt|gt|quot|apos);/g, (m, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" })[k]);
}

// cfg for the compute side. base: the vault's absolute path. roots: project folders, vault-
// relative. kindOf(rel): 'folder' | 'file' | null (gone). tuOf(rel): value of tu-project or null.
// listOf(root): [[rel, 'folder' | 'file'], ...] for everything below a project folder, only asked
// for when a node no longer exists (moved folders, see projRelocate).
function projConfig(base, roots, kindOf, tuOf, listOf) {
  const b = String(base || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const rs = (roots || []).map(r => String(r || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')).filter(Boolean);
  return { base: b, baseLower: b.toLowerCase(), roots: rs, kindOf: kindOf || (() => null), tuOf: tuOf || (() => null),
           listOf: listOf || null, memo: new Map() };
}

// Vault-relative form of a path from the logs, or null outside the vault. Relative paths are
// taken against the working directory of that very line, like the shell did.
function projRel(p, cwd, cfg, vaultRelative) {
  if (typeof p !== 'string' || !p || !cfg.base) return null;
  let s = p.replace(/\\/g, '/');
  if (vaultRelative) s = cfg.base + '/' + projUnescapeXml(s).replace(/^\/+/, '');
  else {
    s = s.replace(/^\/([a-zA-Z])\//, (m, d) => d.toUpperCase() + ':/');      // Git Bash /c/Users/...
    if (s.startsWith('~')) return null;
    const abs = /^[a-zA-Z]:\//.test(s) || s.startsWith('/');
    if (!abs) {
      const c = String(cwd || '').replace(/\\/g, '/').replace(/\/+$/, '');
      s = (c && (c.toLowerCase() === cfg.baseLower || c.toLowerCase().startsWith(cfg.baseLower + '/')) ? c : cfg.base) + '/' + s;
    }
  }
  if (!s.toLowerCase().startsWith(cfg.baseLower + '/')) return null;
  const parts = [];
  for (const seg of s.slice(cfg.base.length + 1).split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') { if (!parts.length) return null; parts.pop(); } else parts.push(seg);
  }
  return parts.length ? parts.join('/') : null;
}

// Node of one vault-relative path: a folder below a project folder, a loose note directly in it
// (a node of its own, merged with a folder of the same name), a tu-project group, PROJ_CROSS for
// the project folder itself, or null (outside every project folder, no signal).
function projNodeOf(rel, fromCmd, cfg) {
  if (!rel) return null;
  const key = (fromCmd ? 'c|' : 'p|') + rel;
  if (cfg.memo.has(key)) return cfg.memo.get(key);
  let node = null;
  const tu = cfg.tuOf(rel);
  if (tu) node = PROJ_TU + String(tu);
  else {
    const low = rel.toLowerCase();
    const root = cfg.roots.find(r => low === r.toLowerCase() || low.startsWith(r.toLowerCase() + '/'));
    if (root) {
      let p = root + rel.slice(root.length);
      if (p.length === root.length) node = PROJ_CROSS;
      else {
        let kind = cfg.kindOf(p);
        if (fromCmd && !kind) {
          // A word from a command may run on past the path (arguments, a glob): its longest part
          // that exists. Nothing below the project folder exists: no signal.
          let q = p;
          while (q.length > root.length && !cfg.kindOf(q)) q = q.slice(0, q.lastIndexOf('/'));
          p = q;
          kind = q.length > root.length ? cfg.kindOf(q) : null;
          if (q.length <= root.length) p = null;
        }
        if (p) {
          const last = p.slice(p.lastIndexOf('/') + 1);
          if (!kind && !/\.[A-Za-z0-9]{1,8}$/.test(last)) kind = 'folder'; // gone, no extension: was a folder
          if (kind === 'folder') node = p;
          else {
            const dir = p.slice(0, p.lastIndexOf('/'));
            node = dir === root ? root + '/' + last.replace(/\.[^.]+$/, '') : dir;
          }
        }
      }
    }
  }
  // 2.7 (Björn, 17.12.2026: "Zusammenführen gerne in 2.7"): a node that no longer exists moves to
  // the one place in the project folders with the same name, see projRelocate(). Always "estimated".
  let moved = false;
  if (node && node.charCodeAt(0) !== 1 && !projExists(node, cfg)) {
    const to = projRelocate(node, cfg);
    if (to) { node = to; moved = true; }
  }
  const info = node ? { node, moved } : null;
  cfg.memo.set(key, info);
  return info;
}

function projExists(k, cfg) {
  return cfg.kindOf(k) === 'folder' || cfg.kindOf(k + '.md') === 'file';
}

// Names of all folders (and notes) below the project folders, built once per computation.
// notes: a note's name -> the node it belongs to today (its folder, or itself if loose).
function projNameIndex(cfg) {
  if (cfg.names) return cfg.names;
  const folders = new Map(), notes = new Map();
  const add = (m, name, node) => { const k = name.normalize('NFC'); let s = m.get(k); if (!s) m.set(k, s = new Set()); s.add(node); };
  for (const root of cfg.roots) {
    for (const [rel, kind] of (cfg.listOf ? cfg.listOf(root) : [])) {
      if (!rel.startsWith(root + '/')) continue;
      const last = rel.slice(rel.lastIndexOf('/') + 1);
      if (kind === 'folder') add(folders, last, rel);
      else if (/\.md$/i.test(last)) {
        const dir = rel.slice(0, rel.lastIndexOf('/')), base = last.slice(0, -3);
        add(notes, base, dir === root ? root + '/' + base : dir);
      }
    }
  }
  return (cfg.names = { folders, notes });
}

// Where a node that no longer exists lives today. The first missing folder on its path is looked
// up by name below the project folders. Exactly one hit: the node moves there, the rest of its path
// is appended (a deeper part may still be gone, then it stays gone under the right parent). A node
// directly in the project folder (a loose note or a top-level folder) may also find a note of the
// same name, which counts to its folder. No hit or several (e.g. "Archive"): null, it stays gone.
function projRelocate(node, cfg) {
  let cur = node, moved = false;
  for (let round = 0; round < 3; round++) {
    const root = cfg.roots.find(r => cur.startsWith(r + '/'));
    if (!root) break;
    const segs = cur.slice(root.length + 1).split('/');
    let base = root, i = 0;
    while (i < segs.length && cfg.kindOf(base + '/' + segs[i]) === 'folder') { base += '/' + segs[i]; i++; }
    if (i >= segs.length || (i === segs.length - 1 && cfg.kindOf(cur + '.md') === 'file')) break; // exists
    const idx = projNameIndex(cfg);
    const name = segs[i].normalize('NFC');
    const cand = new Set(idx.folders.get(name) || []);
    if (base === root && i === segs.length - 1) for (const n of idx.notes.get(name) || []) cand.add(n);
    cand.delete(base + '/' + segs[i]);
    if (cand.size !== 1) break;
    const rest = segs.slice(i + 1);
    const to = [...cand][0] + (rest.length ? '/' + rest.join('/') : '');
    if (to === cur) break;
    cur = to; moved = true;
  }
  return moved ? cur : null;
}

// Deepest node a set of nodes shares, or PROJ_CROSS if they do not share one below a project
// folder (two projects, two project folders, a tu-project group mixed with anything else).
function projJoin(nodes) {
  if (nodes.length === 1) return nodes[0];
  if (nodes.some(n => n.charCodeAt(0) === 1)) return PROJ_CROSS;
  let segs = nodes[0].split('/');
  for (let i = 1; i < nodes.length; i++) {
    const o = nodes[i].split('/');
    let k = 0;
    while (k < segs.length && k < o.length && segs[k] === o[k]) k++;
    segs = segs.slice(0, k);
  }
  return segs.join('/');
}

// Node of a path as the logs wrote it, remembered per path (and per working directory, which
// only matters for relative paths). The same few hundred paths recur in thousands of steps.
function projPathNode(p, cwd, fromCmd, cfg) {
  const abs = /^(?:[a-zA-Z]:)?[\\/]/.test(p);
  const key = (fromCmd ? 'C' : 'P') + (abs ? '' : String(cwd || '')) + '\u0000' + p;
  let n = cfg.memo.get(key);
  if (n === undefined) {
    n = projNodeOf(projRel(p, cwd, cfg, false), fromCmd, cfg);
    cfg.memo.set(key, n);
  }
  return n;
}

// Rule 1 and 2 for one step. null = the step names no path inside a project folder. A path that
// only found its node by name (moved folder) makes the step "estimated", even when written.
function projStepNode(paths, cwd, cfg) {
  for (const cat of ['w', 'r', 'c']) {
    const set = new Set();
    let moved = false;
    for (const [k, p] of paths) {
      if (k !== cat) continue;
      const n = projPathNode(p, cwd, cat === 'c', cfg);
      if (n) { set.add(n.node); if (n.moved) moved = true; }
    }
    if (!set.size) continue;
    let node = projJoin([...set]);
    if (node !== PROJ_CROSS && node.charCodeAt(0) !== 1 && !cfg.roots.some(r => node.startsWith(r + '/'))) node = PROJ_CROSS;
    return { node, sure: cat === 'w' && !moved, how: 'step', moved };
  }
  return null;
}

// Rules 1 to 5 for all entries. Returns Map entry -> { node, sure, how, moved }.
function assignProjects(entries, cfg) {
  const turns = new Map();
  for (const e of entries) {
    const t = e.turn || null;
    let g = turns.get(t);
    if (!g) turns.set(t, g = []);
    g.push(e);
  }
  const res = new Map();
  const sessDirect = new Map(); // sessionId -> Map node -> counted tokens (rule 1 and linked)
  const later = [];
  for (const [t, list] of turns) {
    list.sort((a, b) => a.timestamp - b.timestamp);
    let linked = null;
    if (t && t.linked) for (const l of t.linked) {
      const n = projNodeOf(projRel(l, '', cfg, true), false, cfg);
      if (n) { linked = n; break; }   // { node, moved }
    }
    const own = list.map(e => e.paths ? projStepNode(e.paths, e.cwd, cfg) : null);
    const first = own.find(x => x);
    if (!first && !linked) { later.push(list); continue; }
    let last = null;
    for (let i = 0; i < list.length; i++) {
      let a = own[i];
      if (a) last = a;
      else if (last) a = { node: last.node, sure: last.sure, how: 'inherit', moved: last.moved };
      else if (linked) a = { node: linked.node, sure: !linked.moved, how: 'linked', moved: linked.moved };
      else a = { node: first.node, sure: false, how: 'ahead', moved: first.moved };
      res.set(list[i], a);
      if ((a.how === 'step' || a.how === 'linked') && a.node !== PROJ_CROSS) {
        const sid = list[i].sessionId || '';
        let m = sessDirect.get(sid);
        if (!m) sessDirect.set(sid, m = new Map());
        m.set(a.node, (m.get(a.node) || 0) + billedEntry(list[i]));
      }
    }
  }
  for (const list of later) {
    const m = sessDirect.get(list[0].sessionId || '');
    let main = null, best = -1;
    if (m) for (const [n, v] of m) if (v > best) { best = v; main = n; }
    for (const e of list) res.set(e, main ? { node: main, sure: false, how: 'session', moved: false } : { node: PROJ_NONE, sure: false, how: 'none', moved: false });
  }
  return res;
}

function projAggNew() {
  return { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, billed: 0, reqs: 0, sure: 0, moved: 0, timeMs: 0,
           sessions: new Set(), days: new Set(), first: null, last: null };
}
function projAggAdd(a, e, sure, gap, moved) {
  const u = e.usage;
  a.input += u.input_tokens || 0; a.output += u.output_tokens || 0;
  a.cacheCreate += u.cache_creation_input_tokens || 0; a.cacheRead += u.cache_read_input_tokens || 0;
  const b = billedEntry(e);
  a.billed += b; a.reqs++; if (sure) a.sure += b; if (moved) a.moved += b; a.timeMs += gap;
  a.sessions.add(e.sessionId || ''); a.days.add(entryDay(e));
  if (a.first === null || e.timestamp < a.first) a.first = e.timestamp;
  if (a.last === null || e.timestamp > a.last) a.last = e.timestamp;
}
function projAggMerge(a, o) {
  for (const k of ['input', 'output', 'cacheCreate', 'cacheRead', 'billed', 'reqs', 'sure', 'moved', 'timeMs']) a[k] += o[k];
  for (const s of o.sessions) a.sessions.add(s);
  for (const d of o.days) a.days.add(d);
  if (o.first !== null && (a.first === null || o.first < a.first)) a.first = o.first;
  if (o.last !== null && (a.last === null || o.last > a.last)) a.last = o.last;
}
function projAggOut(a) {
  return { input: a.input, output: a.output, cacheCreate: a.cacheCreate, cacheRead: a.cacheRead, billed: a.billed,
           reqs: a.reqs, sure: a.sure, moved: a.moved, timeMs: a.timeMs, sessions: a.sessions.size, days: a.days.size,
           first: a.first, last: a.last };
}

// The tree. Every node has "own" (steps assigned to exactly this node) and "total" (own plus
// everything below it). Tokens and time add up the tree, sessions and active days do not (one
// session in two subfolders counts once above), they are counted as distinct sets.
// "Time with Claude" is an estimate: per session, the gap to the previous response, if under
// 15 minutes, goes to the node of the later response.
function buildProjectTree(entries, cfg) {
  const assign = assignProjects(entries, cfg);
  const own = new Map();
  const bySess = new Map();
  for (const e of entries) {
    const sid = e.sessionId || '';
    let l = bySess.get(sid);
    if (!l) bySess.set(sid, l = []);
    l.push(e);
  }
  const how = { step: 0, linked: 0, inherit: 0, ahead: 0, session: 0, none: 0 };
  const perDayAgg = new Map(); // local day -> node -> own figures of that day (phase 4, archive)
  for (const list of bySess.values()) {
    list.sort((a, b) => a.timestamp - b.timestamp);
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      const a = assign.get(e) || { node: PROJ_NONE, sure: false, how: 'none', moved: false };
      const gap = i > 0 ? e.timestamp - list[i - 1].timestamp : 0;
      const g = gap > 0 && gap < PROJ_GAP_MS ? gap : 0;
      let agg = own.get(a.node);
      if (!agg) own.set(a.node, agg = projAggNew());
      projAggAdd(agg, e, a.sure, g, a.moved);
      // The gap goes to the day of the later response, like it goes to its node.
      const d = entryDay(e);
      let dm = perDayAgg.get(d);
      if (!dm) perDayAgg.set(d, dm = new Map());
      let da = dm.get(a.node);
      if (!da) dm.set(a.node, da = projAggNew());
      projAggAdd(da, e, a.sure, g, a.moved);
      how[a.how] = (how[a.how] || 0) + billedEntry(e);
    }
  }
  // Totals: every folder node adds into each folder above it, up to its project folder.
  const total = new Map();
  const tot = (k) => { let t = total.get(k); if (!t) total.set(k, t = projAggNew()); return t; };
  for (const [k, a] of own) {
    projAggMerge(tot(k), a);
    if (k.charCodeAt(0) === 1) continue;
    const root = cfg.roots.find(r => k.startsWith(r + '/'));
    if (!root) continue;
    let p = k;
    while (p.length > root.length) { p = p.slice(0, p.lastIndexOf('/')); projAggMerge(tot(p), a); }
  }
  const nodes = [];
  for (const [k, t] of total) {
    const special = k.charCodeAt(0) === 1;
    const root = special ? null : cfg.roots.find(r => k === r || k.startsWith(r + '/'));
    const kind = special ? (k === PROJ_CROSS ? 'cross' : k === PROJ_NONE ? 'none' : 'tu')
      : (k === root ? 'root' : (cfg.kindOf(k) === 'folder' ? 'folder' : (cfg.kindOf(k + '.md') === 'file' ? 'note' : 'gone')));
    nodes.push({
      key: k, kind,
      label: kind === 'tu' ? k.slice(PROJ_TU.length) : (special ? '' : k.slice(k.lastIndexOf('/') + 1)),
      parent: special || k === root ? null : k.slice(0, k.lastIndexOf('/')),
      depth: special || k === root ? 0 : k.slice(root.length + 1).split('/').length,
      own: projAggOut(own.get(k) || projAggNew()),
      total: projAggOut(t),
    });
  }
  nodes.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  // `assign` stays with the tree for the Projects tab (sessions, notes per project, phase 5).
  // Per local day, the rows the archive keeps (phase 4): own figures only, the totals are summed up
  // again when shown. Every node here also is in `nodes`, so its kind is known.
  const kindOf = new Map(nodes.map(n => [n.key, n.kind]));
  const perDay = new Map();
  for (const [d, dm] of perDayAgg) {
    const rows = [];
    for (const [k, a] of dm) rows.push(projArchiveRow(k, kindOf.get(k) || 'gone', a));
    rows.sort((x, y) => (x.kind + '\u0000' + x.node) < (y.kind + '\u0000' + y.node) ? -1 : 1);
    perDay.set(d, rows);
  }
  return { nodes, how, roots: cfg.roots.slice(), perDay, assign };
}

// ── Project archive (2.7, phase 4) ────────────────────────────────
// Every archive day gets the own figures of each project node, so the project tree outlives
// Claude Code's log retention. Björn, 16.12.2026: folder paths with their own tokens, sums are
// computed when shown, no note paths. A loose note directly in a project folder is a project of
// its own and is written as "<project folder>/<its name>", without ".md", like any other node.
// The rows sit under the ID of the device that wrote them (Björn's case: PC and Surface writing
// the same vault through OneDrive), so neither overwrites the other's part and both can be
// combined later (GitHub issue #4). Frontmatter, one JSON line per node (valid YAML flow syntax):
//   byProject:
//     "<device id>":
//       v: 1                      version of this block
//       calls: 512                responses of this device that day, the sum over all rows
//       roots: ["02 Projects"]    project folders at the time of writing
//       nodes:
//         - {"node":"02 Projects/Website","kind":"folder","input":..,"output":..,...}
// kind: folder, note (loose note), gone (no longer in the vault), tu (tu-project group, node is
// its name), cross (cross-project, node ""), none (unassigned, node "").
const PROJ_ARCHIVE_VERSION = 1;
const PROJ_ARCHIVE_TODAY_MS = 10 * 60_000; // today's rows are recomputed at most this often

function projArchiveRow(key, kind, a) {
  const special = key.charCodeAt(0) === 1;
  return {
    node: kind === 'tu' ? key.slice(PROJ_TU.length) : (special ? '' : key), kind,
    input: a.input, output: a.output, cacheCreate: a.cacheCreate, cacheRead: a.cacheRead,
    calls: a.reqs, sure: a.sure, moved: a.moved, timeMs: a.timeMs, sessions: a.sessions.size,
  };
}

// Lines of one device's block, indented to sit below "byProject:".
function projArchiveLines(deviceId, roots, calls, rows) {
  const out = [
    `  "${String(deviceId).replace(/"/g, '\\"')}":`,
    `    v: ${PROJ_ARCHIVE_VERSION}`,
    `    calls: ${calls}`,
    `    roots: ${JSON.stringify(roots || [])}`,
    '    nodes:',
  ];
  for (const r of rows) out.push(`      - ${JSON.stringify(r)}`);
  return out;
}

// The byProject section of an archive file, split into this device's block and everything else,
// which is kept line for line (other devices, or anything a later version wrote). own: { v, calls,
// roots } or null. Reads the text itself, so it never depends on the metadata cache being current.
function projArchiveSection(text, deviceId) {
  const lines = String(text || '').split('\n');
  const res = { own: null, ownLines: [], others: [] };
  if (lines[0] !== '---' && lines[0] !== '---\r') return res;
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (/^---\r?$/.test(lines[i])) { end = i; break; }
  if (end < 0) return res;
  let i = lines.findIndex((l, k) => k > 0 && k < end && /^byProject:[ \t]*\r?$/.test(l));
  if (i < 0) return res;
  let cur = null;
  for (i++; i < end && /^[ \t]/.test(lines[i]); i++) {
    const l = lines[i].replace(/\r$/, '');
    const m = /^  (?:"((?:[^"\\]|\\.)*)"|([^\s:"][^:]*)):(.*)$/.exec(l);
    if (m) {
      const id = m[1] !== undefined ? m[1].replace(/\\"/g, '"') : m[2];
      cur = id === deviceId && m[3].trim() === '' ? 'own' : 'other';
    }
    (cur === 'own' ? res.ownLines : res.others).push(l);
  }
  if (res.ownLines.length) {
    const own = { v: 0, calls: 0, roots: [] };
    for (const l of res.ownLines) {
      let m;
      if ((m = /^    v:[ \t]*(\d+)/.exec(l))) own.v = Number(m[1]);
      else if ((m = /^    calls:[ \t]*(\d+)/.exec(l))) own.calls = Number(m[1]);
      else if ((m = /^    roots:[ \t]*(.+)$/.exec(l))) { try { own.roots = JSON.parse(m[1]); } catch (e) { own.roots = null; } }
    }
    res.own = own;
  }
  return res;
}

// Replaces the byProject section of an archive file by `section` (lines without the header; empty
// removes it). It goes at the end of the frontmatter. A file without frontmatter stays as it is.
function projArchiveSplice(text, section) {
  const lines = String(text || '').split('\n');
  if (!/^---\r?$/.test(lines[0] || '')) return text;
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (/^---\r?$/.test(lines[i])) { end = i; break; }
  if (end < 0) return text;
  const fm = lines.slice(1, end);
  const at = fm.findIndex(l => /^byProject:[ \t]*\r?$/.test(l));
  if (at >= 0) {
    let j = at + 1;
    while (j < fm.length && /^[ \t]/.test(fm[j])) j++;
    fm.splice(at, j - at);
  }
  if (section && section.length) fm.push('byProject:', ...section);
  return [lines[0], ...fm, ...lines.slice(end)].join('\n');
}

// This device's ID (see DEVICE_ID_PATH), made on first use: 12 random hex characters. null when it
// can be neither read nor stored; then nothing is written under a device ID in this run, rather
// than under an ID that would change with every start. 'wx' never overwrites an ID another
// Obsidian window wrote a moment earlier.
let _deviceId = null;
function deviceIdOf() {
  if (_deviceId) return _deviceId;
  const read = () => {
    try {
      const o = JSON.parse(fs.readFileSync(DEVICE_ID_PATH, 'utf8'));
      return o && typeof o.id === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(o.id) ? o.id : null;
    } catch (e) { return null; }
  };
  let id = read();
  if (!id && !fs.existsSync(DEVICE_ID_PATH)) {
    try {
      fs.mkdirSync(path.dirname(DEVICE_ID_PATH), { recursive: true });
      const fresh = require('crypto').randomBytes(6).toString('hex');
      fs.writeFileSync(DEVICE_ID_PATH, JSON.stringify({ id: fresh, created: new Date().toISOString() }) + '\n', { encoding: 'utf8', flag: 'wx' });
    } catch (e) { /* another window was faster, or ~/.claude is not writable */ }
    id = read();
  }
  return (_deviceId = id);
}

// Suggestion for the project folder setting (Björn, 14.12.2026: suggest, do not ask): folders
// with "project" in their name in one of the five interface languages, shallowest first.
const PROJ_FOLDER_WORDS = /projekt|project|projet|progett|proyect/i;
// Only the shallowest level with a hit: a top-level "02 Projects" beats an old copy somewhere in an
// archive folder (Björn's vault has "06 Archiv/Homepage (... 02-Projekte-Version)").
function suggestProjectFolders(folderPaths) {
  const hits = folderPaths.filter(p => p && PROJ_FOLDER_WORDS.test(p.slice(p.lastIndexOf('/') + 1)));
  if (!hits.length) return [];
  const depth = (p) => p.split('/').length;
  const top = Math.min(...hits.map(depth));
  return hits.filter(p => depth(p) === top).sort((a, b) => a.localeCompare(b)).slice(0, 5);
}

// The same suggestion for the open vault, asking only for folders, one level at a time, and stopping
// at the first level with a hit (3.0.1). Before, it asked Obsidian for every file in the vault.
function suggestProjectFoldersIn(vault) {
  let level = [vault.getRoot()];
  while (level.length) {
    level = level.flatMap(f => f.children.filter(c => Array.isArray(c.children)));
    const hits = suggestProjectFolders(level.map(f => f.path));
    if (hits.length) return hits;
  }
  return [];
}
// Every folder and file below one folder as [path, kind], walked from that folder down (3.0.1), so
// nothing outside the project folders is listed.
function listBelowFolder(folder) {
  const out = [];
  const open = folder && Array.isArray(folder.children) ? [folder] : [];
  while (open.length) {
    for (const c of open.pop().children) {
      const isFolder = Array.isArray(c.children);
      out.push([c.path, isFolder ? 'folder' : 'file']);
      if (isFolder) open.push(c);
    }
  }
  return out;
}

// ── JSONL Parsing ─────────────────────────────────────────────────
// Collects every *.jsonl below a Claude Code "projects" directory (one subfolder per working
// directory, session files inside). Extracted from getAllSessionFiles() so the identical layout
// can be harvested from more than one root — see getAgentModeProjectDirs().
function collectFromProjectsDir(projectsDir, files) {
  if (!fs.existsSync(projectsDir)) return;
  try {
    for (const proj of fs.readdirSync(projectsDir)) {
      const projDir = path.join(projectsDir, proj);
      try {
        for (const entry of fs.readdirSync(projDir)) {
          const full = path.join(projDir, entry);
          if (entry.endsWith('.jsonl')) {
            try { const s = fs.statSync(full); files.push({ path: full, mtime: s.mtimeMs, size: s.size }); } catch(e) {}
            continue;
          }
          // Subagent logs (2.1.0, found 09.10.2026). Claude Code writes the work of subagents
          // (Agent tool) into <session>/subagents/agent-<id>.jsonl, not into the session file.
          // The plugin never read that folder, so subagent tokens were missing everywhere, on
          // single limit hits by up to 47K. Entries there carry the PARENT's sessionId, so they
          // join their session automatically. Marked `sub` so the current-session detection,
          // which goes by file name, never picks an agent file.
          const subDir = path.join(full, 'subagents');
          try {
            if (!fs.statSync(subDir).isDirectory()) continue;
            for (const sf of fs.readdirSync(subDir)) {
              if (!sf.endsWith('.jsonl')) continue;
              const sp = path.join(subDir, sf);
              try { const s = fs.statSync(sp); files.push({ path: sp, mtime: s.mtimeMs, size: s.size, sub: true }); } catch(e) {}
            }
            // Compaction calls (2.7, observed since 14.12.2026, Björn's go 17.12.2026). Claude Code
            // 2.1.346 and later write the separate request that summarizes a long conversation into
            // <session>/subagents/model-calls/*.record, never into the session file. Anthropic's
            // docs: "To produce the summary, Claude Code sends a separate request", and background
            // summaries "count toward your usage". The file format itself is not documented, so the
            // parser takes only lines that look exactly as observed (see parseTextInto) and
            // counts nothing from a file that changed shape.
            const mcDir = path.join(subDir, 'model-calls');
            let mcs = [];
            try { mcs = fs.readdirSync(mcDir); } catch(e) {}
            for (const mf of mcs) {
              if (!mf.endsWith('.record')) continue;
              const mp = path.join(mcDir, mf);
              try { const s = fs.statSync(mp); files.push({ path: mp, mtime: s.mtimeMs, size: s.size, sub: true, calls: true }); } catch(e) {}
            }
          } catch(e) {}
        }
      } catch(e) {}
    }
  } catch(e) {}
}

// Anchors under which Claude Desktop keeps its agent-mode sessions — a Windows-only concept.
// On Windows, the desktop app's embedded Claude Code runs inside an app-container/MSIX sandbox
// that virtualises the filesystem, so its agent-mode sessions physically land in a separate
// location instead of the ordinary ~/.claude/projects/ that CLAUDE_DIR already reads:
//   MSIX/Store  — %LOCALAPPDATA%\Packages\<Claude_hash>\LocalCache\Roaming\Claude\...
//                 (the app itself only ever sees the virtualised %APPDATA%\Claude path, so the
//                  cwd recorded inside the files does NOT match this physical location)
//   classic     — %APPDATA%\Claude\...
// The package folder is globbed rather than hardcoded so the publisher hash can change.
//
// macOS/Linux have no equivalent split (confirmed 13.09.2026 — no MSIX-style app-container layer
// exists there, and Claude Code — CLI, editor integrations, and the desktop app alike — is
// documented to write to the same ~/.claude/projects/ everywhere, see
// https://claude-dev.tools/docs/log-locations). CLAUDE_DIR already covers that location on every
// platform via os.homedir(), so no separate agent-mode root is needed outside Windows; this
// function intentionally returns an empty array there rather than guessing an unverified path.
function getAgentModeRoots() {
  const roots = [];
  if (process.platform !== 'win32') return roots;

  const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
  roots.push(path.join(appData, 'Claude', AGENT_MODE_DIRNAME));

  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const packagesDir  = path.join(localAppData, 'Packages');
  try {
    for (const pkg of fs.readdirSync(packagesDir)) {
      if (!/^Claude_/i.test(pkg)) continue;
      roots.push(path.join(packagesDir, pkg, 'LocalCache', 'Roaming', 'Claude', AGENT_MODE_DIRNAME));
    }
  } catch(e) {}
  return roots;
}

// Walks the known fixed depth below each agent-mode root and returns every ".claude/projects"
// directory found. Deliberately not a recursive scan: the layout is known, and recursing through
// an app sandbox would be needlessly expensive on every refresh.
function getAgentModeProjectDirs() {
  const dirs = [];
  for (const root of getAgentModeRoots()) {
    if (!fs.existsSync(root)) continue;
    try {
      for (const workspace of fs.readdirSync(root)) {
        const wsDir = path.join(root, workspace);
        try {
          for (const session of fs.readdirSync(wsDir)) {
            const sessDir = path.join(wsDir, session);
            try {
              for (const local of fs.readdirSync(sessDir)) {
                const projectsDir = path.join(sessDir, local, '.claude', 'projects');
                if (fs.existsSync(projectsDir)) dirs.push(projectsDir);
              }
            } catch(e) {}
          }
        } catch(e) {}
      }
    } catch(e) {}
  }
  return dirs;
}

function getAllSessionFiles() {
  const files = [];
  collectFromProjectsDir(CLAUDE_DIR, files);
  // Second source (v1.8): Claude Desktop's embedded agent mode. Same format, same parser —
  // only the location differs. Missing folders are the normal case (feature never used, or
  // the desktop app not installed at all) and are handled silently by the existsSync guards.
  for (const dir of getAgentModeProjectDirs()) collectFromProjectsDir(dir, files);
  return files.sort((a, b) => b.mtime - a.mtime);
}

// ── Parse cache (2.5.1, 03.11.2026) ──────────────────────────────
// Up to 2.5.0 every refresh read and parsed every session log in the retention window again,
// synchronously on Obsidian's main thread, and small files even twice (a first pass over the
// whole file only to find ai-title and the first cwd). Measured on Björn's machine: 245 files,
// 1.09 GB, 3.8 to 4.0 s per refresh. While Claudian was working, the file watcher fired one
// every 4 to 6 s, so Obsidian stood still most of the time. Our mistake, not noticed before.
//
// Now each file is parsed once and kept here. An unchanged file (same size, same mtime) is not
// read at all. A file that only grew, the normal case for the active session because Claude Code
// appends to its logs, is read from where the last read stopped. Anything else (smaller, same
// size but newer, different first bytes) is parsed from scratch. Only complete lines are taken,
// so a line Claude Code is still writing is picked up on the next read instead of being lost.
const _parseCache = new Map(); // path -> { size, mtime, minTs, offset, head, st }
const HEAD_CHECK_BYTES = 256;
const WATCH_MIN_GAP_MS = 30_000; // shortest gap between two refreshes caused by the file watcher
// 2.7 (b1): a refresh from the interval or the watcher recomputes at the latest after this long,
// even if nothing seems to have changed (safety net, e.g. an archive file synced from another device).
const REFRESH_SAFETY_MS = 5 * 60_000;

function newParseState() {
  return {
    entries:         [],
    keys:            [],        // dedup key per entry, same index as entries ('' = none)
    seenResponses:   new Map(), // message.id|requestId → index in entries (dedup, see parseTextInto)
    synthetic:       [], // assistant/<synthetic> entries — written by CC after each compaction
    compactions:     [], // system/compact_boundary — authoritative compaction data (pre/postTokens)
    apiErrors:       [], // system/api_error — connection or auth failures
    aiTitles:        {}, // sessionId → human-readable session title from ai-title entries
    rateLimitEvents: [], // assistant/<synthetic> with error:"rate_limit" — actual session/weekly limit hits
    // Vault/Root breakdown (01.09.2026, revised) — the first cwd seen anywhere in the file
    // (chronologically earliest line) is the session's actual start directory. Individual
    // messages can drift away from it later (e.g. a Bash tool call temporarily cd's into a
    // subfolder), but the session-start cwd stays a stable "which vault/root" anchor.
    rootCwd:         null,
    // 2.7 project tree: the prompt (turn) the following responses belong to. Lines before the
    // first prompt of a file (a continued session) share this default turn.
    turn:            { linked: [] },
    // 2.7: model of the last model_call request line, for the answer line that follows it.
    callModel:       null,
  };
}

// First cwd in the text. Stops at the first hit, which is normally within the first lines,
// so it costs next to nothing even on a large file. Replaces the old full first pass.
function findFirstCwd(text) {
  let pos = 0;
  while (pos < text.length) {
    let nl = text.indexOf('\n', pos);
    if (nl < 0) nl = text.length;
    const line = text.slice(pos, nl);
    pos = nl + 1;
    if (!line.includes('"cwd"')) continue;
    try { const o = JSON.parse(line); if (o.cwd) return o.cwd; } catch(e) {}
  }
  return null;
}

// Drops everything older than minTs, for cached files when the retention window has moved on
// (daysAgoTs changes at midnight). Rebuilds the dedup map, because its indices shift.
function pruneParseState(st, minTs) {
  const entries = [], keys = [];
  st.seenResponses = new Map();
  for (let i = 0; i < st.entries.length; i++) {
    if (st.entries[i].timestamp < minTs) continue;
    if (st.keys[i]) st.seenResponses.set(st.keys[i], entries.length);
    entries.push(st.entries[i]);
    keys.push(st.keys[i]);
  }
  st.entries = entries;
  st.keys    = keys;
  // Same rule as at parse time: only drop what is known to be older.
  const keep = x => !(x.timestamp < minTs);
  st.synthetic       = st.synthetic.filter(keep);
  st.compactions     = st.compactions.filter(keep);
  st.apiErrors       = st.apiErrors.filter(keep);
  st.rateLimitEvents = st.rateLimitEvents.filter(keep);
}

function readFileRange(filePath, start, end) {
  const len = Math.max(0, end - start);
  const buf = Buffer.alloc(len);
  const fd  = fs.openSync(filePath, 'r');
  let got = 0;
  try {
    while (got < len) {
      const n = fs.readSync(fd, buf, got, len - got, start + got);
      if (n <= 0) break;
      got += n;
    }
  } finally { fs.closeSync(fd); }
  return got < len ? buf.subarray(0, got) : buf;
}

// Parses the complete lines of buf (bytes from file offset `base`) into st and returns the new
// offset. An unfinished last line stays unread for the next call, unless it already parses on
// its own (a file that simply ends without a trailing newline).
function consumeBuffer(st, buf, base, minTimestamp, fresh) {
  let upto = buf.lastIndexOf(0x0a) + 1;
  if (upto < buf.length) {
    const tail = buf.subarray(upto).toString('utf8');
    if (!tail.trim()) upto = buf.length;
    else { try { JSON.parse(tail); upto = buf.length; } catch(e) {} }
  }
  if (upto > 0) {
    const text = buf.subarray(0, upto).toString('utf8');
    if (fresh && !st.rootCwd) st.rootCwd = findFirstCwd(text);
    parseTextInto(st, text, minTimestamp);
  }
  return base + upto;
}

function parseFileFresh(filePath, fileSize, mtime, minTimestamp) {
  const st = newParseState();
  let buf = Buffer.alloc(0);
  try { buf = fs.readFileSync(filePath); } catch(e) {}
  // Never past the size the caller saw: whatever was written since is read on the next refresh.
  if (typeof fileSize === 'number' && buf.length > fileSize) buf = buf.subarray(0, fileSize);
  const offset = consumeBuffer(st, buf, 0, minTimestamp, true);
  return {
    size: buf.length, mtime, minTs: minTimestamp, offset,
    head: Buffer.from(buf.subarray(0, Math.min(HEAD_CHECK_BYTES, buf.length))),
    st,
  };
}

function headUnchanged(filePath, head) {
  if (!head || !head.length) return false;
  try { return readFileRange(filePath, 0, head.length).equals(head); } catch(e) { return false; }
}

// Called with mtime (refresh): cached and incremental. Called without (check scripts, one-off
// readers): one full parse, nothing kept. Returns the same shape either way.
function parseUsageFromFile(filePath, minTimestamp, fileSize, mtime) {
  const min = minTimestamp || 0;
  if (mtime === undefined) return parseFileFresh(filePath, fileSize, mtime, min).st;
  let c = _parseCache.get(filePath);
  // Window grew (retention raised): lines older than the old cut-off were skipped, start over.
  if (c && c.minTs > min) c = null;
  try {
    if (c && fileSize === c.size && mtime === c.mtime) {
      // unchanged, nothing to read
    } else if (c && fileSize > c.size && headUnchanged(filePath, c.head)) {
      c.offset = consumeBuffer(c.st, readFileRange(filePath, c.offset, fileSize), c.offset, min, false);
      c.size = fileSize;
      c.mtime = mtime;
    } else {
      c = null;
    }
  } catch(e) { c = null; }
  if (!c) {
    c = parseFileFresh(filePath, fileSize, mtime, min);
    _parseCache.set(filePath, c);
  }
  if (min > c.minTs) { pruneParseState(c.st, min); c.minTs = min; }
  return c.st;
}

// Forgets files that are gone or out of the window, so the cache never outgrows the logs.
function parseCacheKeepOnly(paths) {
  for (const k of [..._parseCache.keys()]) if (!paths.has(k)) _parseCache.delete(k);
}

function parseTextInto(st, text, minTimestamp) {
  const { entries, keys, seenResponses, synthetic, compactions, apiErrors, aiTitles, rateLimitEvents } = st;
  let rootCwd = st.rootCwd;
  {
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const obj = JSON.parse(line);
        if (!rootCwd && obj.cwd) rootCwd = obj.cwd; // fallback if findFirstCwd found nothing
        const sid = obj.sessionId || '';

        // ── user prompts (2.7, project tree): a real prompt opens a new turn and brings the note
        // it links. Tool results and meta lines are not prompts. Only the linked paths are kept.
        if (obj.type === 'user') {
          const c = obj.message && obj.message.content;
          if (!obj.isMeta && c) {
            let txt = '', isResult = false;
            if (typeof c === 'string') txt = c;
            else if (Array.isArray(c)) {
              for (const b of c) {
                if (!b) continue;
                if (b.type === 'tool_result') { isResult = true; break; }
                if (b.type === 'text' && typeof b.text === 'string') txt += b.text + '\n';
              }
            }
            if (!isResult && txt.trim()) st.turn = projTurnOf(txt);
          }
          continue;
        }

        // ── assistant entries: token usage + synthetic markers
        if (obj.type === 'assistant') {
          const msg = obj.message;
          if (!msg?.usage) continue;
          const ts = new Date(obj.timestamp).getTime();
          if (minTimestamp && ts < minTimestamp) continue;
          // <synthetic>: zero-token boundary marker written by CC directly after a compaction.
          // Gap of ~1 s = auto-compaction; longer gap = session-resume marker.
          // Special case: if obj.error === 'rate_limit', this is a rate-limit hit event —
          // CC writes a synthetic entry with apiErrorStatus 429 and a human-readable message.
          if (msg.model === '<synthetic>') {
            if (obj.error === 'rate_limit') {
              const text = msg.content?.[0]?.text || '';
              const typ  = text.includes('weekly') ? 'weekly' : 'session';
              // Any timezone, not just Europe/Berlin (fixed 01.10.2026). The old pattern was
              // hard-coded to one zone, so for every user outside it this field stayed empty —
              // and with it the self-calibration below would never have fired.
              const rm   = text.match(/resets\s+(.+?)\s*\([^)]+\)/);
              rateLimitEvents.push({
                timestamp: ts,
                sessionId: sid,
                type:      typ,
                message:   text,
                reset:     rm ? rm[1].trim() : '',
              });
            } else {
              synthetic.push({ timestamp: ts, sessionId: sid });
            }
            continue;
          }
          // Drop any other zero-token noise not covered above
          if ((msg.usage.input_tokens || 0) === 0 &&
              (msg.usage.output_tokens || 0) === 0 &&
              (msg.usage.cache_creation_input_tokens || 0) === 0 &&
              (msg.usage.cache_read_input_tokens || 0) === 0) continue;
          const entry = {
            timestamp: ts, model: msg.model || 'unknown', sessionId: sid,
            cwd: obj.cwd || '', root: rootCwd || obj.cwd || '',
            usage: {
              input_tokens:                msg.usage.input_tokens                || 0,
              output_tokens:               msg.usage.output_tokens               || 0,
              cache_creation_input_tokens: msg.usage.cache_creation_input_tokens || 0,
              cache_read_input_tokens:     msg.usage.cache_read_input_tokens     || 0,
              // 1-hour vs 5-minute cache writes (2.1.0, forum hint from aicost_tools, 05.10.2026).
              // Priced differently (2x vs 1.25x input). Missing in older logs: then both stay 0
              // and the C.Write tooltip simply says nothing about the split.
              cache_creation_1h: (msg.usage.cache_creation && msg.usage.cache_creation.ephemeral_1h_input_tokens) || 0,
              cache_creation_5m: (msg.usage.cache_creation && msg.usage.cache_creation.ephemeral_5m_input_tokens) || 0,
            }
          };
          // One API response, one count (v2.1, 06.10.2026). Claude Code writes the SAME response
          // to the JSONL once per content block and, for long streamed output, up to ~75 times —
          // each line repeating the full usage object of that one response. Summing every line
          // inflated a single 7.7K-token reply to ~580K. In a measured 30-minute window the
          // plugin showed 1.31M tokens against a real 70K. Key = message.id + requestId; the
          // entry with the highest output_tokens wins (lines of one response can carry a growing
          // output count while it streams). Lines without an id cannot be deduplicated and are
          // kept as before. Verified on 2,474 ids over 14 days: none spans more than one file,
          // so a per-file map is sufficient and no cross-file pass is needed.
          // 2.7 project tree: the turn and the paths this response touched. Claude Code writes
          // each tool call of a response on a line of its own, so the paths of all lines of one
          // response are merged below, whichever line wins the token count.
          entry.turn = st.turn;
          const stepPaths = projStepPaths(msg.content);
          if (stepPaths) entry.paths = stepPaths;
          const dedupKey = msg.id ? msg.id + '|' + (obj.requestId || '') : '';
          if (dedupKey) {
            const prevIdx = seenResponses.get(dedupKey);
            if (prevIdx !== undefined) {
              const prev = entries[prevIdx];
              const merged = prev.paths && entry.paths ? prev.paths.concat(entry.paths) : (prev.paths || entry.paths);
              if (entry.usage.output_tokens >= prev.usage.output_tokens) { entry.turn = prev.turn; entries[prevIdx] = entry; }
              if (merged) entries[prevIdx].paths = merged;
              continue;
            }
            seenResponses.set(dedupKey, entries.length);
          }
          entries.push(entry);
          keys.push(dedupKey);
          continue;
        }

        // ── system entries: compaction data + API errors
        if (obj.type === 'system') {
          const ts = obj.timestamp ? new Date(obj.timestamp).getTime() : 0;
          if (obj.subtype === 'compact_boundary' && obj.compactMetadata) {
            if (!minTimestamp || ts >= minTimestamp) {
              compactions.push({
                timestamp:  ts,
                sessionId:  sid,
                preTokens:  obj.compactMetadata.preTokens  || 0,
                postTokens: obj.compactMetadata.postTokens || 0,
                durationMs: obj.compactMetadata.durationMs || 0,
                trigger:    obj.compactMetadata.trigger    || 'unknown',
              });
            }
          } else if (obj.subtype === 'api_error' && obj.error) {
            if (!minTimestamp || ts >= minTimestamp) {
              apiErrors.push({
                timestamp:   ts,
                sessionId:   sid,
                status:      obj.error.status      || null,
                formatted:   obj.error.formatted   || obj.error.message || '',
                isRateLimit: obj.error.status === 429,
                isNetwork:   obj.error.isNetworkDown || false,
                retryAttempt: obj.retryAttempt     || 1,
              });
            }
          }
          continue;
        }

        // ── 2.7: compaction and other side requests (subagents/model-calls/*.record). Two lines
        // per request: attachment.sent (model, no usage) and attachment.came (requestId, usage).
        // Only answer lines with a usage object count; anything else in these files is skipped.
        if (obj.type === 'attachment') {
          const a = obj.attachment;
          if (!a || a.type !== 'model_call') continue;
          if (a.sent && a.sent.model) st.callModel = a.sent.model;
          const u = a.came && a.came.usage;
          if (!u || typeof u !== 'object') continue;
          const ts = new Date(obj.timestamp).getTime();
          if (!Number.isFinite(ts) || (minTimestamp && ts < minTimestamp)) continue;
          const usage = {
            input_tokens:                u.input_tokens                || 0,
            output_tokens:               u.output_tokens               || 0,
            cache_creation_input_tokens: u.cache_creation_input_tokens || 0,
            cache_read_input_tokens:     u.cache_read_input_tokens     || 0,
            cache_creation_1h: (u.cache_creation && u.cache_creation.ephemeral_1h_input_tokens) || 0,
            cache_creation_5m: (u.cache_creation && u.cache_creation.ephemeral_5m_input_tokens) || 0,
          };
          if (!usage.input_tokens && !usage.output_tokens && !usage.cache_creation_input_tokens && !usage.cache_read_input_tokens) continue;
          const rid = typeof a.came.requestId === 'string' ? a.came.requestId : '';
          const entry = {
            timestamp: ts, model: st.callModel || 'unknown', sessionId: sid,
            cwd: obj.cwd || '', root: rootCwd || obj.cwd || '', usage,
            side: typeof a.source === 'string' && a.source ? a.source : 'other', rid,
          };
          const dedupKey = rid ? 'call|' + rid : '';
          if (dedupKey) {
            const prevIdx = seenResponses.get(dedupKey);
            if (prevIdx !== undefined) {
              if (entry.usage.output_tokens >= entries[prevIdx].usage.output_tokens) entries[prevIdx] = entry;
              continue;
            }
            seenResponses.set(dedupKey, entries.length);
          }
          entries.push(entry);
          keys.push(dedupKey);
          continue;
        }

        // ── ai-title: also collect from main content in case it wasn't in the head block
        if (obj.type === 'ai-title' && obj.aiTitle && obj.sessionId) {
          aiTitles[obj.sessionId] = obj.aiTitle;
        }

      } catch(e) {}
    }
  }
  st.rootCwd = rootCwd;
}

// 2.7: joins the side requests (compactions) to the rest. `all` newest first, `mainRids` holds
// the requestIds of every ordinary response. A side request whose requestId is already there is
// dropped, so nothing is ever counted twice should Claude Code one day log it in both places (on
// 17.12.2026 none of 8 was). Each remaining one takes the turn of the latest ordinary response of
// its session before it, so the project tree books a compaction to the work it summarized.
// Returns the list without duplicates; entries are changed in place (turn only).
function linkSideCalls(all, mainRids) {
  if (!all.some(e => e.side)) return all;
  const out = all.filter(e => !(e.side && e.rid && mainRids.has(e.rid)));
  const lastTurn = new Map();
  for (let i = out.length - 1; i >= 0; i--) {
    const e = out[i];
    if (!e.side) { lastTurn.set(e.sessionId || '', e.turn); continue; }
    const tn = lastTurn.get(e.sessionId || '');
    if (tn) e.turn = tn; else delete e.turn;
  }
  return out;
}

// 2.7: compaction figures for Analytics and the report. Counted = input plus output, as everywhere.
function sideSummary(entries) {
  const s = { count: 0, counted: 0, cacheRead: 0, cacheWrite: 0 };
  for (const e of entries || []) {
    if (!e.side) continue;
    s.count++;
    s.counted    += e.usage.input_tokens + e.usage.output_tokens;
    s.cacheRead  += e.usage.cache_read_input_tokens || 0;
    s.cacheWrite += e.usage.cache_creation_input_tokens || 0;
  }
  return s;
}

// ── View ──────────────────────────────────────────────────────────
class AnthropicUsageView extends obsidian.ItemView {
  constructor(leaf, plugin) {
    super(leaf);
    this.plugin     = plugin;
    this.data       = null;
    this.helpVisible = false;
    this._watcher   = null;
    this._watchedFile = null;
    this._debounce  = null;
    this._collapsed = new Set(); // keys of collapsed sections — persists across data refreshes
    // NextGen sidebar v2 (Phase A/E, multi-page nav) — same "persists across rebuilds" pattern
    // as _collapsed/helpVisible above. Only ever read/written when sidebarMode === 'nextgen';
    // Classic never touches this field. Settings IS a real inline page (Björn, 29.08.2026 —
    // matches the original plan; an earlier revision briefly made it open the Obsidian settings
    // modal instead, which was a deviation, reverted here), rendered via the same buildSettingsUI()
    // the real Obsidian settings tab uses — see _renderSettingsPage().
    // 'today' | 'overview' | 'settings'. Rail order/naming as of 29.08.2026 (second revision):
    // Today = Last Action/5h/This Session/Today (the old 'overview' page, renamed — it's the
    // default landing page). Overview = the 7 Days/N Days tile grids (was briefly merged into
    // Today, split back out as its own page — Björn wants room to grow this with more summary
    // info later). Archive dropped from the rail entirely for now (was a placeholder only).
    this._activePage = 'today';
    // Activity calendar — which month is on screen. Same "persists across rebuilds" pattern
    // as _activePage; only read while the Calendar page is open. Starts on the current month.
    const _cnow = new Date();
    this._calYear  = _cnow.getFullYear();
    this._calMonth = _cnow.getMonth(); // 0-11
  }

  getViewType()    { return VIEW_TYPE; }
  getDisplayText() { return 'Token Usage'; }
  getIcon()        { return 'activity'; }

  async onOpen()  { await this.refresh(); this._setupWatcher(); }
  async onClose() { this._teardownWatcher(); }

  _setupWatcher() {
    this._teardownWatcher();
    const files = getAllSessionFiles();
    if (!files.length) return;
    // Watch the newest SESSION file; a subagent file goes quiet the moment its agent finishes.
    const latest = (files.find(f => !f.sub) || files[0]).path;
    try {
      this._watchedFile = latest;
      this._watcher = fs.watch(latest, { persistent: false }, () => this._scheduleWatchRefresh());
    } catch(e) {}
  }

  // At most one watcher refresh per WATCH_MIN_GAP_MS (2.5.1). Up to 2.5.0 every write to the
  // session log restarted a 600 ms debounce, so a busy session (Claudian writes on every tool
  // call) triggered a full refresh every few seconds. Now the first write after a quiet spell
  // still shows up after 600 ms; while writes keep coming, one refresh follows at the latest
  // WATCH_MIN_GAP_MS after the previous one, and that one sees everything written until then.
  // A timer already waiting is kept, never pushed back, so a steady stream cannot starve it.
  // The refresh button and the interval are not throttled.
  _scheduleWatchRefresh() {
    if (this._debounce) return;
    const since = Date.now() - (this._lastRefreshAt || 0);
    const wait  = Math.max(600, WATCH_MIN_GAP_MS - since);
    this._debounce = setTimeout(() => { this._debounce = null; this.refresh({ ifChanged: true }); }, wait);
  }

  _teardownWatcher() {
    if (this._watcher)  { try { this._watcher.close(); } catch(e){} this._watcher = null; }
    if (this._debounce) { clearTimeout(this._debounce); this._debounce = null; }
  }

  // `opts.ifChanged` (2.7, step 4 phase 1, 15.12.2026): the interval and the file watcher pass it.
  // If no log file, the feed, the settings and the calendar day changed, and no time boundary
  // (window end, 6 h after the last response, weekly reset, 5-minute safety net) has passed, the
  // figures from the last run are still exact, so nothing is recomputed. Everything else (button,
  // opening the view, settings changes) still recomputes in full.
  async refresh(opts) {
    this._lastRefreshAt = Date.now();
    if (!this.data) this.render();
    try {
      const now           = Date.now();
      const todayTs       = dayStart(new Date());
      // 2.7: "7 Days" is today plus six days from midnight, the same seven calendar days as the
      // chart beside it (Stresstest S-3.7, Auffälligkeit 7). Up to 2.6.1 this was daysAgoTs(7),
      // i.e. eight calendar days. The week heatmap still needs eight calendar days (its cycle
      // runs e.g. Sunday 18:00 to Sunday 17:59), so it gets its own, wider slice below.
      const day7Ts        = daysAgoTs(6);
      const heatFromTs    = daysAgoTs(7);
      const retentionDays = readCleanupPeriodDays(); // v1.7: respect Claude Code's own cleanupPeriodDays instead of a hardcoded 30
      const day30Ts       = daysAgoTs(retentionDays);
      const win5hTs       = now - 5 * 3_600_000;
      const files   = getAllSessionFiles();
      // Newest SESSION file, never a subagent file (those are named agent-<id>, see collectFromProjectsDir).
      const curFile = files.find(f => !f.sub);
      const curId   = curFile ? path.basename(curFile.path, '.jsonl') : null;

      syncEntryZone();
      const fingerprint = this._refreshFingerprint(files, day30Ts, todayTs, retentionDays) + '|' + _entryGen;
      if (opts && opts.ifChanged && this.data && fingerprint === this._lastFingerprint && now < (this._nextBoundary || 0)) {
        this.data.updatedAt = new Date(); // checked just now, nothing changed: the figures are current
        this._skippedRefreshes = (this._skippedRefreshes || 0) + 1;
        this.render();
        return;
      }

      let all                 = [];
      let allSynthetic        = [];
      let allCompactions      = [];
      let allApiErrors        = [];
      let allRateLimitEvents  = [];
      let sessionTitles       = {};
      // 2.5.1: with mtime the parser serves unchanged files from its cache and reads only what
      // was appended to the others, see "Parse cache". push instead of concat, so 245 files do
      // not copy the growing list 245 times.
      const inWindow = new Set();
      const mainRids = new Set(); // 2.7: requestIds of ordinary responses, see linkSideCalls()
      const addAll = (dst, src) => { for (const x of src) dst.push(x); };
      for (const f of files) {
        if (f.mtime < day30Ts) break;
        inWindow.add(f.path);
        const parsed    = parseUsageFromFile(f.path, day30Ts, f.size, f.mtime);
        addAll(all, parsed.entries);
        if (!f.calls && parsed.keys) for (const k of parsed.keys) { if (k) mainRids.add(k.slice(k.indexOf('|') + 1)); }
        addAll(allSynthetic, parsed.synthetic);
        addAll(allCompactions, parsed.compactions);
        addAll(allApiErrors, parsed.apiErrors);
        addAll(allRateLimitEvents, parsed.rateLimitEvents);
        Object.assign(sessionTitles, parsed.aiTitles);
      }
      parseCacheKeepOnly(inWindow);
      all.sort((a, b) => b.timestamp - a.timestamp);
      all = linkSideCalls(all, mainRids);

      // Self-calibration (v2.0): derive the weekly reset from the most recent weekly-limit
      // message. Runs before anything week-shaped is computed below, so the corrected moment
      // applies to this very refresh rather than only the next one.
      // Only overwrites an automatic value, never a manual one — if the user has set the reset
      // by hand, that is a deliberate statement and wins over our parsing.
      // Official windows from the status line feed, if the user has one (09.10.2026). Read once
      // per refresh; an empty list leaves every calculation below exactly as it was. Read before
      // the calibration since 2.5, because the feed also carries the exact weekly reset instant.
      const rlFeed   = readRateLimitFeed(day30Ts);
      this._autoCalibrateWeeklyReset(allRateLimitEvents, rlFeed);

      const d7       = all.filter(e => e.timestamp >= day7Ts);
      const dHeat    = all.filter(e => e.timestamp >= heatFromTs);
      // Anchored, not sliding (fix 02.10.2026, Björn). Anthropic's 5-hour window OPENS with the
      // first message and runs exactly five hours. A new window only starts once that span has
      // fully elapsed — windows5h() below checks `e.timestamp >= cur.end`, i.e. "has the current
      // window's 5h run out", not "was there an idle gap". Corrected 04.10.2026 (Björn): earlier
      // comments and UI text said "after an idle gap of 5h or more", which is not what the code
      // checks and not what Björn's own data showed — a chain of continuous messages still gets
      // a fresh window exactly 5h after the previous one opened, with zero idle time at the seam.
      // It is not "the last five hours from now", and it is independent of the weekly reset:
      // the weekly cap resetting does not also start a new 5-hour window.
      //
      // The old sliding filter produced a number belonging to no real window whenever a reset
      // fell inside it. In Björn's own data, 30.09. had windows 18:02–23:02 and 23:02–04:02 — at
      // 23:30 the sliding version summed 18:30–23:30, the tail of the old window plus the head
      // of the new one. That is precisely the moment a user needs to see that their budget just
      // reset, and it was the moment the figure was most wrong.
      const curWin   = currentWindow5h(all, now, feedWindowAnchors(rlFeed));
      const win5h    = curWin ? all.filter(e => e.timestamp >= curWin.start && e.timestamp < curWin.end) : [];
      const win5hAgg = aggregate(win5h);
      // Window has expired (or never opened) but there was recent activity — the budget is fresh.
      const win6hTs      = now - 6 * 3_600_000;
      const windowCleared = !curWin && all.some(e => e.timestamp >= win6hTs);

      const sessionEntries = curId ? all.filter(e => e.sessionId === curId) : [];

      // Spike detection — compare today vs personal baseline (active days only). NOTE (09.10.2026):
      // day30Ts is the retention cut-off (cleanupPeriodDays, e.g. 120), so the baseline covers ALL
      // stored days before today, not 29. Björn chose to keep that and fix the labels instead; the
      // help text already said it follows retention. The variable name past29 is historical; the
      // old "29-day" wording in the comments was corrected in 2.7.
      const todayAgg      = aggregate(all.filter(e => e.timestamp >= todayTs));
      const todayTotal    = todayAgg.billed;
      const past29        = all.filter(e => e.timestamp >= day30Ts && e.timestamp < todayTs);
      const activeDays    = new Set(past29.map(entryDay)).size;
      const past29Total   = past29.reduce((s, e) => s + billedEntry(e), 0);
      const avgDaily      = activeDays > 0 ? past29Total / activeDays : 0;
      // 2.5: the heatmap measures each 2-hour cell against the user's own usual 2-hour block, the
      // mean of all 2-hour blocks with activity over the same days as avgDaily. Up to 2.1 it was
      // measured against the estimated 5h limit, which no longer exists.
      const slotSums = new Map();
      for (const e of past29) {
        const k = entryDay(e) + Math.floor(entryHour(e) / 2);
        slotSums.set(k, (slotSums.get(k) || 0) + billedEntry(e));
      }
      const slotVals = [...slotSums.values()].filter(v => v > 0);
      const slotAvg  = slotVals.length ? slotVals.reduce((a, b) => a + b, 0) / slotVals.length : 0;
      const spikeRatio    = (avgDaily > 0 && todayTotal > 0) ? Math.round(todayTotal / avgDaily * 10) / 10 : 0;

      // Community-requested "outlier" signal (Obsidian Forum, shipped as the Today spike badge
      // in v1.6.0), extended to the 7-Days Overview tile (Björn, 01.09.2026, Nachschärfungsliste
      // Punkt 6) — same all-stored-days baseline (avgDaily) reused, not a second baseline concept.
      // Compares the average tokens per active day of the 7 Days period (today plus six days,
      // since 2.7) against that same baseline.
      const d7ActiveDays  = new Set(d7.map(entryDay)).size;
      const d7Total       = d7.reduce((s, e) => s + billedEntry(e), 0);
      const d7AvgDaily    = d7ActiveDays > 0 ? d7Total / d7ActiveDays : 0;
      const spikeRatioWeek = (avgDaily > 0 && d7AvgDaily > 0) ? Math.round(d7AvgDaily / avgDaily * 10) / 10 : 0;

      // Per-token-type spike ratios (UI relaunch Phase 2 — NextGen sidebar verdict glyphs).
      // Same all-stored-days active-day baseline as spikeRatio above, computed independently per token
      // type so each Today stat row (Input/Output/C.Write/C.Read) can carry its own verdict
      // instead of one combined badge for the whole day. Runs unconditionally regardless of
      // sidebarMode — cheap (reuses past29/activeDays already computed above), and keeps
      // refresh() from having to compute two different data sets depending on which sidebar
      // is actually shown.
      const past29ByType = {
        input:       past29.reduce((s, e) => s + (e.usage.input_tokens || 0), 0),
        output:      past29.reduce((s, e) => s + (e.usage.output_tokens || 0), 0),
        cacheCreate: past29.reduce((s, e) => s + (e.usage.cache_creation_input_tokens || 0), 0),
        cacheRead:   past29.reduce((s, e) => s + (e.usage.cache_read_input_tokens || 0), 0),
      };
      const spikeRatioByType = {};
      for (const k of ['input', 'output', 'cacheCreate', 'cacheRead']) {
        const avgK = activeDays > 0 ? past29ByType[k] / activeDays : 0;
        spikeRatioByType[k] = (avgK > 0 && todayAgg[k] > 0) ? Math.round(todayAgg[k] / avgK * 10) / 10 : 0;
      }

      // Analytics counters — prepared for v1.7 display
      const compact7d    = allCompactions.filter(e => e.timestamp >= day7Ts);
      const compactToday = allCompactions.filter(e => e.timestamp >= todayTs);

      // Weekly limit estimate + billing-week-so-far total (v1.9, Sidebar Limit Pulse) — same
      // computeRateLimitEstimates()/computeWeekStatus() the Dashboard's Limit Hero uses, so the
      // Sidebar and the Dashboard can never show two different numbers for the same thing.
      const nowDate      = new Date(now);
      const entries30Asc = all.slice().sort((a, b) => a.timestamp - b.timestamp);
      const limits       = computeLimitState(allRateLimitEvents, entries30Asc, nowDate, avgDaily, rlFeed);
      const rlEst        = limits.rlEst;
      const weekStatus   = limits.weekStatus;

      this.data = {
        lastAction:   all[0] || null,
        session:      aggregate(sessionEntries),
        sessionStart: sessionEntries.length > 0 ? Math.min(...sessionEntries.map(e => e.timestamp)) : null,
        // 2.6: last response of the session, so "spans multiple days" only shows when it does.
        sessionEnd:   sessionEntries.length > 0 ? Math.max(...sessionEntries.map(e => e.timestamp)) : null,
        today:        todayAgg,
        avgDaily,
        slotAvg,
        spikeRatio,
        spikeRatioWeek,
        spikeRatioByType,
        day7:       aggregate(d7),
        day30:      aggregate(all),
        retentionDays,
        chart7:     groupByDay(d7, 7),
        window5h: {
          agg:     win5hAgg,
          // The anchored window's own start and end, so the countdown below is the real reset
          // moment rather than "five hours after the oldest entry that happens to still be
          // inside a sliding window".
          oldest:  curWin ? curWin.start : null,
          start:   curWin ? curWin.start : null,
          end:     curWin ? curWin.end   : null,
          total:   win5hAgg.billed,
          cleared: windowCleared,
        },
        entries7:   d7,
        // 2.7: the billing-week heatmap keeps its own eight calendar days, see day7Ts above.
        entriesHeat: dHeat,
        entries30:  all,
        // ── v1.7 analytics data (collected, not yet rendered in the panel) ──────
        // system/compact_boundary: authoritative compaction records.
        // Each entry: { timestamp, sessionId, preTokens, postTokens, durationMs, trigger }
        compactionEvents:  allCompactions,
        compactions7d:     compact7d.length,
        // 2.7: the compaction requests themselves (tokens), last 7 days, see sideSummary().
        side7:             sideSummary(d7),
        compactionsToday:  compactToday.length,
        // assistant/<synthetic>: CC-internal marker written after each compaction.
        // Correlated with compactionEvents but less informative; kept for reference.
        syntheticEvents:   allSynthetic,
        // system/api_error: connection failures, auth errors.
        // Each entry: { timestamp, sessionId, status, formatted, isRateLimit, isNetwork }
        apiErrors:         allApiErrors,
        // ai-title: maps sessionId → human-readable title generated by CC.
        // Use in dashboard to replace truncated UUIDs in Top Sessions table.
        sessionTitles,
        // Rate-limit events: assistant/<synthetic> entries with error:"rate_limit".
        // Each entry: { timestamp, sessionId, type ('session'|'weekly'), message, reset }
        rateLimitEvents:   allRateLimitEvents,
        // Sidebar Limit Pulse — today's total vs. the user's own average, and this billing
        // weekly limit, and this billing week's total vs. that same weekly-limit estimate.
        // weeklyLimitEst is null until at least one weekly-limit hit has ever been observed.
        // Exposed to the sidebar as well since 02.10.2026 — it was computed here all along but
        // only ever handed to the Dashboard, so the plugin-side CSV export would have written
        // empty cells for forecast and week share without noticing.
        weekStatus,
        weekPulse: {
          // Effective limits (09.10.2026): from the status line feed where it has a value,
          // otherwise the hit-based estimates. `*Source` says which ('feed' | 'hits' | null);
          // the hit-based weekly figure stays available as weeklyLimitHits for comparison.
          // 2.5: official values with the time of the reading, the labelled weekly projection,
          // the weekly limit as the feed implies it (feed only), and the span of 5h hits.
          official:        limits.official,
          span:            limits.span,
          weekLimit:       limits.weekLimit,
          weekLimitSource: limits.weekLimitSource,
          windowEnd:       curWin ? curWin.end : null,
          weekResetAt:     nextWeekReset(now),
          weekSoFar:      weekStatus.soFar,
          remainingDays:  weekStatus.remainingDays,
          sessionEst:     rlEst.sessionEst,
          weeklyHits:     rlEst.weeklyHits,
          totalSession:   rlEst.totalSession,
          window5h:       win5hAgg.billed,
          // The calendar day, deliberately (Björn, 01.10.2026: "alle heute am 01.10. verbrauchten
          // Token"). This briefly used the current 24-hour slice of the billing week instead,
          // which was right while the tile was compared against a fair daily share of the weekly
          // limit — share and slice had to span the same hours. The share turned out to be
          // invented and is gone; the tile compares against the user's own daily average now, so
          // the honest span is the one the label promises: today.
          todayTotal:     todayTotal,
        },
        updatedAt:  new Date(),
      };

      // v1.7 reporting switch: "day30" (sidebar's long-period section, plus the report's
      // period table) reflects the user's chosen Report period — NOT retentionDays. Those
      // are two different knobs: retentionDays is how far back Claude Code's own JSONL
      // files still exist on disk; reportPeriodDays is how far back the user actually wants
      // to see. Once the archive covers the gap, the two can diverge freely (e.g. 30-day
      // retention with a 1-year report period is entirely normal). Overwrites the plain
      // live-only aggregate computed above with the full live+archive blend.
      const reportPeriodDays = this.plugin.settings.reportPeriodDays || 30;
      this.data.reportPeriodDays = reportPeriodDays;
      const periodSeries = this._buildDayRange(reportPeriodDays);
      this.data.periodSeries = periodSeries; // NEU — Sparkline-Grundlage für die N-Days-Kachel (Punkt 6)
      this.data.day30 = periodSeries.reduce((s, x) => ({
        input:       s.input       + (x.input || 0),
        output:      s.output      + (x.output || 0),
        cacheCreate: s.cacheCreate + (x.cacheCreate || 0),
        cacheRead:   s.cacheRead   + (x.cacheRead || 0),
        count:       s.count       + (x.reqs || 0),
      }), { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, count: 0 });
      this.data.day30.billed = billedOf(this.data.day30);
      // NextGen sidebar tiles (Phase 2 iteration) — active-day count + tokens/active-day for
      // the N-Days period, same "productive days, not calendar days" principle as the
      // Dashboard's summary cards (Björn, 24.08.2026). Computed here (not in render()) because
      // periodSeries is already in hand; render() shouldn't redo _buildDayRange() on every draw.
      this.data.day30ActiveDays = periodSeries.filter(x => x.reqs > 0).length;
      this.data.day30AvgPerActiveDay = this.data.day30ActiveDays > 0
        ? Math.round(this.data.day30.billed / this.data.day30ActiveDays)
        : 0;

      // 2.7 (b1): remember what this run was based on and the next moment the figures change by
      // time alone, even without a new line in any log.
      this._lastFingerprint = fingerprint;
      const tomorrow = new Date(todayTs); tomorrow.setDate(tomorrow.getDate() + 1);
      const bounds = [now + REFRESH_SAFETY_MS, tomorrow.getTime(), nextWeekReset(now)];
      if (curWin) bounds.push(curWin.end);
      if (all[0]) bounds.push(all[0].timestamp + 6 * 3_600_000);
      this._nextBoundary = Math.min(...bounds.filter(x => typeof x === 'number' && x > now));

      if (curFile && curFile.path !== this._watchedFile) this._setupWatcher();
      this._archiveDays(); // fire-and-forget — never blocks the render path; backfills + updates today
    } catch(err) {
      console.error('AnthropicUsage refresh error:', err);
    }
    this.render();
  }

  // 2.7 project tree, computed on demand only (dashboard, CSV, archive), never in refresh(): the
  // sidebar shows no projects, and the tree costs about 65 ms on 20,000 responses (17.12.2026).
  // Reused until the next refresh with new figures, or until the vault's folders change.
  _projectTree() {
    const d = this.data;
    const roots = (this.plugin.settings.projectFolders || []).filter(Boolean);
    if (!d || !d.entries30 || !roots.length) return null;
    const sig = (this._lastFingerprint || '') + '|' + roots.join('|') + '|' + (this.plugin._vaultGen || 0);
    if (this._projTreeCache && this._projTreeCache.sig === sig && this._projTreeCache.entries === d.entries30) return this._projTreeCache.tree;
    const app = this.plugin.app;
    const kindOf = (rel) => {
      const f = app.vault.getAbstractFileByPath(rel);
      return !f ? null : (Array.isArray(f.children) ? 'folder' : 'file');
    };
    const tuOf = (rel) => {
      const f = app.vault.getAbstractFileByPath(rel);
      if (!f || Array.isArray(f.children)) return null;
      const fm = app.metadataCache.getFileCache(f)?.frontmatter;
      const v = fm && fm['tu-project'];
      return (typeof v === 'string' && v.trim()) ? v.trim() : null;
    };
    const listOf = (root) => listBelowFolder(app.vault.getAbstractFileByPath(root));
    const cfg = projConfig(app.vault.adapter.basePath, roots, kindOf, tuOf, listOf);
    const tree = buildProjectTree(d.entries30, cfg);
    tree.cfg = cfg; // the Projects tab places archived rows with the same lookups (moved folders)
    this._projTreeCache = { sig, entries: d.entries30, tree };
    return tree;
  }

  // The note that stands for a project (2.7, Björn 17.12.2026: "Weg 1 plus 2"): a note named like
  // its folder inside it (folder note), or any note directly in the folder with `type: project`.
  // A loose note in the project folder stands for itself. Its `status` is shown as it is written;
  // nothing is guessed from other notes in the folder. null: no such note.
  _projectNote(key) {
    const app = this.plugin.app;
    const fmOf = (f) => (f && !Array.isArray(f.children) ? (app.metadataCache.getFileCache(f)?.frontmatter || null) : null);
    const pick = (f, fm) => ({ note: f.path, status: fm && typeof fm.status === 'string' && fm.status.trim() ? fm.status.trim() : null });
    const name = key.slice(key.lastIndexOf('/') + 1);
    const loose = app.vault.getAbstractFileByPath(key + '.md');
    if (loose && !Array.isArray(loose.children)) return pick(loose, fmOf(loose));
    const folder = app.vault.getAbstractFileByPath(key);
    if (!folder || !Array.isArray(folder.children)) return null;
    const same = app.vault.getAbstractFileByPath(key + '/' + name + '.md');
    if (same && !Array.isArray(same.children)) return pick(same, fmOf(same));
    const typed = folder.children
      .filter(f => f && !Array.isArray(f.children) && /\.md$/i.test(f.path || ''))
      .map(f => [f, fmOf(f)])
      .filter(([, fm]) => fm && String(fm.type || '').trim().toLowerCase() === 'project')
      .sort((a, b) => a[0].path.localeCompare(b[0].path));
    return typed.length ? pick(typed[0][0], typed[0][1]) : null;
  }

  // Projects tab of the Dashboard (2.7, phase 5, mockup approved by Björn 17.12.2026). Per node of
  // the tree: own and total figures for 7 days, 30 days and everything, each as
  // [tokens, timeSec, responses, sureTokens, mergedTokens, sessions, days, first, last].
  // Tokens are the plugin's counted tokens (billedEntry), like everywhere in the Dashboard.
  // Every period also takes this device's project rows from archived days before the logs (phase 4);
  // sessions there are not known as ids and stay out (the tab says so). Per project of the top
  // level and the rows outside the tree: a profile with days, latest sessions, models and the
  // notes Claude wrote most (from the logs only, never stored). Without a project folder: only
  // the suggestion.
  // A fault in the new tab must never cost the whole Dashboard: then the tab says so and the rest works.
  _projectsPayloadSafe() {
    try { return this._projectsPayload(); }
    catch (e) { console.error('Token Usage: Projects tab', e); return { roots: [], suggestion: [], failed: true }; }
  }

  _projectsPayload() {
    const roots = (this.plugin.settings.projectFolders || []).filter(Boolean);
    if (!roots.length) {
      return { roots: [], suggestion: suggestProjectFoldersIn(this.plugin.app.vault) };
    }
    const tree = this._projectTree();
    if (!tree) return { roots, suggestion: [] };
    const cfg = tree.cfg;
    const d = this.data || {};
    const entries = d.entries30 || [];
    const todayTs = dayStart(new Date());
    let firstTs = Infinity;
    for (const e of entries) if (e.timestamp < firstTs) firstTs = e.timestamp;
    // Archived days count up to the first day the logs still have (that day itself comes from the logs).
    const liveFloorTs = isFinite(firstTs) ? dayStart(new Date(firstTs)) : dayStart(new Date(todayTs + 30 * 3600_000));
    const PER = { d7: daysAgoTs(6), d30: daysAgoTs(29), all: -Infinity };
    const special = (k) => k.charCodeAt(0) === 1;
    const rootOf = (k) => cfg.roots.find(r => k === r || k.startsWith(r + '/'));
    const ancestors = (k) => {
      const out = [k];
      if (special(k)) return out;
      const r = rootOf(k);
      if (!r) return out;
      let p = k;
      while (p.length > r.length) { p = p.slice(0, p.lastIndexOf('/')); out.push(p); }
      return out;
    };
    const top = (k) => { if (special(k)) return k; const r = rootOf(k); return r && k !== r ? r + '/' + k.slice(r.length + 1).split('/')[0] : k; };
    const leer = () => ({ tok: 0, time: 0, calls: 0, sure: 0, moved: 0, sess: new Set(), days: new Set(), first: null, last: null });
    const nodes = new Map();
    const node = (k) => {
      let n = nodes.get(k);
      if (!n) nodes.set(k, n = { per: { d7: [leer(), leer()], d30: [leer(), leer()], all: [leer(), leer()] } });
      return n;
    };
    const add = (a, tok, gap, sure, moved, sid, day, ts) => {
      a.tok += tok; a.time += gap; a.calls++; if (sure) a.sure += tok; if (moved) a.moved += tok;
      if (sid !== null) a.sess.add(sid);
      a.days.add(day);
      if (a.first === null || ts < a.first) a.first = ts;
      if (a.last === null || ts > a.last) a.last = ts;
    };
    // Per local day and node the own figures, so the Dashboard can sum any range itself ("Custom",
    // Björn 17.12.2026: "soll noch in die 2.7"). Sessions as small numbers, never their ids.
    const perDay = new Map(), sessIdx = new Map();
    const dayRow = (d, k) => {
      let m = perDay.get(d);
      if (!m) perDay.set(d, m = new Map());
      let r = m.get(k);
      if (!r) m.set(k, r = { tok: 0, ms: 0, calls: 0, sure: 0, moved: 0, sess: new Set() });
      return r;
    };
    const prof = new Map();
    const profOf = (k) => {
      let p = prof.get(k);
      if (!p) prof.set(k, p = { days: new Map(), sess: new Map(), notes: new Map(), models: new Map() });
      return p;
    };

    // Live: every response, the gap to the previous one of its session (under 15 minutes) as time.
    const bySess = new Map();
    for (const e of entries) { const s = e.sessionId || ''; let l = bySess.get(s); if (!l) bySess.set(s, l = []); l.push(e); }
    for (const [sid, list] of bySess) {
      list.sort((a, b) => a.timestamp - b.timestamp);
      for (let i = 0; i < list.length; i++) {
        const e = list[i];
        const a = tree.assign.get(e) || { node: PROJ_NONE, sure: false, moved: false };
        const g0 = i > 0 ? e.timestamp - list[i - 1].timestamp : 0;
        const gap = g0 > 0 && g0 < PROJ_GAP_MS ? g0 : 0;
        const tok = billedEntry(e), day = entryDay(e);
        for (const [p, from] of Object.entries(PER)) {
          if (e.timestamp < from) continue;
          const n = node(a.node).per[p];
          add(n[0], tok, gap, a.sure, a.moved, sid, day, e.timestamp);
          for (const k of ancestors(a.node)) add(node(k).per[p][1], tok, gap, a.sure, a.moved, sid, day, e.timestamp);
        }
        const dr = dayRow(day, a.node);
        dr.tok += tok; dr.ms += gap; dr.calls++; if (a.sure) dr.sure += tok; if (a.moved) dr.moved += tok;
        if (!sessIdx.has(sid)) sessIdx.set(sid, sessIdx.size);
        dr.sess.add(sessIdx.get(sid));
        const pr = profOf(top(a.node));
        const dv = pr.days.get(day) || [0, 0]; dv[0] += tok; dv[1] += gap; pr.days.set(day, dv);
        const se = pr.sess.get(sid) || { start: e.timestamp, end: e.timestamp, tok: 0, time: 0, calls: 0 };
        se.start = Math.min(se.start, e.timestamp); se.end = Math.max(se.end, e.timestamp); se.tok += tok; se.time += gap; se.calls++;
        pr.sess.set(sid, se);
        const fam = modelFamily(e.model);
        pr.models.set(fam, (pr.models.get(fam) || 0) + tok);
        // Notes Claude wrote in this project, by path today (shown in the profile, never stored).
        const tk = top(a.node);
        if (!special(tk)) for (const [kind, p] of (e.paths || [])) {
          if (kind !== 'w') continue;
          const rel = projRel(p, e.cwd, cfg, false);
          if (rel && rel.startsWith(tk + '/')) pr.notes.set(rel, (pr.notes.get(rel) || 0) + 1);
        }
      }
    }

    // Archive: this device's rows of days before the logs. Their paths are placed like live ones
    // (a folder moved since then is found again by its name, see projRelocate()).
    // The oldest live day can be cut short by Claude Code's clean-up; archive days start before it.
    const device = deviceIdOf();
    let archFrom = null;
    const num = (v) => { v = Number(v); return isFinite(v) && v > 0 ? v : 0; };
    if (device) {
      for (const day of this._readArchiveProjects(liveFloorTs)) {
        const b = day.devices[device];
        if (!b) continue;
        archFrom = archFrom === null ? day.ts : Math.min(archFrom, day.ts);
        for (const r of b.nodes) {
          let k = r.kind === 'cross' ? PROJ_CROSS : r.kind === 'none' ? PROJ_NONE : r.kind === 'tu' ? PROJ_TU + String(r.node || '') : String(r.node || '');
          if (r.kind === 'tu' && k === PROJ_TU) continue;
          if (!k) continue;
          const tok = Math.round(num(r.input) + num(r.output) + num(r.cacheCreate) * W_CACHE_WRITE + num(r.cacheRead) * W_CACHE_READ);
          let sure = Math.min(tok, num(r.sure)), mv = Math.min(tok, num(r.moved));
          if (!special(k)) {
            if (!rootOf(k)) continue; // written for a project folder that is not set any more
            if (!projExists(k, cfg)) { const to = projRelocate(k, cfg); if (to) { k = to; sure = 0; mv = tok; } }
          }
          const time = num(r.timeMs), calls = num(r.calls);
          const touch = (a) => {
            a.tok += tok; a.time += time; a.calls += calls; a.sure += sure; a.moved += mv; a.days.add(day.ts);
            if (a.first === null || day.ts < a.first) a.first = day.ts;
            if (a.last === null || day.ts > a.last) a.last = day.ts;
          };
          // Every period that reaches back to this day counts it, not only "All": with a short
          // retention in Claude Code (say 7 days) "30 days" needs the archive too (found 17.12.2026
          // by the check for "Custom", which already did it right).
          for (const [p, from] of Object.entries(PER)) {
            if (day.ts < from) continue;
            touch(node(k).per[p][0]);
            for (const a of ancestors(k)) touch(node(a).per[p][1]);
          }
          const dr = dayRow(day.ts, k);
          dr.tok += tok; dr.ms += time; dr.calls += calls; dr.sure += sure; dr.moved += mv;
          const pr = profOf(top(k));
          const dv = pr.days.get(day.ts) || [0, 0]; dv[0] += tok; dv[1] += time; pr.days.set(day.ts, dv);
        }
      }
    }

    const kindOfNode = (k) => {
      if (special(k)) return k === PROJ_CROSS ? 'cross' : k === PROJ_NONE ? 'none' : 'tu';
      if (cfg.roots.includes(k)) return 'root';
      return cfg.kindOf(k) === 'folder' ? 'folder' : cfg.kindOf(k + '.md') === 'file' ? 'note' : 'gone';
    };
    const pack = (a) => [a.tok, Math.round(a.time / 1000), a.calls, a.sure, a.moved, a.sess.size, a.days.size, a.first, a.last];
    const keyOut = (k) => k === PROJ_CROSS ? '#cross' : k === PROJ_NONE ? '#none' : special(k) ? '#tu:' + k.slice(PROJ_TU.length) : k;
    const out = [];
    for (const [k, n] of nodes) {
      const o = { k: keyOut(k), kind: kindOfNode(k), p: {} };
      for (const p of Object.keys(PER)) o.p[p] = { o: pack(n.per[p][0]), t: pack(n.per[p][1]) };
      if (special(k) || top(k) === k) {
        const pr = prof.get(k);
        if (pr) {
          o.days = [...pr.days].sort((a, b) => a[0] - b[0]).map(([dd, v]) => [dd, v[0], Math.round(v[1] / 1000)]);
          o.sess = [...pr.sess.values()].sort((a, b) => b.start - a.start).slice(0, 12).map(x => [x.start, x.end, x.tok, Math.round(x.time / 1000), x.calls]);
          o.sessN = pr.sess.size;
          o.notes = special(k) ? [] : [...pr.notes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8).map(([p, c]) => [p.slice(k.length + 1), c]);
          o.models = [...pr.models].sort((a, b) => b[1] - a[1]);
        }
        if (!special(k) && !cfg.roots.includes(k)) { const st = this._projectNote(k); if (st) o.st = st; }
      }
      out.push(o);
    }
    const liveFrom = isFinite(firstTs) ? liveFloorTs : null;
    // daily: [day, [[node index, tokens, ms, responses, sure, merged, [session numbers]], ...]]
    const idx = new Map([...nodes.keys()].map((k, i) => [k, i]));
    const daily = [...perDay].sort((a, b) => a[0] - b[0])
      .map(([d, m]) => [d, [...m].map(([k, r]) => [idx.get(k), r.tok, r.ms, r.calls, r.sure, r.moved, [...r.sess]])]);
    return {
      roots: cfg.roots.slice(), nodes: out, daily, how: tree.how, today: todayTs,
      from: archFrom !== null ? archFrom : liveFrom, liveFrom, archFrom, calls: entries.length,
    };
  }

  // What a refresh depends on, as one string (2.7, b1): every log file in the retention window
  // (path, size, mtime, the same facts the parse cache trusts), the feed, Claude Code's retention
  // setting, the calendar day and the plugin settings. Cheap: the files were stat-ed anyway.
  _refreshFingerprint(files, day30Ts, todayTs, retentionDays) {
    const parts = [todayTs, retentionDays];
    for (const f of files) { if (f.mtime < day30Ts) break; parts.push(f.path, f.size, f.mtime); }
    try { const s = fs.statSync(RATELIMIT_FEED_PATH); parts.push('feed', s.size, s.mtimeMs); } catch (e) { parts.push('nofeed'); }
    try { parts.push(JSON.stringify(this.plugin.settings)); } catch (e) { parts.push(Date.now()); }
    return parts.join('|');
  }

  // Reads the weekly reset out of the newest weekly-limit message and stores it, unless the
  // user has set it manually. Silent by design: nothing to confirm, nothing to click — the
  // settings page shows afterwards that it was detected and from which hit.
  _autoCalibrateWeeklyReset(events, feed) {
    const s = this.plugin.settings;

    // 2.5: the official feed names the next weekly reset to the second (`wk.resets`). It is the
    // most exact source there is, so it comes first. Same rule as for a parsed message: a manual
    // setting the feed contradicts stays untouched, one it confirms is relabelled.
    const lastWk = [...(feed || [])].reverse().find(r => r.wk && r.wk.resets);
    if (lastWk) {
      const at = new Date(lastWk.wk.resets);
      const fDay = at.getDay(), fHour = at.getHours();
      const same = s.weeklyResetDay === fDay && s.weeklyResetHour === fHour;
      if (s.weeklyResetSource === 'manual' && !same) return;
      if (s.weeklyResetSource === 'feed' && same && s.weeklyResetAt === lastWk.wk.resets) return;
      s.weeklyResetDay    = fDay;
      s.weeklyResetHour   = fHour;
      s.weeklyResetSource = 'feed';
      s.weeklyResetAt     = lastWk.wk.resets;
      s.weeklyResetSetAt  = new Date().toISOString();
      s.weeklyResetFrom   = lastWk.ts;  // which reading it came from, shown in settings
      setBillingWeekReset(fDay, fHour, lastWk.wk.resets);
      this.plugin.saveSettings();
      return;
    }

    const weekly = (events || [])
      .filter(e => e.type === 'weekly' && e.message)
      .sort((a, b) => b.timestamp - a.timestamp);
    if (weekly.length === 0) return;

    const parsed = parseWeeklyReset(weekly[0].message, weekly[0].timestamp);
    if (!parsed) return;

    // A feed value outranks a parsed message. Once the feed has stopped (older than the reading
    // window), the parsed message takes over again below.
    const sameAsStored = s.weeklyResetDay === parsed.day && s.weeklyResetHour === parsed.hour;

    // A manual setting that the data contradicts stays untouched — the user had a reason, and
    // one parsed message is not enough to overrule them. A manual setting the data *confirms*
    // is a different case: the value no longer rests on a guess, so it gets relabelled as
    // detected. Nothing the user chose changes, only where the plugin says the value comes from.
    if (s.weeklyResetSource === 'manual' && !sameAsStored) return;

    // Already detected and unchanged — nothing to write, no settings churn on every refresh.
    if (sameAsStored && s.weeklyResetSource === 'auto' && s.weeklyResetAt === parsed.at) return;

    s.weeklyResetDay    = parsed.day;
    s.weeklyResetHour   = parsed.hour;
    s.weeklyResetSource = 'auto';
    s.weeklyResetAt     = parsed.at;  // 2.5: the real instant, so the week steps in UTC-exact strides
    s.weeklyResetSetAt  = new Date().toISOString();
    s.weeklyResetFrom   = weekly[0].timestamp;  // which hit it came from, shown in settings
    setBillingWeekReset(parsed.day, parsed.hour, parsed.at);
    this.plugin.saveSettings();
  }

  render() {
    const el = this.containerEl.children[1];
    // Preserve scroll position across the render() cycle (Björn, 03.09.2026) — refresh() calls
    // render() unconditionally every refreshSeconds (default 30s), and render() always empties
    // and rebuilds the whole tree. Without this, any mid-scroll read (most noticeably the
    // inline Settings page) gets yanked back to the top every 30 seconds. Captured BEFORE
    // el.empty() below, from `.au-content` inside the rail shell (`el` itself is
    // overflow-y:hidden, see .au-container.au-nextgen in styles.css) — and since the whole
    // shell is torn down and rebuilt every render(), that's a brand-new element each time, not
    // the same node whose scrollTop would simply persist on its own.
    const prevScrollEl = el.querySelector('.au-content');
    const savedScroll   = prevScrollEl ? prevScrollEl.scrollTop : 0;

    el.empty();
    el.addClass('au-container');
    // Kept as a class rather than folded into .au-container (v2.0) — styles.css still keys the
    // rail shell's layout off it, and collapsing the two is a styling cleanup, not part of
    // removing the Classic render path.
    el.addClass('au-nextgen');

    // 2.7: mini view (Björn, 08.12.2026), for sidebars shared with many other plugins. Only the
    // three rings of "Right Now"; the full view stays the default. Help mode always shows full.
    // Björn, 14.12.2026: the mini view keeps the rail. Mini IS the Today page in small; Calendar,
    // Analytics and Settings open full size while the setting stays on mini, and the Today icon
    // (or ⊟) brings the mini view back.
    const mini = this.plugin.settings.sidebarView === 'mini' && !this.helpVisible && this._activePage === 'today';
    el.classList.toggle('au-mini', mini);
    if (mini) { this._renderMini(el); return; }

    // ── Header (always present)
    const hdr = el.createEl('div', { cls: 'au-header' });

    this._renderLogo(hdr);

    // Button group
    const btnWrap = hdr.createEl('div', { cls: 'au-header-btns' });

    // 2.7 (Björn, 17.12.2026: "die Buttons im Header werden immer größer"): Dashboard, Report and
    // CSV moved to the Reports page in the rail, where there is room to explain them. The header
    // keeps what every page needs: refresh, the view switch and help.
    const refreshBtn = btnWrap.createEl('button', { cls: 'au-refresh-btn', text: '↻' });
    refreshBtn.title   = 'Refresh now';
    refreshBtn.onclick = () => this.refresh();

    // 2.7: switch to the mini view (Björn, 08.12.2026: setting plus a small button in the header).
    this._viewToggleBtn(btnWrap, 'mini');

    // No ⚙ button here (v2.0): the rail has its own Settings icon, so a header button would
    // just be a redundant second entry point to the same page.
    const helpBtn = btnWrap.createEl('button', {
      cls:  'au-help-btn' + (this.helpVisible ? ' au-help-active' : ''),
      text: '?',
    });
    helpBtn.title   = 'Help: glossary and concept explanations';
    helpBtn.onclick = () => { this.helpVisible = !this.helpVisible; this.render(); };

    if (this.helpVisible) {
      const backBtn = btnWrap.createEl('button', { cls: 'au-back-btn', text: t('backBtn') });
      backBtn.title   = 'Back to data view';
      backBtn.onclick = () => { this.helpVisible = false; this.render(); };
    }

    // ── Shell: left icon rail + content area. See _renderRail()/_renderPages().
    const shell = el.createEl('div', { cls: 'au-shell' });
    this._renderRail(shell);
    const content = shell.createEl('div', { cls: 'au-content' });
    // Restoring `content.scrollTop` right here (synchronously) would be clamped straight back to
    // 0 — the element has no children yet, so its scrollHeight is 0. Every branch below finishes
    // populating `content` (or a container inside it) synchronously before render() returns, so a
    // single rAF callback scheduled here — after all of them, before the next paint — covers
    // every return path (help mode, loading state, rail pages) without having to duplicate the
    // restore call at each one.
    if (savedScroll > 0) {
      requestAnimationFrame(() => { content.scrollTop = savedScroll; });
    }

    // ── Help mode: replace content with glossary
    if (this.helpVisible) {
      this._renderHelp(content);
      return;
    }

    if (!this.data) { content.createEl('div', { cls: 'au-loading', text: t('loading') }); return; }
    const d = this.data;

    // Anchor block: pinned to the top of the scrolling content area on every rail page, so the
    // page-specific content below scrolls underneath it. Since the five-page rail (v2.0) only
    // the live-timestamp line stays here — the heatmap moved to the Calendar page and the model
    // bar to Analytics, where each has room instead of squeezing every page down.
    this._renderAnchor(content, d);

    // Rest of the body goes through the rail's page dispatch.
    this._renderPages(content, d);
    this._renderFooter(content, d);
  }

  // ── Mini view (2.7) ───────────────────────────────────────────
  // Björn, 08.12.2026: many users have plenty of plugins in the sidebar, space runs out fast.
  // Decided: the three values of "Right Now" (5h window, Today, Week) with small rings (36 px),
  // each with one line underneath (reading time or reset), everything else in the tooltip.
  // No This Session. Rail, live line and footer with the reset time stay (Björn, 14.12.2026).
  // Dashboard, Report and CSV move into one "⋯" menu.
  // Same rule as everywhere since 2.5: a percentage only when Anthropic supplied it, so the mini
  // view can never look more precise than the full one (it uses the very same _pulseItems()).
  // Björn, 14.12.2026: logo, live line, rail and footer exactly as in the full view, so nothing
  // jumps when switching; only the header buttons on the right and the page body differ.
  _renderMini(el) {
    const d = this.data;
    const hdr = el.createEl('div', { cls: 'au-header' });
    this._renderLogo(hdr);

    const btnWrap = hdr.createEl('div', { cls: 'au-header-btns' });
    // 2.7: no "⋯" menu any more, the Reports page is one click away in the rail.
    const refreshBtn = btnWrap.createEl('button', { cls: 'au-refresh-btn', text: '↻' });
    refreshBtn.title   = 'Refresh now';
    refreshBtn.onclick = () => this.refresh();
    this._viewToggleBtn(btnWrap, 'full');

    // Same rail as the full view (Björn, 14.12.2026), so every page stays one click away.
    const shell = el.createEl('div', { cls: 'au-shell au-mini-shell' });
    this._renderRail(shell);
    const body = shell.createEl('div', { cls: 'au-content au-mini-body' });
    if (!d) { body.createEl('div', { cls: 'au-loading', text: t('loading') }); return; }
    this._renderAnchor(body, d);
    const { items } = this._pulseItems(d);
    const colorOf = (v) => v === 'neutral' ? 'var(--au-gray)' : `var(--au-${v === 'bad' ? 'crit' : v})`;
    // Same 44 px ring and type sizes as the full view (Björn, 14.12.2026: font sizes should match
    // the full view; earlier builds had 28 and 36 px with smaller text inside the ring).
    this._renderPulseRow(body, items, colorOf, 44, 1).classList.add('au-mini-row');
    this._renderFooter(body, d);
  }

  // Logo lockup of the header, shared by full and mini view.
  _renderLogo(hdr) {
    const logoEl = hdr.createEl('div', { cls: 'au-logo' });
    // "Usage" set apart in the brand yellow, matching the logo lockup (Björn, 30.09.2026).
    // A proper name, not a verdict — hence the one place a status hue is allowed outside its role.
    logoEl.innerHTML = LOGO_SVG + '<span class="au-logo-text">Token <span class="au-logo-accent">Usage</span></span>';
    return logoEl;
  }

  // Live line pinned above the page content, shared by full and mini view.
  _renderAnchor(parent, d) {
    const anchor = parent.createEl('div', { cls: 'au-content-anchor' });
    const meta = anchor.createEl('div', { cls: 'au-meta' });
    meta.createEl('span', { cls: 'au-live', text: `${this._watcher ? '● Live' : '○'} ${d.updatedAt.toLocaleTimeString('en-GB')}` });
    return anchor;
  }

  // Small button that switches between full and mini view and remembers the choice. `to` is the
  // view the button switches TO. Same setting as Settings → Sidebar view.
  _viewToggleBtn(parent, to) {
    const btn = parent.createEl('button', { cls: 'au-refresh-btn au-view-btn', text: to === 'mini' ? '⊟' : '⊞' });
    btn.title = t(to === 'mini' ? 'toMiniTip' : 'toFullTip');
    btn.setAttribute('aria-label', btn.title);
    btn.onclick = async () => {
      this.plugin.settings.sidebarView = to;
      // The mini view only exists on the Today page, so switching to it also goes there.
      if (to === 'mini') { this._activePage = 'today'; this.helpVisible = false; }
      await this.plugin.saveSettings();
      this.render();
    };
    return btn;
  }

  // ── Footer ────────────────────────────────────────────────────
  _renderFooter(parent, d) {
    const footer   = parent.createEl('div', { cls: 'au-footer' });
    const leftSpan = footer.createEl('span', { cls: 'au-reset-countdown' });
    if (d.window5h.oldest) {
      const msLeft = Math.max(0, d.window5h.oldest + 5 * 3_600_000 - Date.now());
      if (msLeft > 0) leftSpan.textContent = t('resetsIn', fmtDuration(msLeft));
    }
    footer.createEl('span', { cls: 'au-version', text: `v${this.plugin.manifest.version}` });
  }

  // ── NextGen rail + page dispatch (UI relaunch v2, Phase A) ───────────────────────
  // Pure layout wrappers — reuse the exact same, already-tested renderers Classic uses
  // (_renderPeriod/_renderWindow5h/_renderPeriodToday/_renderPeriodTiles), just re-parented
  // behind the rail's active-page state instead of always running inline. None of those
  // renderers are modified by this section.
  _renderRail(parent) {
    const rail = parent.createEl('div', { cls: 'au-rail' });
    // Rail order/naming, second revision (Björn, 29.08.2026): Today (default landing page) →
    // Overview (the 7 Days/N Days tile grids, split back into its own page — room to grow with
    // more summary info later) → Settings. Archive dropped entirely (was a placeholder only,
    // no real content yet — can come back once it has an actual design).
    // Five pages (v2.0, from Björn's mockup). The landing page keeps the name "Today" rather
    // than "Dashboard" as the mockup had it: "Dashboard" already means the HTML dashboard that
    // opens in the browser, and one word for two different things would make every help text
    // and support answer ambiguous (Björn, 30.09.2026).
    // No Report page in the rail, deliberately (Björn, 30.09.2026): Dashboard and Report stay
    // as header buttons, so a rail entry would be a second door to the same two actions — the
    // same reason the ⚙ button left the header when the rail got its Settings page.
    const pages = [
      { key: 'today',     icon: 'bar-chart-2', label: t('today')         },
      { key: 'calendar',  icon: 'calendar',    label: t('railCalendar')  },
      { key: 'analytics', icon: 'activity',    label: t('railAnalytics') },
      // 2.7: Dashboard, Report and CSV, see _renderReportsPage().
      { key: 'reports',   icon: 'file-output', label: t('railReports')   },
      { key: 'settings',  icon: 'settings',    label: t('railSettings')  },
    ];
    for (const p of pages) {
      const btn = rail.createEl('div', {
        cls: 'au-rail-icon' + (this._activePage === p.key ? ' is-active' : ''),
      });
      obsidian.setIcon(btn, p.icon);
      btn.title = p.label;
      btn.onclick = () => {
        this._activePage = p.key;
        this.helpVisible = false; // clicking a page icon should surface that page, not leave help open
        this.render();
      };
    }
  }

  _renderPages(el, d) {
    switch (this._activePage) {
      // 'overview' is the pre-2.0 key for what is now 'analytics'. Existing users have it
      // persisted in memory from their last session, so it maps to the new page instead of
      // silently falling through to Today.
      case 'overview':
      case 'analytics': this._renderAnalyticsPage(el, d); break;
      case 'calendar':  this._renderCalendarPage(el, d);  break;
      case 'reports':   this._renderReportsPage(el, d);   break;
      case 'settings':  this._renderSettingsPage(el);     break;
      case 'today':
      default:          this._renderTodayPage(el, d);     break;
    }
  }

  // "Right Now" (2.5, "percentages from Anthropic only"). Three rings: the 5h window, Today and the
  // week. A ring carries a percentage only when it came from Anthropic (the feed), always with the
  // time of the reading; the week may be carried forward between readings and says so. Without an
  // official value a ring stays grey and empty and shows what is counted: tokens and the time to the
  // reset. Today is no limit, it shows a multiple of the user's usual day. Underneath: the span at
  // which the user's 5h window has filled up so far, and, without a feed, how to get one.
  _renderLimitPulse(parent, d) {
    const { items, off, wp, at } = this._pulseItems(d);
    const { body } = this._makeSection(parent, 'limitPulse', t('limitPulseTitle'));
    const colorOf = (v) => v === 'neutral' ? 'var(--au-gray)' : `var(--au-${v === 'bad' ? 'crit' : v})`;
    this._renderPulseRow(body, items, colorOf, 44);

    // ---- Further official windows, only if Anthropic reports them (e.g. a Fable weekly limit) ---
    for (const x of (off.more || [])) {
      const nm = moreWindowName(x.key);
      body.createEl('div', { cls: 'au-section-sub au-pulse-basis',
        text: t(nm.weekly ? 'pulseMoreWeekly' : 'pulseMore', nm.name, Math.round(x.pct), at(x.readAt)) });
    }

    // ---- Span of the user's own 5h hits ------------------------------------------------------
    const sp = wp.span;
    if (sp && sp.n > 0) {
      const txt = sp.n === 1 ? t('pulseSpanOne', fmtTokens(sp.min)) : t('pulseSpan', fmtTokens(sp.min), fmtTokens(sp.max), sp.n);
      const el = body.createEl('div', { cls: 'au-section-sub au-pulse-basis', text: txt });
      el.title = t(sp.anchored ? 'pulseSpanTipFeed' : 'pulseSpanTipLogs');
    }

    // ---- Without a feed: one sentence and the way there --------------------------------------
    if (!off.hasFeed) {
      const hint = body.createEl('div', { cls: 'au-section-sub au-pulse-feedhint' });
      hint.createSpan({ text: t('pulseFeedHint') + ' ' });
      const a = hint.createEl('a', { text: t('pulseFeedLink'), href: '#' });
      a.onclick = (e) => {
        e.preventDefault();
        const sub = (_lang && _lang !== 'en') ? _lang + '/' : '';
        try { require('electron').shell.openExternal(HELP_URL + sub + '#feed'); } catch (err) {}
      };
    }
  }

  // The three rings of "Right Now" as one row. Shared by the full view (44 px) and the mini view
  // (2.7, 28 px) so both always show the same figures, labels and tooltips. `maxLines` limits the
  // lines under each ring; whatever is left out stays in the tooltip.
  _renderPulseRow(parent, items, colorOf, size, maxLines) {
    const row = parent.createEl('div', { cls: 'au-pulse-row' });
    for (const it of items) {
      const item = row.createEl('div', { cls: 'au-pulse-item' + (it.empty ? ' is-unofficial' : '') });
      item.createEl('div', { cls: 'au-pulse-lbl', text: it.lbl });
      const ringWrap = item.createEl('div', { cls: 'au-pulse-ring' });
      ringWrap.innerHTML = auRingSvg(it.pct, colorOf(it.verdict), size, it.center);
      item.createEl('div', { cls: `au-pulse-val au-pulse-val-${it.verdict}`, text: fmtTokens(it.val) });
      // Mini view (one line): without an official value the ring already shows "–", so the line
      // under it is the reset ("resets in ...", Björn 08.12.2026) rather than "no official value".
      let order = it.lines;
      if (maxLines === 1 && it.empty && it.lines.length > 1) order = [it.lines[it.lines.length - 1]].concat(it.lines.slice(0, -1));
      const lines = maxLines != null ? order.slice(0, maxLines) : order;
      for (const ln of lines) item.createEl('div', { cls: 'au-pulse-pct', text: ln });
      const rest = maxLines != null ? order.slice(maxLines) : [];
      item.title = `${fmtTokens(it.val)}` + (rest.length ? `\n${rest.join('\n')}` : '') + (it.tip ? `\n${it.tip}` : '');
    }
    return row;
  }

  // Figures for the three rings (5h window, Today, Week). Pulled out of _renderLimitPulse() in 2.7
  // so the mini view uses exactly the same items. Unchanged rules: percentages only from Anthropic.
  _pulseItems(d) {
    const wp  = d.weekPulse || {};
    const off = wp.official || {};
    const loc = localeFor(_lang);
    const now = Date.now();
    const at = (ms) => {
      const x = new Date(ms);
      const hm = x.toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
      return dayStart(x) === dayStart(new Date()) ? hm : x.toLocaleDateString(loc, { weekday: 'short' }) + ' ' + hm;
    };
    const LIMIT_BANDS = [
      { upTo: 80,       key: 'good' },
      { upTo: 100,      key: 'warn' },
      { upTo: Infinity, key: 'bad'  },
    ];
    const colorOf = (v) => v === 'neutral' ? 'var(--au-gray)' : `var(--au-${v === 'bad' ? 'crit' : v})`;

    const items = [];

    // ---- 5h window ----------------------------------------------------------------------------
    const h5 = off.h5;
    const h5Reset = wp.windowEnd && wp.windowEnd > now ? t('pulseResetIn', fmtDuration(wp.windowEnd - now)) : '';
    if (h5 && h5.state === 'official') {
      items.push({ lbl: t('limitPulse5h'), val: wp.window5h, pct: h5.pct, verdict: bandedVerdict(h5.pct, LIMIT_BANDS),
        center: `${Math.round(h5.pct)}<tspan font-size="7.5">%</tspan>`,
        lines: [t('pulseRead', at(h5.readAt))].concat(h5.tokSince > 0 ? [t('pulseSince', fmtTokens(h5.tokSince))] : []),
        tip: t('pulseTip5h', Math.round(h5.pct), at(h5.readAt), fmtTokens(h5.tokSince || 0)) + '\n' + t('pulseTipCounted') });
    } else {
      items.push({ lbl: t('limitPulse5h'), val: wp.window5h, pct: 0, verdict: 'neutral', center: '–', empty: true,
        lines: [off.hasFeed ? t('pulseNoReading5h') : t('pulseNoFeed')].concat(h5Reset ? [h5Reset] : []),
        tip: off.hasFeed ? t('pulseNoReading5h') : t('pulseTipNoFeed') });
    }

    // ---- Today: a multiple of the usual day, never a percentage -------------------------------
    const dailyBase = d.avgDaily || 0;
    const todayTotal = wp.todayTotal || 0;
    if (dailyBase > 0) {
      const x = todayTotal / dailyBase;
      const xs = x.toLocaleString(loc, { maximumFractionDigits: 1, minimumFractionDigits: x > 0 && x < 10 ? 1 : 0 });
      items.push({ lbl: t('limitPulseToday'), val: todayTotal, pct: Math.min(100, x * 100), verdict: 'neutral',
        center: `${xs}<tspan font-size="7.5">x</tspan>`, lines: [t('pulseUsual', xs)],
        tip: `${fmtTokens(todayTotal)} / ${fmtTokens(Math.round(dailyBase))}\n${t('pulseTipToday')}` });
    } else {
      items.push({ lbl: t('limitPulseToday'), val: todayTotal, pct: 0, verdict: 'neutral', center: '–', empty: true, lines: [], tip: '' });
    }

    // ---- Week ---------------------------------------------------------------------------------
    const wk = off.wk;
    const wkReset = wp.weekResetAt && wp.weekResetAt > now ? t('pulseResetIn', fmtDurationLong(wp.weekResetAt - now)) : '';
    if (wk && (wk.state === 'official' || wk.state === 'projected' || wk.state === 'sinceReset')) {
      const approx = wk.state !== 'official';
      const lines = wk.state === 'official'
        ? [wk.reached ? t('pulseReached') : t('pulseRead', at(wk.readAt))]
        : wk.state === 'projected'
          ? [t('pulseProjected'), t('pulseOfficialAt', Math.round(wk.basePct), at(wk.readAt))]
          : [t('pulseSinceReset')];
      items.push({ lbl: t('limitPulseWeek'), val: wp.weekSoFar, pct: wk.pct, verdict: bandedVerdict(wk.pct, LIMIT_BANDS),
        center: `${approx ? '≈' : ''}${Math.round(wk.pct)}<tspan font-size="7.5">%</tspan>`, lines,
        tip: (wk.state === 'projected'
          ? t('pulseTipWkProjected', Math.round(wk.basePct), at(wk.readAt), fmtTokens(wk.tokSince), fmtTokens(wp.weekLimit))
          : wk.state === 'sinceReset' ? t('pulseTipWkSinceReset', fmtTokens(wp.weekLimit))
          : t('pulseTipWkOfficial', Math.round(wk.pct), at(wk.readAt))) + '\n' + t('pulseTipCounted') });
    } else {
      items.push({ lbl: t('limitPulseWeek'), val: wp.weekSoFar, pct: 0, verdict: 'neutral', center: '–', empty: true,
        lines: [off.hasFeed ? t('pulseNoReadingWk') : t('pulseNoFeed')].concat(wkReset ? [wkReset] : []),
        tip: off.hasFeed ? t('pulseNoReadingWk') : t('pulseTipNoFeed') });
    }

    return { items, off, wp, at };
  }

  // Today page — strictly today or the last 7 days (Björn, 01.10.2026). Anything covering a
  // longer span belongs on Analytics or in the Dashboard, so the page has one honest timeframe.
  _renderTodayPage(el, d) {
    // Gauges first, heatmap below (Björn, 02.10.2026). The three rings answer "where do I stand
    // right now", which is the question the page exists for; the heatmap is the context for that
    // answer, so it reads better underneath it than above it.
    this._renderLimitPulse(el, d);
    this._renderWeekHeatmap(el, d, d.entriesHeat || d.entries7);
    if (d.lastAction) {
      const la  = d.lastAction;
      const sec = el.createEl('div', { cls: 'au-section' });
      const lhdr = sec.createEl('div', { cls: 'au-last-hdr' });
      lhdr.createEl('span', { cls: 'au-section-title', text: t('lastAction') });
      lhdr.createEl('span', { cls: 'au-model-chip', text: la.model.replace('claude-', '') });
      const chips = sec.createEl('div', { cls: 'au-last-chips' });
      const chipDefs = [
        { label: t('chipIn'),  val: la.usage.input_tokens,                color: 'blue'   },
        { label: t('chipOut'), val: la.usage.output_tokens,               color: 'green'  },
        { label: t('chipCWr'), val: la.usage.cache_creation_input_tokens, color: 'purple' },
        { label: t('chipCRd'), val: la.usage.cache_read_input_tokens,     color: 'amber'  },
      ];
      for (const { label, val, color } of chipDefs) {
        const chip = chips.createEl('span', { cls: `au-last-chip au-last-chip-${color}` });
        chip.createEl('span', { cls: 'au-last-chip-lbl', text: label + ' ' });
        chip.createEl('span', { cls: 'au-last-chip-val', text: fmtTokens(val) });
      }
    }

    this._renderWindow5h(el);

    this._renderPeriod(el, 'this-session', t('thisSession'), d.session, sessionSubtitle(d.sessionStart, d.sessionEnd, Date.now()));
    this._renderPeriodToday(el, d);
  }

  // Analytics page (v2.0, renamed from "Overview") = the 7 Days/N Days tile grids plus the
  // model distribution bar, which used to sit in the anchor above every page. Grouping both
  // here gives the page an actual subject — "how has usage behaved over time" — instead of
  // being a leftover tile grid.
  _renderAnalyticsPage(el, d) {
    const weekBadge = d.spikeRatioWeek >= 2
      ? { verdict: 'warn', text: `${d.spikeRatioWeek.toFixed(1)}×` }
      : null;
    this._renderPeriodTiles(el, '7-days',  t('sevenDays'), d.day7, 7,
      d.chart7.filter(x => x.total > 0).length, d.chart7, weekBadge);
    this._renderPeriodTiles(el, '30-days', t('thirtyDays', d.reportPeriodDays), d.day30,
      d.reportPeriodDays, d.day30ActiveDays, d.periodSeries);
    this._renderModelBar(el, d.entries7);
    this._renderCompaction(el, d.side7);
  }

  // 2.7 (Björn, 17.12.2026: "lass es uns gut und klar erklären"). Only when there was one in the
  // last 7 days; the glossary entry "Compaction" explains it either way.
  _renderCompaction(parent, s) {
    if (!s || !s.count) return;
    const full = n => n.toLocaleString(localeFor(_lang));
    const sec = parent.createEl('div', { cls: 'au-section au-compact-section' });
    sec.createEl('div', { cls: 'au-section-title', text: t('compactTitle') });
    const line = sec.createEl('div', { cls: 'au-compact-line', text: t('compactLine', s.count, fmtTokens(s.counted), fmtTokens(s.cacheRead)) });
    line.title = t('compactTip', s.count, full(s.counted), full(s.cacheRead), full(s.cacheWrite));
    sec.createEl('div', { cls: 'au-section-sub', text: t('compactNote') });
  }

  // Calendar page (v2.0, Björn 30.09.2026; reduced to two months 01.10.2026) — nothing but the
  // month grids now. The heatmap that used to share this page moved to Today in its new
  // day-level form, which left the calendar with a single subject: the months themselves.
  //
  // Two months instead of one, because a single month hides the thing people look for here —
  // what the run-up looked like. At the start of a month, one grid shows three usable days.
  // The arrows shift the pair, so the personal day notes stay reachable all the way back.
  _renderCalendarPage(el, d) {
    const loc  = localeFor(_lang);
    const cur  = new Date(this._calYear, this._calMonth, 1);
    const prev = new Date(this._calYear, this._calMonth - 1, 1);
    const now  = new Date();

    const minReached = this._calYear < 2020 || (this._calYear === 2020 && this._calMonth <= 0);
    const maxReached = this._calYear === now.getFullYear() && this._calMonth === now.getMonth();

    const wrap = el.createEl('div', { cls: 'au-calendar' });
    const head = wrap.createEl('div', { cls: 'au-cal-head' });
    const back = head.createEl('button', { cls: 'au-cal-nav', text: '‹' });
    back.title = t('calPrev');
    back.disabled = minReached;
    if (!minReached) back.onclick = () => this._calShift(-1);
    head.createEl('span', { cls: 'au-cal-title', text:
      prev.toLocaleDateString(loc, { month: 'short' })
      + ' – ' + cur.toLocaleDateString(loc, { month: 'short', year: 'numeric' }) });
    const fwd = head.createEl('button', { cls: 'au-cal-nav', text: '›' });
    fwd.title = t('calNext');
    fwd.disabled = maxReached;
    if (!maxReached) fwd.onclick = () => this._calShift(1);

    for (const m of [prev, cur]) {
      wrap.createEl('div', { cls: 'au-cal-month-lbl',
        text: m.toLocaleDateString(loc, { month: 'long', year: 'numeric' }) });
      this._renderMonthGrid(wrap, d, m.getFullYear(), m.getMonth());
    }
  }


  // Settings page (Phase E) — the exact same Setting objects the real Obsidian settings tab
  // uses (buildSettingsUI(), shared, defined once), rendered directly into the panel instead of
  // a separate modal. refreshUI here is this.render() (redraws the whole panel, cheap and
  // already the pattern every other rail click uses) rather than a settings-tab-only display().
  // Reports page (2.7, Björn 17./18.12.2026). Dashboard, Markdown report, vaults report and CSV,
  // each with one sentence on what it is, its button, where the file goes and when it was last
  // written, plus the settings that belong only to them (moved here from Settings, not doubled).
  // Reverses the 30.09.2026 call against a report page in the rail: that was against a second
  // door to the same header buttons, and the buttons are now only here.
  _renderReportsPage(el, d) {
    const s = this.plugin.settings;
    const wrap = el.createEl('div', { cls: 'au-reports' });
    wrap.createEl('div', { cls: 'au-rep-intro', text: t('repIntro') });
    const card = (title, desc) => {
      const c = wrap.createEl('div', { cls: 'au-rep-card' });
      c.createEl('div', { cls: 'au-rep-title', text: title });
      if (desc) c.createEl('div', { cls: 'au-rep-desc', text: desc });
      return c;
    };
    const field = (c, label, hint) => {
      const f = c.createEl('div', { cls: 'au-rep-field' });
      if (label) f.createEl('div', { cls: 'au-rep-label', text: label });
      const line = f.createEl('div', { cls: 'au-rep-line' });
      if (hint) f.createEl('div', { cls: 'au-rep-hint', text: hint });
      return line;
    };
    const pathField = (c, label, key, def, isFolder) => {
      const line = field(c, label);
      const inp = line.createEl('input', { cls: 'au-rep-input', attr: { type: 'text', placeholder: def, spellcheck: 'false' } });
      inp.value = s[key] || def;
      inp.addEventListener('change', async () => {
        const v = isFolder ? inp.value.trim().replace(/^\/+|\/+$/g, '') : inp.value.trim().replace(/^\/+/, '');
        if (!v) { inp.value = s[key] || def; return; }
        s[key] = v;
        await this.plugin.saveSettings();
        this.render();
      });
      const rb = line.createEl('button', { cls: 'au-rep-icon' });
      obsidian.setIcon(rb, 'folder-open');
      rb.title = t('settingShowInFolder');
      rb.setAttribute('aria-label', rb.title);
      rb.onclick = () => revealInVault(this.app, s[key] || def);
    };
    const lastLine = (c, p) => {
      let f = null;
      try { f = this.app.vault.getAbstractFileByPath(p); } catch (e) { f = null; }
      c.createEl('div', { cls: 'au-rep-last', text: f && f.stat ? t('repLast', fmtDateTime(f.stat.mtime, 'short')) : t('repNever') });
    };
    const action = (c, text, fn, cta) => {
      const row = c.querySelector('.au-rep-btns') || c.createEl('div', { cls: 'au-rep-btns' });
      const b = row.createEl('button', { cls: 'au-rep-btn' + (cta ? ' mod-cta' : ''), text });
      b.onclick = async () => { await fn(); this.render(); };
      return b;
    };

    // Report period first: it applies to the dashboard and both reports (and the long tile group
    // on Analytics, which is why it refreshes).
    const pc = card(t('settingReportPeriod'), null);
    const pl = field(pc, '', t('repPeriodDesc'));
    const sel = pl.createEl('select', { cls: 'au-rep-select dropdown' });
    for (const [v, lab] of [['30', t('periodDays', 30)], ['60', t('periodDays', 60)], ['180', t('periodMonths', 6)], ['360', t('periodMonths', 12)]]) {
      const o = sel.createEl('option', { text: lab });
      o.value = v;
    }
    sel.value = String(s.reportPeriodDays || 30);
    sel.addEventListener('change', async () => { s.reportPeriodDays = parseInt(sel.value, 10); await this.plugin.saveSettings(); this.refresh(); });

    const dc = card(t('repDashTitle'), t('repDashDesc'));
    action(dc, t('repDashBtn'), () => this._generateDashboard(), true);
    pathField(dc, t('repFile'), 'dashboardPath', 'Token Usage Dashboard.html');
    lastLine(dc, s.dashboardPath || 'Token Usage Dashboard.html');

    const rc = card(t('repReportTitle'), t('repReportDesc'));
    action(rc, t('repReportBtn'), () => this._generateReport(), true);
    pathField(rc, t('repFile'), 'reportPath', 'Token Usage Report.md');
    lastLine(rc, s.reportPath || 'Token Usage Report.md');

    const vc = card(t('repVaultTitle'), t('repVaultDesc'));
    action(vc, t('repVaultBtn'), () => this._generateVaultProjectReport(), true);
    pathField(vc, t('repFile'), 'vaultReportPath', 'Vault_Token_Usage_Projects.md');
    lastLine(vc, s.vaultReportPath || 'Vault_Token_Usage_Projects.md');

    const cc = card(t('repCsvTitle'), t('repCsvDesc'));
    action(cc, t('csvMenuAll'), () => this._exportCsv('all'), true);
    for (const [key, label] of [['projects', t('csvMenuProjects')], ['daily', t('csvMenuDaily')], ['kpis', t('csvMenuKpis')], ['ptree', t('csvMenuPtree')]]) {
      action(cc, label, () => this._exportCsv(key), false);
    }
    pathField(cc, t('repFolder'), 'csvPath', 'Token Usage Exports', true);
    const fl = field(cc, t('settingCsvFormat'), t('repCsvFormatDesc'));
    const fsel = fl.createEl('select', { cls: 'au-rep-select dropdown' });
    for (const [v, lab] of [['intl', t('csvFormatIntl')], ['excel-eu', t('csvFormatEu')]]) {
      const o = fsel.createEl('option', { text: lab });
      o.value = v;
    }
    fsel.value = s.csvFormat === 'excel-eu' ? 'excel-eu' : 'intl';
    fsel.addEventListener('change', async () => { s.csvFormat = fsel.value; await this.plugin.saveSettings(); });
  }

  _renderSettingsPage(el) {
    const wrap = el.createEl('div', { cls: 'au-inline-settings' });
    buildSettingsUI(wrap, this.app, this.plugin, () => this.render());
  }

  // ── Activity calendar, one month grid ────────────────────────────
  // One dot per past active day, banded against the same avgDaily baseline (all stored days) the Today
  // spike badge and the heatmap use (no second baseline concept). Every cell is clickable for
  // a personal day note.
  //
  // No header and no navigation here — the page above owns both, because its two month grids
  // share one pair of arrows. Split out of _renderCalendar() on 01.10.2026 when the page went
  // from one month to two; the cell logic below is unchanged.
  _renderMonthGrid(parent, d, year, month) {
    const loc = localeFor(_lang);
    const grid = parent.createEl('div', { cls: 'au-cal-grid' });
    // Weekday header, Monday-first, localised short names (2024-01-01 is a Monday).
    const wkRef = new Date(2024, 0, 1);
    for (let i = 0; i < 7; i++) {
      const dd = new Date(wkRef); dd.setDate(wkRef.getDate() + i);
      grid.createEl('span', { cls: 'au-cal-dow', text: dd.toLocaleDateString(loc, { weekday: 'short' }) });
    }

    const avg = d.avgDaily || 0;
    const comments = this.plugin.settings.dailyComments || {};
    for (const c of this._buildMonthDays(year, month)) {
      const dateKey  = new Date(c.ts).toISOString().slice(0, 10);
      const noteText = comments[dateKey] || '';
      const cell = grid.createEl('span', {
        cls: 'au-cal-day'
          + (c.outside  ? ' is-outside' : '')
          + (c.isToday  ? ' is-today'   : '')
          + (c.isFuture ? ' is-future'  : '')
          + (noteText   ? ' has-comment' : ''),
      });
      cell.createEl('span', { cls: 'au-cal-dom', text: String(c.dom) });
      const total = c.billed || 0;
      let verdict = null;
      if (!c.isFuture && total > 0 && avg > 0) {
        verdict = bandedVerdict(total / avg, [
          { upTo: 1,        key: 'good' }, // below the recent daily average
          { upTo: 2,        key: 'warn' }, // roughly average up to 2×
          { upTo: Infinity, key: 'bad'  }, // 2× or more — a spike
        ]);
        cell.createEl('span', { cls: `au-cal-dot au-cal-dot-${verdict}` });
      }
      // Tooltip and click target are the WHOLE cell, not just the small dot — a 5px dot is
      // hard to hit precisely with a mouse, the ~22px cell is not. Every day is clickable to
      // add/edit a personal note, regardless of whether it has usage data.
      // Tooltip layout: line 1 is date + token usage, line 2+ is the note, wrapped at ~30
      // chars so a long personal note doesn't render as one unstructured strip (Björn, 24.09.2026).
      // 2.6.1: the default keeps the language's own short date, any other format is set explicitly.
      const dateLabel = isDefaultDateFormat() ? new Date(c.ts).toLocaleDateString(loc) : fmtDate(c.ts, 'full');
      const usageLine = [dateLabel];
      if (verdict !== null) usageLine.push(fmtTokens(total));
      const lines = [usageLine.join(' · ')];
      if (noteText) lines.push(t('calNoteEdit') + ':', wrapText(noteText, 30));
      else lines.push(t('calNoteAdd'));
      cell.title = lines.join('\n');
      cell.addEventListener('click', () => {
        new DayCommentModal(this.app, c.ts, comments[dateKey], async (newText) => {
          const next = Object.assign({}, this.plugin.settings.dailyComments || {});
          if (newText) next[dateKey] = newText; else delete next[dateKey];
          this.plugin.settings.dailyComments = next;
          await this.plugin.saveSettings();
          this.render();
        }).open();
      });
    }
  }

  // ── CSV export from the plugin (Björn, 02.10.2026) ───────────────────────────
  // The Dashboard already exports the same three files, but as browser downloads — and a web
  // page cannot choose a target folder, only a filename. Björn wanted the folder configurable,
  // which is only honest if the plugin writes the files itself. So it does, into a vault folder
  // like the report and the archive, and the Dashboard download stays for the quick grab.
  //
  // Shared rows use the Dashboard's exact metric names on purpose — two routes to the same
  // figure must not label it differently. The two files are not byte-identical though: the
  // Dashboard additionally has the Focus Score, which is only computed while building the
  // Dashboard, and this side additionally has Today, the current 5h window and the counting
  // note, which the sidebar has and the Dashboard payload does not.
  async _exportCsv(which) {
    const d = this.data;
    if (!d) { new obsidian.Notice(t('csvNoData')); return; }

    const folder = (this.plugin.settings.csvPath || 'Token Usage Exports').replace(/^\/+|\/+$/g, '');
    try {
      if (folder && !(await this.app.vault.adapter.exists(folder))) {
        await this.app.vault.createFolder(folder);
      }
    } catch (err) {
      // Already exists as a race, or the name collides with a file — either way, report it
      // rather than writing the CSVs somewhere the user did not ask for.
      if (!(await this.app.vault.adapter.exists(folder))) {
        new obsidian.Notice(t('csvFolderFailed', folder));
        console.error('AnthropicUsage CSV folder error:', err);
        return;
      }
    }

    const kinds = which === 'all' ? ['projects', 'daily', 'kpis', 'ptree'] : [which];
    const stamp = csvIsoNode(Date.now());
    const written = [];
    for (const kind of kinds) {
      const rows = this._csvRows(kind);
      if (!rows || rows.length < 2) continue; // header only = nothing to say
      const path = (folder ? folder + '/' : '') + `token-usage-${kind}-${stamp}.csv`;
      await this.app.vault.adapter.write(path, CSV_BOM + csvFromNode(rows, this.plugin.settings.csvFormat));
      written.push(path);
    }
    if (written.length === 0) { new obsidian.Notice(t('csvNoData')); return; }
    // Name the files, not just the count — "3 files written" still leaves the user hunting.
    // The folder is then one click away via the Settings button next to the path.
    new obsidian.Notice(
      t('csvWritten', written.length, folder || '/') + '\n'
      + written.map(p => '· ' + p.split('/').pop()).join('\n'),
      8000
    );
  }

  _csvRows(kind) {
    const d = this.data;
    const series = d.periodSeries || [];

    // 2.7: project tree, the same columns as the dashboard's "Project tree" download, here for all
    // three periods at once (7 days, 30 days, all). Nothing without a project folder.
    if (kind === 'ptree') {
      const P = this._projectsPayloadSafe();
      if (!P || !P.nodes || !P.nodes.length) return null;
      const roots = P.roots || [];
      const num = v => { v = Number(v); return Number.isFinite(v) ? v : 0; };
      const pct = (a, b) => b ? Math.round(num(a) / b * 100) : 0;
      const special = n => n.kind === 'cross' || n.kind === 'none' || n.kind === 'tu';
      const label = n => n.kind === 'cross' ? 'Cross-project' : n.kind === 'none' ? 'Unassigned' : n.kind === 'tu' ? n.k.slice(4) + ' (tu-project)' : n.k;
      const rootOf = k => roots.find(r => k === r || k.startsWith(r + '/')) || null;
      const rows = [['Period', 'Level', 'Path', 'Kind', 'Tokens with subfolders', 'Tokens directly here', 'Minutes with Claude (est.)', 'Responses', 'Sessions', 'Active days', 'Direct %', 'Merged %', 'Last active', 'Status']];
      const nodes = P.nodes.slice().sort((a, b) => a.k < b.k ? -1 : a.k > b.k ? 1 : 0);
      for (const [per, name] of [['d7', '7 days'], ['d30', '30 days'], ['all', 'all']]) {
        for (const n of nodes) {
          const tt = n.p && n.p[per] && n.p[per].t, o = n.p && n.p[per] && n.p[per].o;
          if (!tt || !num(tt[2])) continue;
          const r = special(n) ? null : rootOf(n.k);
          const lvl = r === null ? '' : (r === n.k ? 0 : n.k.slice(r.length + 1).split('/').length);
          rows.push([name, lvl, label(n), n.kind, num(tt[0]), o ? num(o[0]) : 0, Math.round(num(tt[1]) / 60), num(tt[2]), num(tt[5]), num(tt[6]),
            pct(tt[3], num(tt[0])), pct(tt[4], num(tt[0])), num(tt[8]) ? csvIsoNode(num(tt[8])) : '', n.st ? (n.st.status || '') : '']);
        }
      }
      return rows;
    }

    if (kind === 'projects') {
      const rows = [['Level', 'Vault / root', 'Sub-project', 'Tokens', '% of parent', 'Active days', 'First active', 'Last active']];
      for (const p of this._computeProjectOverview(series)) {
        rows.push(['vault', p.label, '', p.tokens || 0, p.pct || 0, p.activeDays || 0, csvIsoNode(p.firstTs), csvIsoNode(p.lastTs)]);
        for (const s of (p.projects || [])) {
          rows.push(['sub', p.label, s.label, s.tokens || 0, s.pct || 0, '', '', '']);
        }
      }
      return rows;
    }

    if (kind === 'daily') {
      const labels = [];
      for (const day of series) {
        for (const l of Object.keys(day.byRoot || {})) if (labels.indexOf(l) === -1) labels.push(l);
      }
      labels.sort();
      const rows = [['Date'].concat(labels).concat(['Total'])];
      for (const day of series.slice().sort((a, b) => a.ts - b.ts)) {
        const cells = labels.map(l => { const r = (day.byRoot || {})[l]; return r ? r.total : 0; });
        rows.push([csvIsoNode(day.ts)].concat(cells).concat([day.billed || 0]));
      }
      return rows;
    }

    // Key figures. Same metric names as the Dashboard export so the two files line up.
    const ws  = d.weekStatus || {};
    const wp  = d.weekPulse  || {};
    const per = (d.reportPeriodDays || 30) + ' days';
    const rows = [['Metric', 'Value', 'Unit', 'Scope']];
    const add = (m, v, u, s) => rows.push([m, (v === null || v === undefined) ? '' : v, u || '', s || '']);
    add('Total tokens',              d.day30 ? d.day30.billed : null, 'tokens', per);
    add('API calls',                 d.day30 ? d.day30.count  : null, 'calls',  per);
    add('Active days',               d.day30ActiveDays,       'days',   per);
    add('Period length',             d.reportPeriodDays,      'days',   per);
    add('Avg tokens per active day', d.day30AvgPerActiveDay,  'tokens', per);
    add('Cache write',               d.day30 ? d.day30.cacheCreate : null, 'tokens', per);
    add('Cache read',                d.day30 ? d.day30.cacheRead   : null, 'tokens', per);
    add('Cache efficiency', (d.day30 && d.day30.cacheCreate > 0)
      ? Math.round(d.day30.cacheRead / d.day30.cacheCreate * 10) / 10 : null, 'ratio (x)', per);
    add('Today',                     wp.todayTotal,           'tokens', 'calendar day');
    add('Avg per active day (all stored days)', Math.round(d.avgDaily || 0), 'tokens', 'baseline for Today, follows Claude data retention');
    add('Current 5h window',         wp.window5h,             'tokens', 'anchored window');
    add('Week so far',               ws.soFar,                'tokens', 'current billing week');
    add('Week forecast',             ws.forecast,             'tokens', 'current billing week');
    add('Week forecast share of feed limit', ws.pct,          '%',      ws.weeklyLimitEst ? 'forecast against the weekly limit the feed implies' : 'no feed');
    // 2.5 ("percentages from Anthropic only"): official values with the time of the reading, the
    // labelled weekly projection, and the span of the user's own 5h hits. The estimated limits
    // ("Estimated 5h limit", "Estimated weekly limit", "Weekly limit from hits") are gone.
    const off = wp.official || {};
    const iso = (ms) => ms ? new Date(ms).toISOString() : '';
    const h5o = off.h5 && off.h5.state === 'official' ? off.h5 : null;
    add('5h official',               h5o ? h5o.pct : null,    '%',      h5o ? 'feed reading at ' + iso(h5o.readAt) : (off.hasFeed ? 'no reading in the current window' : 'no feed'));
    add('5h counted since reading',  h5o ? h5o.tokSince : null, 'tokens', h5o ? 'since ' + iso(h5o.readAt) : '');
    const wko = off.wk && off.wk.state !== 'stale' ? off.wk : null;
    add('Week official',             wko && wko.state === 'official' ? wko.pct : (wko && wko.basePct != null ? wko.basePct : null), '%',
      wko && wko.readAt ? 'feed reading at ' + iso(wko.readAt) : (off.hasFeed ? 'no reading this week' : 'no feed'));
    add('Week projected',            wko && wko.state !== 'official' ? Math.round(wko.pct * 10) / 10 : null, '%',
      wko && wko.state === 'projected' ? 'carried forward from the last reading with counted tokens'
        : wko && wko.state === 'sinceReset' ? 'carried forward from 0% since the reset with last week\'s limit' : '');
    add('Weekly limit implied by feed', wp.weekLimit || null, 'tokens', wp.weekLimitSource === 'feed-week' ? 'this week\'s readings' : wp.weekLimitSource === 'feed-lastweek' ? 'last week\'s readings' : '');
    add('5h window full after, low',  wp.span ? wp.span.min : null, 'tokens', 'lowest of your observed 5h-limit hits');
    add('5h window full after, high', wp.span ? wp.span.max : null, 'tokens', 'highest of your observed 5h-limit hits');
    add('5h limit hits observed', wp.totalSession ?? (wp.span ? wp.span.n : 0), 'hits', 'within retention window');
    add('Weekly limit hits observed', wp.weeklyHits,          'hits',   'within retention window');
    add('Counting',                  'input + output',        '',       'plugin figures; officially cache writes appear to count as well');
    // 2.6: since recording began. Same rows in the Dashboard export (exportKpisCsv).
    const lt = this._lifetimeTotals();
    if (lt.firstTs !== null) {
      const ltScope = 'since ' + csvIsoNode(lt.firstTs) + ', only as far back as Claude Code logs and the daily archive reach';
      add('Recording began',              csvIsoNode(lt.firstTs), 'date', 'first day with data');
      add('All tokens since recording began',     lt.total,       'tokens',    ltScope);
      add('Counted tokens since recording began', lt.counted,     'tokens',    ltScope + ', input + output');
      add('Input since recording began',          lt.input,       'tokens',    ltScope);
      add('Output since recording began',         lt.output,      'tokens',    ltScope);
      add('Cache write since recording began',    lt.cacheCreate, 'tokens',    ltScope);
      add('Cache read since recording began',     lt.cacheRead,   'tokens',    ltScope);
      add('Responses since recording began',      lt.calls,       'responses', ltScope);
      add('Active days since recording began',    lt.activeDays,  'days',      ltScope);
    }
    add('Exported at',               new Date().toISOString(), 'ISO 8601', '');
    return rows;
  }

  // Month step with clamping — never before Jan 2020, never into a future month.
  _calShift(delta) {
    let m = this._calMonth + delta, y = this._calYear;
    while (m < 0)  { m += 12; y -= 1; }
    while (m > 11) { m -= 12; y += 1; }
    const now = new Date();
    if (y < 2020 || (y === 2020 && m < 0)) { y = 2020; m = 0; }
    if (y > now.getFullYear() || (y === now.getFullYear() && m > now.getMonth())) {
      y = now.getFullYear(); m = now.getMonth();
    }
    this._calYear = y; this._calMonth = m;
    this.render();
  }

  // ── Help panel ────────────────────────────────────────────────
  _renderHelp(parent) {
    const wrap = parent.createEl('div', { cls: 'au-help' });

    const intro = wrap.createEl('div', { cls: 'au-help-intro' });
    intro.createEl('span', { cls: 'au-help-title', text: t('glossaryTitle') });
    intro.createEl('span', { cls: 'au-help-sub', text: t('glossarySub') });

    for (const sec of (STRINGS[_lang]?.helpSections || HELP_SECTIONS)) {
      const s = wrap.createEl('div', { cls: 'au-help-section' });
      s.createEl('div', { cls: 'au-help-section-title', text: sec.title });
      for (const line of sec.body.split('\n')) {
        if (line.trim()) s.createEl('p', { cls: 'au-help-section-body', text: line });
      }
    }

    const linkWrap = wrap.createEl('div', { cls: 'au-help-link-wrap' });
    const link = linkWrap.createEl('a', { cls: 'au-help-link', text: t('helpLink') });
    link.href = '#';
    link.onclick = (e) => {
      e.preventDefault();
      try { require('electron').shell.openExternal(HELP_URL); } catch(err) {}
    };
  }

  // ── Activity heatmap, week strip (Today page) ────────────────
  // Seven cells, one per day, last 7 days ending today. Lives above the three gauges and spans
  // the same width, so the Today page reads as one block (Björn, 01.10.2026).
  //
  // Seven days rather than thirty because of Björn's rule for this page: everything on Today is
  // either from today or from the last 7 days — anything longer belongs in the Dashboard. The
  // 30-day grid still exists, it just moved to Analytics, which is the page about longer spans.
  //
  // Same five bands and the same avgDaily baseline as the month grid, so the two never
  // contradict each other for the days they share.
  _renderWeekHeatmap(parent, d, entries) {
    const loc  = localeFor(_lang);
    const now  = Date.now();
    // The user's own billing week, not the last 7 calendar days (Björn, 02.10.2026). His cycle
    // runs Sunday 18:00 to Sunday 17:59; other users have different ones, and the plugin already
    // knows each user's cycle from the weekly-reset calibration.
    //
    // Each row is a 24-hour SLICE of that week, not a "billing day" — Anthropic bills no day at
    // all, only the rolling 5h window and this weekly cap (Björn corrected the wording 02.10.).
    // The slices start at the reset hour purely so that seven of them tile the week exactly;
    // slicing at midnight would leave a part-row at each end and spread a single week across
    // eight rows.
    const wkStart = billingWeekStart(now);
    // End of the window computed by calendar arithmetic, not +7×86400000 — the week containing a
    // DST change is 23 or 25 hours longer, and adding fixed milliseconds would put the boundary
    // an hour off exactly when the countdown matters. Germany switches on 25.10.2026.
    // 2.5: from the same reset calculation as everything else (UTC-exact once a reset instant is
    // known), see nextWeekReset().
    const wkEnd  = nextWeekReset(now);
    // 2.5: each cell against the user's own usual 2-hour block, not against an estimated limit.
    const usualSlot = d.slotAvg || 0;

    const hhmm = (ms) => new Date(ms).toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
    const dow  = (ms) => new Date(ms).toLocaleDateString(loc, { weekday: 'short' });
    // `content` is the collapsible part — everything below has to go inside it.
    const content = this._heatmapHeader(parent,
      t('heatmapCycle', `${dow(wkStart)} ${hhmm(wkStart)} → ${dow(wkEnd)} ${hhmm(wkEnd)}`));

    // Grid on the left, legend as a column on the right — the mockup's layout (Björn, 02.10.).
    const body = content.createEl('div', { cls: 'au-dheat-body' });
    const grid = body.createEl('div', { cls: 'au-tl' });

    // EIGHT rows, not seven (Björn, 02.10.2026). A week that runs Sunday 18:00 to Sunday 17:59
    // touches eight calendar days: Sunday evening, six whole days, and Sunday morning again.
    // Rows are therefore real calendar days, and the first and last are deliberately part-rows —
    // that is what makes the cycle boundary visible instead of hiding it inside 24-hour slices
    // that each straddle two dates. It also removes the naming problem those slices had: a row
    // called "Thu" now simply means Thursday.
    const SLOT_MS = 2 * 3_600_000;
    const day0 = new Date(wkStart); day0.setHours(0, 0, 0, 0);
    const dayAt = (r) => { const x = new Date(day0); x.setDate(day0.getDate() + r); return x; };

    // Bucket by local calendar day and 2h slot. Day index via rounded date difference so a DST
    // shift inside the week cannot push a day into its neighbour's row.
    const slots = new Map(); // (dayIndex * 12 + slotIndex) -> tokens
    for (const e of (entries || [])) {
      if (e.timestamp < wkStart || e.timestamp >= wkEnd) continue;
      const dt = new Date(e.timestamp);
      const ds = new Date(dt); ds.setHours(0, 0, 0, 0);
      const r  = Math.round((ds.getTime() - day0.getTime()) / 86_400_000);
      if (r < 0 || r > 7) continue;
      const key = r * 12 + Math.floor(dt.getHours() / 2);
      slots.set(key, (slots.get(key) || 0) + billedEntry(e));
    }

    const todayMid = dayStart(new Date());
    for (let r = 0; r < 8; r++) {
      const ds  = dayAt(r);
      const row = grid.createEl('div', { cls: 'au-tl-row' });
      const lbl = row.createEl('span', {
        cls:  'au-tl-dow' + (ds.getTime() === todayMid ? ' is-today' : ''),
        text: dow(ds.getTime()),
      });
      lbl.title = isDefaultDateFormat()
        ? ds.toLocaleDateString(loc, { weekday: 'long', day: '2-digit', month: '2-digit' })
        : ds.toLocaleDateString(loc, { weekday: 'long' }) + ' ' + fmtDate(ds.getTime(), 'short');

      const cells = row.createEl('div', { cls: 'au-tl-cells' });
      for (let c = 0; c < 12; c++) {
        const from = new Date(ds); from.setHours(c * 2, 0, 0, 0);
        const ft   = from.getTime();
        const cell = cells.createEl('span', { cls: 'au-tl-cell' });

        // Three different kinds of nothing, kept apart on purpose: outside the billing window,
        // still in the future, and genuinely no activity. Only the last one is a statement about
        // how the week went.
        if (ft < wkStart || ft >= wkEnd) { cell.addClass('is-outside'); continue; }
        if (ft > now) { cell.addClass('is-void'); continue; }

        const tok = slots.get(r * 12 + c) || 0;
        cell.addClass('au-dheat-' + slotHeatBand(tok, usualSlot));
        // Shading within the band (mockup). The band carries the meaning and is what the legend
        // explains; the shade only says where inside the band the value sits, and it always runs
        // the same way — more tokens, more solid. No extra claim, just resolution.
        const sh = slotShade(tok, usualSlot);
        if (sh < 1) cell.style.opacity = sh.toFixed(2);
        cell.title = `${hhmm(ft)}–${hhmm(ft + SLOT_MS)} · `
          + (tok > 0 ? fmtTokens(tok) : t('heatLegendEmpty'));
      }
    }

    // No hour ruler (Björn, 02.10.2026). Four numbers under twelve columns were more clutter
    // than orientation in a sidebar this narrow — the exact hour of a cell is in its tooltip,
    // and the shape of a day is readable without axis labels.

    // Active Days sits in the freed right-hand column, where the legend used to be
    // (Björn, 02.10.2026). The legend moved to a single line underneath, which buys the grid
    // and this panel the width they both needed.
    this._renderActiveDays(body, d);
    this._heatmapLegend(content, 'au-dheat-legend-row');
    content.createEl('div', { cls: 'au-section-sub', text: t('timelineSub', fmtTokens(Math.round(usualSlot))) });
  }

  // Active days in the current billing week (Björn, 02.10.2026 — from his mockup).
  //
  // Counted in the SAME seven 24-hour slices the weekly gauge uses, not in calendar days. The
  // heatmap beside it is drawn in calendar days because that is how people read a clock, but
  // "how many days did I work this week" is a question about the billing window, and answering
  // it in a different unit than the weekly ring would invite comparing two figures that do not
  // share a denominator. Each dot names its exact span in the tooltip.
  //
  // Three dot states, same discipline as the heatmap cells: worked, elapsed-but-idle, and not
  // yet reached. The last one is not an idle day, it has simply not happened.
  _renderActiveDays(parent, d) {
    const ws   = (d.weekStatus && d.weekStatus.days) ? d.weekStatus.days : [];
    if (ws.length === 0) return;
    const loc  = localeFor(_lang);
    const wkStart = billingWeekStart(Date.now());
    const active  = ws.filter(x => x.tokens > 0).length;

    const box = parent.createEl('div', { cls: 'au-active' });
    const hdr = box.createEl('div', { cls: 'au-active-hdr' });
    const ico = hdr.createEl('div', { cls: 'au-active-ico' });
    obsidian.setIcon(ico, 'flame');
    hdr.createEl('span', { cls: 'au-active-title', text: t('activeDaysTitle') });

    const val = box.createEl('div', { cls: 'au-active-val' });
    val.createSpan({ cls: 'au-active-num', text: String(active) });
    val.createSpan({ cls: 'au-active-of',  text: ` / ${ws.length}` });

    const dots = box.createEl('div', { cls: 'au-active-dots' });
    const hhmm = (ms) => new Date(ms).toLocaleTimeString(loc, { hour: '2-digit', minute: '2-digit' });
    const dow  = (ms) => new Date(ms).toLocaleDateString(loc, { weekday: 'short' });
    ws.forEach((day, i) => {
      const from = wkStart + i * 86_400_000;
      const state = day.tokens > 0 ? 'on' : (day.status === 'future' ? 'future' : 'off');
      const dot = dots.createEl('span', { cls: `au-active-dot is-${state}` });
      dot.title = `${dow(from)} ${hhmm(from)} → ${dow(from + 86_400_000)} ${hhmm(from)}`
        + ' · ' + (day.tokens > 0 ? fmtTokens(day.tokens) : t('heatLegendEmpty'));
    });

    box.createEl('div', { cls: 'au-active-sub', text: t('activeDaysSub') });
  }

  // Header for the heatmap — icon tile, title, caller-supplied subtitle, and collapsible
  // (Björn, 02.10.2026). It uses the same `this._collapsed` set as _makeSection(), so the state
  // survives every data refresh and the heatmap does not spring back open each time the sidebar
  // redraws. Its own markup rather than _makeSection() because that one has no room for the
  // icon tile and the two-line heading.
  //
  // Returns the CONTENT container, not the section: everything the caller appends has to land
  // inside the part that gets hidden, otherwise a collapsed heatmap would leave its grid behind.
  _heatmapHeader(parent, subText) {
    const KEY = 'heatmap';
    const isCollapsed = this._collapsed.has(KEY);
    // 2.5: the collapsed state lives as a class on the section, CSS hides the content and closes
    // the header gap from there. Up to 2.1 it was an inline style on the content, and styles.css
    // had to detect it with :has(...[style*="none"]), which the community review flags.
    const sec = parent.createEl('div', { cls: 'au-section au-dheat' + (isCollapsed ? ' is-collapsed' : '') });
    const hdr = sec.createEl('div', { cls: 'au-dheat-hdr' });
    const chev = hdr.createEl('span', { cls: 'au-chevron', text: isCollapsed ? '▶' : '▼' });
    const ico = hdr.createEl('div', { cls: 'au-dheat-ico' });
    obsidian.setIcon(ico, 'calendar-days');
    const txt = hdr.createEl('div', { cls: 'au-dheat-hdr-txt' });
    txt.createEl('div', { cls: 'au-section-title', text: t('heatmapTitle') });
    txt.createEl('div', { cls: 'au-section-sub',   text: subText });

    const content = sec.createEl('div', { cls: 'au-dheat-content' });
    hdr.addEventListener('click', () => {
      const collapsed = !this._collapsed.has(KEY);
      if (collapsed) this._collapsed.add(KEY); else this._collapsed.delete(KEY);
      chev.textContent = collapsed ? '▶' : '▼';
      sec.toggleClass('is-collapsed', collapsed);
    });
    return content;
  }

  // Shared five-band legend. Both heatmaps use the same bands, so they must not drift apart.
  _heatmapLegend(parent, cls) {
    const legend = parent.createEl('div', { cls: `au-dheat-legend ${cls || ''}` });
    const legendDefs = [
      { band: 'empty',    label: t('heatLegendEmpty')  },
      { band: 'low',      label: t('heatLegendLow')    },
      { band: 'medium',   label: t('heatLegendMedium') },
      { band: 'high',     label: t('heatLegendHigh')   },
      { band: 'veryhigh', label: t('heatLegendVhigh')  },
    ];
    for (const { band, label } of legendDefs) {
      const item = legend.createEl('span', { cls: 'au-dheat-legend-item' });
      item.createEl('span', { cls: `au-dheat-swatch au-dheat-${band}` });
      item.createEl('span', { text: label });
    }
  }

  // ── Model bar ─────────────────────────────────────────────────
  _renderModelBar(parent, entries) {
    if (!entries || entries.length === 0) return;
    const dist = modelDistribution(entries);
    if (dist.length === 0) return;

    const sec = parent.createEl('div', { cls: 'au-section au-model-section' });
    sec.createEl('div', { cls: 'au-section-title', text: t('models') });

    const bar = sec.createEl('div', { cls: 'au-model-bar' });
    for (const m of dist) {
      if (m.pct === 0) continue;
      const seg = bar.createEl('div', { cls: 'au-model-seg' });
      seg.style.width      = `${m.pct}%`;
      seg.style.background = MODEL_COLORS[m.name] || MODEL_COLORS.Other;
      seg.title            = `${m.name}: ${m.count} calls · ${fmtTokens(m.tokens)} T · ${m.pct}%`;
    }

    const legend = sec.createEl('div', { cls: 'au-model-legend' });
    for (const m of dist) {
      if (m.count === 0) continue;
      const item = legend.createEl('span', { cls: 'au-model-legend-item' });
      const dot  = item.createEl('span', { cls: 'au-model-dot' });
      dot.style.background = MODEL_COLORS[m.name] || MODEL_COLORS.Other;
      item.createEl('span', { text: `${m.name} ${m.pct}%` });
    }
  }

  // ── Collapsible section helper ────────────────────────────────
  // ngBadge (01.09.2026, Nachschärfungsliste Punkt 6): optional, only ever passed `true` by
  // _renderPeriodToday() (NextGen-exclusive). Classic's only caller, _renderPeriod(), never
  // passes it — so ngBadge stays undefined there and the badge markup is byte-identical to
  // before this change.
  _makeSection(parent, key, title, badge = null, ngBadge = false) {
    const isCollapsed = this._collapsed.has(key);
    const sec  = parent.createEl('div',  { cls: 'au-section' });
    const hdr  = sec.createEl('div',    { cls: 'au-section-hdr' });
    const chev = hdr.createEl('span',   { cls: 'au-chevron', text: isCollapsed ? '▶' : '▼' });
    hdr.createEl('span', { cls: 'au-section-title', text: title });
    if (badge) hdr.createEl('span', { cls: 'au-spike-badge' + (ngBadge ? ' au-spike-badge-ng' : ''), text: badge });
    const body = sec.createEl('div',    { cls: 'au-section-body' });
    if (isCollapsed) body.style.display = 'none';
    hdr.addEventListener('click', () => {
      if (this._collapsed.has(key)) {
        this._collapsed.delete(key);
        chev.textContent   = '▼';
        body.style.display = '';
      } else {
        this._collapsed.add(key);
        chev.textContent   = '▶';
        body.style.display = 'none';
      }
    });
    return { sec, body };
  }

  // ── 5h Window ─────────────────────────────────────────────────
  _renderWindow5h(parent) {
    const { window5h } = this.data;
    if (window5h.agg.count === 0) {
      const { body } = this._makeSection(parent, '5h', t('last5h'));
      body.createEl('div', {
        cls:  'au-section-sub' + (window5h.cleared ? ' au-window-cleared' : ''),
        text: window5h.cleared ? t('windowCleared') : t('waiting'),
      });
      return;
    }
    const { body } = this._makeSection(parent, '5h', t('last5h'));
    body.createEl('div', { cls: 'au-section-sub', text: t('anchoredWindow') });
    const maxVal = Math.max(window5h.agg.input, window5h.agg.output, window5h.agg.cacheCreate, window5h.agg.cacheRead, 1);
    this._statRow(body, t('rowInput'),  window5h.agg.input,       maxVal, 'blue');
    this._statRow(body, t('rowOutput'), window5h.agg.output,      maxVal, 'green');
    this._statRow(body, t('rowCWrite'), window5h.agg.cacheCreate, maxVal, 'purple', cacheWriteTip(window5h.agg));
    this._statRow(body, t('rowCRead'),  window5h.agg.cacheRead,   maxVal, 'amber');
  }

  // ── Period section ────────────────────────────────────────────
  _renderPeriod(parent, key, title, stats, subtitle) {
    if (stats.count === 0) return;
    const badge = (key === 'today' && this.data.spikeRatio >= 2)
      ? t('spikeAvg', this.data.spikeRatio.toFixed(1))
      : null;
    const { body } = this._makeSection(parent, key, title, badge);
    if (subtitle) body.createEl('div', { cls: 'au-section-sub', text: subtitle });
    const maxVal = Math.max(stats.input, stats.output, stats.cacheCreate, stats.cacheRead, 1);
    this._statRow(body, t('rowInput'),  stats.input,       maxVal, 'blue');
    this._statRow(body, t('rowOutput'), stats.output,      maxVal, 'green');
    this._statRow(body, t('rowCWrite'), stats.cacheCreate, maxVal, 'purple', cacheWriteTip(stats));
    this._statRow(body, t('rowCRead'),  stats.cacheRead,   maxVal, 'amber');
  }

  _statRow(parent, label, value, max, color, tip) {
    const row = parent.createEl('div', { cls: 'au-stat-row' });
    if (tip) row.title = tip;
    row.createEl('span', { cls: 'au-stat-lbl', text: label });
    row.createEl('span', { cls: `au-stat-val au-text-${color}`, text: fmtTokens(value) });
    const wrap = row.createEl('div', { cls: 'au-mini-bar-wrap' });
    const bar  = wrap.createEl('div', { cls: `au-mini-bar au-bar-${color}` });
    // Log scale: keeps all non-zero values visible across large magnitude differences
    const pct = (value > 0 && max > 0)
      ? (Math.log(1 + value) / Math.log(1 + max) * 100).toFixed(1)
      : 0;
    bar.style.width = pct + '%';
  }

  // ── NextGen sidebar (UI relaunch Phase 2, behind Settings → Sidebar appearance) ─────
  // Classic's render()/_renderPeriod()/_statRow() above are untouched by this section —
  // Today is the only period with a reliable baseline over all stored days (spikeRatioByType, computed
  // in refresh()), so it is the only one with its own NextGen row renderer. This Session/
  // 7 Days/30 Days keep using the shared _renderPeriod()/_statRow() in both sidebar modes.
  _renderPeriodToday(parent, d) {
    const stats = d.today;
    if (stats.count === 0) return;
    // Same combined day-level badge as Classic (unchanged threshold/logic) — the per-row
    // verdict glyphs below are additive detail, not a replacement for this overview signal.
    const badge = d.spikeRatio >= 2 ? t('spikeAvg', d.spikeRatio.toFixed(1)) : null;
    const { body } = this._makeSection(parent, 'today', t('today'), badge, true);
    body.createEl('div', { cls: 'au-section-sub', text: t('calendarDay') });
    const maxVal = Math.max(stats.input, stats.output, stats.cacheCreate, stats.cacheRead, 1);
    const sv = d.spikeRatioByType || {};
    // Same ≥2× threshold as the existing combined spike badge — reused, not reinvented, so
    // the two signals (day-level badge, per-row glyph) never disagree about what "notable"
    // means. No 'bad' state here (that stays reserved for the dashboard's weekly-limit
    // verdict, see bandedVerdict() callers there) — a busy day is not a problem, just notable.
    const verdictFor = (ratio) => ratio === 0 ? 'neutral' : bandedVerdict(ratio, [
      { upTo: 2,        key: 'good' },
      { upTo: Infinity, key: 'warn' },
    ]);
    // Baseline window shown in the verdict tooltip — matches the plugin's own retentionDays
    // (Claude data retention setting), NOT a hardcoded number. Default retentionDays is 30,
    // which spans 29 prior days excluding today (see past29/day30Ts in refresh()) — but this
    // shifts whenever the user changes that setting, so the tooltip must too (Björn, 03.09.2026).
    const baselineDays = Math.max(0, (d.retentionDays || DEFAULT_RETENTION_DAYS) - 1);
    this._statRowNextGen(body, t('rowInput'),  stats.input,       maxVal, 'blue',   verdictFor(sv.input),       baselineDays);
    this._statRowNextGen(body, t('rowOutput'), stats.output,      maxVal, 'green',  verdictFor(sv.output),      baselineDays);
    this._statRowNextGen(body, t('rowCWrite'), stats.cacheCreate, maxVal, 'purple', verdictFor(sv.cacheCreate), baselineDays, cacheWriteTip(stats));
    this._statRowNextGen(body, t('rowCRead'),  stats.cacheRead,   maxVal, 'amber',  verdictFor(sv.cacheRead),   baselineDays);
  }

  // Deliberate copy of _statRow(), not the same function with a branch — keeps Classic's
  // _statRow() truly unmodified. Same label/value/log-scale-bar structure (no row restructure,
  // no extra height), plus an optional compact verdict glyph after the bar.
  _statRowNextGen(parent, label, value, max, color, verdict, baselineDays, tip) {
    const row = parent.createEl('div', { cls: 'au-stat-row au-stat-row-ng' });
    if (tip) row.title = tip;
    // Colour chip in front of the label (v2.0, from Björn's mockup). It carries the token
    // type's own colour, so the row says which type it is before the label is even read —
    // and it ties the row to the bar further right, which uses the same colour.
    row.createEl('span', { cls: `au-stat-chip au-bar-${color}` });
    row.createEl('span', { cls: 'au-stat-lbl', text: label });
    row.createEl('span', { cls: `au-stat-val au-text-${color}`, text: fmtTokens(value) });
    const wrap = row.createEl('div', { cls: 'au-mini-bar-wrap' });
    const bar  = wrap.createEl('div', { cls: `au-mini-bar au-bar-${color}` });
    const pct = (value > 0 && max > 0)
      ? (Math.log(1 + value) / Math.log(1 + max) * 100).toFixed(1)
      : 0;
    bar.style.width = pct + '%';
    // 'neutral' (no baseline yet, e.g. brand-new install) renders no glyph at all —
    // no basis to claim a verdict, better silent than a guess.
    if (verdict && verdict !== 'neutral') {
      const glyph = row.createEl('span', {
        cls:  `au-verdict au-verdict-${verdict}`,
        text: verdict === 'warn' ? '↑' : '●',
      });
      glyph.title = verdict === 'warn' ? t('verdictHigh', baselineDays) : t('verdictNormal', baselineDays);
    }
  }

  // 2x2 tile grid for 7 Days / N Days in NextGen mode (Björn, 28.08.2026 — these two periods
  // are read as "how am I trending", not "compare four token types", so a tile grid of summary
  // numbers says more at a glance than four raw bars). Same vocabulary as the Dashboard's
  // summary cards (Total/Calls/Active days/Avg per active day) so sidebar and Dashboard read
  // consistently — "active days" here means productive days, not calendar days, same principle
  // as everywhere else in the plugin since the 24.08.2026 active-day normalization.
  // KPI-card style (Björn, 01.09.2026, Nachschärfungsliste Punkt 6) — colored left border, bold
  // value, sparkline underneath, styled after the Dashboard's 5 KPI cards but using Obsidian
  // theme variables instead of the Dashboard's fixed dark-theme hex values (the Dashboard is a
  // standalone HTML file, the sidebar must keep working in any Obsidian theme). `series` is the
  // day-by-day data backing the sparklines — d.chart7 for the 7-Days section, d.periodSeries for
  // N-Days (see refresh()). `totalBadge` is optional and only ever passed for the 7-Days section's
  // Total Tokens tile (the community-requested outlier badge, reusing the same all-stored-days
  // baseline Today's spike badge already uses — see spikeRatioWeek in refresh()); N-Days
  // deliberately never gets one (its period is essentially the baseline itself, so the comparison
  // would say nothing).
  _renderPeriodTiles(parent, key, title, stats, periodDays, activeDays, series, totalBadge) {
    if (stats.count === 0) return;
    const { body } = this._makeSection(parent, key, title);
    const total = stats.billed || billedOf(stats);
    const avgPerActiveDay = activeDays > 0 ? Math.round(total / activeDays) : 0;
    const grid = body.createEl('div', { cls: 'au-tile-grid' });
    const totalSeries = (series || []).map(x => x.billed || 0);
    const callsSeries  = (series || []).map(x => x.reqs || 0);
    this._tileKpi(grid, {
      value: fmtTokens(total), label: t('tileTotal'), color: 'blue', badge: totalBadge,
      sparkline: sparklineSvgNG(totalSeries, 'var(--au-blue)'),
    });
    this._tileKpi(grid, {
      value: stats.count.toLocaleString('en-GB'), label: t('tileCalls'), color: 'green',
      sparkline: sparklineSvgNG(callsSeries, 'var(--au-green)'),
    });
    this._tileKpi(grid, {
      value: `${activeDays}/${periodDays}`, label: t('tileActiveDays'), color: 'purple',
      sparkline: sparkBarsSvg(callsSeries, 'var(--au-purple)'), // Balken-Histogramm, Björns Vorgabe
    });
    this._tileKpi(grid, {
      value: fmtTokens(avgPerActiveDay), label: t('tileAvgPerDay'), color: 'amber',
      sparkline: sparklineSvgNG(totalSeries, 'var(--au-amber)'), // gleiche Reihe wie Total Tokens, Björns Entscheidung
    });
  }

  _tileKpi(grid, { value, label, sparkline, color, badge }) {
    const tile = grid.createEl('div', { cls: 'au-tile au-tile-kpi' });
    tile.style.borderLeftColor = `var(--au-${color})`;
    tile.createEl('div', { cls: 'au-tile-lbl', text: label });
    tile.createEl('div', { cls: 'au-tile-val', text: value });
    if (sparkline) {
      const s = tile.createEl('div', { cls: 'au-tile-spark' });
      s.innerHTML = sparkline;
    }
    if (badge) {
      tile.createEl('span', { cls: `au-tile-badge au-verdict-${badge.verdict}`, text: badge.text });
    }
  }

  // ── Archive (v1.7) ───────────────────────────────────────────────
  // Writes a compact, human-readable daily summary to the vault — never the raw JSONL
  // transcripts. One file per calendar day, YAML frontmatter for machine-readable
  // aggregation (Obsidian's own metadataCache parses it, no custom parsing needed) plus
  // a small Markdown table for anyone who just opens the file to look.
  //
  // Backfills, not just "today": every refresh walks ALL days currently present in
  // entries30 (the live retentionDays read window), not only the current calendar day.
  // Any past day that doesn't have an archive file yet gets written. Today's file keeps
  // being recomputed and only overwritten if its content actually changed.
  //
  // 2.6: a past day is no longer final the moment its file exists. If the logs hold more
  // responses for that day than the file, the file is rewritten. Before 2.6 a day stayed
  // short for good when its last responses came after the last refresh of that day (for
  // example Obsidian already closed). Never the other way round: when Claude Code has started
  // deleting a day's logs, the live data for it is smaller and the archive file wins.
  // Dates are local calendar days (frontmatter `dateBasis: local`), see archiveDayTs().
  //
  // This covers two real gaps a "today only" version would have:
  //   - First install: the plugin's very first refresh archives whatever history is
  //     still on disk (up to retentionDays back), not just from that day forward.
  //   - Reopening after Obsidian was closed for a while: any day that happened in the
  //     meantime gets backfilled as long as Claude Code hasn't deleted its JSONL yet.
  // Only a day that Claude Code has already deleted before the plugin ever ran again
  // is unrecoverable — that's a hard physical limit, not a bug in this logic.
  async _archiveDays() {
    if (!this.data || this.plugin.settings.archiveEnabled === false) return;
    // Refreshes can overlap (button, interval, watcher). Two runs moving files at the same
    // time could step on each other during the 2.6 date migration, so one at a time.
    if (this._archiveBusy) return;
    this._archiveBusy = true;
    try {
      const entries = this.data.entries30 || [];
      if (entries.length === 0) return;

      const todayTs = dayStart(new Date());
      const byDay = new Map(); // dayTs -> entries[]
      for (const e of entries) {
        const dTs = entryDay(e);
        if (!byDay.has(dTs)) byDay.set(dTs, []);
        byDay.get(dTs).push(e);
      }

      const folder = (this.plugin.settings.archivePath || 'Token Usage Archive').trim();
      if (!this.plugin.app.vault.getAbstractFileByPath(folder)) {
        try { await this.plugin.app.vault.createFolder(folder); } catch (e) { /* race with a previous refresh, ignore */ }
      }

      // Under normal daily use exactly one new file is created per run (today's fresh
      // entry) — that's routine and stays silent. More than one means a real backfill
      // just happened: first install (existing history archived at once) or reopening
      // after a gap (missed days caught up). That's the moment worth telling the user
      // about, once, rather than a Notice popping up on every single day forever.
      let newlyArchived = 0;

      // One-shot runs per tag (v1.8, 2.1.0, 2.6). 2.6 moves the existing files to their local
      // date first (_migrateArchiveDates). The unconditional rewrite of every live day (v1.8
      // agent mode, 2.1.0 counting fixes) is only still owed by users who never ran 2.1.0. It is
      // limited to what byDay holds, so older files are never touched with half-known data.
      const doneTag      = this.plugin.settings.archiveRebuildDone;
      const migrateRun   = doneTag !== ARCHIVE_REBUILD_TAG;
      const forceRewrite = migrateRun && doneTag !== ARCHIVE_REBUILD_TAG_21;
      if (migrateRun) {
        const moved = await this._migrateArchiveDates(folder);
        if (moved > 0) new obsidian.Notice(t('archiveDatesFixed', moved));
      }

      // 2.7: limit details per day (hours, 5h windows, hits, official readings), see
      // archiveLimitDetails(). A window belongs to the day it opened; one that opened yesterday
      // can still be running, so yesterday is kept up to date like today.
      const limitFeed   = readRateLimitFeed(daysAgoTs(this.data.retentionDays || DEFAULT_RETENTION_DAYS));
      const limitDetail = archiveLimitDetails(entries, limitFeed, this.data.rateLimitEvents || []);
      const yesterdayTs = dayStart(new Date(todayTs - 12 * 3_600_000));

      // 2.7, phase 4: this device's project rows per day, see projArchiveLines(). Only with a
      // project folder set and a device ID. The tree is computed once per run and only when a day
      // needs its rows; today's rows at most every 10 minutes (a full refresh can come every minute
      // while Claude works, the tree costs about 65 ms on 20,000 responses).
      const roots    = (this.plugin.settings.projectFolders || []).filter(Boolean);
      const deviceId = roots.length ? deviceIdOf() : null;
      const rootsKey = JSON.stringify(roots);
      let perDay = null;
      const projRowsOf = (dTs) => {
        if (!perDay) {
          const tree = this._projectTree();
          perDay = tree && tree.perDay ? tree.perDay : new Map();
          this._projArchiveAt = Date.now();
        }
        return perDay.get(dTs) || [];
      };
      // Whether this device's rows of a day are rewritten. A day never shrinks: fewer responses in
      // the logs than the rows hold (logs partly deleted) keeps the rows. Otherwise rewritten when
      // missing, of an older version, written for other project folders, or holding fewer
      // responses than the logs.
      const projNeeded = (own, calls, isToday) => {
        if (!deviceId) return false;
        if (!own) return true;
        if (calls < own.calls) return false;
        const due = own.v < PROJ_ARCHIVE_VERSION || JSON.stringify(own.roots) !== rootsKey || calls > own.calls;
        if (due && isToday && perDay === null && this._projArchiveAt
          && Date.now() - this._projArchiveAt < PROJ_ARCHIVE_TODAY_MS && JSON.stringify(own.roots) === rootsKey) return false;
        return due;
      };

      for (const [dTs, dayEntries] of byDay) {
        const isToday  = dTs === todayTs;
        const dateStr  = localDateStr(dTs);
        const filePath = `${folder}/${dateStr}.md`;
        const existing = this.plugin.app.vault.getAbstractFileByPath(filePath);

        // Past day already archived: never rewritten with fewer responses than the file holds (logs
        // partly deleted by Claude Code, or another device archived more that day). Rewritten when
        // the logs hold more (heals days cut short before 2.6), and since 2.7 also with the same
        // number when the file has no limit details yet (backfill as long as the logs are complete)
        // or when it is yesterday (a 5h window may still be running past midnight).
        // Right after the migration the metadata cache may still describe the old contents, so
        // that run reads the files themselves.
        let full = true;
        if (existing && !isToday && !forceRewrite) {
          const archived = await this._archivedCalls(existing, !migrateRun);
          if (dayEntries.length < archived) full = false;
          else if (dayEntries.length === archived && dTs !== yesterdayTs
            && await this._hasLimitDetail(existing, !migrateRun)) full = false;
        }
        // 2.7: the project rows have their own rule (projNeeded). A day whose totals stay as they
        // are (another device wrote more that day, or the file is complete) still gets this
        // device's rows, spliced into the file without touching anything else in it.
        if (!full) {
          if (!deviceId) continue;
          const own = await this._projOwnMeta(existing, !migrateRun, deviceId);
          if (!projNeeded(own, dayEntries.length, isToday)) continue;
          const current = await this.plugin.app.vault.read(existing);
          const sec = projArchiveSection(current, deviceId);
          const next = projArchiveSplice(current, sec.others.concat(projArchiveLines(deviceId, roots, dayEntries.length, projRowsOf(dTs))));
          if (next !== current) await this.plugin.app.vault.modify(existing, next);
          continue;
        }

        const agg      = aggregate(dayEntries);
        const sessions = new Set(dayEntries.map(e => e.sessionId || 'unknown')).size;
        const modelCts = {};
        const modelTok = {}; // token volume per model — needed to redraw the daily chart from archived days alone
        // Vault/project breakdown (01.09.2026, two levels) — same rootLabel/projLabel keying as
        // _buildDayRange()'s live branch, so a vault's live and archived days merge into one row
        // instead of splitting once its data crosses the retention boundary.
        const rootTok = {};
        for (const e of dayEntries) {
          const f = modelFamily(e.model);
          modelCts[f] = (modelCts[f] || 0) + 1;
          modelTok[f] = (modelTok[f] || 0) + billedEntry(e);
          const rootLabel = vaultLabel(e.root);
          const projLabel = vaultLabel(e.cwd);
          const tok = e.usage.input_tokens + e.usage.output_tokens;
          if (!rootTok[rootLabel]) rootTok[rootLabel] = { total: 0, projects: {} };
          rootTok[rootLabel].total += tok;
          rootTok[rootLabel].projects[projLabel] = (rootTok[rootLabel].projects[projLabel] || 0) + tok;
        }
        let content = this._buildArchiveContent(dateStr, agg, sessions, modelCts, modelTok, rootTok,
          limitDetail.get(dTs) || { hours: {}, windows: [], hits: [], readings: [] });

        // 2.7: the byProject section survives the rewrite. Other devices' blocks are kept line for
        // line, this device's block is rewritten by projNeeded() or kept as it is.
        const current = existing ? await this.plugin.app.vault.read(existing) : '';
        const sec = projArchiveSection(current, deviceId);
        let ownLines = sec.ownLines;
        if (projNeeded(sec.own, dayEntries.length, isToday)) ownLines = projArchiveLines(deviceId, roots, dayEntries.length, projRowsOf(dTs));
        content = projArchiveSplice(content, sec.others.concat(ownLines));

        if (existing) {
          if (current !== content) await this.plugin.app.vault.modify(existing, content);
        } else {
          await this.plugin.app.vault.create(filePath, content);
          newlyArchived++;
        }
      }

      if (newlyArchived > 1) new obsidian.Notice(t('archiveBackfilled', newlyArchived));

      // 2.7: lossless copy of the official readings into the vault, see _backupFeed().
      // Own try: a failed copy must not keep the archive run from finishing.
      try { await this._backupFeed(folder); } catch (e) { console.error('Token Usage feed backup error:', e); }

      // Mark the run as done only after the loop actually completed. On an exception we fall
      // into catch below without setting the flag, so the next refresh simply tries again rather
      // than leaving the archive half-migrated (the migration itself is safe to repeat).
      if (migrateRun) {
        this.plugin.settings.archiveRebuildDone = ARCHIVE_REBUILD_TAG;
        await this.plugin.saveSettings();
      }
    } catch (e) {
      console.error('Token Usage archive error:', e);
    } finally {
      this._archiveBusy = false;
    }
  }

  // Number of responses an archive file holds (2.6). The metadata cache is free, but it can
  // lag behind a write, so the migration run and any file without parsed frontmatter fall back
  // to reading the file.
  async _archivedCalls(file, trustCache) {
    if (trustCache) {
      const fc = this.plugin.app.metadataCache.getFileCache(file);
      const fm = fc && fc.frontmatter;
      if (fm && typeof fm.calls === 'number') return fm.calls;
    }
    const text = await this.plugin.app.vault.read(file);
    const m = /^calls:[ \t]*(\d+)[ \t]*\r?$/m.exec(text);
    return m ? Number(m[1]) : 0;
  }

  // Whether an archive file already carries the limit details of this plugin version (2.7).
  async _hasLimitDetail(file, trustCache) {
    if (trustCache) {
      const fc = this.plugin.app.metadataCache.getFileCache(file);
      const fm = fc && fc.frontmatter;
      if (fm && typeof fm.limitDetail === 'number') return fm.limitDetail >= LIMIT_DETAIL_VERSION;
    }
    const text = await this.plugin.app.vault.read(file);
    const m = /^limitDetail:[ \t]*(\d+)[ \t]*\r?$/m.exec(text);
    return !!m && Number(m[1]) >= LIMIT_DETAIL_VERSION;
  }

  // This device's project block in an archive file (2.7): { v, calls, roots } or null. Same cache
  // rule as _archivedCalls(): the file itself is read when the cache has no frontmatter for it.
  async _projOwnMeta(file, trustCache, deviceId) {
    if (trustCache) {
      const fc = this.plugin.app.metadataCache.getFileCache(file);
      const fm = fc && fc.frontmatter;
      if (fm) {
        const b = fm.byProject && typeof fm.byProject === 'object' ? fm.byProject[deviceId] : null;
        if (!b || typeof b !== 'object') return null;
        let roots = b.roots;
        if (typeof roots === 'string') { try { roots = JSON.parse(roots); } catch (e) { roots = null; } }
        return { v: Number(b.v) || 0, calls: Number(b.calls) || 0, roots: Array.isArray(roots) ? roots : null };
      }
    }
    return projArchiveSection(await this.plugin.app.vault.read(file), deviceId).own;
  }

  // Project rows of archived days strictly before `beforeTs` (2.7, for the Projects tab): one entry
  // per day, { ts, devices: { <id>: { calls, roots, nodes } } }. Every device's block is returned;
  // which ones are shown (this device, or all added up, issue #4) is decided by the caller. Like
  // _readArchiveDays(), a sync conflict copy of a day only counts when the regular file is missing.
  _readArchiveProjects(beforeTs) {
    const folder = (this.plugin.settings.archivePath || 'Token Usage Archive').trim();
    const folderFile = this.plugin.app.vault.getAbstractFileByPath(folder);
    if (!folderFile || !folderFile.children) return [];
    const byTs = new Map();
    for (const file of folderFile.children) {
      if (!file.path || !file.path.endsWith('.md')) continue;
      const fm = this.plugin.app.metadataCache.getFileCache(file)?.frontmatter;
      if (!fm || !fm.date || !fm.byProject || typeof fm.byProject !== 'object') continue;
      const dTs = archiveDayTs(fm.date, fm.dateBasis === 'local');
      if (dTs == null || dTs >= beforeTs) continue;
      const devices = {};
      for (const [id, b] of Object.entries(fm.byProject)) {
        if (!b || typeof b !== 'object' || !Array.isArray(b.nodes)) continue; // not a device block
        const nodes = b.nodes.filter(n => n && typeof n === 'object' && typeof n.kind === 'string');
        devices[id] = { calls: Number(b.calls) || 0, roots: Array.isArray(b.roots) ? b.roots : [], nodes };
      }
      if (!Object.keys(devices).length) continue;
      const regular = file.path.split('/').pop() === `${archiveDateStr(fm.date)}.md`;
      const prev = byTs.get(dTs);
      if (!prev || (regular && !prev.regular)) byTs.set(dTs, { day: { ts: dTs, devices }, regular });
    }
    return [...byTs.values()].map(x => x.day).sort((a, b) => a.ts - b.ts);
  }

  // Lossless copy of the feed (~/.claude/ratelimit-log.jsonl) into the vault (2.7, Björn
  // 09.12.2026). The feed is the only record of Anthropic's own percentages; it lives outside the
  // vault, so no sync or backup ever saw it. Every line is copied unchanged, one file per month and
  // device (<archive>/Limits/feed-YYYY-MM-<device>.jsonl), so two devices syncing the same vault
  // never write into the same file. Append only: a line already in the vault is not written again,
  // nothing in the vault is ever removed, even if the feed file shrinks or is deleted. Test lines
  // (session "test") stay out.
  async _backupFeed(folder) {
    let raw;
    try {
      if (!fs.existsSync(RATELIMIT_FEED_PATH)) return;
      raw = fs.readFileSync(RATELIMIT_FEED_PATH, 'utf8');
    } catch (e) { return; }
    if (raw === this._feedBackupRaw) return; // unchanged since the last run
    const vault = this.plugin.app.vault;
    // 2.7: files are named after the random device ID (issue #4: never the computer's name). No
    // ID: no copy in this run, the next run tries again.
    const device = deviceIdOf();
    if (!device) return;
    const byMonth = new Map();
    for (const line of raw.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      let o;
      try { o = JSON.parse(s); } catch (e) { continue; }
      if (!o || typeof o.ts !== 'number' || o.session === 'test') continue;
      const m = localDateStr(o.ts).slice(0, 7);
      if (!byMonth.has(m)) byMonth.set(m, []);
      byMonth.get(m).push(s);
    }
    if (byMonth.size === 0) { this._feedBackupRaw = raw; return; }
    const sub = `${folder}/Limits`;
    if (!vault.getAbstractFileByPath(sub)) {
      try { await vault.createFolder(sub); } catch (e) { /* race with a previous run, ignore */ }
    }
    for (const [m, lines] of byMonth) {
      const p = `${sub}/feed-${m}-${device}.jsonl`;
      const f = vault.getAbstractFileByPath(p);
      const cur = f ? await vault.read(f) : '';
      const have = new Set(cur.split('\n').map(x => x.trim()).filter(Boolean));
      const add = [];
      for (const s of lines) if (!have.has(s)) { have.add(s); add.push(s); }
      if (add.length === 0) continue;
      const text = cur + (cur && !cur.endsWith('\n') ? '\n' : '') + add.join('\n') + '\n';
      if (f) await vault.modify(f, text);
      else await vault.create(p, text);
    }
    this._feedBackupRaw = raw;
  }

  // One-time move of the archive files to the local day they really hold (2.6). Before 2.6 a
  // file was named after the UTC date of local midnight, so east of UTC (Europe, Asia) every
  // file carried the date of the day before. Each file not yet marked `dateBasis: local` gets
  // the right date in name, frontmatter and heading, and the marker. West of UTC and at UTC
  // the date stays and only the marker is added. Only the plugin's own files are touched
  // (tags: [token-usage-archive]), and only those named exactly after their date. Copies a sync
  // service made when two devices wrote the same day (seen in the wild: "2026-11-05-BOLSurface.md"
  // from OneDrive) stay as they are; _readArchiveDays() prefers the regular file for that day.
  // Returns how many files moved to another date.
  async _migrateArchiveDates(folder) {
    const vault = this.plugin.app.vault;
    const folderFile = vault.getAbstractFileByPath(folder);
    if (!folderFile || !folderFile.children) return 0;

    const plan = [];
    for (const file of folderFile.children.slice()) {
      if (!file.path || !file.path.endsWith('.md')) continue;
      const text = await vault.read(file);
      if (!/^tags: \[token-usage-archive\][ \t]*\r?$/m.test(text)) continue;
      if (/^dateBasis:[ \t]*local[ \t]*\r?$/m.test(text)) continue;
      const m = /^date: (\d{4}-\d{2}-\d{2})[ \t]*$/m.exec(text);
      if (!m || file.path.split('/').pop() !== `${m[1]}.md`) continue;
      const dayTs = archiveDayTs(m[1], false);
      if (dayTs == null) continue;
      const to = localDateStr(dayTs);
      const newText = text
        .replace(/^date: \d{4}-\d{2}-\d{2}[ \t]*$/m, `date: ${to}\ndateBasis: local`)
        // Files written up to 2.6.1 have a dash in the heading, newer ones a colon. Both are read.
        .replace(new RegExp(`^# Token Usage(?: \\u2014|:) ${m[1]}`, 'm'), `# Token Usage: ${to}`);
      plan.push({ file, from: m[1], to, newText });
    }

    // Newest first. East of UTC each file moves one day forward, onto the path of the next newer
    // file, which by then has already been moved on. An interruption at any point loses nothing:
    // whatever is not moved yet is still unmarked and the next run picks it up again.
    plan.sort((a, b) => b.from.localeCompare(a.from));
    let moved = 0;
    for (const p of plan) {
      const target = `${folder}/${p.to}.md`;
      const existing = vault.getAbstractFileByPath(target);
      if (existing) await vault.modify(existing, p.newText);
      else await vault.create(target, p.newText);
      if (p.to !== p.from) moved++;
    }
    // The oldest file of every run of consecutive days is left behind with its contents already
    // copied one day on. It goes to the trash (Obsidian's setting decides which one).
    const targets = new Set(plan.map(p => p.to));
    for (const p of plan) {
      if (p.to === p.from || targets.has(p.from)) continue;
      const fileManager = this.plugin.app.fileManager;
      if (fileManager && typeof fileManager.trashFile === 'function') await fileManager.trashFile(p.file);
      else await vault.trash(p.file, true);
    }
    return moved;
  }

  _buildArchiveContent(dateStr, agg, sessions, modelCts, modelTok, rootTok, lim) {
    const calls = agg.count;
    const lines = [];
    lines.push('---');
    lines.push('tags: [token-usage-archive]');
    lines.push(`date: ${dateStr}`);
    lines.push('dateBasis: local'); // 2.6: date is the local calendar day, see archiveDayTs()
    lines.push(`input: ${agg.input}`);
    lines.push(`output: ${agg.output}`);
    lines.push(`cacheCreate: ${agg.cacheCreate}`);
    lines.push(`cacheRead: ${agg.cacheRead}`);
    // 2.7: the 1h/5m split of cache writes (0 in logs that predate it).
    lines.push(`cacheCreate1h: ${agg.cacheCreate1h || 0}`);
    lines.push(`cacheCreate5m: ${agg.cacheCreate5m || 0}`);
    lines.push(`calls: ${calls}`);
    lines.push(`sessions: ${sessions}`);
    lines.push('models:');
    for (const [name, count] of Object.entries(modelCts).sort((a, b) => b[1] - a[1])) {
      lines.push(`  ${name}: ${count}`);
    }
    // Token volume per model — separate from call counts above, needed so the dashboard's
    // daily stacked-by-model chart can be redrawn from archived days without raw entries.
    lines.push('modelTokens:');
    for (const [name, tok] of Object.entries(modelTok || {}).sort((a, b) => b[1] - a[1])) {
      lines.push(`  ${name}: ${tok}`);
    }
    // Vault/project breakdown (01.09.2026, two levels) — rootTok is already keyed by display
    // label (see _archiveDays()), so archive files stay compact and human-readable instead of
    // full Windows paths as YAML keys. Quoted defensively since vault/project folder names are
    // arbitrary user text, unlike the fixed Haiku/Sonnet/Opus/Fable/Other enum above. Nested one
    // level deeper than modelTokens: root -> { project -> tokens } — see _computeProjectOverview()
    // for how the Dashboard/export reduce this back into a root-level total plus a project detail
    // breakdown.
    lines.push('byRoot:');
    for (const [rootLabel, data] of Object.entries(rootTok || {}).sort((a, b) => b[1].total - a[1].total)) {
      lines.push(`  "${rootLabel.replace(/"/g, '\\"')}":`);
      for (const [projLabel, tok] of Object.entries(data.projects || {}).sort((a, b) => b[1] - a[1])) {
        lines.push(`    "${projLabel.replace(/"/g, '\\"')}": ${tok}`);
      }
    }
    // 2.7: limit details, see archiveLimitDetails(). Each item is written as JSON, which is valid
    // YAML flow syntax, so quoting of times and labels never depends on hand-written rules.
    if (lim) {
      lines.push(`limitDetail: ${LIMIT_DETAIL_VERSION}`);
      lines.push('hours:');
      for (const h of Object.keys(lim.hours).sort()) lines.push(`  "${h}": ${JSON.stringify(lim.hours[h])}`);
      lines.push('windows5h:');
      for (const w of lim.windows) lines.push(`  - ${JSON.stringify(w)}`);
      lines.push('limitHits:');
      for (const h of lim.hits) lines.push(`  - ${JSON.stringify(h)}`);
      lines.push('limitReadings:');
      for (const r of lim.readings) lines.push(`  - ${JSON.stringify(r)}`);
    }
    lines.push('---');
    lines.push('');
    lines.push(`# Token Usage: ${dateStr}`);
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('|---|---|');
    lines.push(`| Input | ${fmtTokens(agg.input)} |`);
    lines.push(`| Output | ${fmtTokens(agg.output)} |`);
    lines.push(`| Cache Write | ${fmtTokens(agg.cacheCreate)} |`);
    lines.push(`| Cache Read | ${fmtTokens(agg.cacheRead)} |`);
    lines.push(`| API Calls | ${calls.toLocaleString('en-GB')} |`);
    lines.push(`| Sessions | ${sessions} |`);
    lines.push('');
    lines.push('**Models:**');
    lines.push('');
    lines.push('| Model | Calls | % |');
    lines.push('|---|---|---|');
    for (const [name, count] of Object.entries(modelCts).sort((a, b) => b[1] - a[1])) {
      const pct = calls > 0 ? Math.round(count / calls * 100) : 0;
      lines.push(`| ${name} | ${count.toLocaleString('en-GB')} | ${pct}% |`);
    }
    lines.push('');
    // 2.7: readable view of the limit details. The frontmatter above stays the full record.
    if (lim && (lim.windows.length || lim.hits.length)) {
      const hm = (iso) => iso ? iso.slice(11, 16) : '';
      lines.push('**5h windows opened this day:**');
      lines.push('');
      lines.push('| Opened | Resets | Input + Output | Cache Read | Calls | Anthropic (last reading) | Limit hit |');
      lines.push('|---|---|---|---|---|---|---|');
      for (const w of lim.windows) {
        const reading = w.readings ? `${w.lastPct}% at ${hm(w.lastAt)}` : '';
        lines.push(`| ${hm(w.start)}${w.official ? '' : ' *'} | ${hm(w.end)} | ${fmtTokens(w.input + w.output)} | ${fmtTokens(w.cacheRead)} | ${w.calls} | ${reading} | ${w.hitAt ? hm(w.hitAt) : ''} |`);
      }
      lines.push('');
      if (lim.windows.some(w => !w.official)) {
        lines.push('\\* Opening time rebuilt from the logs, no official reading for this window.');
        lines.push('');
      }
      if (lim.hits.length) {
        lines.push(`**Limit hits:** ${lim.hits.map(h => `${hm(h.at)} (${h.type === 'weekly' ? 'weekly' : '5h'})`).join(', ')}`);
        lines.push('');
      }
    }
    return lines.join('\n');
  }

  _readArchiveDays(beforeTs) {
    // Reads pre-aggregated daily archive files strictly before `beforeTs` (days no longer
    // covered by live JSONL). Returns objects shaped exactly like the live day-bucket
    // objects built in _buildDayRange(), so both sources merge into one flat array.
    const folder = (this.plugin.settings.archivePath || 'Token Usage Archive').trim();
    const folderFile = this.plugin.app.vault.getAbstractFileByPath(folder);
    if (!folderFile || !folderFile.children) return [];

    const byTs = new Map(); // dayTs -> { day, regular }
    for (const file of folderFile.children) {
      if (!file.path || !file.path.endsWith('.md')) continue;
      const cache = this.plugin.app.metadataCache.getFileCache(file);
      const fm = cache && cache.frontmatter;
      if (!fm || !fm.date) continue;
      // 2.6: before, new Date(fm.date) read the date as UTC midnight, the day before west of UTC.
      const dTs = archiveDayTs(fm.date, fm.dateBasis === 'local');
      if (dTs == null || dTs >= beforeTs) continue; // still covered by live data — avoid double counting
      const mt = fm.modelTokens || {};
      // byRoot (01.09.2026, two levels): old archive files predating this feature, or the very
      // short-lived flat byProject: format from earlier today, simply have fm.byRoot ===
      // undefined here — safely defaulted to {}, no migration needed (a past day's file is never
      // rewritten once created; today's file self-heals to the new format on the next refresh).
      // YAML gives us the raw { root: { project: tokens } } shape; normalize it to the same
      // { root: { total, projects } } shape _buildDayRange()'s live branch produces, so both
      // sources are interchangeable for _computeProjectOverview() and the client-side matrix.
      const rawByRoot = fm.byRoot || {};
      const br = {};
      for (const [rootLabel, projMap] of Object.entries(rawByRoot)) {
        const projects = projMap && typeof projMap === 'object' ? projMap : {};
        const total = Object.values(projects).reduce((s, v) => s + (typeof v === 'number' ? v : 0), 0);
        br[rootLabel] = { total, projects };
      }
      const day = {
        ts:    dTs,
        label: fmtDate(dTs, 'short'),
        Haiku:  mt.Haiku  || 0,
        Sonnet: mt.Sonnet || 0,
        Opus:   mt.Opus   || 0,
        Fable:  mt.Fable  || 0,
        Other:  mt.Other  || 0,
        input:       fm.input  || 0,
        output:      fm.output || 0,
        total:       billedOf(fm),
        billed:      billedOf(fm),
        reqs:        fm.calls || 0,
        cacheCreate: fm.cacheCreate || 0,
        cacheRead:   fm.cacheRead || 0,
        byRoot:      br,
      };
      // 2.6: one entry per day. When a sync service has left a second copy of a day (two devices
      // writing the same vault, e.g. "2026-11-05-BOLSurface.md"), the file named exactly after its
      // date wins. Before, both were returned and whichever came last silently took over.
      const regular = file.path.split('/').pop() === `${archiveDateStr(fm.date)}.md`;
      const prev = byTs.get(dTs);
      if (!prev || (regular && !prev.regular)) byTs.set(dTs, { day, regular });
    }
    return [...byTs.values()].map(x => x.day);
  }

  // Limits tab of the Dashboard (2.7, Björn 09.12. and 14.12.2026). One entry per day with the
  // limit details: hours, 5h windows, hits, official readings. Days the logs still cover come from
  // archiveLimitDetails() on the live data, the same function the archive is written with, so both
  // sources look alike. A day the archive holds more responses for (logs partly deleted) comes
  // from the archive, the same "a day never shrinks" rule as _buildDaysBetween(). Days archived
  // before 2.7, or after their logs were gone, carry totals only (detail: false). Percentages in
  // here are Anthropic's readings with their time, nothing is estimated.
  _limitsPayload() {
    const d = this.data || {};
    const retentionDays = d.retentionDays || DEFAULT_RETENTION_DAYS;
    const liveFloorTs = daysAgoTs(retentionDays);
    const todayTs = dayStart(new Date());
    const callsOf = (hours) => Object.values(hours || {}).reduce((s, b) => s + ((b && b.calls) || 0), 0);
    const arr = (v) => (Array.isArray(v) ? v : []);
    const days = new Map(); // dayTs -> { day, regular }

    const folder = (this.plugin.settings.archivePath || 'Token Usage Archive').trim();
    const folderFile = this.plugin.app.vault.getAbstractFileByPath(folder);
    if (folderFile && folderFile.children) {
      for (const file of folderFile.children) {
        if (!file.path || !file.path.endsWith('.md')) continue;
        const cache = this.plugin.app.metadataCache.getFileCache(file);
        const fm = cache && cache.frontmatter;
        if (!fm || !fm.date) continue;
        const dTs = archiveDayTs(fm.date, fm.dateBasis === 'local');
        if (dTs == null) continue;
        const day = { ts: dTs, date: localDateStr(dTs), calls: fm.calls || 0, detail: false };
        if (typeof fm.limitDetail === 'number' && fm.limitDetail >= 1) {
          day.detail   = true;
          day.hours    = fm.hours && typeof fm.hours === 'object' ? fm.hours : {};
          day.windows  = arr(fm.windows5h);
          day.hits     = arr(fm.limitHits);
          day.readings = arr(fm.limitReadings);
        }
        // Same rule as _readArchiveDays(): the file named exactly after its date beats a sync copy.
        const regular = file.path.split('/').pop() === `${archiveDateStr(fm.date)}.md`;
        const prev = days.get(dTs);
        if (!prev || (regular && !prev.regular)) days.set(dTs, { day, regular });
      }
    }

    const live = archiveLimitDetails(d.entries30 || [], readRateLimitFeed(liveFloorTs), d.rateLimitEvents || []);
    for (const [dTs, lim] of live) {
      if (dTs < liveFloorTs || dTs > todayTs) continue;
      const calls = callsOf(lim.hours);
      const a = days.get(dTs);
      if (a && a.day.detail && a.day.calls > calls) continue;
      days.set(dTs, { day: { ts: dTs, date: localDateStr(dTs), calls, detail: true,
        hours: lim.hours, windows: lim.windows, hits: lim.hits, readings: lim.readings }, regular: true });
    }

    const limFolder = this.plugin.app.vault.getAbstractFileByPath(`${folder}/Limits`);
    const feedFiles = limFolder && limFolder.children
      ? limFolder.children.filter(f => f.name && f.name.endsWith('.jsonl'))
        .map(f => ({ name: f.name, kb: Math.max(1, Math.round(((f.stat && f.stat.size) || 0) / 1024)) }))
        .sort((a, b) => a.name.localeCompare(b.name))
      : [];

    return {
      tage: [...days.values()].map(x => x.day).sort((a, b) => a.ts - b.ts)
        .map(x => { const { ts, ...rest } = x; return rest; }),
      feedFiles, archiv: folder, archiveOn: this.plugin.settings.archiveEnabled !== false,
      today: localDateStr(todayTs), liveFrom: localDateStr(liveFloorTs), now: Date.now(),
    };
  }

  // Tokens since recording began (2.6, Björn 03.11.2026). Same two sources as _buildDaysBetween():
  // the live logs for the days Claude Code still keeps, the daily archive for everything older.
  // Recording begins on the first day either source has data for. The total can only reach back as
  // far as those two sources do; the Dashboard says so next to it. Sums _buildDaysBetween(), so a
  // day counts exactly as in every chart and report. `untilDayTs` (optional, check scripts only)
  // ends the range before that local day.
  _lifetimeTotals(untilDayTs) {
    const d = this.data || {};
    const retentionDays = d.retentionDays || 30;
    const r = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, calls: 0 };
    let firstTs = null;
    for (const a of this._readArchiveDays(Infinity)) {
      if (a.reqs > 0 && (firstTs === null || a.ts < firstTs)) firstTs = a.ts;
    }
    for (const e of (d.entries30 || [])) {
      const day = entryDay(e);
      if (firstTs === null || day < firstTs) firstTs = day;
    }
    const base = { firstTs: null, activeDays: 0, retentionDays, archiveEnabled: this.plugin.settings.archiveEnabled !== false };
    if (firstTs === null) return Object.assign(r, base, { total: 0, counted: 0 });
    const endTs = untilDayTs != null ? untilDayTs - 1 : Date.now();
    let activeDays = 0;
    for (const day of this._buildDaysBetween(firstTs, endTs)) {
      if (!day.reqs) continue;
      r.input += day.input || 0; r.output += day.output || 0;
      r.cacheCreate += day.cacheCreate || 0; r.cacheRead += day.cacheRead || 0;
      r.calls += day.reqs; activeDays++;
    }
    return Object.assign(r, base, {
      total:   r.input + r.output + r.cacheCreate + r.cacheRead,
      counted: r.input + r.output,
      firstTs, activeDays,
    });
  }

  _buildDayRange(totalDays) {
    // Thin wrapper — the contiguous "last N days ending today" range every caller used to
    // get directly. Actual live+archive merge logic now lives in _buildDaysBetween() so the
    // NextGen calendar can request arbitrary month windows without duplicating it.
    return this._buildDaysBetween(daysAgoTs(totalDays - 1), daysAgoTs(0));
  }

  _buildDaysBetween(fromTs, toTs) {
    // Unified day series spanning [dayStart(fromTs) .. dayStart(toTs)] inclusive, ascending
    // (v1.7 reporting switch) — live JSONL for days still within retentionDays, pre-aggregated
    // archive files for everything older. A day with neither is a real gap (Claude Code already
    // deleted it before the plugin ever archived it) and shows as zero rather than being
    // skipped, so the chart's x-axis stays continuous.
    const d = this.data;
    const entries       = d.entries30 || [];
    const retentionDays = d.retentionDays || 30;
    const liveFloorTs   = daysAgoTs(retentionDays);

    // 2.6: all archive days, not only those before the live window. Inside the window the logs
    // stay the source, unless the archive holds more responses for a day than the logs do. That
    // happens when Claude Code has already deleted part of a day (the oldest day of the window),
    // or when a session file vanished early (seen 23.10.2026: archive 43 responses, logs none).
    // Same rule as _archiveDays(): a day never shrinks.
    const archiveByTs = new Map(this._readArchiveDays(Infinity).map(a => [a.ts, a]));

    // Group live entries by calendar day once — O(N) — instead of filtering the whole
    // array per day (O(days × N)). Matters now that refresh() calls this on every tick
    // (for the sidebar's period total), not just on manual Dashboard/Report generation.
    const liveByDay = new Map();
    for (const e of entries) {
      const dTs = entryDay(e);
      if (dTs < liveFloorTs) continue;
      if (!liveByDay.has(dTs)) liveByDay.set(dTs, []);
      liveByDay.get(dTs).push(e);
    }

    const out = [];
    // Cursor at local midnight, advanced with setDate(+1) so it stays on local midnight
    // across DST boundaries (same guarantee daysAgoTs() gave the old index loop).
    const cursor = new Date(dayStart(fromTs));
    const endTs  = dayStart(toTs);
    while (cursor.getTime() <= endTs) {
      const from = cursor.getTime();
      cursor.setDate(cursor.getDate() + 1);
      if (from < liveFloorTs) {
        out.push(archiveByTs.get(from) || {
          ts: from,
          label: fmtDate(from, 'short'),
          Haiku: 0, Sonnet: 0, Opus: 0, Fable: 0, Other: 0,
          input: 0, output: 0, total: 0, reqs: 0, cacheCreate: 0, cacheRead: 0,
          byRoot: {},
        });
        continue;
      }
      const dayE = liveByDay.get(from) || [];
      const byM  = { Haiku: 0, Sonnet: 0, Opus: 0, Fable: 0, Other: 0 };
      // Vault/project breakdown (01.09.2026, revised to two levels) — byRoot[rootLabel] = { total,
      // projects: { projLabel: tokens } }. rootLabel = vaultLabel(e.root) (stable session-start
      // anchor, see parseUsageFromFile()), projLabel = vaultLabel(e.cwd) (can drift within a
      // session). Same key type the archive branch above already uses (_buildArchiveContent()),
      // so a vault's live and archived days merge into one row in _computeProjectOverview()
      // instead of splitting.
      const byRoot = {};
      let input = 0, output = 0, reqs = 0, cacheCreate = 0, cacheRead = 0;
      for (const e of dayE) {
        const f = modelFamily(e.model);
        byM[f]      += billedEntry(e);
        input       += e.usage.input_tokens  || 0;
        output      += e.usage.output_tokens || 0;
        cacheCreate += e.usage.cache_creation_input_tokens || 0;
        cacheRead   += e.usage.cache_read_input_tokens     || 0;
        reqs++;
        const rootLabel = vaultLabel(e.root);
        const projLabel = vaultLabel(e.cwd);
        const tok = billedEntry(e);
        if (!byRoot[rootLabel]) byRoot[rootLabel] = { total: 0, projects: {} };
        byRoot[rootLabel].total += tok;
        byRoot[rootLabel].projects[projLabel] = (byRoot[rootLabel].projects[projLabel] || 0) + tok;
      }
      const archived = archiveByTs.get(from);
      if (archived && archived.reqs > reqs) { out.push(archived); continue; }
      out.push({
        ts: from,
        label: fmtDate(from, 'short'),
        ...byM, total: Object.values(byM).reduce((a, b) => a + b, 0),
        billed: billedOf({ input, output, cacheCreate, cacheRead }),
        input, output, reqs, cacheCreate, cacheRead,
        byRoot,
      });
    }
    return out;
  }

  // NextGen calendar (v1.8) — always a fixed 6×7 = 42-cell grid, Monday-first. Cells outside
  // the target month are filled from the adjacent months and flagged `outside`, so the grid
  // height never changes between months regardless of length or start weekday. Reuses
  // _buildDaysBetween() (no second copy of the live+archive merge).
  _buildMonthDays(year, month) {
    const first = new Date(year, month, 1);
    const startDow = (first.getDay() + 6) % 7; // 0 = Monday .. 6 = Sunday
    const gridStart = new Date(year, month, 1 - startDow);
    const gridEnd   = new Date(gridStart); gridEnd.setDate(gridEnd.getDate() + 41);
    const todayTs   = dayStart(new Date());
    return this._buildDaysBetween(dayStart(gridStart), dayStart(gridEnd)).map(day => {
      const dt = new Date(day.ts);
      return {
        ...day,
        dom:      dt.getDate(),
        outside:  dt.getMonth() !== month,
        isToday:  day.ts === todayTs,
        isFuture: day.ts > todayTs,
      };
    });
  }

  // Vault/project overview (01.09.2026) — reduces a _buildDayRange() series (each day already
  // carrying byProject, raw-cwd-keyed) into one row per vault. Shared by the Dashboard's Projects
  // tab and the Vault_Token_Usage_Projects.md export so the two numbers can never drift apart —
  // same reasoning as _buildReportPayload() existing purely to keep the Reports tab and the main
  // report in sync.
  // Two levels (01.09.2026, revised): each returned row is a Vault/Root, with a nested `projects`
  // array for the sub-folder detail (used only by the Vault_Token_Usage_Projects.md export — the
  // Dashboard deliberately ignores `projects` and shows Root rows only, see renderProjects()).
  _computeProjectOverview(allDays) {
    const acc = {}; // rootLabel -> { label, tokens, activeDays, firstTs, lastTs, projects: { projLabel -> tokens } }
    for (const day of allDays) {
      for (const [rootLabel, data] of Object.entries(day.byRoot || {})) {
        if (!acc[rootLabel]) acc[rootLabel] = { label: rootLabel, tokens: 0, activeDays: 0, firstTs: day.ts, lastTs: day.ts, projects: {} };
        const a = acc[rootLabel];
        a.tokens += data.total || 0;
        a.activeDays++;
        if (day.ts < a.firstTs) a.firstTs = day.ts;
        if (day.ts > a.lastTs) a.lastTs = day.ts;
        for (const [projLabel, tok] of Object.entries(data.projects || {})) {
          a.projects[projLabel] = (a.projects[projLabel] || 0) + tok;
        }
      }
    }
    const roots = Object.values(acc);
    const grand = roots.reduce((s, r) => s + r.tokens, 0);
    return roots.map(r => ({
      ...r,
      pct: grand > 0 ? Math.round(r.tokens / grand * 100) : 0,
      // The sub-project entry whose label exactly matches the root's own label represents
      // "activity directly at the root, no subfolder drift" — it's already fully counted in the
      // root row itself, so it's dropped here to avoid a redundant duplicate detail line.
      projects: Object.entries(r.projects)
        .filter(([label]) => label !== r.label)
        .map(([label, tokens]) => ({ label, tokens, pct: r.tokens > 0 ? Math.round(tokens / r.tokens * 100) : 0 }))
        .sort((a, b) => b.tokens - a.tokens),
    })).sort((a, b) => b.tokens - a.tokens);
  }

  // ── Report ────────────────────────────────────────────────────
  async _generateReport() {
    if (!this.data) { new obsidian.Notice(t('noData')); return; }
    const content    = this._buildReportContent();
    const reportPath = (this.plugin.settings.reportPath || 'Token Usage Report.md').trim();
    try {
      const existing = this.plugin.app.vault.getAbstractFileByPath(reportPath);
      if (existing) await this.plugin.app.vault.modify(existing, content);
      else          await this.plugin.app.vault.create(reportPath, content);
      const file = this.plugin.app.vault.getAbstractFileByPath(reportPath);
      if (file) await this.plugin.app.workspace.getLeaf(true).openFile(file);
      new obsidian.Notice(t('reportCreated'));
    } catch(e) {
      new obsidian.Notice(t('reportFailed') + e.message);
    }
  }

  _buildReportContent() {
    const d   = this.data;
    const now = d.updatedAt;
    // 3.0.1 (issue #5): the frontmatter `updated` is ISO, whatever the date format setting says. Up to
    // 3.0.0 it was 30/12/2026, 10:27:11, which Obsidian shows as 20 December 2030 in a Date property.
    const tsShown = fmtDateTime(now, 'full');
    const fmt = (n) => fmtTokens(n);
    const lines = [];

    lines.push('---');
    lines.push('tags: [plugin, token-usage, report]');
    lines.push(`date: ${localDateStr(now)}`);
    lines.push(`updated: ${localDateTimeStr(now)}`);
    lines.push('---', '', '# Token Usage Report', '');
    lines.push(`> Created by Token Usage Plugin v${this.plugin.manifest.version} on ${tsShown}`, '');

    if (d.lastAction) {
      const la = d.lastAction;
      lines.push('## Last Action', '');
      lines.push('| | |', '|---|---|');
      lines.push(`| Model | \`${la.model}\` |`);
      lines.push(`| Timestamp | ${fmtDateTime(la.timestamp, 'full')} |`);
      lines.push(`| Input | ${fmt(la.usage.input_tokens)} |`);
      lines.push(`| Output | ${fmt(la.usage.output_tokens)} |`);
      lines.push(`| Cache Write | ${fmt(la.usage.cache_creation_input_tokens)} |`);
      lines.push(`| Cache Read | ${fmt(la.usage.cache_read_input_tokens)} |`, '');
    }

    const w = d.window5h;
    lines.push('## 5h Window', '');
    if (w.agg.count > 0) {
      lines.push('| | |', '|---|---|');
      lines.push(`| Input | ${fmt(w.agg.input)} |`);
      lines.push(`| Output | ${fmt(w.agg.output)} |`);
      lines.push(`| Cache Write | ${fmt(w.agg.cacheCreate)} |`);
      lines.push(`| Cache Read | ${fmt(w.agg.cacheRead)} |`);
      lines.push(`| Total (In+Out) | ${fmt(w.total)} |`);
      if (w.oldest) {
        const msLeft = Math.max(0, w.oldest + 5 * 3_600_000 - Date.now());
        lines.push(`| Window resets in | ${fmtDuration(msLeft)} |`);
      }
    } else { lines.push('No activity in the last 5 hours.'); }
    lines.push('');

    const addPeriod = (title, stats) => {
      if (stats.count === 0) return;
      lines.push(`## ${title}`, '', '| | |', '|---|---|');
      lines.push(`| Input | ${fmt(stats.input)} |`);
      lines.push(`| Output | ${fmt(stats.output)} |`);
      lines.push(`| Cache Write | ${fmt(stats.cacheCreate)} |`);
      lines.push(`| Cache Read | ${fmt(stats.cacheRead)} |`);
      lines.push(`| API Calls | ${stats.count} |`, '');
    };
    addPeriod('This Session', d.session);
    addPeriod('Today',        d.today);
    addPeriod('7 Days',       d.day7);

    // v1.7 reporting switch: d.day30 is already the full report-period aggregate (live +
    // archive blended, computed once in refresh() — see there for why this differs from
    // d.retentionDays). Reused here so the report and the sidebar never disagree.
    const reportPeriodDays = d.reportPeriodDays || 30;
    addPeriod(`${reportPeriodDays} Days`, d.day30);

    const dist7 = modelDistribution(d.entries7);
    if (dist7.length > 0) {
      lines.push('## Models (7 Days)', '', '| Model | Calls | % | Tokens |', '|---|---|---|---|');
      for (const m of dist7) { lines.push(`| ${m.name} | ${m.count} | ${m.pct}% | ${fmt(m.tokens)} |`); }
      lines.push('');
    }

    const tc = d.day30.cacheCreate, tr = d.day30.cacheRead;
    lines.push(`## Cache Efficiency (${reportPeriodDays} Days)`, '', '| | |', '|---|---|');
    lines.push(`| Cache Write | ${fmt(tc)} |`);
    lines.push(`| Cache Read | ${fmt(tr)} |`);
    lines.push(`| Reuse Factor (Read/Write) | ${tc > 0 ? (tr / tc).toFixed(1) : 0}x |`, '');
    if (reportPeriodDays > (d.retentionDays || 30)) {
      const activeInPeriod = this._buildDayRange(reportPeriodDays).filter(x => x.reqs > 0).length;
      lines.push(`> ${activeInPeriod} of ${reportPeriodDays} days had activity: the rest were quiet days (weekends, time off) or predate what's archived.`, '');
    }

    lines.push('## 7-Day Overview', '', '| Date | Input | Output | Total |', '|---|---|---|---|');
    for (const day of d.chart7) {
      lines.push(`| ${day.date}${day.isToday ? ' (today)' : ''} | ${fmt(day.input)} | ${fmt(day.output)} | ${fmt(day.total)} |`);
    }
    lines.push('');
    return lines.join('\n');
  }

  // ── Vault/Project Report (01.09.2026) ──────────────────────────
  // Separate export from the main report — which vault/project consumed how many tokens, and
  // when. Same write/create/modify/open pattern as _generateReport() above, deliberately
  // duplicated rather than parameterized: the two files serve different audiences (personal usage
  // overview vs. a per-project/client breakdown power users may hand off), so keeping them
  // independent avoids one growing awkward branches to serve the other's shape.
  async _generateVaultProjectReport() {
    if (!this.data) { new obsidian.Notice(t('noData')); return; }
    const content    = this._buildVaultReportContent();
    const reportPath = (this.plugin.settings.vaultReportPath || 'Vault_Token_Usage_Projects.md').trim();
    try {
      const existing = this.plugin.app.vault.getAbstractFileByPath(reportPath);
      if (existing) await this.plugin.app.vault.modify(existing, content);
      else          await this.plugin.app.vault.create(reportPath, content);
      const file = this.plugin.app.vault.getAbstractFileByPath(reportPath);
      if (file) await this.plugin.app.workspace.getLeaf(true).openFile(file);
      new obsidian.Notice(t('vaultReportCreated'));
    } catch (e) {
      new obsidian.Notice(t('vaultReportFailed') + e.message);
    }
  }

  _buildVaultReportContent() {
    const d   = this.data;
    const now = d.updatedAt;
    const tsShown = fmtDateTime(now, 'full');
    const fmt = (n) => fmtTokens(n);
    const reportPeriodDays = d.reportPeriodDays || 30;
    const days = this._buildDayRange(reportPeriodDays);
    const overview = this._computeProjectOverview(days);
    const lines = [];

    lines.push('---');
    lines.push('tags: [plugin, token-usage, vault-report]');
    lines.push(`date: ${localDateStr(now)}`);
    lines.push(`updated: ${localDateTimeStr(now)}`);
    lines.push('---', '', '# Token Usage: Vaults', '');
    lines.push(`> Created by Token Usage Plugin v${this.plugin.manifest.version} on ${tsShown}. Covers the last ${reportPeriodDays} days (Reports page in the sidebar → Report period).`, '');

    lines.push('## Overview', '');
    if (overview.length > 0) {
      lines.push('| Vault | Tokens | % | Active Days | First Active | Last Active |', '|---|---|---|---|---|---|');
      for (const p of overview) {
        const first = fmtDate(p.firstTs, 'full');
        const last  = fmtDate(p.lastTs, 'full');
        lines.push(`| ${p.label} | ${fmt(p.tokens)} | ${p.pct}% | ${p.activeDays} | ${first} | ${last} |`);
      }
    } else {
      lines.push('No vault data recorded yet.');
    }
    lines.push('');

    // Vault/Root level only, same as the Dashboard's Daily Detail matrix — deliberately NOT per
    // sub-project/subfolder here either.
    const labels = Array.from(new Set(days.flatMap(day => Object.keys(day.byRoot || {})))).sort();
    lines.push('## Daily Detail', '');
    if (labels.length > 0) {
      lines.push(`| Date | ${labels.join(' | ')} | Total |`, `|---|${labels.map(() => '---').join('|')}|---|`);
      for (const day of days) {
        const cells = labels.map(l => { const r = (day.byRoot || {})[l]; return fmt(r ? r.total : 0); });
        lines.push(`| ${day.label} | ${cells.join(' | ')} | ${fmt(day.total)} |`);
      }
    } else {
      lines.push('No vault data recorded yet.');
    }
    lines.push('');

    // Project Detail (01.09.2026) — the one place the fine-grained sub-project/subfolder
    // breakdown still appears (deliberately NOT in the Dashboard, see renderProjects()). Meant
    // for power users who want to dig further, e.g. by pulling this table into Excel. One
    // sub-section per root that actually has sub-project activity (roots with none — i.e. all
    // activity happened directly at the root, no cwd drift — are skipped, nothing to add).
    const rootsWithProjects = overview.filter(p => p.projects.length > 0);
    if (rootsWithProjects.length > 0) {
      lines.push('## Sub-folder Detail', '');
      lines.push('> Sub-folder breakdown within each vault: reflects `cwd` drift during sessions (e.g. a tool call briefly working in a subfolder), not necessarily deliberate per-project effort. For a spreadsheet-friendly pull, copy the tables below into Excel.', '');
      for (const root of rootsWithProjects) {
        lines.push(`### ${root.label}`, '', '| Sub-folder | Tokens | % of vault |', '|---|---|---|');
        for (const p of root.projects) {
          lines.push(`| ${p.label} | ${fmt(p.tokens)} | ${p.pct}% |`);
        }
        lines.push('');
      }
    }

    return lines.join('\n');
  }

  // ── Dashboard ─────────────────────────────────────────────────
  async _generateDashboard() {
    if (!this.data) { new obsidian.Notice(t('noData')); return; }
    const html     = this._buildDashboard();
    const dashPath = (this.plugin.settings.dashboardPath || 'Token Usage Dashboard.html').trim();
    try {
      const existing = this.plugin.app.vault.getAbstractFileByPath(dashPath);
      if (existing) await this.plugin.app.vault.modify(existing, html);
      else          await this.plugin.app.vault.create(dashPath, html);
      const basePath = this.plugin.app.vault.adapter.basePath;
      const absPath  = path.join(basePath, dashPath);
      const { shell } = require('electron');
      await shell.openPath(absPath);
      new obsidian.Notice(t('dashOpened'));
    } catch(e) {
      new obsidian.Notice(t('dashFailed') + e.message);
    }
  }

  _buildDashboard() {
    const d       = this.data;
    const entries = d.entries30; // live JSONL only — up to retentionDays back
    const now     = d.updatedAt;

    // v1.7 reporting switch, extended in the Phase 1 UI relaunch: the dashboard used to bake
    // one fixed report period (30d/90d/6mo/1yr) into the generated HTML — changing it meant
    // regenerating the file. Now the largest possible day range (360d, live JSONL blended with
    // the daily archive exactly as before) is always embedded, and the header dropdown re-slices
    // it client-side — instant, no regeneration. `reportPeriodDays` only picks which slice shows
    // first. Model donut, request-size histogram, and top sessions deliberately stay scoped to
    // `entries` (the live window only) — session- and request-level detail isn't in the archive
    // by design (aggregates only, see Archive section in README), so those three views can't
    // meaningfully extend beyond it anyway; the dashboard labels them accordingly.
    const reportPeriodDays = d.reportPeriodDays || 30;
    const allDays = this._buildDayRange(360);
    const days30  = allDays.slice(-reportPeriodDays); // same slice every Node-side calc below used before

    const dist30           = modelDistribution(entries);
    // Cache totals sum the default report-period series (days30) — used for Node-side figures
    // (Focus Score inputs); the client recomputes the same sum per-slice whenever the period
    // dropdown changes, from the same allDays array, so the two can never drift apart.
    const totalCacheCreate = days30.reduce((s, x) => s + (x.cacheCreate || 0), 0);
    const totalCacheRead   = days30.reduce((s, x) => s + (x.cacheRead   || 0), 0);
    const reuseRatio       = totalCacheCreate > 0 ? parseFloat((totalCacheRead / totalCacheCreate).toFixed(1)) : 0;

    const BKTS = [
      { label: '<1K', max: 1_000 }, { label: '1-5K', max: 5_000 },
      { label: '5-20K', max: 20_000 }, { label: '20-50K', max: 50_000 },
      { label: '50-100K', max: 100_000 }, { label: '100K+', max: Infinity },
    ];
    const hist = BKTS.map(b => ({ label: b.label, count: 0 }));
    for (const e of entries) {
      const t = billedEntry(e);
      const i = BKTS.findIndex(b => t < b.max);
      if (i >= 0) hist[i].count++;
    }

    const sessMap = {};
    for (const e of entries) {
      const sid = e.sessionId || 'unknown';
      if (!sessMap[sid]) sessMap[sid] = { id: sid.slice(0, 8), first: e.timestamp, tokens: 0, reqs: 0, models: {} };
      const s = sessMap[sid];
      s.tokens += billedEntry(e);
      s.reqs++;
      const f = modelFamily(e.model); s.models[f] = (s.models[f] || 0) + 1;
    }
    const topSess = Object.values(sessMap)
      .sort((a, b) => b.tokens - a.tokens).slice(0, 10)
      .map(s => ({
        ...s,
        start:   fmtDateTime(s.first, 'short'),
        primary: Object.entries(s.models).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Other',
      }));

    // d.day30 is already this exact sum (computed once in refresh(), see there) — reused
    // here instead of re-summing days30, so the cards and the underlying data can't drift
    // apart even if something between refresh() and this call ever changes the setting.
    const totalTok    = billedOf(d.day30);
    const totalReqs   = d.day30.count;
    const activeDays  = days30.filter(x => x.reqs > 0).length;
    // Tokens per day actually worked, not per calendar day — a vacation gap in the report
    // period must not silently drag this average down. Requested explicitly (Björn, 24.08.2026).
    const avgPerActiveDay = activeDays > 0 ? Math.round(totalTok / activeDays) : 0;

    // ── Rate Limit Analysis ─────────────────────────────────────────
    const entries30sorted = d.entries30.slice().sort((a, b) => a.timestamp - b.timestamp);
    // Same computeLimitState() as the sidebar (09.10.2026): feed first, hit estimates as fallback.
    const limits = computeLimitState(d.rateLimitEvents, entries30sorted, now, avgPerActiveDay,
      readRateLimitFeed(now.getTime() - (d.retentionDays || 30) * 86_400_000));
    const rlEst = limits.rlEst;
    const rlEvents = rlEst.rlEvents;

    // 2.5 ("percentages from Anthropic only"): official values, labelled weekly projection, the
    // weekly limit as the feed implies it, the span of 5h hits. No estimated limits any more.
    const nowMs = now.getTime();
    const rateLimitPayload = {
      events:       rlEvents.slice().sort((a, b) => b.timestamp - a.timestamp).slice(0, 30),
      weeks:        rlEst.weekBuckets,
      official:     limits.official,
      span:         limits.span,
      weekLimit:    limits.weekLimit,
      weekLimitSource: limits.weekLimitSource,
      windowEnd:    d.window5h.end || null,
      nextReset:    nextWeekReset(nowMs),
      now:          nowMs,
      weeklyHits:   rlEst.weeklyHits,
      totalSession: rlEst.totalSession,
      totalWeekly:  rlEst.totalWeekly,
    };

    // ── Week Status (Phase 1) ─────────────────────────────────────
    const weekStatus = limits.weekStatus;

    // ── Focus Score (Phase 1) ─────────────────────────────────────
    const focusScore = computeFocusScore(sessMap, reuseRatio, activeDays, totalReqs);

    // ── Reports tab payload (Phase 1) — mirrors _buildReportContent()'s fields exactly, as
    // plain JSON instead of Markdown. The dashboard runs as a static file in the system browser
    // (shell.openPath(), see _generateDashboard() below) with no channel back into Obsidian, so
    // the Reports tab can't call the existing report generator — it renders the same numbers
    // as its own HTML view instead.
    const reportPayload = this._buildReportPayload();

    // "<" is written as < so no string in the data can close the <script> block it sits in
    // (2.5, security check 27.10.2026). JSON.parse and the JS engine read < back as "<".
    const safeJson = JSON.stringify({
      allDays, defaultPeriod: reportPeriodDays, liveWindowDays: d.retentionDays || 30,
      dist30, hist, sessions: topSess,
      rateLimit: rateLimitPayload,
      weekStatus, focusScore,
      // Raw (unformatted) current-window totals for the Limit Hero banner — deliberately separate
      // from reportPayload's pre-formatted strings, since the hero needs real numbers to compute
      // percentages against the empirical limit estimates above.
      currentWindow5h: d.window5h.total || 0,
      todayTotal: billedOf(d.today),
      // Average per active day over all stored days before today. Since 2.0 this is what "Today" is measured against —
      // there is no daily limit to compare with, so the honest reference is the user's own
      // normal. Same figure the sidebar heatmap and verdict glyphs already use.
      avgDaily: d.avgDaily || 0,
      report: reportPayload,
      projects: this._computeProjectOverview(allDays),
      lifetime: this._lifetimeTotals(), // 2.6: tokens since recording began
      limits: this._limitsPayload(),    // 2.7: Limits tab
      ptree: this._projectsPayloadSafe(), // 2.7: Projects tab (project folders); `projects` above is the Vaults tab
      dateFormat: _dateFmt, // 2.6.1: for the dates the dashboard script formats itself (fD)
      csvFormat: this.plugin.settings.csvFormat === 'excel-eu' ? 'excel-eu' : 'intl', // 2.7
    }).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

    return this._dashHtml({
      generated: fmtDateTime(now, 'full'),
      version:   this.plugin.manifest.version,
      safeJson,
    });
  }

  // Reports-tab data — same source fields as _buildReportContent(), reshaped into plain JSON
  // (numbers pre-formatted with fmtTokens, same as the Markdown report) for the dashboard's
  // client-side renderer. Kept as a separate method so the Markdown report path is untouched.
  _buildReportPayload() {
    const d   = this.data;
    const fmt = (n) => fmtTokens(n);
    const la  = d.lastAction;
    const w   = d.window5h;
    const reportPeriodDays = d.reportPeriodDays || 30;
    const dist7 = modelDistribution(d.entries7);
    const activeInPeriod = reportPeriodDays > (d.retentionDays || 30)
      ? this._buildDayRange(reportPeriodDays).filter(x => x.reqs > 0).length
      : null;
    const periods = [
      { title: 'This Session', stats: d.session },
      { title: 'Today', stats: d.today },
      { title: '7 Days', stats: d.day7 },
      { title: `${reportPeriodDays} Days`, stats: d.day30 },
    ].filter(p => p.stats.count > 0).map(p => ({
      title: p.title,
      input: fmt(p.stats.input), output: fmt(p.stats.output),
      cacheCreate: fmt(p.stats.cacheCreate), cacheRead: fmt(p.stats.cacheRead),
      calls: p.stats.count,
    }));
    return {
      lastAction: la ? {
        model: la.model,
        timestamp: fmtDateTime(la.timestamp, 'full'),
        input: fmt(la.usage.input_tokens), output: fmt(la.usage.output_tokens),
        cacheCreate: fmt(la.usage.cache_creation_input_tokens), cacheRead: fmt(la.usage.cache_read_input_tokens),
      } : null,
      window5h: w.agg.count > 0 ? {
        input: fmt(w.agg.input), output: fmt(w.agg.output),
        cacheCreate: fmt(w.agg.cacheCreate), cacheRead: fmt(w.agg.cacheRead),
        total: fmt(w.total),
        resetsIn: w.oldest ? fmtDuration(Math.max(0, w.oldest + 5 * 3_600_000 - Date.now())) : null,
      } : null,
      periods,
      models7: dist7.map(m => ({ name: m.name, count: m.count, pct: m.pct, tokens: fmt(m.tokens) })),
      cache: {
        write: fmt(d.day30.cacheCreate), read: fmt(d.day30.cacheRead),
        reuse: d.day30.cacheCreate > 0 ? (d.day30.cacheRead / d.day30.cacheCreate).toFixed(1) : '0',
        periodDays: reportPeriodDays, activeInPeriod,
      },
      chart7: (d.chart7 || []).map(x => ({ date: x.date, isToday: x.isToday, input: fmt(x.input), output: fmt(x.output), total: fmt(x.total) })),
    };
  }

  _dashHtml({ generated, version, safeJson }) {
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Token Usage Dashboard</title>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.4.0/dist/chart.umd.min.js"><\/script>
<style>
*{box-sizing:border-box;margin:0;padding:0}
/* 2.7 (Björn, 14.12.2026): the Limits tab is short enough to fit a tall window. Without the
   reserved gutter the scrollbar vanished there and the centred page moved a few pixels right. */
html{scrollbar-gutter:stable}
body{background:#0f172a;color:#e2e8f0;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;font-size:13px;line-height:1.5}
.dash{max-width:1100px;margin:0 auto;padding:28px 20px 48px}
header{margin-bottom:20px;display:flex;align-items:flex-end;justify-content:space-between;gap:12px;flex-wrap:wrap}
/* baseline + cap-height sizing, same rule as the sidebar logo — see LOGO_SVG. */
.logo-header{display:flex;align-items:center;gap:10px}
header h1{font-size:17px;font-weight:700;letter-spacing:-0.02em;color:#f1f5f9}
/* "Usage" in the brand yellow, mirroring the logo lockup (v2.0) — the gradient-filled title
   was dropped with the old blue palette; the monogram beside it carries the colour now. */
header h1 .wm-accent{color:#FAB219}
.meta{font-size:11px;color:#64748b;margin-top:4px}
.hdr-right{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.tabs{display:flex;gap:4px;background:#1e293b;border:1px solid #334155;border-radius:6px;padding:2px}
.tab-btn{background:none;border:none;color:#94a3b8;font-size:11px;font-weight:600;padding:5px 12px;border-radius:4px;cursor:pointer;font-family:inherit}
.tab-btn.active{background:#334155;color:#f1f5f9}
select#periodSel{background:#1e293b;border:1px solid #334155;color:#e2e8f0;font-size:11px;font-weight:600;padding:5px 8px;border-radius:6px;font-family:inherit;cursor:pointer}
.limit-hero{margin-bottom:20px}
/* AI Budget Status (v2.0 visual rework, from Bjoerns mockup). The shell carries a soft
   coloured glow in the current zone hue. It is the one deliberately showy element on the
   page: it answers "am I fine right now", which is why people open this dashboard. */
.hero-shell{border-radius:14px;padding:18px 20px 20px;border:1px solid #334155;background:radial-gradient(130% 150% at 50% 0%,#17233a 0%,#111c2e 55%,#0f172a 100%)}
.hero-shell-good{border-color:#0CA30C55;box-shadow:0 0 0 1px #0CA30C22,0 10px 36px -14px #0CA30C66}
.hero-shell-warn{border-color:#FAB21955;box-shadow:0 0 0 1px #FAB21922,0 10px 36px -14px #FAB21966}
.hero-shell-bad{border-color:#D03B3B55;box-shadow:0 0 0 1px #D03B3B22,0 10px 36px -14px #D03B3B66}
.hero-head{display:flex;align-items:flex-start;justify-content:space-between;gap:16px;margin-bottom:16px;flex-wrap:wrap}
.hero-title{font-size:17px;font-weight:700;color:#f1f5f9;letter-spacing:-.01em}
.hero-title-note{font-size:11px;font-weight:500;color:#64748b;margin-top:2px}
.hero-zone{display:flex;align-items:center;gap:9px;border:1px solid;border-radius:10px;padding:8px 13px}
.hero-zone-dot{width:9px;height:9px;border-radius:50%;flex-shrink:0}
.hero-zone-txt{font-size:11.5px;font-weight:700;letter-spacing:.04em}
.hero-zone-sub{font-size:10.5px;color:#94a3b8;margin-top:1px}
.hero-row{display:grid;grid-template-columns:repeat(3,1fr);gap:14px}
.hero-panel{background:#16233a;border:1px solid #2b3a52;border-radius:12px;padding:15px 16px 14px}
.hero-label{font-size:13px;font-weight:700;color:#f1f5f9}
.hero-caption{font-size:10.5px;color:#64748b;margin:1px 0 12px}
.hero-main{display:flex;align-items:center;gap:16px}
.ring{flex-shrink:0}
.hero-figures{min-width:0;flex:1}
.hero-num{font-size:21px;font-weight:800;color:#f1f5f9;font-variant-numeric:tabular-nums;line-height:1.1}
.hero-num-unit{font-size:11px;font-weight:600;color:#94a3b8}
.hero-target{font-size:11px;color:#64748b;margin-top:1px}
.hero-bar{height:6px;background:#0b1220;border-radius:3px;overflow:hidden;margin:9px 0}
.hero-bar-fill{height:100%;border-radius:3px;transition:width .4s ease}
.hero-pill{display:inline-flex;align-items:center;gap:6px;font-size:10.5px;font-weight:700;border:1px solid;border-radius:20px;padding:3px 10px}
.hero-dot{width:7px;height:7px;border-radius:50%}
.hero-sub{font-size:10.5px;color:#94a3b8;margin-top:11px;line-height:1.45;padding-top:10px;border-top:1px solid #2b3a52}
.hero-unavailable{font-size:11px;color:#64748b;line-height:1.5;padding:10px 0 4px}
@media(max-width:1000px){.hero-row{grid-template-columns:1fr}}
.kpi-row{display:grid;grid-template-columns:repeat(5,1fr);gap:12px;margin-bottom:20px}
.kpi-card{background:#1e293b;border:1px solid #334155;border-left:3px solid #64748b;border-radius:8px;padding:12px 14px;min-height:104px;display:flex;align-items:center;justify-content:space-between;gap:8px}
.kpi-label{font-size:9.5px;color:#64748b;text-transform:uppercase;letter-spacing:.06em}
.kpi-val{font-size:18px;font-weight:700;color:#f1f5f9;font-variant-numeric:tabular-nums;margin-top:2px}
.kpi-sub{font-size:10px;color:#94a3b8;margin-top:2px}
.kpi-badge{display:inline-block;font-size:9px;font-weight:700;padding:1px 6px;border-radius:3px;margin-top:6px}
.spark{display:block;flex-shrink:0}
.focus-mini{margin-top:6px;display:flex;flex-direction:column;gap:3px}
.focus-mini-row{display:flex;align-items:center;gap:4px}
.focus-mini-track{flex:1;height:3px;background:#334155;border-radius:2px;overflow:hidden}
.focus-mini-fill{height:100%;border-radius:2px}
.focus-mini-lbl{font-size:8px;color:#64748b;width:28px}
.week-card{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:16px;margin-bottom:20px}
.week-hdr{display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;flex-wrap:wrap;gap:8px}
.week-hdr h2{font-size:11px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.06em}
.week-verdict{font-size:11px;font-weight:700;padding:3px 8px;border-radius:4px}
.week-bar{display:flex;gap:6px;margin-bottom:10px}
/* Each day is a bucket the fill rises inside: height = magnitude, colour = verdict (v2.0). */
.week-day{position:relative;flex:1;height:46px;border-radius:5px;overflow:hidden;background:#16233a;border:1px solid #2b3a52}
.week-fill{position:absolute;left:0;right:0;bottom:0;transition:height .4s ease}
.week-txt{position:relative;z-index:1;height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;font-size:9px;color:#f8fafc;text-shadow:0 1px 3px rgba(0,0,0,.75)}
.week-day.future{background:#131f33;border:1px dashed #2b3a52}
.week-day.future .week-txt{color:#475569;text-shadow:none}
.week-day.current{outline:2px solid #f1f5f9;outline-offset:1px}
.week-foot{font-size:11px;color:#94a3b8;line-height:1.6}
.tabpane{display:none}
.tabpane.active{display:block}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:24px}
.card{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:14px 16px;transition:border-color .25s}
.cv{font-size:22px;font-weight:700;color:#f1f5f9;font-variant-numeric:tabular-nums}
.cl{font-size:10px;color:#64748b;text-transform:uppercase;letter-spacing:.06em;margin-top:4px}
.cb{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:16px;margin-bottom:16px}
.cb h2{font-size:11px;font-weight:600;color:#94a3b8;text-transform:uppercase;letter-spacing:.06em;margin-bottom:14px}
.live-note{font-weight:400;text-transform:none;letter-spacing:0;color:#475569}
.crow{display:grid;grid-template-columns:1fr 1fr;gap:16px;margin-bottom:16px}
table{width:100%;border-collapse:collapse}
th{font-size:10px;font-weight:600;color:#64748b;text-transform:uppercase;letter-spacing:.06em;padding:8px 10px;text-align:left;border-bottom:1px solid #334155}
td{padding:8px 10px;font-size:12px;font-variant-numeric:tabular-nums;border-bottom:1px solid #1e293b;color:#cbd5e1}
tr:last-child td{border-bottom:none}
tr:hover td{background:rgba(255,255,255,.03)}
.badge{font-size:10px;font-weight:600;padding:2px 6px;border-radius:3px}
.cache-cards{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}
.cache-explain{padding:14px 16px;background:rgba(255,255,255,0.03);border-radius:6px;border-left:3px solid #334155;color:#cbd5e1;font-size:12px;line-height:1.7}
.cache-explain strong{color:#f1f5f9}
.cache-explain .hint{margin-top:10px;font-size:11px;color:#64748b;line-height:1.6}
.lifetime-cards{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:16px}
.lifetime-cards .card.lt-main .cv{color:#C9A227}
.report-section{margin-bottom:16px}
/* CSV export menu (v2.0) — sits in the header next to the tabs. Sized and coloured like the
   period select beside it so the header reads as one row of controls. */
.csv-menu{position:relative;display:inline-block}
.csv-trigger{background:#1e293b;border:1px solid #334155;color:#cbd5e1;border-radius:6px;
  font-size:12px;font-weight:600;padding:6px 12px;cursor:pointer;white-space:nowrap;
  transition:color .15s,border-color .15s,background .15s}
.csv-trigger:hover{color:#199E70;border-color:#199E70}
.csv-menu.open .csv-trigger{color:#199E70;border-color:#199E70}
.csv-caret{font-size:9px;opacity:.7;margin-left:2px}
.csv-dropdown{display:none;position:absolute;top:calc(100% + 4px);right:0;z-index:50;
  min-width:190px;background:#1e293b;border:1px solid #334155;border-radius:8px;padding:4px;
  box-shadow:0 8px 24px rgba(0,0,0,.45)}
.csv-menu.open .csv-dropdown{display:block}
.csv-dropdown button{display:block;width:100%;text-align:left;background:none;border:0;
  color:#cbd5e1;font-size:12px;padding:7px 10px;border-radius:5px;cursor:pointer}
.csv-dropdown button:hover{background:#334155;color:#f1f5f9}
.csv-sep{height:1px;background:#334155;margin:4px 6px}
/* Names the destination inside the menu (02.10.2026). The Dashboard is a browser page, so it
   can only hand the file to the browser; it cannot choose a folder. Saying so where the click
   happens beats letting the user go looking afterwards. */
.csv-hint{font-size:10.5px;color:#94a3b8;padding:5px 10px 6px;line-height:1.35}
.csv-hint-alt{color:#64748b;max-width:210px}
.csv-dropdown{min-width:230px}
/* Projects Overview — sub-project detail (v1.8) */
.proj-toggle{display:inline-flex;align-items:center;gap:7px;font-size:12px;color:#cbd5e1;margin-bottom:6px;cursor:pointer;user-select:none}
.proj-toggle input{cursor:pointer}
.proj-detail-note{font-size:11px;color:#64748b;line-height:1.5;margin:2px 0 12px}
.proj-vault-row.has-sub td:first-child{cursor:pointer}
.proj-caret{display:inline-block;width:13px;color:#3987E5;font-size:11px}
.lead-spacer{display:inline-block;width:13px}
.proj-subcount{color:#64748b;font-weight:400;font-size:11px;margin-left:7px}
.proj-subrow td{background:rgba(74,144,217,.055);font-size:11px;color:#94a3b8;border-bottom:1px solid #182234}
.proj-subrow td:first-child{padding-left:38px;position:relative;color:#cbd5e1}
.proj-subrow td:first-child::before{content:"";position:absolute;left:22px;top:-8px;height:18px;width:9px;border-left:1px solid #475569;border-bottom:1px solid #475569}
.proj-subrow:hover td{background:rgba(74,144,217,.1)}
.proj-subrow .sub-muted{color:#475569}
.proj-other-row td{color:#64748b;font-style:italic}
@media(max-width:900px){.kpi-row{grid-template-columns:repeat(2,1fr)}}
@media(max-width:700px){.cards{grid-template-columns:1fr 1fr}.crow{grid-template-columns:1fr}.cache-cards{grid-template-columns:1fr}.kpi-row{grid-template-columns:1fr}.lifetime-cards{grid-template-columns:1fr 1fr}}
/* Limits tab (2.7). Own lm- prefix so nothing collides with the Dashboard tab's classes.
   Colours are the sidebar ring bands: good under 80 %, warn 80 to 99 %, crit at the limit. */
.lm-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:14px;flex-wrap:wrap}
.lm-seg{display:flex;gap:4px;background:#1e293b;border:1px solid #334155;border-radius:6px;padding:2px}
.lm-seg button,.lm-nav button{background:none;border:none;color:#94a3b8;font-size:11px;font-weight:600;padding:5px 11px;border-radius:4px;cursor:pointer;font-family:inherit}
.lm-seg button.on{background:#334155;color:#f1f5f9}
.lm-nav{display:flex;align-items:center;gap:6px}
.lm-nav button{background:#1e293b;border:1px solid #334155}
.lm-nav button:disabled{opacity:.35;cursor:default}
#lmRange{font-size:12px;font-weight:600;color:#f1f5f9;min-width:200px;text-align:center}
.lm-answer{background:#1e293b;border:1px solid #334155;border-left:4px solid #6B7280;border-radius:10px;padding:16px 20px;margin-bottom:12px}
.lm-status{display:inline-flex;align-items:center;gap:6px;font-size:11px;font-weight:700;padding:2px 10px;border-radius:10px;margin-bottom:8px}
.lm-big{font-size:18px;font-weight:600;color:#f1f5f9;line-height:1.4}
.lm-small{font-size:12.5px;color:#cbd5e1;margin-top:6px;line-height:1.55}
.lm-small b{color:#f1f5f9}
.lm-st-good{background:#0CA30C22;color:#4ade80}.lm-st-warn{background:#FAB21922;color:#FAB219}.lm-st-crit{background:#D03B3B22;color:#f87171}.lm-st-none{background:#6B728033;color:#cbd5e1}
.lm-kpis{display:grid;grid-template-columns:repeat(3,1fr);gap:12px;margin-bottom:16px}
.lm-kpi{background:#1e293b;border:1px solid #334155;border-radius:8px;padding:12px 16px}
.lm-kpi-q{font-size:12px;color:#94a3b8;font-weight:600}
.lm-kpi-val{font-size:22px;font-weight:700;color:#f1f5f9;font-variant-numeric:tabular-nums;margin-top:2px}
.lm-kpi-sub{font-size:11px;color:#94a3b8;margin-top:2px}
.lm-card{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:16px 18px;margin-bottom:16px}
.lm-card h2{font-size:14px;font-weight:700;color:#f1f5f9;text-transform:none;letter-spacing:0;margin:0}
.lm-sub{font-size:11px;color:#94a3b8;margin:2px 0 10px}
.lm-key{display:flex;gap:6px 14px;flex-wrap:wrap;font-size:11px;color:#cbd5e1;margin:0 0 8px}
.lm-key span{display:inline-flex;align-items:center;gap:5px}
.lm-key i{display:inline-block;width:14px;height:10px;border-radius:3px}
.lm-key .lm-dot{width:9px;height:9px;border-radius:50%}
.lm-key .lm-sep{color:#475569}
#lmChart{overflow-x:auto}
#lmChart svg{min-width:760px}
#lmChart svg text{font-family:inherit}
details.lm-fold>summary{cursor:pointer;list-style:none;display:flex;align-items:center;justify-content:space-between;gap:10px}
details.lm-fold>summary::-webkit-details-marker{display:none}
details.lm-fold>summary h2::before{content:'\\25B8';display:inline-block;width:16px;color:#94a3b8;transition:transform .15s}
details.lm-fold[open]>summary h2::before{transform:rotate(90deg)}
details.lm-fold>summary .lm-hint{font-size:11px;color:#94a3b8;font-weight:400}
details.lm-fold[open]>summary{margin-bottom:10px}
.lm-btn{background:#334155;border:none;color:#e2e8f0;font-size:11px;font-weight:600;padding:5px 11px;border-radius:5px;cursor:pointer;font-family:inherit}
.lm-tbl-wrap{max-height:420px;overflow:auto}
.lm-tbl th{font-size:9.5px;cursor:pointer;white-space:nowrap;padding:6px 8px}
.lm-tbl td{font-size:11.5px;white-space:nowrap;padding:6px 8px;border-bottom:1px solid #26334a}
.lm-tbl .num{text-align:right}
.lm-pill{display:inline-block;font-size:9.5px;font-weight:700;padding:1px 7px;border-radius:10px}
.lm-src{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.lm-src-box{background:#16233a;border:1px solid #2b3a52;border-radius:8px;padding:12px 14px}
.lm-src-box h3{font-size:11.5px;color:#f1f5f9;margin-bottom:6px}
.lm-src-row{display:flex;justify-content:space-between;gap:10px;font-size:11.5px;padding:2px 0;color:#cbd5e1}
.lm-src-row span:last-child{font-variant-numeric:tabular-nums;color:#f1f5f9}
.lm-note{font-size:11px;color:#94a3b8;line-height:1.55;margin-top:10px}
.lm-path{font-family:Consolas,monospace;font-size:10.5px;color:#94a3b8;word-break:break-all}
.lm-tip{position:fixed;pointer-events:none;background:#0b1220;border:1px solid #334155;border-radius:6px;padding:8px 10px;font-size:11.5px;color:#e2e8f0;display:none;max-width:310px;z-index:60;line-height:1.5}
@media(max-width:900px){.lm-kpis{grid-template-columns:1fr}.lm-src{grid-template-columns:1fr}.lm-big{font-size:16px}}
/* Projects tab (2.7, phase 5). Shares the look of the Limits tab: answer first, three questions,
   then the tree, the profile of one project and the method folded away. pt- prefix throughout. */
.pt-tbl{width:100%;border-collapse:collapse;font-size:11.5px;font-variant-numeric:tabular-nums}
.pt-tbl th{font-size:9.5px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;text-align:left;padding:6px 8px;border-bottom:1px solid #334155;font-weight:600;white-space:nowrap}
.pt-tbl th .pt-thsub{display:block;font-size:9px;font-weight:400;text-transform:none;letter-spacing:0;color:#64748b;margin-top:1px}
.pt-tbl th[title]{cursor:help}
.pt-tbl td{padding:5px 8px;border-bottom:1px solid #26334a;color:#cbd5e1;white-space:nowrap}
.pt-tbl .num{text-align:right}
.pt-tbl tr.pt-row{cursor:pointer}
.pt-tbl tr.pt-row:hover td{background:#22304a}
.pt-tbl tr.pt-sel td{background:#26385a}
.pt-tbl tr.pt-r0 td{font-weight:700;color:#f1f5f9}
.pt-tbl tr.pt-r1 td.pt-name{font-weight:600;color:#f1f5f9}
.pt-tbl td.pt-name{max-width:330px;overflow:hidden;text-overflow:ellipsis}
.pt-car{display:inline-block;width:14px;color:#94a3b8}
.pt-gone{color:#64748b;font-style:italic}
.pt-mini{font-size:10px;color:#94a3b8;margin-left:6px;font-weight:400}
.pt-barcell{width:150px}
.pt-hb{height:8px;background:#26334a;border-radius:4px;overflow:hidden}
.pt-hb i{display:block;height:100%;background:#3987E5;border-radius:0 4px 4px 0}
.pt-sep td{padding-top:14px;font-size:9.5px;color:#64748b;text-transform:uppercase;letter-spacing:.05em;border-bottom:1px solid #334155;cursor:default}
.pt-wrap{overflow-x:auto}
.pt-grid2{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.pt-box{background:#16233a;border:1px solid #2b3a52;border-radius:8px;padding:12px 14px;min-width:0}
.pt-box h3{font-size:11.5px;color:#f1f5f9;margin-bottom:6px}
.pt-kv{display:grid;grid-template-columns:repeat(6,1fr);gap:10px;margin:6px 0 14px}
.pt-kv div{background:#16233a;border:1px solid #2b3a52;border-radius:8px;padding:8px 10px}
.pt-kv b{display:block;font-size:16px;color:#f1f5f9;font-variant-numeric:tabular-nums}
.pt-kv span{font-size:10.5px;color:#94a3b8}
.pt-lst{font-size:11.5px}
.pt-lst div{display:flex;justify-content:space-between;gap:10px;padding:3px 0;border-bottom:1px solid #26334a;color:#cbd5e1}
.pt-lst div span:last-child{font-variant-numeric:tabular-nums;color:#f1f5f9;white-space:nowrap}
.pt-lst .lm-path{word-break:normal;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pt-box svg text{font-family:inherit}
.pt-perwrap{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.pt-range{font-size:11px;color:#94a3b8;display:inline-flex;align-items:center;gap:6px}
.pt-range input{background:#1e293b;border:1px solid #334155;border-radius:6px;color:#e2e8f0;font:inherit;font-size:11px;padding:4px 6px;color-scheme:dark}
@media(max-width:900px){.pt-grid2{grid-template-columns:1fr}.pt-kv{grid-template-columns:repeat(2,1fr)}.pt-barcell{width:70px}}
</style>
</head>
<body>
<div class="dash">
  <header>
    <div>
      <div class="logo-header">
        <!-- Sized just under the h1's cap height, same rule as LOGO_SVG. -->
        <svg width="39" height="23.9" viewBox="0.4 2.6 23.3 14.3" fill="none" aria-hidden="true" style="display:block">
          <defs>
            <linearGradient id="tuUDash" x1="14.3" y1="3" x2="22.3" y2="16" gradientUnits="userSpaceOnUse">
              <stop offset="0" stop-color="#FAB219"/>
              <stop offset="1" stop-color="#D03B3B"/>
            </linearGradient>
          </defs>
          <path d="M1.8 4 H10.8 M6.3 4 V15.5" stroke="#0CA30C" stroke-width="2.8" stroke-linecap="round"/>
          <path d="M14.3 4 V11.5 A4 4 0 0 0 22.3 11.5 V4" stroke="url(#tuUDash)" stroke-width="2.8" stroke-linecap="round"/>
        </svg>
        <h1>Token <span class="wm-accent">Usage</span> Dashboard</h1>
      </div>
      <div class="meta">Snapshot generated ${generated} &nbsp;·&nbsp; Plugin v${version} &nbsp;·&nbsp; <a href="https://www.langeatn.de/media/token-usage/" target="_blank" rel="noopener" style="color:#C9A227;text-decoration:none;">Help &amp; Glossary ↗</a></div>
    </div>
    <div class="hdr-right">
      <div class="tabs">
        <button class="tab-btn active" id="tabBtnDash" onclick="showTab('dash')">Dashboard</button>
        <button class="tab-btn" id="tabBtnReports" onclick="showTab('reports')">Reports</button>
        <button class="tab-btn" id="tabBtnProjects" onclick="showTab('projects')" title="Your tokens per vault and working folder">Vaults</button>
        <button class="tab-btn" id="tabBtnPtree" onclick="showTab('ptree')" title="Your tokens per project folder in this vault">Projects</button>
        <button class="tab-btn" id="tabBtnLimits" onclick="showTab('limits')">Limits</button>
      </div>
      <div class="csv-menu" id="csvMenu">
        <button class="csv-trigger" id="csvTrigger" title="Export data as CSV">CSV Export <span class="csv-caret">▾</span></button>
        <div class="csv-dropdown" id="csvDropdown">
          <div class="csv-hint">Downloads to your browser folder</div>
          <button data-csv="projects">Vaults Overview</button>
          <button data-csv="daily">Daily Detail</button>
          <button data-csv="kpis">Key figures</button>
          <button data-csv="ptree">Project tree</button>
          <div class="csv-sep"></div>
          <button data-csv="all">All four files</button>
          <div class="csv-sep"></div>
          <div class="csv-hint csv-hint-alt">For files inside your vault instead, use the Reports page in the Obsidian sidebar.</div>
        </div>
      </div>
      <select id="periodSel" onchange="applyPeriod(this.value)">
        <option value="30">30 days</option>
        <option value="60">60 days</option>
        <option value="180">6 months</option>
        <option value="360">12 months</option>
      </select>
    </div>
  </header>

  <div id="paneDash" class="tabpane active">
    <div class="limit-hero" id="limitHero"></div>
    <div class="kpi-row" id="kpiRow"></div>

    <div class="week-card">
      <div class="week-hdr">
        <h2>This billing week</h2>
        <span class="week-verdict" id="weekVerdict"></span>
      </div>
      <div class="week-bar" id="weekBar"></div>
      <div class="week-foot" id="weekFoot"></div>
    </div>

    <div class="cards" id="summaryCards"></div>

    <div class="cb">
      <h2 id="dailyChartTitle">Daily token usage (by model)</h2>
      <canvas id="cDaily" height="110"></canvas>
    </div>
    <div class="crow">
      <div class="cb"><h2>Model distribution (calls) <span class="live-note" id="liveNote1"></span></h2><canvas id="cModel" height="220"></canvas></div>
      <div class="cb"><h2>Tokens per request <span class="live-note" id="liveNote2"></span></h2><canvas id="cDist" height="220"></canvas></div>
    </div>
    <div class="cb">
      <h2>Top sessions by token volume <span class="live-note" id="liveNote3"></span></h2>
      <table><thead><tr><th>Session</th><th>Start</th><th>Tokens</th><th>Calls</th><th>Model</th></tr></thead>
      <tbody id="tSess"></tbody></table>
    </div>
    <div class="cb">
      <h2>Rate limits</h2>
      <div id="rlEst" style="margin-bottom:14px;padding:10px 14px;background:rgba(255,255,255,0.03);border-radius:6px;border-left:3px solid #199E70;font-size:12px;line-height:1.7;color:#cbd5e1"></div>
      <table><thead><tr><th>Date</th><th>Time</th><th>Type</th><th>Tokens (inp+out)</th><th>Resets at</th></tr></thead>
      <tbody id="tRL"></tbody></table>
    </div>
    <div class="cb">
      <h2>Weekly consumption per billing week <span id="weekWindowNote" class="live-note"></span></h2>
      <canvas id="cWeekly" height="90"></canvas>
    </div>
    <div class="cb">
      <h2 id="cacheCardsTitle">Cache efficiency &amp; usage patterns</h2>
      <div class="cache-cards">
        <div class="card"><div class="cv" id="ccCreate">—</div><div class="cl">Cache write</div></div>
        <div class="card"><div class="cv" id="ccRead">—</div><div class="cl">Cache read</div></div>
        <div class="card" id="ccRatioCard"><div class="cv" id="ccRatio">—</div><div class="cl">Reuse factor (read ÷ write)</div></div>
      </div>
      <canvas id="cCache" height="90" style="margin-bottom:14px"></canvas>
      <div class="cache-explain" id="ccExplain"></div>
    </div>
    <div class="cb" id="lifetimeCard">
      <h2>Since recording began <span class="live-note" id="lifetimeSince"></span></h2>
      <div class="lifetime-cards" id="lifetimeCards"></div>
      <div class="cache-explain" id="lifetimeNote"></div>
    </div>
  </div>

  <div id="paneReports" class="tabpane"></div>
  <div id="paneProjects" class="tabpane"></div>

  <div id="panePtree" class="tabpane">
    <div class="lm-bar">
      <div class="pt-perwrap"><div class="lm-seg" id="ptPer"><button data-p="d7">7 days</button><button data-p="d30" class="on">30 days</button><button data-p="all">All</button><button data-p="custom">Custom</button></div>
      <span class="pt-range" id="ptRange" style="display:none"><input type="date" id="ptFrom" aria-label="from"> to <input type="date" id="ptTo" aria-label="to"></span></div>
      <div class="lm-seg" id="ptMea"><button data-m="tok" class="on">Tokens</button><button data-m="time">≈ Time with Claude</button></div>
    </div>
    <div class="lm-answer" id="ptAnswer"></div>
    <div class="lm-kpis" id="ptKpis"></div>
    <div class="lm-card" id="ptTreeCard">
      <h2>Your projects</h2>
      <div class="lm-sub">Every folder in your project folder, from the top level down. Each row counts its subfolders too, the tooltip shows what happened directly in it. Click a project for its profile, click ▸ to open a folder.</div>
      <div class="pt-wrap"><table class="pt-tbl" id="ptTbl"></table></div>
    </div>
    <div class="lm-card" id="ptProf"></div>
    <details class="lm-card lm-fold">
      <summary><div><h2>How Token Usage assigns your work <span class="lm-hint">from the paths Claude touched, nothing else</span></h2></div></summary>
      <div class="lm-src"><div class="lm-src-box" id="ptHow"></div><div class="lm-src-box">
        <h3>What these numbers are</h3>
        <div class="lm-note" style="margin-top:0">Token Usage looks at the files Claude touches in each step and assigns the step to the deepest folder they share. Written files count before read ones. A step without a file inherits from the step before it. <b>Direct</b> means Claude changed a file of the project in this step or carried on right after such a step, or you linked the project note in your prompt. <b>From context</b> means Claude read in the project, answered before touching a file, or the session works mainly in it. Both count fully for the project.</div>
        <div class="lm-note"><b>% of total</b> is the share of all tokens (or of all time with Claude) in the selected timeframe, subfolders included. Rows inside each other overlap, so only rows on the same level add up to the row above them. Every value is rounded on its own and can differ by one from a sum.</div>
        <div class="lm-note"><b>≈ Time with Claude</b> is estimated from the gaps between Claude's responses. Breaks over 15 minutes do not count, and your own time without Claude is missing.</div>
        <div class="lm-note"><b>Merged:</b> folders you moved are found again by their name, if exactly one folder has it. <b>No longer in vault:</b> paths from the logs that exist nowhere today.</div>
        <div class="lm-note"><b>Status</b> comes from the note that stands for a project: a note named like its folder inside it, or a note in the folder with <span class="lm-path">type: project</span>. Its <span class="lm-path">status</span> property is shown as it is written.</div>
        <div class="lm-note" id="ptArchNote"></div>
        <div class="lm-note">From your vault, only file paths and the frontmatter fields status, type and tu-project are read, never the text of your notes. From the logs, the project tree keeps only paths and token counts. None of your data leaves your computer.</div>
      </div></div>
    </details>
  </div>

  <div id="paneLimits" class="tabpane">
    <div class="lm-bar">
      <div class="lm-seg" id="lmSeg"><button data-r="day">Day</button><button data-r="week" class="on">7 days</button><button data-r="month">30 days</button><button data-r="all">All</button></div>
      <div class="lm-nav"><button id="lmPrev" aria-label="earlier">‹</button><span id="lmRange"></span><button id="lmNext" aria-label="later">›</button></div>
    </div>
    <div class="lm-answer" id="lmAnswer"></div>
    <div class="lm-kpis" id="lmKpis"></div>
    <div class="lm-card">
      <h2>Your 5-hour windows</h2>
      <div class="lm-sub">Each block is one 5h Window, from your first message until it resets. Its colour is the highest reading Anthropic gave for it, the same colours as the rings in the sidebar.</div>
      <div class="lm-key">
        <span><i style="background:#0CA30C"></i>under 80 %</span><span><i style="background:#FAB219"></i>80 to 99 %</span><span><i style="background:#D03B3B"></i>limit reached</span><span><i style="background:#6B7280"></i>no reading</span>
        <span class="lm-sep">|</span><span><span class="lm-dot" style="background:#f1f5f9"></span>reading from Anthropic</span><span><i style="background:#3b82f6;opacity:.45"></i>your tokens per hour</span><span><i style="background:none;border-top:2px dashed #94a3b8;height:0;border-radius:0"></i>This Week</span>
      </div>
      <div id="lmChart"></div>
    </div>
    <details class="lm-card lm-fold" id="lmTblCard">
      <summary><div><h2>All windows in this period <span class="lm-hint" id="lmTblCount"></span></h2></div><button class="lm-btn" id="lmCsv">Export CSV</button></summary>
      <div class="lm-sub">Newest first. Click a column to sort. Readings: first → last.</div>
      <div class="lm-tbl-wrap"><table class="lm-tbl" id="lmTbl"></table></div>
    </details>
    <details class="lm-card lm-fold">
      <summary><div><h2>Where do these numbers come from? <span class="lm-hint">counted from your logs, read from Anthropic, nothing estimated</span></h2></div></summary>
      <div class="lm-src" id="lmSrc"></div>
      <div class="lm-note" id="lmMethod"></div>
    </details>
  </div>
</div>
<div class="lm-tip" id="lmTip"></div>
<script>
var D=${safeJson};
// 2.5 (security check 27.10.2026): every text that comes out of the logs goes through esc()
// before it is put into innerHTML — folder labels, sub-project labels, model names, session ids.
// A folder label is the last segment of a working directory, so a crafted folder name (a cloned
// repo, for instance) could otherwise have run script in this page. Numbers from fN() and the
// fixed English strings of this template do not need it.
function esc(v){ return String(v === null || v === undefined ? '' : v).replace(/[&<>"']/g, function(c){ return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); }
// Must stay identical to MODEL_COLORS in the plugin above — the sidebar and the dashboard keep
// separate copies (the dashboard is a standalone HTML file), so a change in one without the
// other would show the same model in two different colours.
var C={Haiku:'#0D9488',Sonnet:'#4A90E2',Opus:'#EC4899',Fable:'#A855F7',Other:'#6B7280'};
var VERDICT_HEX={good:'#0CA30C',warn:'#FAB219',bad:'#D03B3B',neutral:'#6B7280'};
function fN(n){if(!n)return'0';if(n>=1e9)return(n/1e9).toFixed(2)+'B';if(n>=1e6)return(n/1e6).toFixed(2)+'M';if(n>=1e3)return(n/1e3).toFixed(1)+'K';return String(n);}
// 2.6.1: copy of fmtDate() in the plugin above, must stay identical. D.dateFormat is 'dmy'
// (day first, default), 'iso' or 'mdy'. kind 'full' with year, 'short' day and month only.
function fD(ts,kind){var d=new Date(ts),p=function(n){return(n<10?'0':'')+n;},dd=p(d.getDate()),mm=p(d.getMonth()+1),yy=String(d.getFullYear()),f=D.dateFormat||'dmy';if(f==='iso')return kind==='short'?mm+'-'+dd:yy+'-'+mm+'-'+dd;if(f==='mdy')return kind==='short'?mm+'/'+dd:mm+'/'+dd+'/'+yy;return kind==='short'?dd+'/'+mm:dd+'/'+mm+'/'+yy;}
Chart.defaults.color='#94a3b8';Chart.defaults.borderColor='rgba(255,255,255,0.07)';

function showTab(name){
  document.getElementById('paneDash').classList.toggle('active', name==='dash');
  document.getElementById('paneReports').classList.toggle('active', name==='reports');
  document.getElementById('paneProjects').classList.toggle('active', name==='projects');
  document.getElementById('paneLimits').classList.toggle('active', name==='limits');
  document.getElementById('panePtree').classList.toggle('active', name==='ptree');
  document.getElementById('tabBtnDash').classList.toggle('active', name==='dash');
  document.getElementById('tabBtnReports').classList.toggle('active', name==='reports');
  document.getElementById('tabBtnProjects').classList.toggle('active', name==='projects');
  document.getElementById('tabBtnPtree').classList.toggle('active', name==='ptree');
  document.getElementById('tabBtnLimits').classList.toggle('active', name==='limits');
}

function sparklineSvg(values, color, w, h){
  w=w||96; h=h||26;
  if(!values || values.length<2) return '<svg class="spark" width="'+w+'" height="'+h+'"></svg>';
  var max=Math.max.apply(null,values), min=Math.min.apply(null,values);
  var range=(max-min)||1;
  var pts=values.map(function(v,i){
    var x=(i/(values.length-1))*w;
    var y=h-((v-min)/range)*h;
    return x.toFixed(1)+','+y.toFixed(1);
  }).join(' ');
  return '<svg class="spark" width="'+w+'" height="'+h+'" viewBox="0 0 '+w+' '+h+'"><polyline points="'+pts+'" fill="none" stroke="'+color+'" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/></svg>';
}
function gaugeSvg(pct, color){
  var clamped=Math.max(0,Math.min(100,pct));
  var r=22, c=2*Math.PI*r;
  var dash=(clamped/100)*c;
  return '<svg class="spark" width="56" height="56" viewBox="0 0 56 56">'
    +'<circle cx="28" cy="28" r="'+r+'" fill="none" stroke="#334155" stroke-width="5"/>'
    +'<circle cx="28" cy="28" r="'+r+'" fill="none" stroke="'+color+'" stroke-width="5" stroke-dasharray="'+dash.toFixed(1)+' '+c.toFixed(1)+'" stroke-linecap="round" transform="rotate(-90 28 28)"/>'
    +'<text x="28" y="32" text-anchor="middle" font-size="12" font-weight="700" fill="#f1f5f9">'+Math.round(pct)+'%</text>'
    +'</svg>';
}

// Big donut ring for the budget panels (v2.0, from Björn's mockup). Same maths as gaugeSvg,
// scaled up and with the percentage set as the panel's headline figure rather than a caption.
// Over 100% the ring stays full and turns critical — it must not wrap around and read as a
// fresh, low value.
function ringSvg(pct, color, size, center){
  var s = size || 112;
  var stroke = Math.round(s * 0.085);
  var r = (s - stroke) / 2 - 2;
  var c = 2 * Math.PI * r;
  var dash = (Math.max(0, Math.min(100, pct)) / 100) * c;
  var mid = s / 2;
  var id = 'rg' + Math.round(pct) + Math.round(s) + color.replace('#','');
  return '<svg class="ring" width="'+s+'" height="'+s+'" viewBox="0 0 '+s+' '+s+'">'
    + '<defs><filter id="'+id+'" x="-50%" y="-50%" width="200%" height="200%">'
    + '<feGaussianBlur stdDeviation="3" result="b"/><feMerge><feMergeNode in="b"/>'
    + '<feMergeNode in="SourceGraphic"/></feMerge></filter></defs>'
    + '<circle cx="'+mid+'" cy="'+mid+'" r="'+r+'" fill="none" stroke="#1e293b" stroke-width="'+stroke+'"/>'
    + (dash > 0.05 ? ('<circle cx="'+mid+'" cy="'+mid+'" r="'+r+'" fill="none" stroke="'+color+'" stroke-width="'+stroke+'"'
    + ' stroke-dasharray="'+dash.toFixed(1)+' '+c.toFixed(1)+'" stroke-linecap="round"'
    + ' transform="rotate(-90 '+mid+' '+mid+')" filter="url(#'+id+')"/>') : '')
    + '<text x="'+mid+'" y="'+(mid + s*0.09)+'" text-anchor="middle" font-size="'+(s*0.23)+'"'
    + ' font-weight="700" fill="#f1f5f9">'+(center != null ? center : (Math.round(pct)+'<tspan font-size="'+(s*0.13)+'">%</tspan>'))+'</text>'
    + '</svg>';
}
function focusMiniRow(label,val,color){
  return '<div class="focus-mini-row"><span class="focus-mini-lbl">'+label+'</span><div class="focus-mini-track"><div class="focus-mini-fill" style="width:'+val+'%;background:'+color+'"></div></div></div>';
}
// intensityColorJs() removed in v2.0. Its last caller was the billing-week bar, which coloured
// days by their share of the week's BIGGEST day — a relative scale wearing status colours, so
// the busiest day always came out red regardless of whether it was a problem. That bar now
// judges each day against the user own average instead, and nothing else needed a continuous
// ramp, so the function went with it.

// Limit Hero (v1.9) — the three empirical numbers Anthropic never publishes, given the
// prominent top-of-dashboard treatment they were previously missing (session estimate used to
// be buried in the Rate Limits table further down; weekly only had one KPI card among five).
// Deliberately shows CURRENT status, not a forecast — renderKpiRow()'s "Limit Health" card
// already covers the forecast angle, this covers "where do I actually stand right now".
// Budget panel (v2.0 visual rework, from Björn's mockup): a large ring carrying the percentage,
// the raw figure and its target beside it, a progress bar underneath and a state pill. Same
// numbers as before — only the presentation changed, nothing new is computed or estimated.
var ZONE_LABEL = { good: 'Safe', warn: 'Close', bad: 'Over' };

// 2.5 ("percentages from Anthropic only"): a panel carries a percentage only when it came from
// Anthropic (the feed), or when it is the labelled weekly projection from such a value. o.pct null
// means no official value: grey, empty ring, counted tokens and the time to the reset instead.
// Every text in here is built from numbers and fixed English strings, never from log data.
function limitVerdict(p){ return p<=80 ? 'good' : (p<=100 ? 'warn' : 'bad'); }
function heroPanel2(o){
  var has = o.pct !== null && o.pct !== undefined;
  var verdict = has ? (o.verdict || limitVerdict(o.pct)) : 'neutral';
  var color = VERDICT_HEX[verdict];
  var barW = has ? Math.max(0, Math.min(100, o.pct)) : 0;
  var pill = o.pill || (has ? ZONE_LABEL[verdict] : 'No official value');
  return '<div class="hero-panel hero-'+verdict+(has ? '' : ' hero-unofficial')+'">'
    +'<div class="hero-label">'+o.label+'</div>'
    +'<div class="hero-caption">'+o.caption+'</div>'
    +'<div class="hero-main">'
      + ringSvg(has ? o.pct : 0, color, 112, has ? o.center : '–')
      +'<div class="hero-figures">'
        +'<div class="hero-num">'+fN(o.current)+' <span class="hero-num-unit">counted</span></div>'
        +(o.target ? '<div class="hero-target">'+o.target+'</div>' : '')
        +'<div class="hero-bar"><div class="hero-bar-fill" style="width:'+barW+'%;background:'+color+'"></div></div>'
        +'<span class="hero-pill" style="color:'+color+';border-color:'+color+'44;background:'+color+'1a">'
          +'<span class="hero-dot" style="background:'+color+'"></span>'+pill
        +'</span>'
      +'</div>'
    +'</div>'
    +'<div class="hero-sub">'+(o.sub || '')+'</div>'
    +'</div>';
}
function atLocal(ms){
  var d = new Date(ms);
  var hm = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return (d.toDateString() === new Date().toDateString()) ? hm : d.toLocaleDateString('en-GB', { weekday: 'short' }) + ' ' + hm;
}
function durText(ms){
  if (!(ms > 0)) return '0m';
  var dd = Math.floor(ms / 86400000), h = Math.floor((ms % 86400000) / 3600000), m = Math.floor((ms % 3600000) / 60000);
  return dd > 0 ? (dd+'d '+h+'h') : (h > 0 ? (h+'h '+m+'m') : (m+'m'));
}
function renderLimitHero(){
  var RL = D.rateLimit || {}, ws = D.weekStatus, O = RL.official || {};
  var noFeed = 'no official value, needs the feed';

  // ---- 5h window: official reading from the open window, or nothing ---------------------------
  var h5 = O.h5, h5Html;
  if (h5 && h5.state === 'official') {
    h5Html = heroPanel2({ label: 'Current 5h Window', caption: 'official percentage from Anthropic',
      current: D.currentWindow5h, pct: h5.pct, center: Math.round(h5.pct)+'%',
      sub: 'as of '+atLocal(h5.readAt)+(h5.tokSince > 0 ? ' &nbsp;·&nbsp; +'+fN(h5.tokSince)+' counted since. Within a window the official value can only rise, so it is a lower bound.' : '') });
  } else {
    h5Html = heroPanel2({ label: 'Current 5h Window', caption: O.hasFeed ? 'no official reading in this window yet' : noFeed,
      current: D.currentWindow5h, pct: null,
      sub: (RL.windowEnd && RL.windowEnd > RL.now ? 'resets in '+durText(RL.windowEnd - RL.now)+' &nbsp;·&nbsp; ' : '')+'input + output counted in this window' });
  }

  // ---- Today: a multiple of the usual day, grey, no limit -------------------------------------
  var dailyBase = D.avgDaily || 0, dailyHtml;
  if (dailyBase > 0) {
    var x = (D.todayTotal || 0) / dailyBase;
    dailyHtml = heroPanel2({ label: 'Today', caption: 'vs. your usual day &nbsp;·&nbsp; calendar day, since midnight',
      current: D.todayTotal || 0, pct: Math.min(100, x * 100), verdict: 'neutral', center: x.toFixed(1)+'x',
      pill: x.toFixed(1)+'x your usual day', target: 'usual day '+fN(Math.round(dailyBase)),
      sub: 'your average per active day over all stored days. Not a limit, Anthropic has none for days.' });
  } else {
    dailyHtml = heroPanel2({ label: 'Today', caption: 'vs. your usual day', current: D.todayTotal || 0, pct: null,
      pill: 'No history yet', sub: 'Not enough history yet to know what a usual day looks like for you.' });
  }

  // ---- Week: official, projected between readings, projected since reset, or nothing ----------
  var wk = O.wk, wkHtml;
  var left = ws.remainingDays+' day'+(ws.remainingDays !== 1 ? 's' : '')+' left in this billing week';
  if (wk && wk.state === 'official') {
    wkHtml = heroPanel2({ label: 'This Week', caption: 'official percentage from Anthropic',
      current: ws.soFar, pct: wk.pct, center: Math.round(wk.pct)+'%',
      sub: (wk.reached ? 'limit reached' : 'as of '+atLocal(wk.readAt))+' &nbsp;·&nbsp; '+left });
  } else if (wk && wk.state === 'projected') {
    wkHtml = heroPanel2({ label: 'This Week', caption: 'projected from the last official value',
      current: ws.soFar, pct: wk.pct, center: '≈'+Math.round(wk.pct)+'%',
      sub: 'official '+Math.round(wk.basePct)+'% at '+atLocal(wk.readAt)+', carried forward with +'+fN(wk.tokSince)+' counted since, against the weekly limit the feed implies (~'+fN(RL.weekLimit)+') &nbsp;·&nbsp; '+left });
  } else if (wk && wk.state === 'sinceReset') {
    wkHtml = heroPanel2({ label: 'This Week', caption: 'projected since the weekly reset',
      current: ws.soFar, pct: wk.pct, center: '≈'+Math.round(wk.pct)+'%',
      sub: 'no reading since the reset yet, carried forward from 0% with the limit of last week (~'+fN(RL.weekLimit)+') &nbsp;·&nbsp; '+left });
  } else {
    wkHtml = heroPanel2({ label: 'This Week', caption: O.hasFeed ? 'no official reading this week yet' : noFeed,
      current: ws.soFar, pct: null,
      sub: 'resets in '+durText((RL.nextReset || 0) - (RL.now || 0))+' &nbsp;·&nbsp; input + output counted this billing week' });
  }

  // Overall zone = worst of the official values only (5h reading, week official or projected).
  // Today is excluded, it is no limit. Without any official value there is no zone at all.
  var vals = [];
  if (h5 && h5.state === 'official') vals.push(h5.pct);
  if (wk && (wk.state === 'official' || wk.state === 'projected' || wk.state === 'sinceReset')) vals.push(wk.pct);
  var worst = vals.length ? 'good' : 'neutral';
  vals.forEach(function(q){ var v = limitVerdict(q); if (v === 'bad' || (v === 'warn' && worst === 'good')) worst = v; });
  var zoneText = { good:'GREEN ZONE', warn:'AMBER ZONE', bad:'RED ZONE', neutral:'NO OFFICIAL VALUES' }[worst];
  var zoneSub  = { good:"You're well within your limits.",
                   warn:'Approaching one of your limits.',
                   bad:'At or past one of your limits.',
                   neutral:'Set up the feed to see where you stand against your limits.' }[worst];
  var zoneCol  = VERDICT_HEX[worst];

  document.getElementById('limitHero').innerHTML =
      '<div class="hero-shell hero-shell-'+worst+'">'
    +   '<div class="hero-head">'
    +     '<div>'
    +       '<div class="hero-title">AI Budget Status</div>'
    +       '<div class="hero-title-note">Percentages only from Anthropic (via the feed), always with the time of the reading. Tokens are counted locally: input and output. Anthropic also counts the context a session sends along, so percentage and tokens do not match directly.</div>'
    +     '</div>'
    +     '<div class="hero-zone" style="border-color:'+zoneCol+'55;background:'+zoneCol+'14">'
    +       '<span class="hero-zone-dot" style="background:'+zoneCol+'"></span>'
    +       '<div><div class="hero-zone-txt" style="color:'+zoneCol+'">'+zoneText+'</div>'
    +       '<div class="hero-zone-sub">'+zoneSub+'</div></div>'
    +     '</div>'
    +   '</div>'
    +   '<div class="hero-row">' + h5Html + dailyHtml + wkHtml + '</div>'
    + '</div>';
}

function renderKpiRow(){
  var ws=D.weekStatus, fs=D.focusScore;
  var pastTokens=ws.days.filter(function(d){return d.status!=='future';}).map(function(d){return d.tokens;});
  var wfSpark=sparklineSvg(pastTokens.length>1?pastTokens:[0,0],'#3987E5');
  var wfCard='<div class="kpi-card" style="border-left-color:#3987E5"><div><div class="kpi-label">Weekly Forecast</div>'
    +'<div class="kpi-val">'+fN(ws.forecast)+'</div><div class="kpi-sub">so far '+fN(ws.soFar)+'</div></div>'+wfSpark+'</div>';

  // 2.5: only against the weekly limit the feed implies. Without the feed there is nothing to
  // compare with, and the card says how to get there instead of estimating.
  var lhColor=VERDICT_HEX[ws.verdict]||VERDICT_HEX.neutral;
  var lhBody = ws.weeklyLimitEst
    ? ('<div class="kpi-val" style="font-size:15px">'+ws.pct+'%</div><div class="kpi-sub">'+(ws.daysUntilExhausted!==null?('~'+ws.daysUntilExhausted.toFixed(1)+'d budget left'):'forecast of the limit')+'</div>')
    : '<div class="kpi-sub" style="line-height:1.4;max-width:110px">Needs the feed for an official weekly value</div>';
  var lhGauge = ws.weeklyLimitEst ? gaugeSvg(ws.pct||0,lhColor) : '';
  var lhCard='<div class="kpi-card" style="border-left-color:'+lhColor+'" title="Forecast for the end of the billing week against the weekly limit implied by the official percentage"><div><div class="kpi-label">Limit Health</div>'+lhBody+'</div>'+lhGauge+'</div>';

  var ceCard='<div class="kpi-card" id="kpiCache" style="border-left-color:#0CA30C"></div>';
  var dvCard='<div class="kpi-card" id="kpiVelocity" style="border-left-color:#9085E9"></div>';

  var fsColor=fs.color;
  var fsCard='<div class="kpi-card" style="border-left-color:'+fsColor+'"><div style="width:100%"><div class="kpi-label">Focus Score</div>'
    +'<div class="kpi-val">'+fs.score+'<span style="font-size:11px;color:#64748b">/100</span></div>'
    +'<span class="kpi-badge" style="background:'+fsColor+'22;color:'+fsColor+'">'+fs.badge+'</span>'
    +'<div class="focus-mini">'
    +focusMiniRow('Cache',fs.components.cache,'#199E70')
    +focusMiniRow('Cont.',fs.components.continuity,'#3987E5')
    +focusMiniRow('Depth',fs.components.depth,'#9085E9')
    +'</div></div></div>';

  document.getElementById('kpiRow').innerHTML = wfCard+lhCard+ceCard+dvCard+fsCard;
}

// 2.5: the reset comes from the plugin (D.rateLimit.nextReset), which knows the user's real reset
// instant from the feed or a weekly-limit message. Up to 2.1 this was hard-wired to Sunday 16:00
// UTC, which is one account's schedule, not everyone's.
function resetInstant(){ return new Date((D.rateLimit && D.rateLimit.nextReset) || Date.now()); }
function resetClockLocal(){ return resetInstant().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
function resetDayShort(){ return resetInstant().toLocaleDateString('en-GB', { weekday: 'short' }); }

function renderWeekBar(){
  var ws=D.weekStatus;
  var resetAt = resetClockLocal(), resetDay = resetDayShort();
  var noteEl = document.getElementById('weekWindowNote');
  if (noteEl) noteEl.textContent = '(' + resetDay + ' ' + resetAt + ' → ' + resetDay + ' ' + resetAt + ', your local time)';
  // Buckets are named after the day they END on (fixed 01.10.2026, see git history). Colour =
  // each day against the user's own average (no daily quota exists), height = relative magnitude.
  var lbls=[];
  for (var k=0;k<7;k++){ lbls.push(new Date(ws.days.length ? (resetInstant().getTime() - (7-k-1)*86400000) : Date.now()).toLocaleDateString('en-GB',{weekday:'short'})); }
  var dailyBase = D.avgDaily || null;
  var maxTok = Math.max.apply(null, ws.days.map(function(d){ return d.tokens; }).concat([1]));
  var html=ws.days.map(function(d,i){
    var cls='week-day'+(d.status==='future'?' future':'')+(d.status==='current'?' current':'');
    var col;
    if (!d.tokens)       col = '#2b3a52';
    else if (!dailyBase) col = '#475569';
    else {
      var q = (d.tokens / dailyBase) * 100;
      col = VERDICT_HEX[q <= 150 ? 'good' : (q <= 200 ? 'warn' : 'bad')];
    }
    var fillPct = d.status === 'future' ? 0
                : (d.tokens ? Math.max(6, (d.tokens / maxTok) * 100) : 0);
    var lbl = d.status==='current' ? 'Today' : lbls[i];
    var share = (dailyBase && d.tokens) ? Math.round((d.tokens/dailyBase)*100) + '% of your usual day' : '';
    return '<div class="'+cls+'" title="'+(share||'no activity')+'">'
      + '<div class="week-fill" style="height:'+fillPct.toFixed(1)+'%;background:'+col+'"></div>'
      + '<div class="week-txt"><span>'+lbl+'</span>'
      + (d.status!=='future' ? ('<span>'+fN(d.tokens)+'</span>') : '') + '</div>'
      + '</div>';
  }).join('');
  document.getElementById('weekBar').innerHTML=html;
  var vEl=document.getElementById('weekVerdict');
  var vText = ws.verdict==='good'?'On track':ws.verdict==='warn'?'Approaching limit':ws.verdict==='bad'?'Likely to exceed':'No official weekly value';
  vEl.textContent=vText;
  vEl.style.background=VERDICT_HEX[ws.verdict]+'22';
  vEl.style.color=VERDICT_HEX[ws.verdict];
  var left = ws.remainingDays+' day'+(ws.remainingDays!==1?'s':'')+' left in this billing week';
  var foot = ws.weeklyLimitEst
    ? ('Forecast '+fN(ws.forecast)+' of the weekly limit the official percentage implies (~'+fN(ws.weeklyLimitEst)+') by '+resetDay+' '+resetAt+' &nbsp;·&nbsp; '+left+'. Each bar is a 24-hour slice of that week, running '+resetAt+' to '+resetAt+' so the seven of them tile the week exactly. Anthropic measures no day at all.'
      +(ws.cleared?' Your weekly limit was reset early this week: the ~'+fN(ws.cleared)+' tokens used before that are left out of the comparison.':''))
    : ('No official weekly value (needs the feed), so there is nothing to compare against. '+fN(ws.soFar)+' tokens so far this billing week, '+left+'.');
  document.getElementById('weekFoot').innerHTML=foot;
}

var cDailyChart=null, cCacheChart=null;
function computeCacheForSlice(slice){
  var create=0, read=0;
  slice.forEach(function(d){ create+=d.cacheCreate||0; read+=d.cacheRead||0; });
  return { create: create, read: read, ratio: create>0 ? parseFloat((read/create).toFixed(1)) : 0 };
}
function applyPeriod(nStr){
  var n=parseInt(nStr,10);
  var slice=D.allDays.slice(-n);
  var totalTok=0, totalReqs=0, activeDays=0;
  slice.forEach(function(d){ totalTok+=(d.input||0)+(d.output||0); totalReqs+=d.reqs||0; if((d.reqs||0)>0) activeDays++; });
  var avgPerActiveDay = activeDays>0 ? Math.round(totalTok/activeDays) : 0;
  var cache = computeCacheForSlice(slice);

  // All four cards share the same period-scoped slice (Björn, 01.09.2026 — spotted that only the
  // first card's label said "(N days)" even though all four numbers change together whenever the
  // period dropdown changes). Every label now states the period explicitly, not just the first.
  document.getElementById('summaryCards').innerHTML =
      '<div class="card"><div class="cv">'+fN(totalTok)+'</div><div class="cl">Tokens ('+n+' days)</div></div>'
    + '<div class="card"><div class="cv">'+totalReqs.toLocaleString('en-GB')+'</div><div class="cl">API calls ('+n+' days)</div></div>'
    + '<div class="card"><div class="cv">'+activeDays+' / '+n+'</div><div class="cl">Active days ('+n+' days)</div></div>'
    + '<div class="card"><div class="cv">'+fN(avgPerActiveDay)+'</div><div class="cl">Avg tokens / active day ('+n+' days)</div></div>';

  document.getElementById('dailyChartTitle').textContent = 'Daily token usage, '+n+' days (by model)';
  document.getElementById('cacheCardsTitle').innerHTML = 'Cache efficiency &amp; usage patterns <span class="live-note">('+n+' days)</span>';

  // Status role (v2.0) — cache efficiency is a verdict, so it uses the status palette, not
  // token-type colours (the old scale ran green, Input blue, amber, Opus purple, mixing both
  // roles). Same four steps as the focus score, so the two verdicts never disagree on what a
  // colour means. The middle steps are a scale, not an alarm — the badge text beside them
  // ("Balanced", "Exploratory") carries the actual wording.
  var ceColor = cache.ratio>=8?'#0CA30C':cache.ratio>=3?'#FAB219':cache.ratio>=1?'#EC835A':'#6B7280';
  var ceLabel = cache.ratio>=8?'Deep focus':cache.ratio>=3?'Balanced':cache.ratio>=1?'Exploratory':'Minimal reuse';
  var spark14c = slice.slice(-14).map(function(d){ return (d.cacheCreate>0)?(d.cacheRead/d.cacheCreate):0; });
  var kpiCache = document.getElementById('kpiCache');
  kpiCache.style.borderLeftColor=ceColor;
  // Same period-labeling fix as the summary cards above (Björn, 01.09.2026) — both KPI cards are
  // period-reactive (change with the dropdown) but only showed a static title before.
  kpiCache.innerHTML =
      '<div><div class="kpi-label">Cache Efficiency ('+n+' days)</div><div class="kpi-val">'+cache.ratio+'×</div>'
    + '<span class="kpi-badge" style="background:'+ceColor+'22;color:'+ceColor+'">'+ceLabel+'</span></div>'
    + sparklineSvg(spark14c,ceColor);

  // Snapshot for the KPI CSV export (v2.0) — stored here rather than recomputed in the export
  // itself, so the file can never disagree with the cards currently on screen. Every value is
  // raw; formatting stays a display concern.
  lastKpis = {
    periodDays: n,
    totalTokens: totalTok,
    apiCalls: totalReqs,
    activeDays: activeDays,
    avgPerActiveDay: avgPerActiveDay,
    cacheRatio: cache.ratio,
    cacheLabel: ceLabel,
    cacheCreate: cache.create,
    cacheRead: cache.read,
  };

  var spark14v = slice.slice(-14).map(function(d){ return (d.input||0)+(d.output||0); });
  document.getElementById('kpiVelocity').innerHTML =
      '<div><div class="kpi-label">Daily Velocity ('+n+' days)</div><div class="kpi-val">'+fN(avgPerActiveDay)+'</div>'
    + '<div class="kpi-sub">tokens / active day</div></div>'
    + sparklineSvg(spark14v,'#9085E9');

  var models=['Haiku','Sonnet','Opus','Fable','Other'];
  var used=models.filter(function(m){return slice.some(function(d){return d[m]>0;});});
  var dailyData={labels:slice.map(function(d){return d.label;}),datasets:used.map(function(m){return{label:m,data:slice.map(function(d){return d[m]||0;}),backgroundColor:C[m],stack:'s'};})};
  if(cDailyChart){ cDailyChart.data=dailyData; cDailyChart.update(); }
  else { cDailyChart=new Chart(document.getElementById('cDaily'),{type:'bar',data:dailyData,options:{responsive:true,scales:{x:{stacked:true,grid:{color:'rgba(255,255,255,0.05)'}},y:{stacked:true,grid:{color:'rgba(255,255,255,0.05)'},ticks:{callback:function(v){return fN(v);}}}},plugins:{legend:{position:'top',labels:{boxWidth:10,font:{size:11}}},tooltip:{callbacks:{label:function(ctx){return' '+ctx.dataset.label+': '+fN(ctx.raw);}}}}}}); }

  document.getElementById('ccCreate').textContent=fN(cache.create);
  document.getElementById('ccRead').textContent=fN(cache.read);
  document.getElementById('ccRatio').textContent=cache.ratio+'x';
  var rc=document.getElementById('ccRatioCard'); var r=cache.ratio;
  // Same status steps as ceColor above — deliberately identical thresholds and hexes, so the
  // card border and the KPI tile can never show a different verdict for the same ratio.
  rc.style.borderColor = r>=8?'#0CA30C':r>=3?'#FAB219':r>=1?'#EC835A':r>0?'#6B7280':'#334155';
  var h='',t='';
  if(!cache.create&&!cache.read){h='No cache data.';t='No cache tokens recorded in the last '+n+' days.';}
  else if(r>=8){h='Deep focus mode.';t='You work intensely with the same context. Docs, artifacts or long chats are reused heavily: the model reads from cache instead of reprocessing. Efficient and cost-effective.';}
  else if(r>=3){h='Balanced usage.';t='Focused phases alternate with fresh tasks. You bring new context regularly but also reuse existing material across multiple requests.';}
  else if(r>=1){h='Exploratory mode.';t='You bring new context frequently: many different projects, short sessions, or frequent topic switches. Cache is created but rarely reused intensively.';}
  else{h='Minimal cache reuse.';t='Almost every request brings fresh context. Highly exploratory or many independent short sessions without repeating the same source material.';}
  var hint='Cache Write costs 1.25× the input price for a 5-minute cache and 2× for a 1-hour cache (the usual kind for Claude Code on a subscription), so you pay a premium to store the context. Cache Read costs 0.1× (0.05× on Opus and Sonnet 5.5 and 5.6), far cheaper to reuse than reprocess. The Reuse Factor (Read ÷ Write) shows whether your investment in caching is paying off.';
  document.getElementById('ccExplain').innerHTML='<strong>'+h+'</strong> '+t+'<div class="hint">'+hint+'</div>';

  var cacheChartData={labels:slice.map(function(d){return d.label;}),datasets:[{label:'Cache Write',data:slice.map(function(d){return d.cacheCreate||0;}),borderColor:'#199E70',backgroundColor:'rgba(25,158,112,0.08)',tension:0.35,fill:true,pointRadius:2,pointHoverRadius:4},{label:'Cache Read',data:slice.map(function(d){return d.cacheRead||0;}),borderColor:'#9085E9',backgroundColor:'rgba(144,133,233,0.08)',tension:0.35,fill:true,pointRadius:2,pointHoverRadius:4}]};
  if(cCacheChart){ cCacheChart.data=cacheChartData; cCacheChart.update(); }
  else { cCacheChart=new Chart(document.getElementById('cCache'),{type:'line',data:cacheChartData,options:{responsive:true,interaction:{mode:'index',intersect:false},plugins:{legend:{position:'top',labels:{boxWidth:10,font:{size:11}}},tooltip:{callbacks:{label:function(ctx){return' '+ctx.dataset.label+': '+fN(ctx.raw);}}}},scales:{x:{grid:{color:'rgba(255,255,255,0.05)'}},y:{beginAtZero:true,grid:{color:'rgba(255,255,255,0.05)'},ticks:{callback:function(v){return fN(v);}}}}}}); }

  renderProjects(n);
}

(function(){
  var note = '(live data, last '+D.liveWindowDays+' days)';
  document.getElementById('liveNote1').textContent=note;
  document.getElementById('liveNote2').textContent=note;
  document.getElementById('liveNote3').textContent=note;

  var dist=D.dist30.filter(function(m){return m.count>0;});
  new Chart(document.getElementById('cModel'),{type:'doughnut',data:{labels:dist.map(function(m){return m.name;}),datasets:[{data:dist.map(function(m){return m.count;}),backgroundColor:dist.map(function(m){return C[m.name]||C.Other;}),borderWidth:2,borderColor:'#0f172a'}]},options:{responsive:true,plugins:{legend:{position:'bottom',labels:{boxWidth:10,font:{size:11}}},tooltip:{callbacks:{label:function(ctx){var m=dist[ctx.dataIndex];return' '+m.name+': '+m.count+' calls ('+m.pct+'%)';}}}}}});
  new Chart(document.getElementById('cDist'),{type:'bar',data:{labels:D.hist.map(function(h){return h.label;}),datasets:[{data:D.hist.map(function(h){return h.count;}),backgroundColor:'#3987E5',borderRadius:3}]},options:{responsive:true,plugins:{legend:{display:false},tooltip:{callbacks:{label:function(ctx){return' '+ctx.raw+' requests';}}}},scales:{x:{grid:{color:'rgba(255,255,255,0.05)'}},y:{beginAtZero:true,grid:{color:'rgba(255,255,255,0.05)'}}}}});
  var tbody=document.getElementById('tSess');
  D.sessions.forEach(function(s){var tr=document.createElement('tr');var col=C[s.primary]||C.Other;tr.innerHTML='<td style="font-family:monospace;color:#64748b">'+esc(s.id)+'…</td><td>'+esc(s.start)+'</td><td style="color:#f1f5f9;font-weight:600">'+fN(s.tokens)+'</td><td>'+esc(s.reqs)+'</td><td><span class="badge" style="background:'+col+'22;color:'+col+'">'+esc(s.primary)+'</span></td>';tbody.appendChild(tr);});
}());

// ── Rate Limits section ──────────────────────────────────────────
(function(){
  var RL = D.rateLimit;
  if (!RL) return;
  var estEl = document.getElementById('rlEst');
  var estHtml = '';
  // 2.5: the span at which the 5h window has filled up, no estimated limit any more.
  var sp = RL.span;
  if (sp && sp.n > 1) {
    estHtml += '<strong>Your 5h window has filled up after ' + fN(sp.min) + ' to ' + fN(sp.max) + ' (input + output)</strong>'
      + ' &nbsp;·&nbsp; ' + sp.n + ' observed hits, window start ' + (sp.anchored ? 'as reported by Anthropic where the feed knows it' : 'rebuilt from your logs');
  } else if (sp && sp.n === 1) {
    estHtml += '<strong>Your 5h window has filled up once so far, after ' + fN(sp.min) + ' (input + output)</strong>';
  } else {
    estHtml += '<strong>No 5h-limit hit with more than 50 K tokens in its window so far.</strong>';
  }
  estHtml += '<br>How fast a window fills depends mostly on how much context a session carries through the cache, which is why the span is wide. Token Usage therefore shows no estimated limit: percentages come from Anthropic only, via the feed.';
  estHtml += '<br><span style="color:#64748b;font-size:11px">'
    + RL.totalSession + ' 5h-limit hit' + (RL.totalSession !== 1 ? 's' : '')
    + ' &nbsp;·&nbsp; ' + RL.totalWeekly + ' weekly-limit hit' + (RL.totalWeekly !== 1 ? 's' : '')
    + ' in last 30 days.'
    + ' Counted from Claude Code activity only (terminal, Obsidian, editors, desktop agent mode);'
    + ' plain chat in the desktop app or on claude.ai draws on the same plan limit but records no'
    + ' token counts locally, so a limit was likely reached at a higher total than shown here.</span>';
  estEl.innerHTML = estHtml;
  var tbody = document.getElementById('tRL');
  RL.events.forEach(function(ev) {
    var tr  = document.createElement('tr');
    var dt  = new Date(ev.timestamp);
    var dStr = fD(ev.timestamp, 'short');
    var tStr = dt.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    var col  = ev.type === 'weekly' ? '#D03B3B' : '#FAB219';
    var tok = ev.type === 'weekly'
      ? (ev.tokWeek > 0 ? fN(ev.tokWeek) + '<br><span style="font-size:10px;color:#64748b">billing week</span>' : '—')
      : (ev.tok5h  > 0 ? fN(ev.tok5h)   + '<br><span style="font-size:10px;color:#64748b">5h window</span>'   : '—');
    tr.innerHTML = '<td>' + dStr + '</td><td>' + tStr + '</td>'
      + '<td><span class="badge" style="background:' + col + '22;color:' + col + '">' + esc(ev.type) + '</span></td>'
      + '<td style="color:#f1f5f9;font-weight:600">' + tok + '</td>'
      + '<td style="color:#64748b">' + esc(ev.reset || '—') + '</td>';
    tbody.appendChild(tr);
  });
  if (RL.weeks && RL.weeks.length > 0) {
    new Chart(document.getElementById('cWeekly'), {
      type: 'bar',
      data: {
        labels: RL.weeks.map(function(w) { return w.label; }),
        datasets: [{
          label: 'Tokens (inp+out)',
          data: RL.weeks.map(function(w) { return w.tokens; }),
          backgroundColor: RL.weeks.map(function(w) { return w.hitWeekly ? '#D03B3B' : '#3987E5'; }),
          borderRadius: 3,
        }]
      },
      options: {
        responsive: true,
        plugins: {
          legend: { display: false },
          tooltip: { callbacks: { label: function(ctx) {
            var w = RL.weeks[ctx.dataIndex];
            return ' ' + fN(ctx.raw) + (w.hitWeekly ? '  ⚠ weekly limit hit' : '');
          }}}
        },
        scales: {
          x: { grid: { color: 'rgba(255,255,255,0.05)' } },
          y: { beginAtZero: true, grid: { color: 'rgba(255,255,255,0.05)' }, ticks: { callback: function(v) { return fN(v); } } }
        }
      }
    });
  }
}());

// ── Reports tab ────────────────────────────────────────────────
// table-layout:auto (the default) stretches every column proportionally to fill width:100% —
// fine for the multi-column tables elsewhere on the dashboard, but for a 2-column key/value
// table it drags the label column out to roughly half the container width, leaving a big gap
// before the value. "width:1%" + "white-space:nowrap" on the first cell is the standard trick
// to force that column to shrink to its content instead, so label and value sit close together.
function simpleTable(rows){ return '<table><tbody>'+rows.map(function(r){return '<tr><td style="color:#94a3b8;width:1%;white-space:nowrap;padding-right:28px">'+esc(r[0])+'</td><td style="color:#f1f5f9;font-weight:600">'+esc(r[1])+'</td></tr>';}).join('')+'</tbody></table>'; }
function reportTable(title, rows){ return '<div class="cb report-section"><h2>'+esc(title)+'</h2>'+simpleTable(rows)+'</div>'; }
function renderReports(){
  var R=D.report;
  var html='';
  if(R.lastAction){
    html+=reportTable('Last Action',[['Model',R.lastAction.model],['Timestamp',R.lastAction.timestamp],['Input',R.lastAction.input],['Output',R.lastAction.output],['Cache Write',R.lastAction.cacheCreate],['Cache Read',R.lastAction.cacheRead]]);
  }
  html+='<div class="cb report-section"><h2>5h Window</h2>';
  if(R.window5h){
    var rows=[['Input',R.window5h.input],['Output',R.window5h.output],['Cache Write',R.window5h.cacheCreate],['Cache Read',R.window5h.cacheRead],['Total (In+Out)',R.window5h.total]];
    if(R.window5h.resetsIn) rows.push(['Window resets in', R.window5h.resetsIn]);
    html+=simpleTable(rows);
  } else { html+='<div style="color:#94a3b8;font-size:12px">No activity in the last 5 hours.</div>'; }
  html+='</div>';
  R.periods.forEach(function(p){
    html+=reportTable(p.title,[['Input',p.input],['Output',p.output],['Cache Write',p.cacheCreate],['Cache Read',p.cacheRead],['API Calls',p.calls]]);
  });
  if(R.models7.length){
    var rows7h=R.models7.map(function(m){return '<tr><td>'+esc(m.name)+'</td><td>'+esc(m.count)+'</td><td>'+esc(m.pct)+'%</td><td>'+esc(m.tokens)+'</td></tr>';}).join('');
    html+='<div class="cb report-section"><h2>Models (7 Days)</h2><table><thead><tr><th>Model</th><th>Calls</th><th>%</th><th>Tokens</th></tr></thead><tbody>'+rows7h+'</tbody></table></div>';
  }
  var cacheNote = R.cache.activeInPeriod!==null
    ? ('<div style="font-size:11px;color:#64748b;line-height:1.6;margin-top:10px">'+R.cache.activeInPeriod+' of '+R.cache.periodDays+' days had activity, the rest were quiet days (weekends, time off) or predate what is archived.</div>')
    : '';
  html+='<div class="cb report-section"><h2>Cache Efficiency ('+R.cache.periodDays+' Days)</h2>'
    +simpleTable([['Cache Write',R.cache.write],['Cache Read',R.cache.read],['Reuse Factor (Read/Write)',R.cache.reuse+'x']])
    +cacheNote+'</div>';
  if(R.chart7.length){
    var rows7=R.chart7.map(function(d){return '<tr><td>'+esc(d.date)+(d.isToday?' (today)':'')+'</td><td>'+esc(d.input)+'</td><td>'+esc(d.output)+'</td><td>'+esc(d.total)+'</td></tr>';}).join('');
    html+='<div class="cb report-section"><h2>7-Day Overview</h2><table><thead><tr><th>Date</th><th>Input</th><th>Output</th><th>Total</th></tr></thead><tbody>'+rows7+'</tbody></table></div>';
  }
  document.getElementById('paneReports').innerHTML=html;
}

// Vault/project breakdown (01.09.2026) — D.projects (overview, one row per vault, already
// collision-safe-labeled server-side) + a day×vault matrix re-derived from D.allDays for
// whichever period is currently selected (n), same "re-slice from the one embedded allDays array"
// approach applyPeriod() already uses for the daily chart/model cards/cache KPIs, so no second
// payload is needed just for this tab. Called once at startup (via applyPeriod(D.defaultPeriod)
// below) and again every time the period dropdown changes (from inside applyPeriod() itself).
// Sortable Projects Overview (Björn, 01.09.2026) — click a column header to sort by it, click
// again to flip direction. State persists across re-renders (period dropdown changes, sort
// clicks) since it lives outside renderProjects() itself, same pattern as cDailyChart/cCacheChart
// persisting across applyPeriod() calls.
var PROJECT_COLS = [
  { key: 'label',      title: 'Vault / root',  type: 'string' },
  { key: 'tokens',      title: 'Tokens',        type: 'number' },
  { key: 'pct',         title: '%',             type: 'number' },
  { key: 'activeDays',  title: 'Active Days',   type: 'number' },
  { key: 'firstTs',     title: 'First Active',  type: 'number' },
  { key: 'lastTs',      title: 'Last Active',   type: 'number' },
];
var projectSort = { key: 'tokens', dir: 'desc' };
// Sub-project detail toggle (Björn, v1.8) — off by default, so the Projects Overview stays a
// clean one-row-per-vault table. When switched ON it is a real "show me the detail" mode:
// every vault with sub-folder drift (p.projects, already computed server-side by
// _computeProjectOverview() and embedded in D.projects — no second data path) is expanded
// immediately to its indented sub-rows, styled distinctly (tinted, tree connector, "N sub"
// badge on the vault) so the two states are visibly different. The per-vault caret then only
// collapses individual vaults again (opt-out via projCollapsed, not opt-in). Sorting still
// applies to vault rows only; sub-rows hang off their vault in server-sorted order. State
// lives outside renderProjects() so it survives re-renders — same pattern as projectSort.
var projSubDetail = false;
var projCollapsed = {}; // label -> true: this vault's sub-rows are hidden while detail mode is on

function toggleProjectSort(key){
  if (projectSort.key === key) { projectSort.dir = projectSort.dir === 'asc' ? 'desc' : 'asc'; }
  else { projectSort.key = key; projectSort.dir = 'desc'; }
  renderProjects();
}

function setProjSubDetail(on){ projSubDetail = on; projCollapsed = {}; renderProjects(); }
function toggleProjVault(label){ projCollapsed[label] = !projCollapsed[label]; renderProjects(); }

// ── CSV export (v2.0) ───────────────────────────────────────────
// Runs entirely in the browser. The dashboard is a static file with no channel back into
// Obsidian (see _generateDashboard()), but every number it draws is already embedded in D —
// so each CSV is built in memory from the very same arrays the tables render from and handed
// to the browser as a download. No write access, no network, no dependency.
// One file per table rather than a single zip (Björn, 30.09.2026): zipping in the browser
// would have meant bundling a library, i.e. the plugin's first real dependency and a new
// check at every community review. A button per table also matches what you are looking at.
// Values are written raw, NOT through fN() — a CSV is for calculating with, so 1560000 goes
// in, not "1.56 M". Dates go in as ISO so they sort correctly in every tool.
function csvCell(v){
  if (v === null || v === undefined) return '';
  var s = String(v);
  // 2.5: same formula guard as csvSafeText() on the plugin side (CSV injection, OWASP).
  if (typeof v !== 'number' && /^[=+\\-@\\t\\r]/.test(s) && !/^[-+]?\\d+([.,]\\d+)?%?$/.test(s)) s = "'" + s;
  // RFC 4180: quote if the value holds a delimiter, quote or line break; escape quotes by doubling.
  // 2.7: Excel European (setting "Format" on the Reports page): decimal comma, semicolon.
  // Numbers are never quoted: the decimal comma of the European format is not its delimiter.
  if (typeof v === 'number') return (D.csvFormat === 'excel-eu' && Math.floor(v) !== v) ? s.replace('.', ',') : s;
  return /[",;\\n\\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}
function csvFrom(rows){
  return rows.map(function(r){ return r.map(csvCell).join(D.csvFormat === 'excel-eu' ? ';' : ','); }).join('\\r\\n');
}
function csvIso(ts){
  var d = new Date(ts);
  function p(x){ return (x < 10 ? '0' : '') + x; }
  return d.getFullYear() + '-' + p(d.getMonth()+1) + '-' + p(d.getDate());
}
function downloadCsv(name, rows){
  // BOM first, so Excel reads it as UTF-8 — vault and sub-folder names routinely carry umlauts
  // and accents, which turn into mojibake without it. Built via fromCharCode rather than an
  // escape so it survives the template-string layer this dashboard code lives in.
  var blob = new Blob([String.fromCharCode(0xFEFF) + csvFrom(rows)], { type: 'text/csv;charset=utf-8' });
  var url  = URL.createObjectURL(blob);
  var a    = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(function(){ URL.revokeObjectURL(url); }, 0);
}
function csvName(part){ return 'token-usage-' + part + '-' + csvIso(Date.now()) + '.csv'; }

// Header CSV menu (Björn, 30.09.2026) — replaced three small per-table buttons, which sat next
// to the numbers and were easy to miss entirely. One visible entry point next to the tabs
// instead, offering each report individually plus all three at once.
function wireCsvMenu(){
  var menu = document.getElementById('csvMenu');
  var trig = document.getElementById('csvTrigger');
  if (!menu || !trig) return;
  var actions = { projects: exportProjectsCsv, daily: exportDailyCsv, kpis: exportKpisCsv, ptree: exportPtreeCsv, all: exportAllCsv };
  trig.onclick = function(e){ e.stopPropagation(); menu.classList.toggle('open'); };
  Array.prototype.forEach.call(menu.querySelectorAll('[data-csv]'), function(b){
    b.onclick = function(e){
      e.stopPropagation();
      menu.classList.remove('open');
      var fn = actions[b.getAttribute('data-csv')];
      if (fn) fn();
    };
  });
  // Click anywhere else closes it — the usual dropdown contract.
  document.addEventListener('click', function(){ menu.classList.remove('open'); });
  document.addEventListener('keydown', function(e){ if (e.key === 'Escape') menu.classList.remove('open'); });
}

// Filled by applyPeriod() on every period change, read by exportKpisCsv().
var lastKpis = null;

// Dashboard key figures: a flat Metric/Value/Unit list rather than a rebuilt card layout —
// a CSV of nine headline numbers is something you paste into a tracking sheet, so one metric
// per row beats trying to mirror the visual grid. Week and limit figures come straight from D
// (they do not depend on the period dropdown); the rest comes from the lastKpis snapshot.
function exportKpisCsv(){
  var k = lastKpis || {};
  var ws = D.weekStatus || {};
  var fs = D.focusScore || {};
  var rl = D.rateLimit || {};
  var rows = [['Metric','Value','Unit','Scope']];
  function add(m, v, u, s){ rows.push([m, (v === null || v === undefined) ? '' : v, u || '', s || '']); }
  var per = k.periodDays ? k.periodDays + ' days' : '';
  add('Total tokens',            k.totalTokens,     'tokens',        per);
  add('API calls',               k.apiCalls,        'calls',         per);
  add('Active days',             k.activeDays,      'days',          per);
  add('Period length',           k.periodDays,      'days',          per);
  add('Avg tokens per active day', k.avgPerActiveDay, 'tokens',      per);
  add('Cache efficiency',        k.cacheRatio,      'ratio (x)',     per);
  add('Cache efficiency label',  k.cacheLabel,      '',              per);
  add('Cache write',             k.cacheCreate,     'tokens',        per);
  add('Cache read',              k.cacheRead,       'tokens',        per);
  add('Focus score',             fs.score,          'of 100',        per);
  add('Focus score label',       fs.badge,          '',              per);
  add('Week so far',             ws.soFar,          'tokens',        'current billing week');
  add('Week forecast',           ws.forecast,       'tokens',        'current billing week');
  add('Week forecast share of feed limit', ws.pct,  '%',             ws.weeklyLimitEst ? 'forecast against the weekly limit the feed implies' : 'no feed');
  // 2.5: same rows as the plugin-side export (_csvRows), official values with the time of the
  // reading, the labelled projection and the span. The estimated limits are gone.
  var O = rl.official || {};
  function iso(ms){ return ms ? new Date(ms).toISOString() : ''; }
  var h5o = (O.h5 && O.h5.state === 'official') ? O.h5 : null;
  add('5h official',             h5o ? h5o.pct : null, '%',            h5o ? 'feed reading at ' + iso(h5o.readAt) : (O.hasFeed ? 'no reading in the current window' : 'no feed'));
  add('5h counted since reading', h5o ? h5o.tokSince : null, 'tokens', h5o ? 'since ' + iso(h5o.readAt) : '');
  var wko = (O.wk && O.wk.state !== 'stale') ? O.wk : null;
  add('Week official',           wko && wko.state === 'official' ? wko.pct : (wko && wko.basePct != null ? wko.basePct : null), '%',
    wko && wko.readAt ? 'feed reading at ' + iso(wko.readAt) : (O.hasFeed ? 'no reading this week' : 'no feed'));
  add('Week projected',          wko && wko.state !== 'official' ? Math.round(wko.pct * 10) / 10 : null, '%',
    wko && wko.state === 'projected' ? 'carried forward from the last reading with counted tokens'
      : (wko && wko.state === 'sinceReset' ? 'carried forward from 0% since the reset with the limit of last week' : ''));
  add('Weekly limit implied by feed', rl.weekLimit || null, 'tokens', rl.weekLimitSource === 'feed-week' ? 'readings of this week' : (rl.weekLimitSource === 'feed-lastweek' ? 'readings of last week' : ''));
  add('5h window full after, low',  rl.span ? rl.span.min : null, 'tokens', 'lowest of your observed 5h-limit hits');
  add('5h window full after, high', rl.span ? rl.span.max : null, 'tokens', 'highest of your observed 5h-limit hits');
  add('5h limit hits observed', rl.totalSession, 'hits',        'all recorded data');
  add('Weekly limit hits observed',  rl.totalWeekly,  'hits',        'all recorded data');
  // 2.6: since recording began, same rows as the plugin-side export.
  var L = D.lifetime;
  if (L && L.firstTs !== null && L.firstTs !== undefined) {
    var day0 = csvIso(L.firstTs); // local date; iso() is UTC and would give the day before east of UTC
    var lts = 'since ' + day0 + ', only as far back as Claude Code logs and the daily archive reach';
    add('Recording began',                      day0,          'date',      'first day with data');
    add('All tokens since recording began',     L.total,       'tokens',    lts);
    add('Counted tokens since recording began', L.counted,     'tokens',    lts + ', input + output');
    add('Input since recording began',          L.input,       'tokens',    lts);
    add('Output since recording began',         L.output,      'tokens',    lts);
    add('Cache write since recording began',    L.cacheCreate, 'tokens',    lts);
    add('Cache read since recording began',     L.cacheRead,   'tokens',    lts);
    add('Responses since recording began',      L.calls,       'responses', lts);
    add('Active days since recording began',    L.activeDays,  'days',      lts);
  }
  add('Exported at',             new Date().toISOString(), 'ISO 8601', '');
  downloadCsv(csvName('key-figures'), rows);
}

// Projects: always the FULL data (D.projects), never the display-folded "Other" row, and
// always including sub-folders regardless of the detail checkbox — the checkbox controls
// readability on screen, it should not silently shrink an export. A Level column marks each
// row as vault or sub so the two never get confused once the file is open elsewhere.
function exportProjectsCsv(){
  var rows = [['Level','Vault / root','Sub-project','Tokens','% of parent','Active days','First active','Last active']];
  (D.projects || []).forEach(function(p){
    rows.push(['vault', p.label, '', p.tokens || 0, p.pct || 0, p.activeDays || 0, csvIso(p.firstTs), csvIso(p.lastTs)]);
    (p.projects || []).forEach(function(s){
      rows.push(['sub', p.label, s.label, s.tokens || 0, s.pct || 0, '', '', '']);
    });
  });
  downloadCsv(csvName('projects'), rows);
}

// Which vault columns exist in a given slice. Shared by the Daily Detail table and its CSV
// export so the two can never end up with a different set of columns.
function dailyLabelsFor(slice){
  var labels = [];
  slice.forEach(function(d){ Object.keys(d.byRoot||{}).forEach(function(l){ if(labels.indexOf(l)===-1) labels.push(l); }); });
  return labels.sort();
}

// Daily Detail: the day x vault matrix for the period currently selected in the dropdown, so
// the file always matches what the Projects tab shows. One column per vault, plus the row
// total. Re-derives its own slice from D.allDays rather than relying on renderProjects()
// having run — the export now lives in the header and must work on any tab.
function exportDailyCsv(){
  var n = parseInt(document.getElementById('periodSel').value, 10);
  var slice = D.allDays.slice(-n);
  var labels = dailyLabelsFor(slice);
  var rows = [['Date'].concat(labels).concat(['Total'])];
  slice.slice().sort(function(a, b){ return a.ts - b.ts; }).forEach(function(d){
    var cells = labels.map(function(l){ var r = (d.byRoot||{})[l]; return r ? r.total : 0; });
    rows.push([csvIso(d.ts)].concat(cells).concat([d.total || 0]));
  });
  downloadCsv(csvName('daily-' + n + 'd'), rows);
}

// "All three files" — browsers throttle or prompt on rapid multi-file downloads, so the three
// are staggered rather than fired in one burst. Chrome may still ask once whether this site
// may download multiple files; that is expected and only appears the first time.
function exportAllCsv(){
  exportProjectsCsv();
  setTimeout(exportDailyCsv, 350);
  setTimeout(exportKpisCsv, 700);
  setTimeout(exportPtreeCsv, 1050);
}

function projectsOverviewTable(){
  var all = (D.projects || []).slice();
  if (!all.length) return '<div style="color:#94a3b8;font-size:12px">No vault data recorded yet.</div>';
  var grand = all.reduce(function(s, p){ return s + (p.tokens || 0); }, 0);

  var col = PROJECT_COLS.filter(function(c){ return c.key === projectSort.key; })[0];
  function sortRows(arr){
    return arr.sort(function(a, b){
      var cmp = col.type === 'string'
        ? String(a[col.key]).localeCompare(String(b[col.key]))
        : (a[col.key] || 0) - (b[col.key] || 0);
      return projectSort.dir === 'asc' ? cmp : -cmp;
    });
  }

  // "Vault" is really "the folder each session started in" — a real Obsidian vault in the
  // common case, but also your home folder, a scratch dir, or the Claude-Desktop agent-mode
  // bucket. Fold folders below 1% of total into one "Other" summary row so the overview stays
  // readable (display only — D.projects, the export and the Daily Detail table are untouched).
  // Only folds when it actually removes clutter (>= 2 such folders).
  var minor = all.filter(function(p){ return grand > 0 && (p.tokens || 0) / grand < 0.01; });
  var shown = all, otherRow = null;
  if (minor.length >= 2) {
    var folded = {};
    minor.forEach(function(p){ folded[p.label] = true; });
    shown = all.filter(function(p){ return !folded[p.label]; });
    var oTok = minor.reduce(function(s, p){ return s + (p.tokens || 0); }, 0);
    otherRow = {
      label: 'Other (' + minor.length + ' folders)',
      tokens: oTok,
      pct: grand > 0 ? Math.round(oTok / grand * 100) : 0,
      activeDays: '—',
      firstTs: Math.min.apply(null, minor.map(function(p){ return p.firstTs; })),
      lastTs:  Math.max.apply(null, minor.map(function(p){ return p.lastTs; })),
      projects: [],
      _isOther: true,
    };
  }
  sortRows(shown);

  var subVaults = shown.filter(function(p){ return p.projects && p.projects.length; });
  var anySub = subVaults.length > 0;
  var toggleBar = anySub
    ? '<label class="proj-toggle"><input type="checkbox" class="proj-subdetail-cb"' + (projSubDetail ? ' checked' : '') + '>Show sub-folder detail</label>'
    : '';
  var caption = '<p class="proj-detail-note">One row per folder a Claude Code session started in. Your Obsidian vault is one such folder; <strong>Claude Desktop (Agent Mode)</strong> is the desktop app\\'s agent-mode sessions, not a folder'
    + (otherRow ? '; folders below 1% of the total are grouped into <strong>Other</strong>' : '')
    + '.'
    + (projSubDetail && anySub ? ' With sub-folder detail on, a sub-row\\'s Tokens and % are that sub-folder\\'s share of its vault; the other columns apply at vault level only.' : '')
    + '</p>';

  var head = PROJECT_COLS.map(function(c){
    var arrow = c.key === projectSort.key ? (projectSort.dir === 'asc' ? ' ▲' : ' ▼') : '';
    return '<th style="cursor:pointer;user-select:none" onclick="toggleProjectSort(\\''+c.key+'\\')" title="Click to sort">'+c.title+arrow+'</th>';
  }).join('');

  var render = (otherRow ? shown.concat([otherRow]) : shown);
  var body = render.map(function(p){
    var first = fD(p.firstTs, 'full');
    var last  = fD(p.lastTs, 'full');
    if (p._isOther) {
      return '<tr class="proj-other-row"><td>'+esc(p.label)+'</td><td style="color:#cbd5e1;font-weight:600">'+fN(p.tokens)+'</td><td>'+esc(p.pct)+'%</td><td>'+esc(p.activeDays)+'</td><td>'+first+'</td><td>'+last+'</td></tr>';
    }
    var hasSub = projSubDetail && p.projects && p.projects.length;
    var open = hasSub && !projCollapsed[p.label];
    var lead = hasSub
      ? '<span class="proj-caret" data-label="'+encodeURIComponent(p.label)+'">'+(open?'▾':'▸')+'</span> '
      : (projSubDetail && anySub ? '<span class="lead-spacer"></span> ' : '');
    var badge = hasSub ? '<span class="proj-subcount">'+p.projects.length+' sub</span>' : '';
    var rowCls = 'proj-vault-row' + (hasSub ? ' has-sub' : '');
    var labelCell = hasSub
      ? '<td data-label="'+encodeURIComponent(p.label)+'" class="proj-vault-label">'+lead+esc(p.label)+badge+'</td>'
      : '<td>'+lead+esc(p.label)+'</td>';
    var tr = '<tr class="'+rowCls+'">'+labelCell+'<td style="color:#f1f5f9;font-weight:600">'+fN(p.tokens)+'</td><td>'+esc(p.pct)+'%</td><td>'+esc(p.activeDays)+'</td><td>'+first+'</td><td>'+last+'</td></tr>';
    if (open) {
      tr += p.projects.map(function(s){
        return '<tr class="proj-subrow"><td>'+esc(s.label)+'</td>'
          + '<td>'+fN(s.tokens)+'</td><td>'+esc(s.pct)+'%</td>'
          + '<td class="sub-muted">–</td><td class="sub-muted">–</td><td class="sub-muted">–</td></tr>';
      }).join('');
    }
    return tr;
  }).join('');
  return toggleBar + caption + '<table><thead><tr>'+head+'</tr></thead><tbody>'+body+'</tbody></table>';
}

// Sortable Daily Detail (Björn, 01.09.2026, bug/feature report against v1.7.0 testing) — same
// click-header-to-sort pattern as projectsOverviewTable() above, but columns are dynamic (one per
// vault label, varies per user) instead of a fixed set. Default sort is Date descending — the
// original ascending-by-date order buried today's row at the very bottom of a 60-day table, which
// read as "broken" at a glance; today-first matches how every other section in this plugin
// (sidebar, dashboard cards) already leads with the most recent data.
var dailySort = { key: 'ts', dir: 'desc' };

function toggleDailySort(key){
  if (dailySort.key === key) { dailySort.dir = dailySort.dir === 'asc' ? 'desc' : 'asc'; }
  else { dailySort.key = key; dailySort.dir = 'desc'; }
  renderProjects();
}

function dailyDetailTable(slice, labels){
  var cols = [{ key: 'ts', title: 'Date' }]
    .concat(labels.map(function(l){ return { key: l, title: l }; }))
    .concat([{ key: 'total', title: 'Total' }]);
  var col = cols.filter(function(c){ return c.key === dailySort.key; })[0] || cols[0];
  var rows = slice.slice().sort(function(a, b){
    var av = col.key === 'ts' ? a.ts : col.key === 'total' ? a.total : ((a.byRoot||{})[col.key] ? (a.byRoot||{})[col.key].total : 0);
    var bv = col.key === 'ts' ? b.ts : col.key === 'total' ? b.total : ((b.byRoot||{})[col.key] ? (b.byRoot||{})[col.key].total : 0);
    var cmp = av - bv;
    return dailySort.dir === 'asc' ? cmp : -cmp;
  });
  var head = cols.map(function(c){
    var arrow = c.key === dailySort.key ? (dailySort.dir === 'asc' ? ' ▲' : ' ▼') : '';
    // Column keys here are folder labels, so no inline onclick (a label would have to be escaped
    // into a JS string inside an attribute). Same data- attribute + handler pattern as the
    // sub-project collapse below; wired in renderProjects() after innerHTML (2.5).
    return '<th class="daily-sort" data-key="'+encodeURIComponent(c.key)+'" style="cursor:pointer;user-select:none" title="Click to sort">'+esc(c.title)+arrow+'</th>';
  }).join('');
  var body = rows.map(function(d){
    var cells = labels.map(function(l){ var r=(d.byRoot||{})[l]; return '<td>'+fN(r?r.total:0)+'</td>'; }).join('');
    return '<tr><td>'+esc(d.label)+'</td>'+cells+'<td style="color:#f1f5f9;font-weight:600">'+fN(d.total)+'</td></tr>';
  }).join('');
  return '<div style="overflow-x:auto"><table><thead><tr>'+head+'</tr></thead><tbody>'+body+'</tbody></table></div>';
}

function renderProjects(n){
  n = n || parseInt(document.getElementById('periodSel').value, 10);
  var slice = D.allDays.slice(-n);
  var html = '';

  html += '<div class="cb report-section"><h2>Vaults Overview</h2>' + projectsOverviewTable() + '</div>';

  // Vault/Root level only (01.09.2026, revised) — deliberately NOT per sub-project/subfolder.
  // day.byRoot[label].total is the root's full daily total; the fine-grained sub-project split
  // (day.byRoot[label].projects) is intentionally not rendered here, only in the
  // Vault_Token_Usage_Projects.md export, since cwd drift within a session (a Bash tool call
  // temporarily cd'ing into a subfolder) is not a reliable "effort per topic" signal.
  var labels = dailyLabelsFor(slice);
  if (labels.length) {
    html += '<div class="cb report-section"><h2>Daily Detail ('+n+' days)</h2><div style="color:#94a3b8;font-size:11px;margin-bottom:8px">Vault level. See the Vault_Token_Usage_Projects.md export for the sub-project breakdown.</div>' + dailyDetailTable(slice, labels) + '</div>';
  }

  document.getElementById('paneProjects').innerHTML = html;

  // Sub-project detail (v1.8) — wire the checkbox + per-vault collapse after innerHTML. Handlers
  // (not inline onclick) so the vault label never has to be escaped into an attribute string;
  // it round-trips via encodeURIComponent/decodeURIComponent in a data- attribute instead.
  var subCb = document.querySelector('#paneProjects .proj-subdetail-cb');
  if (subCb) subCb.onchange = function(){ setProjSubDetail(subCb.checked); };
  Array.prototype.forEach.call(document.querySelectorAll('#paneProjects .proj-vault-label'), function(el){
    el.onclick = function(){ toggleProjVault(decodeURIComponent(el.getAttribute('data-label'))); };
  });
  Array.prototype.forEach.call(document.querySelectorAll('#paneProjects .daily-sort'), function(el){
    el.onclick = function(){ toggleDailySort(decodeURIComponent(el.getAttribute('data-key'))); };
  });
}

renderLimitHero();
renderKpiRow();
// 2.6: tokens since recording began. Not tied to the period dropdown. The note next to it is
// part of the feature (Björn, 03.11.2026): the total only reaches back as far as the logs and
// the daily archive do.
function lifetimeDate(ts){ return new Date(ts).toLocaleDateString('en-GB',{day:'numeric',month:'short',year:'numeric'}); }
function renderLifetime(){
  var L=D.lifetime, box=document.getElementById('lifetimeCards');
  if(!box) return;
  if(!L || L.firstTs===null || L.firstTs===undefined){
    document.getElementById('lifetimeCard').style.display='none';
    return;
  }
  var exact=function(n){ return Number(n||0).toLocaleString('en-GB'); };
  var cards=[
    ['All tokens', L.total, 'lt-main'],
    ['Counted (input + output)', L.counted, ''],
    ['Responses', L.calls, ''],
    ['Active days', L.activeDays, ''],
    ['Input', L.input, ''],
    ['Output', L.output, ''],
    ['Cache write', L.cacheCreate, ''],
    ['Cache read', L.cacheRead, '']
  ];
  box.innerHTML=cards.map(function(c){
    var v=(c[0]==='Responses'||c[0]==='Active days') ? exact(c[1]) : fN(c[1]);
    return '<div class="card '+c[2]+'" title="'+exact(c[1])+'"><div class="cv">'+v+'</div><div class="cl">'+c[0]+'</div></div>';
  }).join('');
  document.getElementById('lifetimeSince').textContent='since '+lifetimeDate(L.firstTs);
  var note='Recording began on <strong>'+lifetimeDate(L.firstTs)+'</strong>, the first day the plugin has data for. '
    +'<strong>This total only reaches back as far as Claude Code\\'s logs and the plugin\\'s daily archive.</strong> '
    +'Claude Code keeps its logs for '+L.retentionDays+' days (cleanupPeriodDays in its settings); every older day comes from the daily archive. '
    +'Days Claude Code had already deleted before the archive was running, and days while the archive was switched off, are missing from it.';
  if(!L.archiveEnabled) note+=' <strong>The daily archive is switched off in the settings</strong>, so days older than '+L.retentionDays+' days drop out of this total once Claude Code deletes them.';
  note+='<div class="hint">Counted is input + output, the figure the plugin puts next to a limit. All tokens adds cache write and cache read, the context a session sends along with every request. Usage on several computers is not added up: each day counts what this computer logged, or the daily archive if it holds more for that day.</div>';
  document.getElementById('lifetimeNote').innerHTML=note;
}

// ── Limits tab (2.7, Björn 09.12. and 14.12.2026: "erkenne ich sofort") ─────────────────────
// Answer first, then the 5h windows on a timeline, table and data sources folded away. Colours
// and words as the "Right Now" rings in the sidebar. Every percentage is an official reading with
// its time; between two readings nothing is filled in. Limit hits are counted per window, since
// Claude Code often reports the same hit several times inside one window. Data: _limitsPayload().
// Everything lives inside this function so nothing collides with the Dashboard tab's globals.
function initLimitsTab(){
 var LD=D.limits||{tage:[],feedFiles:[]};
 var H=3600000,DAY=86400000;
 var BC={good:'#0CA30C',warn:'#FAB219',crit:'#D03B3B',none:'#6B7280'};
 var WD=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
 function n(v){if(v>=1e9)return(v/1e9).toFixed(2)+' B';if(v>=1e6)return(v/1e6).toFixed(2)+' M';if(v>=1e3)return(v/1e3).toFixed(1)+' K';return String(Math.round(v||0));}
 function p2(v){return(v<10?'0':'')+v;}
 function dstr(t){var d=new Date(t);return d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate());}
 function hm(t){var d=new Date(t);return p2(d.getHours())+':'+p2(d.getMinutes());}
 function dd(t){return WD[new Date(t).getDay()]+' '+fD(t,'short');}
 function when(t){return dd(t)+' '+hm(t);}
 function dayTs(s){var a=s.split('-');return new Date(+a[0],a[1]-1,+a[2]).getTime();}
 function band(p){return p==null?'none':p>=100?'crit':p>=80?'warn':'good';}
 function wBand(w){return w.hits?'crit':band(w.readings?w.maxPct:null);}
 function models(w){return Object.keys(w.models||{}).map(esc).join(', ');}
 var W=[],R=[],HB=[],HIT=[];
 // Numbers from the archive frontmatter are forced to numbers (or null) before they reach any
 // innerHTML: an archive file is a plain note anyone can edit (S-4.19, 14.12.2026).
 function num(v){v=Number(v);return isFinite(v)?v:0;}
 function pct(v){if(v==null||v==='')return null;v=Number(v);return isFinite(v)?Math.round(v):null;}
 function okT(v){return isFinite(v);}
 (LD.tage||[]).forEach(function(t){if(!t.detail||!/^\\d{4}-\\d{2}-\\d{2}$/.test(String(t.date)))return;var d0=dayTs(t.date);
  (t.windows||[]).forEach(function(w){var s=Date.parse(w.start),e=Date.parse(w.end);if(!okT(s)||!okT(e))return;
   W.push(Object.assign({},w,{s:s,e:e,input:num(w.input),output:num(w.output),cacheRead:num(w.cacheRead),calls:num(w.calls),hits:num(w.hits),readings:num(w.readings),
    maxPct:pct(w.maxPct),firstPct:pct(w.firstPct),lastPct:pct(w.lastPct),hitAt:w.hitAt?String(w.hitAt):null,firstAt:String(w.firstAt||''),lastAt:String(w.lastAt||''),
    earlyReset:w.earlyReset&&okT(Date.parse(w.earlyReset.from))&&okT(Date.parse(w.earlyReset.to))?{f:Date.parse(w.earlyReset.from),t:Date.parse(w.earlyReset.to),before:pct(w.earlyReset.before),after:pct(w.earlyReset.after)}:null,
    start:String(w.start),end:String(w.end),official:!!w.official}));});
  (t.readings||[]).forEach(function(r){var tt=Date.parse(r.at);if(!okT(tt))return;R.push(Object.assign({},r,{t:tt,h5:pct(r.h5),wk:pct(r.wk)}));});
  (t.hits||[]).forEach(function(h){var tt=Date.parse(h.at);if(!okT(tt))return;HIT.push(Object.assign({},h,{t:tt,type:h.type==='weekly'?'weekly':'session'}));});
  Object.keys(t.hours||{}).forEach(function(h){var b=t.hours[h]||{};if(!(+h>=0&&+h<24))return;HB.push({t:d0+(+h)*H,io:num(b.input)+num(b.output),calls:num(b.calls),cr:num(b.cacheRead)});});});
 W.sort(function(a,b){return a.s-b.s;});R.sort(function(a,b){return a.t-b.t;});HIT.sort(function(a,b){return a.t-b.t;});
 var last=dayTs(LD.today||dstr(Date.now()));
 var firstDet=(LD.tage||[]).filter(function(t){return t.detail;})[0];
 var firstDetail=firstDet?dayTs(firstDet.date):last;
 var nowMs=LD.now||Date.now();
 var st={r:'week',end:last},sortK='s',sortD=-1,curWs=[];
 var tip=document.getElementById('lmTip');
 function showTip(ev,html){tip.innerHTML=html;tip.style.display='block';tip.style.left=Math.min(ev.clientX+14,innerWidth-320)+'px';tip.style.top=(ev.clientY+14)+'px';}
 function hideTip(){tip.style.display='none';}
 function span(){if(st.r==='day')return 1;if(st.r==='week')return 7;if(st.r==='month')return 30;return Math.round((last-firstDetail)/DAY)+1;}
 function range(){var k=span();var s=st.r==='all'?firstDetail:dayTs(dstr(st.end-(k-1)*DAY+H*12));return{s:s,e:st.end+DAY,n:k};}
 function render(){
  var rg=range();
  document.getElementById('lmRange').textContent=st.r==='day'?dd(rg.s):dd(rg.s)+'  to  '+dd(rg.e-DAY);
  document.getElementById('lmPrev').disabled=st.r==='all'||rg.s<=firstDetail;
  document.getElementById('lmNext').disabled=st.r==='all'||st.end>=last;
  var ws=W.filter(function(w){return w.s<rg.e&&w.e>rg.s;}),rs=R.filter(function(r){return r.t>=rg.s&&r.t<rg.e;}),
      hb=HB.filter(function(b){return b.t>=rg.s&&b.t<rg.e;}),hs=HIT.filter(function(h){return h.t>=rg.s&&h.t<rg.e;});
  answer(ws,rs,hs,rg);kpis(ws,rs,hs);chart(ws,rs,hb,hs,rg);table(ws);sources(ws,rs,rg);
 }
 // 1. The answer first, in plain words.
 function answer(ws,rs,hs,rg){
  var latest=st.end>=last;
  var lead=latest?({day:'Today',week:'In the last 7 days',month:'In the last 30 days',all:'Since '+dd(firstDetail)})[st.r]
   :(st.r==='day'?'On '+dd(rg.s):'From '+dd(rg.s)+' to '+dd(rg.e-DAY));
  var hitW=ws.filter(function(w){return w.hits;}).length,close=ws.filter(function(w){return !w.hits&&w.readings&&w.maxPct>=80;}).length;
  var wkH=hs.filter(function(h){return h.type==='weekly';}).length;
  var b=hitW||wkH?'crit':close?'warn':ws.some(function(w){return w.readings;})?'good':'none';
  var stTxt={crit:(hitW?'5h limit reached in '+hitW+(hitW===1?' window':' windows'):'')+(hitW&&wkH?', ':'')+(wkH?'weekly limit reached':''),warn:'Close to the limit',good:'Always under 80 %',none:'No readings from Anthropic'}[b];
  var big=ws.length?lead+': '+ws.length+(ws.length===1?' window, ':' windows, ')+(hitW?(hitW===ws.length&&hitW>1?'all of them':hitW+' of them')+' reached the 5-hour limit.':'none reached the 5-hour limit.')
   :lead+': no activity, no 5h Window.';
  var small=[];
  if(close)small.push(close+(close===1?' window':' windows')+' came close (80 % or more).');
  if(hs.length){var lh=hs[hs.length-1];small.push('Last limit hit: <b>'+when(lh.t)+'</b>'+(lh.type==='weekly'?' (weekly limit)':'')+'.');}
  if(wkH)small.push('The weekly limit was reached '+wkH+(wkH===1?' time.':' times.'));
  var lr=rs.length?rs[rs.length-1]:null;
  if(lr&&lr.h5!=null)small.push('Latest reading from Anthropic: 5h Window <b>'+lr.h5+' %</b>'+(lr.wk!=null?', This Week <b>'+lr.wk+' %</b>':'')+', as of '+when(lr.t)+'.');
  else if(!lr)small.push('No reading from Anthropic in this period, so there are no percentages. Tokens are still counted.');
  if(!W.length&&!R.length)small.push('Limit details are collected from version 3.0 on, for every day the logs of Claude Code still cover. With the daily archive switched on they are kept beyond that.');
  var el=document.getElementById('lmAnswer');el.style.borderLeftColor=BC[b];
  el.innerHTML='<div class="lm-status lm-st-'+b+'">'+(b==='crit'?'&#9888; ':b==='good'?'&#10003; ':'')+stTxt+'</div><div class="lm-big">'+big+'</div><div class="lm-small">'+small.join(' ')+'</div>';
 }
 function kpis(ws,rs,hs){
  var hitW=ws.filter(function(w){return w.hits;});
  // A window that was reset early holds more than one filling (3.0), so it says nothing here.
  var toHit=hitW.filter(function(w){return !w.earlyReset;}).map(function(w){return w.input+w.output;}).sort(function(a,b){return a-b;});
  var med=toHit.length?toHit[Math.floor(toHit.length/2)]:null;
  var maxW=ws.reduce(function(m,w){return Math.max(m,w.input+w.output);},0);
  var withR=ws.filter(function(w){return w.readings;}).length,lr=rs.length?rs[rs.length-1]:null;
  var wkN=hs.filter(function(h){return h.type==='weekly';}).length;
  var k=[['How often did I hit the limit?',hitW.length+(hitW.length===1?' window':' windows'),'of '+ws.length+' reached the 5-hour limit'+(wkN?', weekly limit '+wkN+(wkN===1?' time':' times'):'')],
   ['How much fits into a window?',med==null?(maxW?'over '+n(maxW):'–'):n(med),med==null?(maxW?'no limit hit, the busiest window had '+n(maxW):'no activity'):'input + output until the limit (middle value of '+toHit.length+(toHit.length===1?' window)':' windows)')],
   ['How up to date are the readings?',lr?when(lr.t):'none',lr?rs.length+' readings, '+withR+' of '+ws.length+' windows read':'without a feed there are no percentages']];
  document.getElementById('lmKpis').innerHTML=k.map(function(x){return '<div class="lm-kpi"><div class="lm-kpi-q">'+x[0]+'</div><div class="lm-kpi-val">'+x[1]+'</div><div class="lm-kpi-sub">'+x[2]+'</div></div>';}).join('');
 }
 // 2. The timeline: window blocks in the band colour of their highest reading, readings as dots,
 // This Week dashed, tokens per hour as bars, hits as a clear symbol.
 function chart(ws,rs,hb,hs,rg){
  var Wd=1060,Ht=344,L=46,Rm=70,T=68,B=30,pw=Wd-L-Rm,ph=Ht-T-B,LANE=22,LH=24;
  var x=function(t){return L+(t-rg.s)/(rg.e-rg.s)*pw;},y=function(p){return T+ph-(Math.min(p,105)/100)*ph;};
  var compact=rg.n>7,dense=rg.n>31;
  if(compact){var byD={};hb.forEach(function(b){var d=dayTs(dstr(b.t));if(!byD[d])byD[d]={t:d,io:0,calls:0,cr:0,day:1};byD[d].io+=b.io;byD[d].calls+=b.calls;byD[d].cr+=b.cr;});hb=Object.keys(byD).map(function(k){return byD[k];});}
  var unitW=compact?DAY:H;
  var maxIO=Math.max.apply(null,hb.map(function(b){return b.io;}).concat([1]));
  var yb=function(v){return T+ph-v/maxIO*ph*0.9;};
  var s='<svg width="100%" viewBox="0 0 '+Wd+' '+Ht+'" style="display:block" role="img" aria-label="5-hour windows on a timeline">';
  s+='<defs><pattern id="lmHatch" width="5" height="5" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="2" height="5" fill="#9ca3af"/></pattern><clipPath id="lmClip"><rect x="'+L+'" y="0" width="'+pw+'" height="'+Ht+'"/></clipPath></defs>';
  s+='<text x="'+(L-40)+'" y="'+(LANE+LH/2+4)+'" fill="#94a3b8" font-size="10" font-weight="600">5h</text>';
  s+='<text x="'+L+'" y="'+(T-6)+'" fill="#94a3b8" font-size="10">Anthropic&#39;s reading</text>';
  s+='<text x="'+(L+pw)+'" y="'+(T-6)+'" fill="#94a3b8" font-size="10" text-anchor="end">'+(compact?'tokens per day':'tokens per hour')+'</text>';
  [0,25,50,75,100].forEach(function(p){s+='<line x1="'+L+'" x2="'+(L+pw)+'" y1="'+y(p)+'" y2="'+y(p)+'" stroke="'+(p===100?'#D03B3B88':'#26334a')+'" stroke-dasharray="'+(p===100?'5 3':'')+'"/><text x="'+(L-6)+'" y="'+(y(p)+3)+'" fill="'+(p===100?'#f87171':'#64748b')+'" font-size="9.5" text-anchor="end">'+(p===100?'limit':p+' %')+'</text>';});
  s+='<text x="'+(L+pw+6)+'" y="'+(T+ph*0.1+3)+'" fill="#64748b" font-size="9.5">'+n(maxIO)+'</text>';
  var step=rg.n<=1?3*H:rg.n<=7?DAY:rg.n<=31?(rg.n>14?3*DAY:DAY):7*DAY;
  for(var t=rg.s;t<rg.e;t+=step){var lab=rg.n<=1?hm(t):dd(t);
   s+='<line x1="'+x(t)+'" x2="'+x(t)+'" y1="'+T+'" y2="'+(T+ph)+'" stroke="#1e2a40"/><text x="'+(x(t)+3)+'" y="'+(Ht-10)+'" fill="#64748b" font-size="9.5">'+lab+'</text>';}
  s+='<g clip-path="url(#lmClip)">';
  hb.forEach(function(b){var x0=x(b.t),x1=x(b.t+unitW);s+='<rect class="lm-hb" data-t="'+b.t+'" x="'+x0+'" y="'+yb(b.io)+'" width="'+Math.max(0.6,x1-x0-(x1-x0>4?1:0))+'" height="'+(T+ph-yb(b.io))+'" fill="#3b82f6" fill-opacity=".3"/>';});
  var newest=ws.length?ws[ws.length-1]:null;
  ws.forEach(function(w){var x0=Math.max(x(w.s),L),x1=Math.min(x(w.e),L+pw),bd=wBand(w),wd=Math.max(1.5,x1-x0-1.5);
   var fill=bd==='none'?(w.official?BC.none:'url(#lmHatch)'):BC[bd];
   s+='<rect class="lm-wb" data-i="'+W.indexOf(w)+'" x="'+x0+'" y="'+LANE+'" width="'+wd+'" height="'+LH+'" rx="4" fill="'+fill+'" fill-opacity="'+(bd==='none'?0.55:0.9)+'"'+(w===newest?' stroke="#f8fafc" stroke-width="2"':'')+'/>';
   var lbl=w.hits?(wd>38?'limit':wd>17?'!':''):w.readings?(wd>38?w.maxPct+' %':wd>17?String(w.maxPct):''):'';
   if(lbl)s+='<text x="'+(x0+wd/2)+'" y="'+(LANE+LH/2+4)+'" fill="'+(bd==='warn'?'#1f2937':'#fff')+'" font-size="10.5" font-weight="700" text-anchor="middle" pointer-events="none">'+lbl+'</text>';
   if(!compact)s+='<line x1="'+x(w.s)+'" x2="'+x(w.s)+'" y1="'+T+'" y2="'+(T+ph)+'" stroke="#334155" stroke-dasharray="2 3"/>';});
  if(newest){var nx=Math.min(x(newest.e),L+pw);s+='<text x="'+nx+'" y="'+(LANE-6)+'" fill="#f8fafc" font-size="10" font-weight="600" text-anchor="end">'+(newest.e>nowMs?'now':'latest window')+'</text>';}
  var wk=rs.filter(function(r){return r.wk!=null;});
  if(wk.length>1){var pts='',prev=null;wk.forEach(function(r){var gap=prev&&r.wkResets!==prev.wkResets;pts+=(gap||!prev?'M':'L')+x(r.t)+' '+y(r.wk)+' ';prev=r;});s+='<path d="'+pts+'" fill="none" stroke="#94a3b8" stroke-width="1.4" stroke-dasharray="5 3"/>';
   var lw=wk[wk.length-1];s+='<text x="'+Math.min(x(lw.t)+5,L+pw-70)+'" y="'+(y(lw.wk)-5)+'" fill="#cbd5e1" font-size="10">This Week '+lw.wk+' %</text>';}
  var g={};rs.forEach(function(r){if(r.h5==null)return;(g[r.h5Resets]=g[r.h5Resets]||[]).push(r);});
  if(dense)Object.keys(g).forEach(function(k){var a=g[k];var m=a.reduce(function(p,q){return q.h5>p.h5?q:p;});g[k]=[m];});
  Object.keys(g).forEach(function(k){var a=g[k];if(a.length>1)s+='<polyline points="'+a.map(function(r){return x(r.t)+','+y(r.h5);}).join(' ')+'" fill="none" stroke="#e2e8f0" stroke-opacity=".55" stroke-width="1.6"/>';
   a.forEach(function(r){s+='<circle class="lm-rd" data-t="'+r.t+'" cx="'+x(r.t)+'" cy="'+y(r.h5)+'" r="'+(dense?2.6:3.8)+'" fill="'+BC[band(r.h5)]+'" stroke="#f8fafc" stroke-width="1.2"/>';});});
  hs.forEach(function(h){var xx=x(h.t),c=h.type==='weekly'?'#a855f7':BC.crit;
   if(compact){s+='<rect class="lm-ht" data-t="'+h.t+'" x="'+(xx-1.5)+'" y="'+(LANE+LH+2)+'" width="3" height="6" fill="'+c+'"/>';return;}
   s+='<line x1="'+xx+'" x2="'+xx+'" y1="'+(LANE+LH)+'" y2="'+(T+ph)+'" stroke="'+c+'" stroke-width="1.6"/>';
   s+='<g class="lm-ht" data-t="'+h.t+'"><circle cx="'+xx+'" cy="'+(LANE+LH+12)+'" r="8" fill="'+c+'" stroke="#0f172a" stroke-width="1.5"/><text x="'+xx+'" y="'+(LANE+LH+16)+'" fill="#fff" font-size="11" font-weight="800" text-anchor="middle" pointer-events="none">!</text></g>';});
  s+='</g></svg>';
  var el=document.getElementById('lmChart');el.innerHTML=s;
  el.querySelectorAll('.lm-wb').forEach(function(nd){nd.onmousemove=function(ev){var w=W[+nd.dataset.i];
   var head='<b>5h Window '+dd(w.s)+', '+hm(w.s)+' to '+hm(w.e)+'</b>';
   var state=w.hits?'<br><span style="color:#f87171">Reached the limit at '+hm(Date.parse(w.hitAt))+'.</span>':w.readings?'<br>Highest reading: <b>'+w.maxPct+' %</b>, '+(w.maxPct>=80?'close to the limit.':'well below the limit.'):'<br>No reading from Anthropic in this window.';
   var rd=w.readings?'<br>Anthropic said '+w.firstPct+' % at '+hm(Date.parse(w.firstAt))+(w.readings>1?' and '+w.lastPct+' % at '+hm(Date.parse(w.lastAt)):'')+'.':'';
   if(w.earlyReset)rd+='<br>Reset early between '+hm(w.earlyReset.f)+' and '+hm(w.earlyReset.t)+': the value fell from '+w.earlyReset.before+' % to '+w.earlyReset.after+' %.';
   var use='<br>You used <b>'+n(w.input+w.output)+'</b> tokens (input + output) in '+w.calls+' responses.';
   var src='<br><span style="color:#94a3b8">'+(w.official?'Start and reset as Anthropic reported them.':'Start taken from your first message in the logs.')+(models(w)?' Models: '+models(w):'')+'</span>';
   showTip(ev,head+state+rd+use+src);};nd.onmouseleave=hideTip;});
  el.querySelectorAll('.lm-rd').forEach(function(nd){nd.onmousemove=function(ev){var r=R.find(function(q){return q.t===+nd.dataset.t;});if(!r)return;showTip(ev,'<b>Anthropic at '+when(r.t)+'</b><br>5h Window: <b>'+r.h5+' %</b>'+(r.h5Resets?', resets at '+hm(Date.parse(r.h5Resets)):'')+(r.wk!=null?'<br>This Week: '+r.wk+' %':'')+'<br><span style="color:#94a3b8">Read by '+(r.source==='poll'?'the scheduled poll':r.source==='statusline'?'the status line':esc(r.source||'?'))+'</span>');};nd.onmouseleave=hideTip;});
  el.querySelectorAll('.lm-ht').forEach(function(nd){nd.onmousemove=function(ev){var h=HIT.find(function(q){return q.t===+nd.dataset.t;});if(!h)return;showTip(ev,'<b>'+(h.type==='weekly'?'Weekly limit':'5h limit')+' reached</b><br>'+when(h.t)+(h.reset?'<br>Claude Code said: resets '+esc(h.reset):''));};nd.onmouseleave=hideTip;});
  el.querySelectorAll('.lm-hb').forEach(function(nd){nd.onmousemove=function(ev){var b=hb.find(function(q){return q.t===+nd.dataset.t;});if(!b)return;showTip(ev,'<b>'+dd(b.t)+(b.day?'':', '+hm(b.t)+' to '+hm(b.t+H))+'</b><br>You used '+n(b.io)+' tokens (input + output) in '+b.calls+' responses.<br><span style="color:#94a3b8">Cache read '+n(b.cr)+'</span>');};nd.onmouseleave=hideTip;});
 }
 // 3. Table and sources, folded away.
 function pill(w){var b=wBand(w),t=w.hits?'limit':w.readings?w.maxPct+' %':'no reading';return '<span class="lm-pill" style="background:'+BC[b]+'33;color:'+(b==='none'?'#cbd5e1':BC[b])+'">'+t+'</span>';}
 var COLS=[['s','Opened',function(w){return dd(w.s)+' '+hm(w.s);}],['e','Resets',function(w){return hm(w.e);}],['maxPct','Highest',pill],
  ['io','Input + output',function(w){return n(w.input+w.output);},1],['cacheRead','Cache read',function(w){return n(w.cacheRead);},1],['calls','Responses',function(w){return w.calls;},1],
  ['models','Models',models],['readings','Readings',function(w){return w.readings?w.firstPct+' % → '+w.lastPct+' %':'–';},1],
  ['hits','Limit hit',function(w){return w.hits?hm(Date.parse(w.hitAt)):'';}],['official','Times',function(w){return w.official?'Anthropic':'from logs';}]];
 function table(ws){curWs=ws;document.getElementById('lmTblCount').textContent='('+ws.length+')';
  var v=function(w,k){return k==='io'?w.input+w.output:k==='maxPct'?(w.hits?101:w.readings?w.maxPct:-1):k==='readings'?(w.lastPct||-1):k==='hits'?(w.hits||0):k==='models'?Object.keys(w.models||{}).join():w[k];};
  var a=ws.slice().sort(function(p,q){var A=v(p,sortK),B=v(q,sortK);return(A>B?1:A<B?-1:0)*sortD;});
  var h='<tr>'+COLS.map(function(c){return '<th class="'+(c[3]?'num':'')+'" data-k="'+c[0]+'">'+c[1]+(sortK===c[0]?(sortD<0?' ↓':' ↑'):'')+'</th>';}).join('')+'</tr>';
  h+=a.map(function(w){return '<tr>'+COLS.map(function(c){return '<td class="'+(c[3]?'num':'')+'">'+c[2](w)+'</td>';}).join('')+'</tr>';}).join('');
  if(!a.length)h+='<tr><td colspan="10" style="color:#64748b">No 5h Window in this period.</td></tr>';
  var tb=document.getElementById('lmTbl');tb.innerHTML=h;tb.querySelectorAll('th').forEach(function(th){th.onclick=function(){if(sortK===th.dataset.k)sortD=-sortD;else{sortK=th.dataset.k;sortD=-1;}table(curWs);};});}
 function sources(ws,rs,rg){
  var days=(LD.tage||[]).filter(function(t){var d=dayTs(t.date);return d>=rg.s&&d<rg.e&&(t.calls>0||t.detail);}),det=days.filter(function(t){return t.detail;}),no=days.filter(function(t){return !t.detail;});
  var off=ws.filter(function(w){return w.official;}).length,unread=ws.filter(function(w){return !w.readings;}).length;
  var src={};rs.forEach(function(r){var k=r.source||'unknown';src[k]=(src[k]||0)+1;});
  var gaps=0;for(var i=1;i<rs.length;i++){var a=rs[i-1],b=rs[i];var ha=new Date(a.t).getHours();if(b.t-a.t>2*H&&ha>=7&&ha<22)gaps++;}
  var row=function(a,b){return '<div class="lm-src-row"><span>'+a+'</span><span>'+b+'</span></div>';};
  document.getElementById('lmSrc').innerHTML=
   '<div class="lm-src-box"><h3>Counted from your logs</h3>'+row('Days in this period',days.length)+row('… with hourly and window detail',det.length)+row('… totals only',no.length)+row('5h Windows',ws.length)+row('… start taken from your logs',ws.length-off)+'<div class="lm-note">Days since '+esc(LD.liveFrom||'')+' come from the live logs, older days from the daily archive. Claude Code deletes its logs after <i>cleanupPeriodDays</i>; days archived before version 3.0, or after their logs were gone, keep their totals but have no hours or windows.'+(LD.archiveOn===false?' The daily archive is switched off, so nothing is kept beyond the logs.':'')+'</div></div>'+
   '<div class="lm-src-box"><h3>Read from Anthropic</h3>'+row('Official readings',rs.length)+Object.keys(src).map(function(k){return row('… from '+(k==='poll'?'the scheduled poll':k==='statusline'?'the status line':esc(k)),src[k]);}).join('')+row('Windows without any reading',unread)+row('Gaps over 2 h between readings (07–22 h)',gaps)+'<div class="lm-note">Readings come from the feed (status line or scheduled poll, see the help page). With the daily archive on, a copy of every line is kept in your vault, one file per month and device.</div></div>';
  document.getElementById('lmMethod').innerHTML='<b>Files</b><br><span class="lm-path">'+esc(LD.archiv||'')+'/YYYY-MM-DD.md</span>: one file per day, the fields <span class="lm-path">hours</span>, <span class="lm-path">windows5h</span>, <span class="lm-path">limitHits</span>, <span class="lm-path">limitReadings</span>'+
   ((LD.feedFiles||[]).length?'<br>'+LD.feedFiles.map(function(f){return '<span class="lm-path">'+esc(LD.archiv)+'/Limits/'+esc(f.name)+'</span> ('+f.kb+' KB)';}).join('<br>'):'')+
   '<br><br><b>What is what.</b> Percentages are Anthropic&#39;s, each with the time it was read; between two readings nothing is filled in. The colour of a window is its highest reading, a window without a reading stays grey. Tokens are counted from your own logs on this computer. Usage on claude.ai, your phone or another computer counts towards the same limit but is not in these logs.'+
   (no.length?'<br><br><b>Days without detail in this period:</b> '+no.map(function(t){return esc(t.date);}).join(', '):'');
 }
 document.querySelectorAll('#lmSeg button').forEach(function(b){b.onclick=function(){document.querySelectorAll('#lmSeg button').forEach(function(x){x.classList.toggle('on',x===b);});st.r=b.dataset.r;st.end=last;render();};});
 document.getElementById('lmPrev').onclick=function(){st.end-=span()*DAY;render();};
 document.getElementById('lmNext').onclick=function(){st.end=Math.min(last,st.end+span()*DAY);render();};
 document.getElementById('lmCsv').onclick=function(ev){ev.preventDefault();ev.stopPropagation();
  var rows=[['opened','resets','times','input','output','cache_read','responses','models','first_pct','last_pct','max_pct','readings','limit_hit']].concat(curWs.map(function(w){return[w.start,w.end,w.official?'anthropic':'from_logs',w.input,w.output,w.cacheRead,w.calls,Object.keys(w.models||{}).join(' '),w.firstPct==null?'':w.firstPct,w.lastPct==null?'':w.lastPct,w.maxPct==null?'':w.maxPct,w.readings||0,w.hitAt||''];}));
  // Same path as every other CSV of the dashboard (formula guard, RFC 4180 quoting, BOM). The first
  // build joined the cells raw (fixed 14.12.2026, found while checking S-4.19).
  downloadCsv(csvName('limits'),rows);};
 render();
}

// ── Projects tab (2.7, phase 5, mockup approved by Björn 17.12.2026) ──────────────────
// D.ptree from _projectsPayload(): per node k (vault-relative path, or #cross, #none,
// #tu:<name>) and period p.d7/d30/all, o = directly in it, t = with subfolders, each
// [tokens, seconds, responses, sure tokens, merged tokens, sessions, days, first, last].
// Every path, status and model name goes through esc(), every number through Number().
var PT=D.ptree||{roots:[]};
var ptPer='d30',ptMea='tok',ptSel=null,ptOpen={},ptBy={},ptKids={},ptRoots=[],ptAnc=[],ptCust={from:0,to:0};
// "Custom": own figures per day and node (PT.daily) summed for the chosen days, totals up the tree
// like the plugin does (S-7.11). Sessions are counted as a set and only from the logs, like "All".
function ptZero(){return{tok:0,ms:0,calls:0,sure:0,moved:0,sess:{},sn:0,days:{},dn:0,first:0,last:0};}
function ptAddAcc(a,r,d){a.tok+=ptNum(r[1]);a.ms+=ptNum(r[2]);a.calls+=ptNum(r[3]);a.sure+=ptNum(r[4]);a.moved+=ptNum(r[5]);(r[6]||[]).forEach(function(s){if(!a.sess[s]){a.sess[s]=1;a.sn++;}});if(!a.days[d]){a.days[d]=1;a.dn++;}if(!a.first||d<a.first)a.first=d;if(d>a.last)a.last=d;}
function ptPack(a){return[a.tok,Math.round(a.ms/1000),a.calls,a.sure,a.moved,a.sn,a.dn,a.first||null,a.last||null];}
function ptCustom(){
  var nodes=PT.nodes||[],acc=nodes.map(function(){return{o:ptZero(),t:ptZero()};});
  (PT.daily||[]).forEach(function(dd){
    var d=ptNum(dd[0]);if(d<ptCust.from||d>ptCust.to)return;
    (dd[1]||[]).forEach(function(r){var i=r[0];if(!nodes[i])return;ptAddAcc(acc[i].o,r,d);(ptAnc[i]||[i]).forEach(function(j){ptAddAcc(acc[j].t,r,d);});});
  });
  nodes.forEach(function(n,i){n.p.custom={o:ptPack(acc[i].o),t:ptPack(acc[i].t)};});
}
function ptParseDay(v){var a=String(v||'').split('-');if(a.length!==3)return null;var d=new Date(+a[0],+a[1]-1,+a[2]);return isFinite(d.getTime())?d.getTime():null;}
function ptRangeSet(){
  var f=ptParseDay(document.getElementById('ptFrom').value),t=ptParseDay(document.getElementById('ptTo').value);
  if(f===null||t===null)return;
  if(f>t){var x=f;f=t;t=x;}
  ptCust.from=f;ptCust.to=t;
  document.getElementById('ptFrom').value=csvIso(f);document.getElementById('ptTo').value=csvIso(t);
  ptCustom();ptRender();
}
function ptNum(v){v=Number(v);return isFinite(v)?v:0;}
function ptSpecial(n){return n.kind==='cross'||n.kind==='none'||n.kind==='tu';}
function ptT(v){v=ptNum(v);return v>=1e6?(v/1e6).toFixed(v>=1e7?1:2)+'M':v>=1e3?Math.round(v/1e3)+'K':String(Math.round(v));}
function ptH(s){s=ptNum(s);return s>=3600?'≈ '+(s/3600).toFixed(1)+' h':s>0&&s<30?'< 1 min':'≈ '+Math.round(s/60)+' min';}
function ptPct(a,b){return b?Math.round(ptNum(a)/b*100):0;}
function ptDay(ts){return fD(ts,'short');}
function ptHm(ts){var d=new Date(ts);return(d.getHours()<10?'0':'')+d.getHours()+':'+(d.getMinutes()<10?'0':'')+d.getMinutes();}
function ptLabel(n){if(n.kind==='cross')return'Cross-project';if(n.kind==='none')return'Unassigned';if(n.kind==='tu')return n.k.slice(4)+' (tu-project)';return n.k.slice(n.k.lastIndexOf('/')+1);}
function ptRootOf(k){for(var i=0;i<ptRoots.length;i++){var r=ptRoots[i];if(k===r||k.indexOf(r+'/')===0)return r;}return null;}
function ptTop(n){if(ptSpecial(n))return n.k;var r=ptRootOf(n.k);if(!r||r===n.k)return n.k;return r+'/'+n.k.slice(r.length+1).split('/')[0];}
function ptVal(n,w){var a=n.p[ptPer][w||'t'];return ptMea==='tok'?ptNum(a[0]):ptNum(a[1]);}
function ptFmt(v){return ptMea==='tok'?ptT(v):ptH(v);}
var PT_ACTIVE=/^(aktiv|active|actif|attivo|activo|in progress|laufend)$/i;
function ptRest(n){var l=ptNum(n.p.all.t[8]);if(!l)return null;var d=new Date(l);d.setHours(0,0,0,0);return Math.round((ptNum(PT.today)-d.getTime())/864e5);}
function ptPill(n){
  if(!n.st)return'<span class="lm-pill lm-st-none" title="No status. Give the project a note named like its folder inside it, or a note in the folder with type: project, and set its status property.">–</span>';
  var s=n.st.status||'',r=ptRest(n);
  if(!s)return'<span class="lm-pill lm-st-none" title="'+esc(n.st.note)+' has no status property">–</span>';
  if(PT_ACTIVE.test(s)&&r!==null&&r>14)return'<span class="lm-pill lm-st-warn" title="status: '+esc(s)+' in '+esc(n.st.note)+'">'+esc(s)+', resting '+r+' d</span>';
  return'<span class="lm-pill '+(PT_ACTIVE.test(s)?'lm-st-good':'lm-st-none')+'" title="status in '+esc(n.st.note)+'">'+esc(s)+'</span>';
}
function ptTip(ev,html){var t=document.getElementById('lmTip');t.innerHTML=html;t.style.display='block';t.style.left=Math.min(ev.clientX+14,innerWidth-330)+'px';t.style.top=(ev.clientY+14)+'px';}
function ptTipOff(){document.getElementById('lmTip').style.display='none';}
function ptTipFor(n){
  var t=n.p[ptPer].t,o=n.p[ptPer].o;
  var h='<b>'+esc(ptLabel(n))+'</b>'+(ptSpecial(n)?'':'<br><span class="lm-path">'+esc(n.k)+'</span>');
  h+='<br>With subfolders: '+ptT(t[0])+' tokens, '+ptH(t[1])+', '+ptNum(t[2])+' responses';
  if(!ptSpecial(n)&&ptKids[n.k])h+='<br>Directly here: '+ptT(o[0])+' tokens, '+ptH(o[1]);
  h+='<br>Sure: '+ptPct(t[3],ptNum(t[0]))+' %, estimated: '+(100-ptPct(t[3],ptNum(t[0])))+' %';
  if(ptNum(t[4]))h+='<br>Merged from moved folders: '+ptPct(t[4],ptNum(t[0]))+' %';
  if(n.kind==='gone')h+='<br><i>No longer in your vault.</i>';
  h+='<br><span style="color:#94a3b8">Sessions and days are counted once, they do not add up across rows.</span>';
  return h;
}
function ptHover(el){Array.prototype.forEach.call(el.querySelectorAll('[data-tip]'),function(r){r.onmousemove=function(ev){ptTip(ev,esc(r.getAttribute('data-tip')));};r.onmouseleave=ptTipOff;});}
function ptMonday(ts){var d=new Date(ts);d.setHours(0,0,0,0);d.setDate(d.getDate()-((d.getDay()+6)%7));return d;}

function initPtreeTab(){
  var pane=document.getElementById('panePtree');
  if(PT.failed){
    pane.innerHTML='<div class="lm-answer"><div class="lm-big">The Projects tab could not be computed this time.</div><div class="lm-small">The other tabs are not affected. The details are in the developer console of Obsidian (Ctrl+Shift+I). Please report it on GitHub.</div></div>';
    return;
  }
  if(!PT.roots||!PT.roots.length){
    var sug=(PT.suggestion||[]);
    pane.innerHTML='<div class="lm-answer"><div class="lm-big">Which projects does your work with Claude go into?</div>'
      +'<div class="lm-small">Set your project folder in the Token Usage settings (Project folder), then open the Dashboard again. Every folder in it becomes a project.'
      +(sug.length?' Suggested for this vault: <b>'+sug.map(esc).join('</b>, <b>')+'</b>.':'')+'</div></div>';
    return;
  }
  ptRoots=PT.roots.slice();
  (PT.nodes||[]).forEach(function(n){ptBy[n.k]=n;});
  (PT.nodes||[]).forEach(function(n){if(ptSpecial(n)||ptRoots.indexOf(n.k)>=0)return;var p=n.k.slice(0,n.k.lastIndexOf('/'));(ptKids[p]=ptKids[p]||[]).push(n);});
  ptRoots.forEach(function(r){ptOpen[r]=true;});
  var ix={};(PT.nodes||[]).forEach(function(n,i){ix[n.k]=i;});
  (PT.nodes||[]).forEach(function(n,i){
    var a=[i];
    if(!ptSpecial(n)){var r=ptRootOf(n.k),p=n.k;while(r&&p.length>r.length){p=p.slice(0,p.lastIndexOf('/'));if(ix[p]!==undefined)a.push(ix[p]);}}
    ptAnc[i]=a;
  });
  var fEl=document.getElementById('ptFrom'),tEl=document.getElementById('ptTo');
  fEl.min=tEl.min=csvIso(ptNum(PT.from)||ptNum(PT.today));fEl.max=tEl.max=csvIso(ptNum(PT.today));
  fEl.onchange=tEl.onchange=ptRangeSet;
  document.getElementById('ptPer').onclick=function(ev){
    var p=ev.target.getAttribute('data-p');if(!p)return;
    if(p==='custom'&&!ptCust.to){
      var s=new Date(ptNum(PT.today));s.setDate(s.getDate()-29);
      ptCust.from=Math.max(s.getTime(),ptNum(PT.from)||0);ptCust.to=ptNum(PT.today);
      fEl.value=csvIso(ptCust.from);tEl.value=csvIso(ptCust.to);
    }
    ptPer=p;
    document.getElementById('ptRange').style.display=p==='custom'?'':'none';
    if(p==='custom')ptCustom();
    ptRender();
  };
  document.getElementById('ptMea').onclick=function(ev){var m=ev.target.getAttribute('data-m');if(m){ptMea=m;ptRender();}};
  var tbl=document.getElementById('ptTbl');
  tbl.onclick=function(ev){
    var c=ev.target.closest('.pt-car');
    if(c&&c.getAttribute('data-o')){var o=c.getAttribute('data-o');if(ptOpen[o])delete ptOpen[o];else ptOpen[o]=true;ptRender();return;}
    var r=ev.target.closest('tr.pt-row');if(!r)return;
    var n=ptBy[r.getAttribute('data-k')];if(!n||ptRoots.indexOf(n.k)>=0)return;
    var top=ptBy[ptTop(n)];
    if(top){ptSel=top.k;ptRender();document.getElementById('ptProf').scrollIntoView({behavior:'smooth',block:'start'});}
  };
  tbl.onmousemove=function(ev){var r=ev.target.closest('tr.pt-row');if(r&&!ev.target.closest('.pt-car')&&ptBy[r.getAttribute('data-k')])ptTip(ev,ptTipFor(ptBy[r.getAttribute('data-k')]));else ptTipOff();};
  tbl.onmouseleave=ptTipOff;
  var hw=PT.how||{},tot=0,names={step:'Own file access',inherit:'Inherited from the step before',ahead:'Before the first file access',session:'Main project of the session',linked:'Note linked in the prompt',none:'Unassigned'};
  Object.keys(names).forEach(function(k){tot+=ptNum(hw[k]);});
  document.getElementById('ptHow').innerHTML='<h3>How the tokens were assigned (logs still on disk)</h3><div class="lm-sub">All of these count for the project. Direct are file access that changed a file of the project and a linked note, an inherited step keeps the basis of the step before it, reading and everything else is placed from context.</div>'+Object.keys(names).map(function(k){return'<div class="lm-src-row"><span>'+names[k]+'</span><span>'+(tot?(ptNum(hw[k])/tot*100).toFixed(1):'0')+' %</span></div>';}).join('');
  document.getElementById('ptArchNote').innerHTML=PT.archFrom?'<b>Archive:</b> days from '+esc(fD(PT.archFrom,'full'))+' to '+esc(fD(ptNum(PT.liveFrom)-864e5,'full'))+' come from your Token Usage archive (this device), in every period that reaches back that far. Sessions, models and notes are not kept there, they come from the logs still on disk.':'';
  ptRender();
}

function ptRender(){
  Array.prototype.forEach.call(document.getElementById('ptPer').children,function(b){b.classList.toggle('on',b.getAttribute('data-p')===ptPer);});
  Array.prototype.forEach.call(document.getElementById('ptMea').children,function(b){b.classList.toggle('on',b.getAttribute('data-m')===ptMea);});
  var live=function(n){return ptNum(n.p[ptPer].t[2])>0;};
  var byVal=function(a,b){return ptVal(b)-ptVal(a);};
  var l1=[];ptRoots.forEach(function(r){(ptKids[r]||[]).forEach(function(n){if(live(n))l1.push(n);});});l1.sort(byVal);
  var specials=(PT.nodes||[]).filter(function(n){return ptSpecial(n)&&live(n);}).sort(byVal);
  var rootNodes=ptRoots.map(function(r){return ptBy[r];}).filter(function(n){return n&&live(n);});
  var sumT=function(i){var s=0;rootNodes.forEach(function(n){s+=ptNum(n.p[ptPer].t[i]);});specials.forEach(function(n){s+=ptNum(n.p[ptPer].t[i]);});return s;};
  var all=sumT(0),allT=sumT(1),sureAll=sumT(3),totM=ptMea==='tok'?all:allT;
  var days=ptPer==='d7'?7:ptPer==='d30'?30:ptPer==='custom'?Math.round((ptCust.to-ptCust.from)/864e5)+1:Math.round((ptNum(PT.today)-ptNum(PT.from))/864e5)+1;
  var perTxt=ptPer==='all'?'the last '+days+' days (everything recorded)':ptPer==='custom'?'the '+days+(days===1?' day':' days')+' from '+esc(fD(ptCust.from,'full'))+' to '+esc(fD(ptCust.to,'full')):'the last '+days+' days';
  if((!ptSel||!ptBy[ptSel])&&l1.length)ptSel=l1[0].k;
  var top=l1[0],cum=0,nTwo=0;
  l1.forEach(function(n){if(cum<totM*2/3){cum+=ptVal(n);nTwo++;}});
  var resting=[];ptRoots.forEach(function(r){(ptKids[r]||[]).forEach(function(n){if(n.st&&PT_ACTIVE.test(n.st.status||'')&&ptRest(n)>14)resting.push(n);});});
  document.getElementById('ptAnswer').innerHTML=top
    ?'<div class="lm-big">In '+perTxt+', most of your work with Claude went into <b>'+esc(ptLabel(top))+'</b>: '+ptPct(ptVal(top),totM)+' % of the '+(ptMea==='tok'?'tokens':'estimated time')+'.</div>'
      +'<div class="lm-small">'+(nTwo===1?'This one project takes':nTwo+' projects take')+' two thirds. '+(resting.length?'<b>'+resting.length+'</b> marked active '+(resting.length>1?'have':'has')+' been resting for more than 14 days: '+resting.map(function(n){return esc(ptLabel(n))+' ('+ptRest(n)+' d)';}).join(', ')+'.':'No project marked active has been resting for more than 14 days.')+'</div>'
    :'<div class="lm-big">No work in your project folder in '+perTxt+'.</div>';
  var un=0;specials.forEach(function(n){if(n.kind!=='tu')un+=ptNum(n.p[ptPer].t[0]);});
  // 3.0 (Björn, 18.12.2026): "How sure is the split? 36 % sure" read like "64 % unsure". Everything that
  // moves a project counts for it, research and discussion as much as writing. So the tile now leads with
  // the share placed in a project and names what the placement rests on: direct (a file of the project
  // changed in this step or carried on from such a step, or the project's note linked in the prompt),
  // from context (reading, text before the first file access, main project of the session) and open
  // (cross-project or unassigned). The three parts always add up to 100.
  var direct=0;rootNodes.forEach(function(n){direct+=ptNum(n.p[ptPer].t[3]);});specials.forEach(function(n){if(n.kind==='tu')direct+=ptNum(n.p[ptPer].t[3]);});
  var pOpen=ptPct(un,all),pIn=all?100-pOpen:0,pDir=Math.min(pIn,ptPct(direct,all)),pCtx=pIn-pDir;
  var basisTip='Everything that moves a project counts for it: research, reading, discussing and writing alike. Direct: Claude changed a file of the project in this step or carried on right after such a step, or you linked the project note in your prompt. From context: Claude read in the project, answered before touching a file, or the session works mainly in this project. Open: steps in several projects at once or without a file in your project folder.';
  document.getElementById('ptKpis').innerHTML=[
    ['How many projects did I work on?',String(l1.length),top?'Biggest: '+esc(ptLabel(top)):''],
    ['How long did I work with Claude?',ptH(allT),'estimated from the gaps between responses'],
    ['What is the split based on?',pIn+' % in projects',pDir+' % direct · '+pCtx+' % from context · '+pOpen+' % open',basisTip]
  ].map(function(x){return'<div class="lm-kpi"'+(x[3]?' title="'+esc(x[3])+'"':'')+'><div class="lm-kpi-q">'+x[0]+'</div><div class="lm-kpi-val">'+x[1]+'</div><div class="lm-kpi-sub">'+x[2]+'</div></div>';}).join('');
  var max=1;l1.concat(specials).forEach(function(n){max=Math.max(max,ptVal(n));});
  var h='<tr><th>Project</th><th class="pt-barcell"></th><th class="num">'+(ptMea==='tok'?'Tokens':'≈ Time')+'</th><th class="num" title="Share of all '+(ptMea==='tok'?'tokens':'time with Claude')+' in the selected timeframe, subfolders included. Rows inside each other overlap, so only rows on the same level add up to the row above them.">% of total<span class="pt-thsub">within selected timeframe</span></th><th class="num">Sessions</th><th class="num">Days</th><th class="num">Last</th><th>Status</th></tr>';
  function rowH(n,depth){
    var t=n.p[ptPer].t,ch=(ptKids[n.k]||[]).filter(live);
    var car=ch.length?'<span class="pt-car" data-o="'+esc(n.k)+'">'+(ptOpen[n.k]?'▾':'▸')+'</span>':'<span class="pt-car"></span>';
    var est=100-ptPct(t[3],ptNum(t[0])),mg=ptPct(t[4],ptNum(t[0]));
    var extra=(n.kind==='gone'?'<span class="pt-mini">no longer in vault</span>':'')+(mg>=1&&depth>0?'<span class="pt-mini" title="contains moved folders, found again by name">↪ '+mg+' % merged</span>':'');
    var r='<tr class="pt-row pt-r'+Math.min(depth,2)+(ptSel===n.k?' pt-sel':'')+'" data-k="'+esc(n.k)+'"><td class="pt-name" style="padding-left:'+(8+depth*16)+'px">'+car
      +'<span class="'+(n.kind==='gone'?'pt-gone':'')+'">'+esc(depth===0?n.k:ptLabel(n))+'</span>'+extra+'</td>'
      +'<td class="pt-barcell"><div class="pt-hb"><i style="width:'+(depth===0?100:Math.max(1,ptVal(n)/max*100))+'%"></i></div></td>'
      +'<td class="num">'+ptFmt(ptVal(n))+'</td><td class="num">'+ptPct(ptVal(n),totM)+' %</td><td class="num">'+ptNum(t[5])+'</td><td class="num">'+ptNum(t[6])+'</td><td class="num">'+(ptNum(t[8])?ptDay(ptNum(t[8])):'')+'</td>'
      +'<td>'+(depth===1?ptPill(n):'')+(est>=50&&depth>0?' <span class="pt-mini" title="Share of this row placed from context (reading, discussing, the main project of the session) rather than from a direct file change or a linked note. It counts fully for this project.">'+est+' % from context</span>':'')+'</td></tr>';
    if(ptOpen[n.k])ch.sort(byVal).forEach(function(c){r+=rowH(c,depth+1);});
    return r;
  }
  rootNodes.forEach(function(n){h+=rowH(n,0);});
  if(specials.length){
    // 3.0 (Björn, 18.12.2026): the separator carries the open share, the same figure as "open" in the tile.
    // Its rows are rounded one by one (11 % + 1 % against 13 % open), so the total is shown where it belongs.
    var unM=0;specials.forEach(function(n){if(n.kind!=='tu')unM+=ptVal(n);});
    h+='<tr class="pt-sep"><td colspan="3">Outside the tree</td><td class="num" title="Open: steps in several projects at once or without a file in your project folder. Rounded on its own, so it can differ by one from the sum of the rows below.">'+(unM?ptPct(unM,totM)+' % open':'')+'</td><td colspan="4"></td></tr>';
    specials.forEach(function(n){
      var t=n.p[ptPer].t;
      var why=n.kind==='cross'?'Steps that worked in several projects at once':n.kind==='none'?'Steps with no file in your project folder, e.g. a code folder outside the vault':'Notes grouped with tu-project';
      h+='<tr class="pt-row'+(ptSel===n.k?' pt-sel':'')+'" data-k="'+esc(n.k)+'"><td class="pt-name" title="'+why+'"><span class="pt-car"></span>'+esc(ptLabel(n))+'<span class="pt-mini">'+why+'</span></td><td class="pt-barcell"><div class="pt-hb"><i style="width:'+Math.max(1,ptVal(n)/max*100)+'%;background:#64748b"></i></div></td><td class="num">'+ptFmt(ptVal(n))+'</td><td class="num">'+ptPct(ptVal(n),totM)+' %</td><td class="num">'+ptNum(t[5])+'</td><td class="num">'+ptNum(t[6])+'</td><td class="num">'+(ptNum(t[8])?ptDay(ptNum(t[8])):'')+'</td><td></td></tr>';
    });
  }
  if(!rootNodes.length&&!specials.length)h+='<tr><td colspan="8" style="color:#94a3b8">Nothing recorded in this period.</td></tr>';
  document.getElementById('ptTbl').innerHTML=h;
  ptProfile();
}

function ptProfile(){
  var el=document.getElementById('ptProf'),n=ptBy[ptSel];
  if(!n){el.style.display='none';el.innerHTML='';return;}
  el.style.display='';
  var t=n.p.all.t,hrs=ptNum(t[1])/3600,sessN=ptNum(n.sessN);
  el.innerHTML='<h2>'+esc(ptLabel(n))+' '+(n.st?ptPill(n):'')+'</h2><div class="lm-sub">'+(ptSpecial(n)?'':'<span class="lm-path">'+esc(n.k)+'</span> · ')+'Everything recorded, '+esc(ptDay(ptNum(PT.from)))+' to today'+(n.st?' · status from <span class="lm-path">'+esc(n.st.note)+'</span>':'')+'</div>'
    +'<div class="pt-kv">'+[[ptT(t[0]),'tokens'],[ptH(t[1]),'time with Claude'],[String(sessN),'sessions'+(PT.archFrom?' (logs only)':'')],[String(ptNum(t[6])),'active days'],[hrs>=0.5?'≈ '+ptT(Math.round(ptNum(t[0])/hrs)):'–','tokens per hour'],[(ptNum(t[7])?ptDay(ptNum(t[7])):'')+' – '+(ptNum(t[8])?ptDay(ptNum(t[8])):''),'first and last day']]
      .map(function(x){return'<div><b>'+x[0]+'</b><span>'+x[1]+'</span></div>';}).join('')+'</div>'
    +'<div class="pt-grid2"><div class="pt-box"><h3>Per week</h3><div id="ptWk"></div></div><div class="pt-box"><h3>Every day <span class="pt-mini" id="ptHmNote"></span></h3><div id="ptHm"></div></div></div>'
    +'<div class="pt-grid2" style="margin-top:14px"><div class="pt-box"><h3>Adding up</h3><div id="ptCu"></div></div><div class="pt-box"><h3>Models</h3><div class="pt-lst" id="ptMd"></div></div></div>'
    +'<div class="pt-grid2" style="margin-top:14px"><div class="pt-box"><h3>Latest sessions <span class="pt-mini">of '+sessN+'</span></h3><div class="pt-lst" id="ptSe"></div></div><div class="pt-box"><h3>Notes Claude wrote most <span class="pt-mini">from the logs still on disk, never stored in the archive</span></h3><div class="pt-lst" id="ptNo"></div></div></div>';
  var days=(n.days||[]).map(function(d){return[ptNum(d[0]),ptNum(d[1]),ptNum(d[2])];});
  var wk={};
  days.forEach(function(d){var k=ptMonday(d[0]).getTime(),v=wk[k]||[0,0];v[0]+=d[1];v[1]+=d[2];wk[k]=v;});
  // Calendar steps, never 7 x 24 hours: across a clock change the day border would slip (mockup, 17.12.).
  var weeks=[];
  for(var w=ptMonday(ptNum(PT.from));w.getTime()<=ptNum(PT.today);w.setDate(w.getDate()+7)){var k=w.getTime(),v=wk[k]||[0,0];weeks.push({x:k,a:v[0],b:v[1]});}
  ptBars(document.getElementById('ptWk'),weeks.map(function(x){return{x:x.x,v:ptMea==='tok'?x.a:x.b,tip:'Week of '+ptDay(x.x)+': '+ptT(x.a)+' tokens, '+ptH(x.b)};}));
  ptHeat(document.getElementById('ptHm'),days);
  var c=0;ptCurve(document.getElementById('ptCu'),days.map(function(d){c+=d[1];return{x:d[0],v:c};}));
  var mt=0;(n.models||[]).forEach(function(m){mt+=ptNum(m[1]);});
  document.getElementById('ptMd').innerHTML=(n.models||[]).map(function(m){return'<div><span>'+esc(m[0])+'</span><span>'+ptPct(m[1],mt)+' %</span></div>';}).join('')||'<div><span>–</span></div>';
  document.getElementById('ptSe').innerHTML=(n.sess||[]).map(function(s){return'<div><span>'+esc(ptDay(ptNum(s[0])))+' '+ptHm(ptNum(s[0]))+' <span class="pt-mini">'+ptNum(s[4])+' responses</span></span><span>'+ptT(s[2])+' · '+ptH(s[3])+'</span></div>';}).join('')||'<div><span>–</span></div>';
  document.getElementById('ptNo').innerHTML=(n.notes||[]).map(function(x){var p=String(x[0]);return'<div><span class="lm-path" title="'+esc(p)+'">'+esc(p.length>52?'…'+p.slice(-51):p)+'</span><span>'+ptNum(x[1])+(ptNum(x[1])===1?' edit':' edits')+'</span></div>';}).join('')||'<div><span>'+(ptSpecial(n)?'Not shown for rows outside the tree':'No written notes in this project')+'</span></div>';
}
var PT_W=470;
function ptBars(el,pts){
  var H=130,bw=Math.max(2,(PT_W-40)/Math.max(1,pts.length)-3),max=1,step=Math.max(1,Math.ceil(pts.length/8));
  pts.forEach(function(p){max=Math.max(max,p.v);});
  var s='<svg viewBox="0 0 '+PT_W+' '+(H+22)+'" width="100%"><line x1="34" y1="'+H+'" x2="'+PT_W+'" y2="'+H+'" stroke="#475569"/><text x="30" y="12" fill="#64748b" font-size="9" text-anchor="end">'+ptFmt(max)+'</text>';
  pts.forEach(function(p,i){
    var x=36+i*(bw+3),h=p.v/max*(H-14);
    if(h>0)s+='<rect x="'+x+'" y="'+(H-h)+'" width="'+bw+'" height="'+h+'" rx="2" fill="#3987E5"/>';
    s+='<rect x="'+(x-1)+'" y="0" width="'+(bw+3)+'" height="'+H+'" fill="transparent" data-tip="'+esc(p.tip)+'"/>';
    if(i%step===0)s+='<text x="'+(x+bw/2)+'" y="'+(H+14)+'" fill="#64748b" font-size="9" text-anchor="middle">'+esc(ptDay(p.x))+'</text>';
  });
  el.innerHTML=s+'</svg>';ptHover(el);
}
function ptHeat(el,days){
  var m={};days.forEach(function(d){m[d[0]]=d;});
  // At most the last 53 weeks, so a long archive keeps readable squares.
  var from=Math.max(ptNum(PT.from),ptNum(PT.today)-370*864e5),start=ptMonday(from);
  document.getElementById('ptHmNote').textContent=from>ptNum(PT.from)?'last 53 weeks':'';
  var vals=days.map(function(d){return ptMea==='tok'?d[1]:d[2];}).sort(function(a,b){return a-b;});
  var q=function(f){return vals.length?vals[Math.floor((vals.length-1)*f)]:0;};
  var steps=['#1e3a5f','#2563a8','#3987E5','#7fb3f0','#c7defa'],cs=15,gap=3,col=0,cells='';
  for(var dd=new Date(start);dd.getTime()<=ptNum(PT.today);dd.setDate(dd.getDate()+1)){
    var k=dd.getTime(),row=(dd.getDay()+6)%7;
    if(row===0&&k!==start.getTime())col++;
    var v=m[k],mv=v?(ptMea==='tok'?v[1]:v[2]):0;
    var f=!v?'#26334a':mv<=q(0.2)?steps[0]:mv<=q(0.4)?steps[1]:mv<=q(0.6)?steps[2]:mv<=q(0.8)?steps[3]:steps[4];
    cells+='<rect x="'+(28+col*(cs+gap))+'" y="'+(row*(cs+gap))+'" width="'+cs+'" height="'+cs+'" rx="2" fill="'+f+'" data-tip="'+esc(['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][dd.getDay()]+' '+ptDay(k)+': '+(v?ptT(v[1])+' tokens, '+ptH(v[2]):'nothing'))+'"/>';
  }
  var W=Math.max(PT_W,28+(col+1)*(cs+gap));
  var s='<svg viewBox="0 0 '+W+' 150" width="100%">';
  ['Mon','','Wed','','Fri','','Sun'].forEach(function(l,i){if(l)s+='<text x="0" y="'+(i*(cs+gap)+10)+'" fill="#64748b" font-size="9">'+l+'</text>';});
  s+=cells+'<text x="28" y="143" fill="#64748b" font-size="9">less</text>';
  steps.forEach(function(c,i){s+='<rect x="'+(52+i*14)+'" y="134" width="12" height="12" rx="2" fill="'+c+'"/>';});
  s+='<text x="'+(52+5*14+4)+'" y="143" fill="#64748b" font-size="9">more</text>';
  el.innerHTML=s+'</svg>';ptHover(el);
}
function ptCurve(el,pts){
  if(!pts.length){el.innerHTML='';return;}
  var H=130,x0=ptNum(PT.from),x1=ptNum(PT.today)+864e5,max=Math.max(1,pts[pts.length-1].v);
  var X=function(t){return 36+(t-x0)/(x1-x0)*(PT_W-44);},Y=function(v){return H-v/max*(H-14);};
  var s='<svg viewBox="0 0 '+PT_W+' '+(H+22)+'" width="100%"><line x1="34" y1="'+H+'" x2="'+PT_W+'" y2="'+H+'" stroke="#475569"/><text x="30" y="12" fill="#64748b" font-size="9" text-anchor="end">'+ptT(max)+'</text>';
  var d='M'+X(x0)+' '+H,prev=0;
  pts.forEach(function(p){d+=' L'+X(p.x)+' '+Y(prev)+' L'+X(p.x)+' '+Y(p.v);prev=p.v;});
  d+=' L'+X(ptNum(PT.today))+' '+Y(prev);
  s+='<path d="'+d+'" fill="none" stroke="#3987E5" stroke-width="2"/>';
  pts.forEach(function(p){s+='<circle cx="'+X(p.x)+'" cy="'+Y(p.v)+'" r="7" fill="transparent" data-tip="'+esc(ptDay(p.x)+': '+ptT(p.v)+' tokens so far')+'"/>';});
  s+='<text x="36" y="'+(H+14)+'" fill="#64748b" font-size="9">'+esc(ptDay(x0))+'</text><text x="'+PT_W+'" y="'+(H+14)+'" fill="#64748b" font-size="9" text-anchor="end">today</text>';
  el.innerHTML=s+'</svg>';ptHover(el);
}
// CSV of the tree for the period chosen in the tab: one row per node, own and total side by side,
// raw numbers (tokens, minutes), the share of sure tokens and the status as written.
function exportPtreeCsv(){
  var per=ptPer,rows=[['Period','Level','Path','Kind','Tokens with subfolders','Tokens directly here','Minutes with Claude (est.)','Responses','Sessions','Active days','Direct %','Merged %','Last active','Status']];
  var perName=per==='d7'?'7 days':per==='d30'?'30 days':per==='custom'?csvIso(ptCust.from)+' to '+csvIso(ptCust.to):'all';
  (PT.nodes||[]).slice().sort(function(a,b){return a.k<b.k?-1:a.k>b.k?1:0;}).forEach(function(n){
    var t=n.p[per].t,o=n.p[per].o;if(!ptNum(t[2]))return;
    var r=ptSpecial(n)?null:ptRootOf(n.k);
    var lvl=r===null?'':(r===n.k?0:n.k.slice(r.length+1).split('/').length);
    rows.push([perName,lvl,ptSpecial(n)?ptLabel(n):n.k,n.kind,ptNum(t[0]),ptNum(o[0]),Math.round(ptNum(t[1])/60),ptNum(t[2]),ptNum(t[5]),ptNum(t[6]),ptPct(t[3],ptNum(t[0])),ptPct(t[4],ptNum(t[0])),ptNum(t[8])?csvIso(ptNum(t[8])):'',n.st?(n.st.status||''):'']);
  });
  downloadCsv(csvName('project-tree'),rows);
}

renderWeekBar();
document.getElementById('periodSel').value=String(D.defaultPeriod);
applyPeriod(D.defaultPeriod);
renderReports();
renderLifetime();
initLimitsTab();
initPtreeTab();
wireCsvMenu();
<\/script>
</body>
</html>`;
  }
}

// ── Settings ──────────────────────────────────────────────────────
// Opens the OS file manager (Explorer/Finder) at a vault-relative path — Report/Dashboard/
// Archive settings all use this (Björn, 29.08.2026) so users who don't know what "vault-relative"
// means can just click through instead. Desktop-only (manifest.json: isDesktopOnly: true), so
// Electron's shell module is always available. adapter.getBasePath() is FileSystemAdapter's
// standard way to get the vault's absolute OS path — only ever missing on a mobile vault, which
// this plugin doesn't run on anyway; falls back to a Notice rather than throwing either way.
function revealInVault(app, relativePath) {
  try {
    const adapter  = app.vault.adapter;
    const basePath = typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : null;
    if (!basePath) throw new Error('vault has no filesystem base path (mobile?)');
    require('electron').shell.showItemInFolder(path.join(basePath, relativePath));
  } catch (e) {
    new obsidian.Notice(t('settingShowInFolderFailed') + relativePath);
  }
}

// ── Shared settings UI builder (UI relaunch v2, Phase E) ─────────────────────────
// Used by BOTH the real Obsidian settings tab (AnthropicUsageSettingTab.display() below) and
// the NextGen sidebar's inline Settings page (AnthropicUsageView._renderSettingsPage) — same
// Setting objects, same behavior, defined once. `refreshUI` is called after a change that needs
// the settings UI itself to redraw (e.g. language switch changes every label's text) — each
// caller passes its own re-render method (`display()` for the tab, `render()` for the sidebar).
function buildSettingsUI(containerEl, app, plugin, refreshUI) {
  containerEl.empty();
  containerEl.createEl('h2', { text: 'Token Usage' });
  new obsidian.Setting(containerEl)
    .setName(t('settingLang'))
    .setDesc(t('settingLangDesc'))
    .addDropdown(dd => dd
      .addOption('en', 'English')
      .addOption('de', 'Deutsch')
      .addOption('fr', 'Français')
      .addOption('it', 'Italiano')
      .addOption('es', 'Español')
      .setValue(plugin.settings.language || 'en')
      .onChange(async v => {
        plugin.settings.language = v;
        _lang = v;
        await plugin.saveSettings();
        // Re-render any open sidebar view immediately
        app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => {
          if (l.view instanceof AnthropicUsageView) l.view.render();
        });
        refreshUI(); // refresh settings labels too
      }));
  // ── Date format (2.6.1, GitHub issue #2) ──────────────────────────────────────
  // Separate from the language on purpose: a user may want English labels with ISO dates.
  // Each option shows a sample (31 December, unambiguous in every format).
  const sampleTs = new Date(2026, 11, 31).getTime();
  new obsidian.Setting(containerEl)
    .setName(t('settingDateFormat'))
    .setDesc(t('settingDateFormatDesc'))
    .addDropdown(dd => dd
      .addOption('dmy', `${t('dateFmtDmy')} (${fmtDate(sampleTs, 'full', 'dmy')})`)
      .addOption('iso', `${t('dateFmtIso')} (${fmtDate(sampleTs, 'full', 'iso')})`)
      .addOption('mdy', `${t('dateFmtMdy')} (${fmtDate(sampleTs, 'full', 'mdy')})`)
      .setValue(DATE_FORMATS.includes(plugin.settings.dateFormat) ? plugin.settings.dateFormat : 'dmy')
      .onChange(async v => {
        plugin.settings.dateFormat = v;
        setDateFormat(v);
        await plugin.saveSettings();
        // refresh() not render(): day labels are built when the figures are computed.
        app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => {
          if (l.view instanceof AnthropicUsageView) l.view.refresh();
        });
        refreshUI(); // the weekly reset date in the settings follows the format too
      }));
  // ── Sidebar view (2.7, Björn 08.12.2026) ──────────────────────────────────────
  // Full view stays the default. The small button in the sidebar header switches as well.
  new obsidian.Setting(containerEl)
    .setName(t('settingSidebarView'))
    .setDesc(t('settingSidebarViewDesc'))
    .addDropdown(dd => dd
      .addOption('full', t('sidebarFull'))
      .addOption('mini', t('sidebarMini'))
      .setValue(plugin.settings.sidebarView === 'mini' ? 'mini' : 'full')
      .onChange(async v => {
        plugin.settings.sidebarView = v;
        await plugin.saveSettings();
        // The inline settings page lives in the sidebar itself: switching to mini there leaves
        // the settings page, which is the point of the choice.
        app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => {
          if (l.view instanceof AnthropicUsageView) l.view.render();
        });
      }));
  // ── Weekly reset calibration (v2.0) ───────────────────────────────────────────
  // A one-off setup step: run /usage in Claude Code, read your own weekly reset, enter it here.
  // Everything week-shaped in the plugin hangs off this moment — the billing-week bar, the
  // forecast, the "resets in" countdown and the weekly-limit estimate. Before 2.0 it was
  // hard-wired to one account's schedule, so for everyone else those numbers quietly described
  // somebody else's week.
  const calDone   = plugin.settings.weeklyResetSetAt != null;
  const calAuto   = plugin.settings.weeklyResetSource === 'auto';
  const calFeed   = plugin.settings.weeklyResetSource === 'feed';
  const dFmt      = { day: '2-digit', month: '2-digit', year: 'numeric' };
  // 2.6.1: the default keeps the language's own date, any other date format is set explicitly.
  const calDate   = (ts) => isDefaultDateFormat()
    ? new Date(ts).toLocaleDateString(localeFor(_lang), dFmt)
    : fmtDate(new Date(ts).getTime(), 'full');
  const calFrom   = calDate(plugin.settings.weeklyResetFrom || plugin.settings.weeklyResetSetAt);
  const calSetting = new obsidian.Setting(containerEl)
    .setName(t('settingReset'))
    .setDesc(!calDone
      ? t('settingResetDesc')
      : calFeed
        ? t('settingResetFeed', calFrom)
        : calAuto
          ? t('settingResetAuto', calFrom)
          : t('settingResetDone', calDate(plugin.settings.weeklyResetSetAt)));

  // Visual state, not just wording: a calibrated setting gets a green check and a muted,
  // confirming description; an uncalibrated one gets an amber dot. The point is that a user
  // can tell at a glance whether this step is still outstanding, without reading the text.
  calSetting.nameEl.createSpan({
    cls: calDone ? 'au-cal-ok' : 'au-cal-todo',
    text: calDone ? ' ✓' : ' ●',
  });
  if (calDone) calSetting.descEl.addClass('au-cal-done-desc');

  const DAY_KEYS = ['calSun','calMon','calTue','calWed','calThu','calFri','calSat'];
  calSetting.addDropdown(dd => {
    DAY_KEYS.forEach((k, i) => dd.addOption(String(i), t(k)));
    dd.setValue(String(plugin.settings.weeklyResetDay ?? 0));
    dd.onChange(async v => {
      plugin.settings.weeklyResetDay   = parseInt(v, 10);
      plugin.settings.weeklyResetHour  = plugin.settings.weeklyResetHour ?? 18;
      plugin.settings.weeklyResetSetAt  = new Date().toISOString();
      // Manual beats auto from here on: a hand-set reset is a deliberate statement.
      plugin.settings.weeklyResetSource = 'manual';
      setBillingWeekReset(plugin.settings.weeklyResetDay, plugin.settings.weeklyResetHour);
      await plugin.saveSettings();
      // refresh() not render(): the reset moment changes which entries fall into the current
      // week, so the figures themselves have to be recomputed, not just redrawn.
      app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => {
        if (l.view instanceof AnthropicUsageView) l.view.refresh();
      });
      refreshUI();
    });
  });
  calSetting.addDropdown(dd => {
    for (let h = 0; h < 24; h++) dd.addOption(String(h), String(h).padStart(2, '0') + ':00');
    dd.setValue(String(plugin.settings.weeklyResetHour ?? 18));
    dd.onChange(async v => {
      plugin.settings.weeklyResetHour  = parseInt(v, 10);
      plugin.settings.weeklyResetDay   = plugin.settings.weeklyResetDay ?? 0;
      plugin.settings.weeklyResetSetAt  = new Date().toISOString();
      // Manual beats auto from here on: a hand-set reset is a deliberate statement.
      plugin.settings.weeklyResetSource = 'manual';
      setBillingWeekReset(plugin.settings.weeklyResetDay, plugin.settings.weeklyResetHour);
      await plugin.saveSettings();
      app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => {
        if (l.view instanceof AnthropicUsageView) l.view.refresh();
      });
      refreshUI();
    });
  });

  // Two settings removed in v2.0, both for the same reason — they had nothing left to control:
  //   "Sidebar appearance": Classic is gone, there is only one sidebar.
  //   "Activity calendar":  the calendar has its own rail page now. Hiding it meant hiding an
  //                         entire navigation entry, and not clicking the icon does the same
  //                         job without a switch (Björn, 01.10.2026).
  // Order (Björn, 02.10.2026): language, weekly reset, report period, archive, retention,
  // refresh interval — roughly most-decided-once to least-touched, with auto-refresh last
  // because it is the one nobody needs to change. Paths follow in their own block.
  // 2.7: the report period moved to the Reports page (Björn, 18.12.2026: move, do not double).
  new obsidian.Setting(containerEl)
    .setName(t('settingArchiveEnabled'))
    .setDesc(t('settingArchiveEnabledDesc'))
    .addToggle(tg => tg.setValue(plugin.settings.archiveEnabled !== false)
      .onChange(async v => { plugin.settings.archiveEnabled = v; await plugin.saveSettings(); }));
  new obsidian.Setting(containerEl)
    .setName(t('settingCleanup'))
    .setDesc(t('settingCleanupDesc'))
    .addText(txt => txt.setPlaceholder('30').setValue(String(readCleanupPeriodDays()))
      .onChange(v => {
        // Debounced: writes Claude Code's own settings.json, so we wait for the user
        // to stop typing rather than committing on every keystroke (e.g. "1" → "12" → "120").
        clearTimeout(buildSettingsUI._cleanupDebounce);
        buildSettingsUI._cleanupDebounce = setTimeout(() => {
          const n = parseInt(v, 10);
          if (isNaN(n) || n < 1) return;
          const ok = writeCleanupPeriodDays(n);
          new obsidian.Notice(ok ? t('cleanupSaved', n) : (t('cleanupFailed') + CLAUDE_SETTINGS_PATH));
          if (ok) {
            // Force an immediate re-read of the session files with the new window —
            // without this, any open sidebar keeps showing the old retentionDays until
            // its next scheduled poll/file-watcher tick, or a full Obsidian restart.
            app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => {
              if (l.view instanceof AnthropicUsageView) l.view.refresh();
            });
          }
        }, 800);
      }));
  new obsidian.Setting(containerEl)
    .setName(t('settingRefresh'))
    .setDesc(t('settingRefreshDesc'))
    .addText(txt => txt.setPlaceholder('30').setValue(String(plugin.settings.refreshSeconds))
      .onChange(async v => { const n = parseInt(v); if (!isNaN(n) && n >= 5) { plugin.settings.refreshSeconds = n; await plugin.saveSettings(); } }));

  // Paths grouped separately at the bottom (Björn, 25.08.2026) — "where files go" is a
  // different kind of decision than "how the plugin behaves", worth its own visual block.
  containerEl.createEl('h3', { text: t('settingPathsHeading') });
  // 2.7: report, vaults report, dashboard and CSV locations moved to the Reports page, together
  // with the report period. Archive and project folder stay: they decide what is read and kept.
  containerEl.createEl('p', { cls: 'au-settings-info au-settings-moved', text: t('settingMovedNote') });
  new obsidian.Setting(containerEl)
    .setName(t('settingArchive'))
    .setDesc(t('settingArchiveDesc'))
    .addText(txt => txt.setPlaceholder('Token Usage Archive').setValue(plugin.settings.archivePath || 'Token Usage Archive')
      .onChange(async v => { if (v.trim()) { plugin.settings.archivePath = v.trim(); await plugin.saveSettings(); } }))
    .addExtraButton(btn => btn.setIcon('folder-open').setTooltip(t('settingShowInFolder'))
      .onClick(() => revealInVault(app, plugin.settings.archivePath || 'Token Usage Archive')));
  // ── Project folder (2.7, project tree) ──────────────────────────────────────────
  // Suggested, never set on its own (Björn, 14.12.2026): while empty, the description names
  // the suggestion and a button takes it over. Several folders separated by commas.
  const projNow = (plugin.settings.projectFolders || []).filter(Boolean);
  let projHint = [];
  if (!projNow.length) {
    try {
      projHint = suggestProjectFoldersIn(app.vault);
    } catch (e) { projHint = []; }
  }
  const projSetting = new obsidian.Setting(containerEl)
    .setName(t('settingProjects'))
    .setDesc(t('settingProjectsDesc') + (projHint.length ? ' ' + t('settingProjectsHint', projHint.join(', ')) : ''))
    .addText(txt => txt.setPlaceholder(projHint[0] || '').setValue(projNow.join(', '))
      .onChange(async v => {
        plugin.settings.projectFolders = v.split(',').map(x => x.trim().replace(/^\/+|\/+$/g, '')).filter(Boolean);
        await plugin.saveSettings();
      }));
  if (projHint.length) {
    projSetting.addButton(btn => btn.setButtonText(t('settingProjectsUse')).onClick(async () => {
      plugin.settings.projectFolders = projHint.slice(0, 1);
      await plugin.saveSettings();
      refreshUI();
    }));
  }

  containerEl.createEl('p', { cls: 'au-settings-info', text: t('settingSource', CLAUDE_DIR) });
}

class AnthropicUsageSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) { super(app, plugin); this.plugin = plugin; }
  display() {
    buildSettingsUI(this.containerEl, this.app, this.plugin, () => this.display());
  }
}

// ── "What's new" popup ──────────────────────────────────────────
// English-only by deliberate decision (not translated via STRINGS/t()) — keeps per-release
// maintenance to a single short list instead of four. Add a new 'x.y.z': [...] entry here
// with each release that has user-facing highlights worth surfacing (skip pure bugfix
// releases — see AnthropicUsagePlugin._maybeShowWhatsNew()).
const WHATS_NEW_HIGHLIGHTS = {
  '3.0.1': [
    'Fixed: both Markdown reports wrote the property "updated" in a format Obsidian cannot read as a date. If "updated" is a Date property in your vault, it showed a wrong day, for example 20 December 2030 instead of 30 December 2026. That was my mistake. Create a report again and its date is right. Thanks to jeffshurtliff for reporting it on GitHub.',

    'Removed: Token Usage no longer reads the name of your computer. 3.0.0 did so in one place, only with the feed for the official percentages, and never stored or sent it. It was left over from my test builds.',

    'Less access: the project tree now lists only what is inside your project folder, and the folder suggestion looks at folder names only. 3.0.0 asked Obsidian for every file in the vault. Your figures stay the same.',
  ],
  '3.0.0': [
    'Token Usage 3.0 is my thank-you at the end of the year. It started with a question from jeffshurtliff on GitHub: which project did my tokens go into?',

    'Projects: set a project folder in Settings and see your tokens per project, down to the deepest subfolder, in the new Projects tab of the dashboard. Only file paths and three frontmatter fields are read, never the text of your notes.',

    'Reports: dashboard, reports and CSV now have a page of their own in the rail. New there: CSV for Excel with European settings.',

    'Limits: a new dashboard tab shows your 5-hour windows over time, and the daily archive now keeps them.',

    'Compaction now counts. Claude Code writes these summaries to a separate file that I only noticed with version 2.1.346, so your totals may rise a little.',

    'Mini view: only the three rings, for a crowded sidebar.',

    'Fixed: "7 Days" counted eight calendar days, and after a limit reset ahead of time the weekly limit came out far too high. Both were my mistakes.',

    'Renamed: the old Projects tab is now Vaults. Your hotkeys keep working.',
  ],
  '2.6.1': [
    'New setting: Date format. Numeric dates in the sidebar, the report and the dashboard can now be shown day first (31/12/2026, as before), as ISO 8601 (2026-12-31) or month first (12/31/2026). Day first stays the default, so nothing changes unless you pick another format. Daily archive file names, frontmatter and CSV exports keep their format.',

    'Thanks to jeffshurtliff for suggesting this on GitHub, with every place a date shows up already listed.',
  ],
  '2.6.0': [
    'Days in the daily archive were filed one day too early. The plugin named each file after the UTC date of local midnight, which east of UTC is still the day before, and west of UTC it read the dates back a day early. So every day older than Claude Code keeps its logs showed one day early in the dashboard, the report and the calendar. That was our mistake. On its first start 2.6 moves your archive files to the day they really hold and tells you how many it moved.',

    'Archive days that were cut short are completed. Up to 2.5 a past day was final as soon as its file existed, so responses after the last refresh of that day (for example with Obsidian already closed) were missing for good. Now a day is rewritten whenever the logs hold more for it, and it never shrinks: if the logs hold less, because Claude Code has already deleted part of a day or a conversation was deleted, the archive counts, also for days Claude Code still keeps.',

    'New in the dashboard: all tokens since recording began, split into input, output, cache write and cache read, with responses and active days. The same figures are in the key figures CSV. The total only reaches back as far as Claude Code\'s logs and the daily archive do, and the dashboard says so next to it.',

    'The subtitle under This Session is right now. "Started yesterday" goes by the calendar day, and "spans multiple days" only shows when the session really has responses on more than one day.',

    'If a sync service left a second copy of an archive day, for example when two computers write to the same vault, the regular file counts. Before, whichever copy was read last counted.',
  ],
  '2.5.1': [
    'Obsidian no longer freezes while Claude Code is busy. Up to 2.5.0 the sidebar read all your session logs again on every refresh, and during a busy session that happened every few seconds. With a long history (on our machine 245 files, 1.1 GB) each refresh blocked Obsidian for about four seconds. That was our mistake.',

    'Now each log is read once, and after that only what was added. A refresh takes about a tenth of a second instead of four. While a session is busy, the sidebar refreshes at most every 30 seconds.',

    'On Windows, the optional poll script no longer has to open a console window. If you scheduled it with our guide, the help page has a short command that switches your task over.',
  ],
  '2.5.0': [
    'Percentages now come from Anthropic only. Up to 2.1 we estimated the 5-hour window and the week. Measured against the official values for eleven days, the 5-hour estimate was off by 36 points on average, and when a window was officially full our ring stood anywhere between 61 and 217 percent. That was our decision, and it was wrong.',

    'From 2.5 on, the 5-hour and week rings show a percentage only when it comes from Anthropic, with the time of the reading. That needs the feed (setup on the help page). Between two readings the week is carried forward with your counted tokens and labelled as projected.',

    'Without the feed you see what is certain: counted tokens, the time to the reset, and the span at which your 5-hour window has filled up so far. The Today ring shows a multiple of your usual day, and the heatmap measures each cell against your own usual 2-hour block.',

    'The weekly reset follows daylight saving. Anthropic resets in UTC, so after the clocks change the week ended an hour off. The reset now comes from the feed or from your weekly-limit message as an exact moment.',

    'After our own security check, three things are safer: the dashboard now escapes folder and model names (a crafted folder name could have run script in the dashboard page in your browser), CSV exports neutralise formulas, and the release workflow pins its actions to fixed versions. We know of no case where any of this was used.',

    'The CSS lint note about :has from the community review is fixed. We promised that for 2.1 and missed it twice.',
  ],
  '2.1.0': [
    'Your numbers will drop after this update, and here is why. Six things in this plugin were wrong, and two of them were claims we made ourselves in 2.0.0. All six are corrected. Details below and in the changelog',

    'Long responses were counted many times over. Claude Code writes one response to its log once per content block, up to about 75 times, and the plugin added every line. Each response is now counted once',

    'Subagent work was never counted. Claude Code logs subagents in a subfolder of the session, and the plugin never looked there. It does now',

    'We were wrong about cache in 2.0.0. Measured against the official percentages, cache writes clearly count toward the 5-hour window, cache reads a little. Our earlier analysis ran on the double-counted totals. The plugin still counts input and output only, so the official figure can run ahead, most of all after a pause in a long session',

    'The weekly estimate could sit far too low (on our data 1.14M against about 2.7M), and the "29-day average" behind Today was really every stored day. Labels and help now say what is actually computed. The Today ring is neutral grey: a busy day is no limit',

    'Cache prices were incomplete: a 1-hour cache write costs 2x the input price, not 1.25x, and it is the usual kind for Claude Code on a subscription (thanks to a hint in the Obsidian forum). Hover over a C.Write row to see the 1-hour and 5-minute split',

    'New, optional: a small status line script (extras/ratelimit-statusline.js) logs the official 5-hour and weekly percentages that Claude Code reports. With it, the plugin uses the official window start and shows the official percentage at every reading. Without it, nothing changes',
  ],
  '2.0.0': [
    'Your numbers may look different after this update, and that is the point. Three things about Anthropic limits turned out to be wrong in earlier versions, and all three are corrected: there is no daily limit (only a 5-hour window and a weekly cap), the 5-hour window is anchored rather than rolling, and cache tokens do not count toward either limit. Details below',

    'No more daily budget. Earlier versions compared Today against "a fair daily share" of the weekly limit — a number we had invented by dividing the weekly cap by seven. Anthropic has no such limit, so the comparison was measuring a real day against an imaginary budget. Today is now shown against your own 29-day average per active day: it claims no quota, it tells you whether today is busier or quieter than usual',

    'The 5-hour window is anchored, not rolling. It opens with your first message and runs exactly five hours; a new one only starts once that span has fully elapsed, chained in fixed blocks regardless of pauses in between. Previous versions summed "the last five hours from now", which at the moment a window turned over mixed the tail of the old window with the head of the new one — producing a figure that belonged to neither, exactly when you most wanted to see that your budget had reset',

    'Only input and output count toward a limit. Cache reads and writes are real volume and are still shown in full in their own rows, but they do not move you toward the 5-hour or weekly limit. This was measured against observed limit hits rather than assumed: weighting cache tokens by their price ratios — the obvious guess — produced a far noisier figure than plain input + output',

    'Weekly reset detects itself. The weekly limit resets at a weekday and hour that differs per account, and everything week-shaped depends on it. When you hit a weekly limit, Claude writes the next reset time into the message, and the plugin now reads it from there — Settings shows a green check and the date it came from. A manual setting always wins; automatic detection only confirms it, never overwrites it',

    'New look — the colour world has been rebuilt around a rule: one colour answers one question. Token types (input, output, cache write, cache read) say WHAT something is; green, amber and red say HOW IT STANDS, and never both at once. Every value was measured against the real surfaces for contrast and colour-blind separation, not picked by eye. New TU logo, four model colours, and the budget panels now use rings instead of bars',

    'The Classic sidebar has been removed — what you see now IS the plugin. If the sidebar looks different after this update, nothing is broken: the icon rail with Today, Calendar, Analytics and Settings is the one and only layout from here on. The "Sidebar appearance" setting is gone with it, because there is nothing left to switch between',

    'Activity heatmap, rebuilt around your billing week. One row per calendar day, one cell per two hours. It spans eight rows rather than seven, because a week running from reset to reset touches eight calendar dates — the first and last rows are partial on purpose, which is what makes the boundary of your cycle visible. Colour shows pace against your observed 5-hour limit, not raw volume. Beside it, Active days counts the days of this week with any activity',

    'Calendar shows two months instead of one. At the start of a month a single grid shows only a handful of usable days and hides exactly the run-up you are looking for. The arrows move the pair further back, as far as the archive reaches',
    'CSV export, two ways. The CSV button in the sidebar header writes the files into your vault, into a folder you choose under Settings — the menu names that folder before you click. The dashboard has the same three exports in its header menu, but those are browser downloads and land wherever your browser puts them; a web page cannot choose a folder. Projects Overview, Daily Detail matrix, key figures, or all three at once. Raw numbers and ISO dates, ready to calculate with. Everything is generated locally — no upload, no network, same as the rest of the plugin',
    'Spanish — the plugin UI and the full glossary are now available in Español alongside English, German, French and Italian. Switch under Settings → Language',
  ],
  '1.9.0': [
    'Dashboard: Limit Hero banner — the empirical session, daily-pacing, and weekly limit estimates now get a prominent banner at the very top of the dashboard, above the KPI cards',
    'Sidebar: Limit Pulse (NextGen) — the same Today/This Week limit percentages now sit at the very top of the Today page too, visible the moment you open the sidebar',
    'Activity calendar: bigger hover target — the tooltip now lives on the whole day cell, not just the small colored dot, so it is much easier to hit with the mouse',
    'Activity calendar: per-day notes — click any day to add a short personal note about that day\'s usage (e.g. "big refactor, expected spike"). Purely local, stored in plugin settings, shown as a small marker on the day and in its tooltip',
    'Cross-platform clarity — Token Usage already worked fully on macOS and Linux: the core session reading has always been platform-neutral (~/.claude/projects/ via os.homedir()), no code change needed there',
    'The one OS-specific piece — the Claude Desktop Agent Mode session finder added in v1.8.0 — turned out to be a Windows-only necessity, since only the Windows app runs its embedded Claude Code inside an MSIX sandbox that virtualises the filesystem. On macOS/Linux, Agent Mode sessions already land in the same standard location the plugin already reads, so no extra path guessing was needed there',
    'Removed unverified Windows-Store-style path guessing that had briefly crept into the macOS code path — replaced with a documented, evidence-based platform boundary instead',
    'Full documentation & manual updated with an explicit Data Sources section for macOS/Linux users at langeatn.de/media/token-usage/',
  ],
  '1.8.0': [
    'Activity calendar (NextGen sidebar) — a month grid pinned to the bottom of every rail page, one colored dot per day sized against your own recent daily average. Navigate back through your history; toggle it off in Settings if you prefer',
    'Claude desktop app usage now counts — the agent mode built into the desktop app runs Claude Code and writes the same session logs; the plugin now reads those too, so that consumption no longer goes missing from your totals and estimates',
    'Dashboard: expandable sub-project detail — the Projects view stays one row per vault by default, but you can now expand any vault to see the per-subfolder breakdown inline, not just in the Markdown export',
    'Clearer scope — a new "What is measured" glossary entry and dashboard note spell out that the plugin covers Claude Code everywhere, but not ordinary Claude chat (which writes no local token counts)',
    'A proper manual is taking shape at langeatn.de/media/token-usage/manual/ — chapter outline is live, content fills in over the next releases',
  ],
  '1.7.1': [
    'NextGen sidebar (opt-in, Settings → Sidebar appearance) — icon rail navigation, a 7-day activity heatmap, and colored KPI tiles with trend sparklines',
    'Vault Token Usage Controlling — the Dashboard\'s new Projects view breaks token usage down by vault and sub-project, so you can track and compare consumption across multiple vaults (e.g. separate client workspaces) from one place, with a day-by-vault detail table and a standalone Markdown export for billing',
    'Redesigned Dashboard — KPI cards (weekly forecast, limit health, cache efficiency, daily velocity, focus score), a week status bar, and a new Reports tab',
    'Historical reporting beyond 30 days — daily usage is now archived directly in your vault, so 60/90+ day views keep working even after Claude Code rolls off its own local logs',
    'Configurable Claude data retention — control how long the original session log files are kept on disk, right from the plugin settings',
  ],
};

// 3.0 (Björn, 18.12.2026): a test build shows the entry of the release it leads to, so nothing
// has to be added for a test build and removed again before the release. Test builds are
// numbered X.99.N (2.99.1 leads to 3.0.0). Not 3.0.0-test.1: Obsidian splits a version at the
// dots and reads every part as a number, so "3.0.0-test.1" becomes 3,0,0,1, counts as newer than
// 3.0.0, and the real release would never be offered as an update (checked in Obsidian 1.15.1).
function releaseVersionOf(version) {
  const v = String(version || '');
  const m = /^(\d+)\.99\.\d+$/.exec(v);
  return m ? `${Number(m[1]) + 1}.0.0` : v;
}
function whatsNewFor(version) {
  const v = String(version || '');
  return WHATS_NEW_HIGHLIGHTS[v] || WHATS_NEW_HIGHLIGHTS[releaseVersionOf(v)] || null;
}

// Small free-text note per calendar day (v1.9). Purely local (settings.dailyComments), no
// connection to any other data path — a personal annotation layer over the activity calendar.
class DayCommentModal extends obsidian.Modal {
  constructor(app, dateTs, existingText, onSave) {
    super(app);
    this.dateTs = dateTs;
    this.existingText = existingText || '';
    this.onSave = onSave; // (newText: string) => void — called with '' to mean "delete"
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('au-day-note-modal');
    const dateLabel = new Date(this.dateTs).toLocaleDateString(localeFor(_lang),
      { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
    contentEl.createEl('h2', { text: t('calNoteTitle', dateLabel) });
    const textarea = contentEl.createEl('textarea', { cls: 'au-day-note-textarea' });
    textarea.value = this.existingText;
    textarea.placeholder = t('calNotePlaceholder');
    textarea.rows = 5;
    // Focus after the modal's own open animation/layout settles, not synchronously.
    setTimeout(() => textarea.focus(), 0);

    const footer = contentEl.createDiv({ cls: 'au-day-note-footer' });
    if (this.existingText) {
      const delBtn = footer.createEl('button', { text: t('calNoteDelete'), cls: 'au-day-note-delete' });
      delBtn.addEventListener('click', () => { this.onSave(''); this.close(); });
    }
    const spacer = footer.createDiv({ cls: 'au-day-note-spacer' });
    const cancelBtn = footer.createEl('button', { text: t('calNoteCancel') });
    cancelBtn.addEventListener('click', () => this.close());
    const saveBtn = footer.createEl('button', { text: t('calNoteSave'), cls: 'mod-cta' });
    saveBtn.addEventListener('click', () => { this.onSave(textarea.value.trim()); this.close(); });
  }
  onClose() { this.contentEl.empty(); }
}

class WhatsNewModal extends obsidian.Modal {
  constructor(app, version, entries) {
    super(app);
    this.version = version;
    this.entries = entries;
  }
  onOpen() {
    const { contentEl } = this;
    contentEl.addClass('au-whats-new-modal');
    const release = releaseVersionOf(this.version);
    contentEl.createEl('h2', { text: release === this.version
      ? `What's new in Token Usage v${this.version}`
      : `What's new in Token Usage v${release} (test build ${this.version})` });
    const ul = contentEl.createEl('ul', { cls: 'au-whats-new-list' });
    this.entries.forEach(text => ul.createEl('li', { text }));
    const footer = contentEl.createDiv({ cls: 'au-whats-new-footer' });
    const btn = footer.createEl('button', { text: 'Got it', cls: 'mod-cta' });
    btn.addEventListener('click', () => this.close());
  }
  onClose() { this.contentEl.empty(); }
}

// ── Plugin ────────────────────────────────────────────────────────
class AnthropicUsagePlugin extends obsidian.Plugin {
  async onload() {
    const raw = await this.loadData();
    await this.loadSettings(raw);
    // 2.7 project tree: folders created, renamed or deleted, or a changed tu-project, make the
    // cached tree stale. Only a counter, nothing is recomputed here.
    this._vaultGen = 0;
    const bump = () => { this._vaultGen++; };
    this.registerEvent(this.app.vault.on('create', bump));
    this.registerEvent(this.app.vault.on('delete', bump));
    this.registerEvent(this.app.vault.on('rename', bump));
    this.registerEvent(this.app.metadataCache.on('changed', bump));
    this.registerView(VIEW_TYPE, leaf => new AnthropicUsageView(leaf, this));
    this.addRibbonIcon('activity', 'Token Usage', () => this.activateView());
    this.addCommand({ id: 'open-token-usage', name: 'Open Token Usage', callback: () => this.activateView() });
    this.addCommand({
      id: 'generate-token-report', name: 'Create Token Usage report',
      callback: () => { const l = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]; if (l?.view instanceof AnthropicUsageView) l.view._generateReport(); }
    });
    this.addCommand({
      id: 'generate-token-dashboard', name: 'Open Token Usage dashboard',
      callback: () => { const l = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]; if (l?.view instanceof AnthropicUsageView) l.view._generateDashboard(); }
    });
    this.addCommand({
      id: 'generate-vault-project-report', name: 'Create Token Usage vaults report',
      callback: () => { const l = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0]; if (l?.view instanceof AnthropicUsageView) l.view._generateVaultProjectReport(); }
    });
    // CSV export from the plugin side, into the configurable vault folder (02.10.2026).
    // One command per file plus one for all of them (3.0: four files, with the project tree).
    for (const [id, label, kind] of [
      ['export-csv-all',      'Export all CSV files',          'all'],
      ['export-csv-projects', 'Export vaults CSV',             'projects'],
      ['export-csv-daily',    'Export daily detail CSV',       'daily'],
      ['export-csv-kpis',     'Export key figures CSV',        'kpis'],
      ['export-csv-ptree',    'Export project tree CSV',       'ptree'],
    ]) {
      this.addCommand({
        id, name: label,
        callback: () => {
          const l = this.app.workspace.getLeavesOfType(VIEW_TYPE)[0];
          if (l?.view instanceof AnthropicUsageView) l.view._exportCsv(kind);
          else new obsidian.Notice(t('csvNoData'));
        }
      });
    }
    this.addCommand({
      id: 'show-whats-new', name: "Show what's new",
      callback: () => {
        const version = this.manifest.version;
        const entries = whatsNewFor(version) || ['No highlights recorded for this version.'];
        new WhatsNewModal(this.app, version, entries).open();
      }
    });
    this.addSettingTab(new AnthropicUsageSettingTab(this.app, this));
    this.registerInterval(window.setInterval(
      () => this.app.workspace.getLeavesOfType(VIEW_TYPE).forEach(l => { if (l.view instanceof AnthropicUsageView) l.view.refresh({ ifChanged: true }); }),
      (this.settings.refreshSeconds || 30) * 1000
    ));
    this._maybeShowWhatsNew(!raw);
  }
  // Shows a one-time "What's new" popup after a version upgrade. Skipped entirely on a true
  // fresh install (loadData() returned null — nothing to compare against yet) and whenever the
  // current version has no WHATS_NEW_HIGHLIGHTS entry (e.g. a pure bugfix release). Either way,
  // lastSeenVersion is brought up to date so the next real upgrade is detected correctly.
  _maybeShowWhatsNew(isFreshInstall) {
    const version = this.manifest.version;
    const entries = whatsNewFor(version);
    const alreadySeen = this.settings.lastSeenVersion === version;
    if (!isFreshInstall && !alreadySeen && entries && entries.length) {
      this.app.workspace.onLayoutReady(() => new WhatsNewModal(this.app, version, entries).open());
    }
    if (!alreadySeen) {
      this.settings.lastSeenVersion = version;
      this.saveSettings();
    }
  }
  async activateView() {
    const { workspace } = this.app;
    let leaf = workspace.getLeavesOfType(VIEW_TYPE)[0];
    if (!leaf) { leaf = workspace.getRightLeaf(false); await leaf.setViewState({ type: VIEW_TYPE, active: true }); }
    workspace.revealLeaf(leaf);
  }
  // _applyReset must run in BOTH of these, not just on load: billingWeekStart() reads module
  // -level values, so without it a freshly calibrated reset would not take effect until the
  // next Obsidian restart — the user would change the setting and see nothing happen.
  _applyReset() {
    const s = this.settings;
    setBillingWeekReset(
      s.weeklyResetDay  ?? 0,
      s.weeklyResetHour ?? 18,
      // 2.5: a detected reset carries the real instant; a hand-set one stays local time.
      (s.weeklyResetSource === 'auto' || s.weeklyResetSource === 'feed') ? s.weeklyResetAt : null,
    );
  }
  async loadSettings(raw)  { this.settings = Object.assign({}, DEFAULT_SETTINGS, raw); _lang = this.settings.language || 'en'; setDateFormat(this.settings.dateFormat); this._applyReset(); }
  async saveSettings()  { await this.saveData(this.settings); _lang = this.settings.language || 'en'; setDateFormat(this.settings.dateFormat); this._applyReset(); }
}

module.exports = AnthropicUsagePlugin;
