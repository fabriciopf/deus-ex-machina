# Deus Ex Machina

A local, Trello-style task board that coding agents work through on their own: Claude Code (also pointed at OpenRouter or a local Ollama), Antigravity CLI and Codex CLI. You create a card, drag it to the agent queue, and the Board runs the CLI installed on your machine (`claude` by default), in a git worktree of its own for that card. Progress shows up live, and the card comes back to you when the agent asks something or finishes.

The command is `dexm`. The project had another name until November 2026; the old command (`claude-board`), MCP server name, `CLAUDE_BOARD_*` variables and `~/.claude-board` folder keep working (see "Renamed from the previous name").

Everything runs on `127.0.0.1`, with no account and no cloud: one process serves the API, the web UI, the runner and an MCP server.

![Deus Ex Machina at work: a card created, queued, run by the agent, answered, reviewed and approved; an automation written in plain words; the Tracking view; the agents and the calendar, Slack and e-mail notices](docs/demo.gif)

*The recording uses artificial data. The agent in it is a stand-in that speaks Claude Code's stream format and calls the Board's real MCP server, so every card move, checklist tick and token count on screen comes from the Board itself; only the calendar, Slack and e-mail notices are injected (see [Development](#development)).*

## Highlights

- **Columns for every stage:** backlog, the agent's queue, in progress, waiting on you, waiting on others, in review and done. Drag a card to the queue and the runner starts the agent on it, in a git worktree of its own ([How the board works](#how-the-board-works)).
- **Plain words in, cards out:** create a card with `n`, describe it like you would to a teammate; on its first run the agent names the task, plans a checklist and reports progress on the card while it works.
- **Only what needs you:** the **To-dos** tab lists the questions the agents asked, the deliveries to review and your overdue cards, by priority ([To-dos](#to-dos)).
- **Automations in natural language:** "every Monday at 9am, list the pull requests idle for over 3 days" becomes a schedule, a watch on Gmail, Slack, Calendar, Drive, Jira or Notion, or a URL to call; each run becomes a card ([Automations](#automations)).
- **Notices where you are looking:** a chime, a toast with the card's link and a desktop notification when a card needs you; the next calendar event in the header, the meeting going on now with a button to join, and the Slack conversations and unread e-mails waiting for you at the foot of the board ([Notifications, calendar, Slack and e-mail](#notifications-calendar-slack-and-e-mail)).
- **Token use in view and under control:** each card and each run shows its tokens weighted by price, cache left out; the header shows the 5-hour and weekly windows of your plan, and the automatic mode paces the runs to fit them ([Plan usage and tokens](#plan-usage-and-tokens)).
- **Several agents, one board:** Claude Code (also on OpenRouter or a local Ollama), Antigravity CLI and Codex CLI, chosen per card or as the default, with an alternative agent when one hits its limit ([The runner](#the-runner)).
- **Tracking:** burndown, created × done, lead time, review wait and the cards stuck the longest, rebuilt from the history the Board already keeps ([Tracking](#tracking)).
- **Safe by default:** no push unless you allow it, never to protected branches, a `pre-push` hook in every run, and only you move a card to Done ([Security](#security)).

> **Language:** the UI speaks Brazilian Portuguese, English and Spanish: pick one with the globe button in the header (by default, the browser's language). The prompts the runner sends to the agent, the CLI messages and the texts the server writes (system comments, error messages) stay in Brazilian Portuguese. The list names below are the ones the English UI shows, with the Portuguese label in parentheses.

## Requirements

- Node.js 22.13 or newer (the database is `node:sqlite`, which ships with Node).
- Claude Code installed and logged in, with the `claude` command on the PATH.
- git, for cards that work in a repository.

## Install

```bash
git clone https://github.com/fabriciopf/deus-ex-machina.git
cd deus-ex-machina
npm install
npm run build
npm link          # puts the dexm command on the PATH
dexm doctor
dexm start
```

Without `npm link`, use `node bin/dexm.mjs <command>`.

On Windows, to start the Board in a window of its own that does not close with your terminal:

```powershell
Start-Process powershell -ArgumentList '-NoExit','-Command','dexm start'
```

The Board must run on the same machine where you use Claude Code, because it reads that machine's `~/.claude`. If you use Claude Code on two machines, run one Board on each.

## First run

1. `dexm doctor` lists what is missing (Node, `claude` on the PATH, git, a free port, transcript retention).
2. `dexm start` and open <http://127.0.0.1:4317>.
3. In the header menu (☰), under **Import** (Importação), click **Keep 365 days**. By default Claude Code deletes transcripts older than 30 days, and the import reads its history from them. The Board backs up `settings.json` before changing it.
4. Under **Import**, click **Read the history**. Sessions with signs of unfinished work become cards in Triage.
5. Under **Settings** (Configurações), install the hooks if you want the sessions you open yourself to show up on the board.
6. Register the Board's MCP server in Claude Code, so you can say "turn this into a card" in any session:

```bash
claude mcp add --scope user --transport http dexm http://127.0.0.1:4317/mcp
```

## How the board works

| List (UI label) | Meaning | Who puts a card there |
| --- | --- | --- |
| Triage (Triagem) | Import suggestions not accepted yet | System |
| Not started (Não iniciada) | Backlog, outside the agent's queue | You |
| Ready for the agent (Pronta para o agente) | The runner's queue | You or the agent |
| In progress (agent) (Em andamento) | A run is going on now | Runner |
| Waiting on you (Aguardando você) | The agent asked something, or the run failed | Runner or MCP |
| Waiting on others (Aguardando terceiro) | Depends on someone else, a deploy or access, or on the tasks of a split card | You or the agent |
| In review (Em revisão) | The agent finished; you still have to check | Runner or MCP |
| Done (Concluída) | Approved by you | Only you |

- **Create:** `n` (or "+ Add card" at the foot of a column) opens a title field; open the card to write the description (`e`), set the project, labels, priority, due date, repositories, agent, model and effort. Paste an image (Ctrl+V) into the description or a comment and it is stored with the card.
- **Send to the agent:** drag the card to "Ready for the agent" or use the button on the card. The owner of a card is whoever created it (you, or the agent through the MCP) and only you change it, in the card's "Owner" field; it plays no part in the queue: a card of yours in "Ready for the agent" runs like any other.
- **Answer:** when the agent asks, the card goes to "Waiting on you" with the question highlighted and the options as buttons. Answering puts the card back in the queue, and the runner resumes the same session (`claude --resume`).
- **Comment while it runs:** a comment you write on a card in progress reaches the agent in the reply to its next call to the Board's MCP server, and the agent cannot deliver before reading it. A run that ends without reading it goes back to the queue in the same session.
- **Review:** a card in "In review" opens with the agent's delivery on top. **Approve** (`a`) moves it to "Done" and opens the next card of the column; **Ask for changes** sends it back to the agent with your comment. By default it starts a new session with a handoff package (last summary, the branch's git, new and older comments) instead of rereading the previous session; the card's "Resuming" field or the `resumeMode` setting can keep `claude --resume` (D129).
- **Stop:** kills the agent's process and everything it started. The card goes to "Waiting on you", and **Try again** resumes where it stopped.
- **Continue in the terminal:** copies `cd "<folder>"; claude --resume <session>`.
- **Project:** the product or project the task is about. A card has at most one project, shown on its cover and filterable on the board. Projects are registered under Settings › Projects and labels, with a name, a color and an optional folder; the panel suggests the repositories of the workspace and their `apps/*` folders (monorepos), skipping worktrees. The run gets the project's name and folder in its prompt. On import, a session gets the project whose folder holds most of the files it edited. In the code, the API and the MCP the field is still called `app`.

### The columns

- **What a cover shows:** labels (hover for the name; a click shows the names on every card), the project, the agent the card runs in, the comment count, the tokens of its runs and the checklist. A long checklist shows the pending items and the last ones first, with "+N done items" where it skips. A card the agent delivered or asked about carries an orange dot until you open it.
- **Attention:** the "Waiting on you" title turns yellow while it holds a card, even when a filter hides it.
- **Filters and order:** search (`/`) plus project, label, repository, owner, due date and priority filters, kept across reloads. "Sort" orders every column by board order, entry into the column, creation, last update, priority or due date.
- **Space:** empty columns hide (except "Not started" and "Ready for the agent") and come back while you drag a card; "Triage" and "Done" fold into a strip at the edge; the open columns share the width.
- **On a phone:** one column per screen with snap scrolling, the card full screen, and a long press (250 ms) drags a card.

### To-dos

The **To-dos** tab in the header, with an orange count, lists only what needs a person: questions the agents asked, deliveries waiting for review and your own cards past their due date, ordered by priority and action (another order can be picked). It hides itself when there is nothing to do.

### Links in card texts

The description, comments, questions and deliveries turn references into links: a Jira key (`PROJ-123`, with `jiraBaseUrl` set), `owner/repo#123` and `repo#123` on GitHub, `PR #123`, another card (`#45`, `card #45`, `dexm://card/45`) and local paths, which open in VS Code (at the line, when there is one) or in the file explorer. A `#N` that reads as a pull request opens the pull request, not a card. The card's **Links** panel holds PRs, Jira keys, files and URLs the agent or you attached.

### Shortcuts

| Key | Action |
| --- | --- |
| `n` | New card in "Not started" |
| `/` | Search |
| Arrows | Move between cards |
| `Enter` | Open the card |
| `?` | Open or close the help (the card flow, tips and every shortcut) |
| `e` | Edit the description (card open) |
| `d` | Show or hide the card details (card open) |
| `a` | Approve (card open and in review) |
| `Ctrl+Enter` | Send a comment, answer or changes |
| `Esc` | Close |

## Notifications, calendar, Slack and e-mail

- **When a card needs you:** if the agent or the runner moves a card to "Waiting on you", "Waiting on others" or "In review", the Board plays a short chime (only one tab plays it; the header toggle turns it off), shows a toast with a link to the card (not for "Waiting on others") and, when the tab is in the background and you allowed it ("Enable notifications"), a desktop notification. Moves you make yourself are silent.
- **Header:** the next calendar event and how long until it starts (highlighted in the last 10 minutes, a link to Google Calendar) and the next automation to run, with the time left.
- **Foot of the board:** the meeting going on now, with **Join the meeting** and **Open in calendar**; the Slack conversations waiting for you (a DM or group whose last message is someone else's, or a mention in a channel you did not answer, an emoji of yours counting as an answer); and the unread e-mails of the inbox. The Slack and e-mail notices alternate in the same strip, with a button that opens Slack or Gmail (each e-mail line opens its thread), and **Dismiss** hides a source until something newer arrives.
- **Where it comes from:** the claude.ai connectors (Google Calendar, Slack, Gmail) Claude Code already uses. Every `agendaRefreshMinutes`, `slackRefreshMinutes` and `mailRefreshMinutes` a short `claude -p` session with the `classificationModel` reads them, allowed to call only the read tools of that connector. Without the connector, nothing shows; 0 turns a reading off.

## The runner

Every 30 seconds (and right away when a card enters the queue), the runner takes the next card from "Ready for the agent", by priority and then by position, and runs:

```text
claude -p --output-format stream-json --verbose [--max-turns N] [--model M] [--effort E] [--name <name>]
       --append-system-prompt <Board rules>
       --mcp-config <the Board's MCP over HTTP>
       --allowedTools mcp__dexm --permission-prompts none
       [--permission-mode M] [--add-dir <worktree>] --disallowedTools <git push…>
       (--session-id UUID | --resume ID)
```

- **Same setup as your editor:** with `workspaceDir` set, every run starts at the workspace root and loads the same `CLAUDE.md`, skills, project `settings.json` and memory. With no permission mode on the card, the one in your Claude Code `settings.json` applies.
- **Where it works:** a card with a repository gets its own worktree next to the repo (`../<repo>-cb-<id>`), on branch `cb/<id>-<title>`, created from the base branch. The main branch is never touched. The worktree joins the session through `--add-dir`. A card with no repository works in the workspace (or in `~/.dexm/work/<id>/` when there is no `workspaceDir`). When its agent makes a `cb/<id>-*` worktree by itself, the Board finds it at the end of the run (and at start, for older cards) and records repository, branch and worktree on the card; only a worktree added during a run of that card counts.
- **Transcript:** each run is stored in `~/.dexm/transcripts/<id>.jsonl` and shown on the card, with messages, collapsed tool calls and highlighted errors.
- **No limits by default:** a run goes until the agent finishes, like an interactive session. A card can set its own maximum turns. The pause button in the header ("Pause runner") holds the whole queue.
- **Session name:** on the first run, Claude gives the task a short name (`card_rename`), which becomes the card title and the Claude Code session name. The original title and description stay on the card.
- **No automatic retry:** whatever fails comes back to you.
- **Git remotes:** by default the agent neither pushes nor opens PRs (`prPolicy = "none"`). Settings can allow pushing the `cb/*` branch, or pushing and opening a draft PR, when the card asks for it. Force pushes and pushes to the branches in `protectedBranches` are always blocked, by the agent's rules and by a `pre-push` hook the Board sets for every run (through `core.hooksPath` in the run's environment) and in each card's worktree.
- **Dangerous mode:** only with the "Dangerous: run without permissions" checkbox ticked on the card, which asks for confirmation.
- **Plugins per run:** `runPlugins` (Settings), each project and each card take rules such as `-vercel -figma` or `+figma`; the last layer that names a plugin decides. Turning off the plugins a card does not need trims the skills and agents its session loads, and the tokens of every turn with them.

Runs use the same Claude Code login you use interactively, so they draw on the same plan quota.

### Plan usage and tokens

- **Header:** while a run is going, a pill shows the runs in progress against the limit (a selector: `auto`, 0, 1, 2, 4, 8 or ∞) and a ticker with the 5-hour and the weekly windows of your Claude plan, as Claude Code reports them in its runs.
- **Automatic concurrency** (`maxConcurrency = "auto"`, the default): the runner paces the runs so the 5-hour usage tracks the window, and only opens a run when what is left until the reset covers the runs in progress plus one more with slack. It never goes below one run at a time. Antigravity CLI has the same mode, fed by its Google quota; Codex, OpenRouter and Ollama have fixed limits.
- **On each card:** a badge with the tokens of all its runs, in equivalent tokens: input × 1 and output × 5, the relative prices of the API. The cache, written or read, is left out. The weights are settings (`tokenWeight*`); the tooltip shows the input and the output. Runs from before the Board kept the input apart from the cache count only their output. The badge grows live while the card runs.
- **On each run** (the card's activity): turns, equivalent tokens (also without the cache), model and effort, and how far the run moved the 5-hour and weekly windows ("5 hours +3 p.p."), marked when another run shared the window.
- **At the limit:** an alternative agent can take over ([Alternative agent at the limit](#alternative-agent-at-the-limit)).

The Board shows usage, never prices: runs use the plan's login.

### Antigravity CLI as the agent

A card can run in [Antigravity CLI](https://antigravity.google/docs/cli) (`agy`, Google) instead of Claude Code: pick "Antigravity CLI" in the card's "Agent" field, or make it the default in Settings › Antigravity CLI. Install it (on Windows, `irm https://antigravity.google/cli/install.ps1 | iex`) and sign in once in a terminal. The Board drives it through its Agent Client Protocol mode, with a small client of its own:

```text
node bin/agy-acp.mjs runs/<id>/agy-run.json
  └─ agy acp [--add-dir <worktree>]
       initialize → session/new (or session/load) with the Board's MCP server
         → session/set_model, session/set_mode plan (when the card asks) → session/prompt
```

- **Same card flow:** each session gets the Board's MCP server with the card's headers (over HTTP, or over stdio through `dexm mcp` when agy offers no HTTP MCP). The Board's rules go at the top of the prompt. Questions, deliveries, splits, retries and "Continue in terminal" (`agy --conversation <id>`) work as with Claude Code. The client writes the run in Claude Code's stream format, so the transcript, turns and tokens show the same way.
- **Permissions:** the client answers every permission request agy makes: it allows them, except the shell commands the `prPolicy` and `protectedBranches` rules forbid, which it refuses (a compound command is checked part by part).
- **Sessions:** agy picks the session id; the Board learns it from the run. A reply loads the same session. A card moved from one agent to the other starts a new session, with the card history in the prompt.
- **Turn limit:** the card's maximum turns cancels the session when it is reached.
- **What only Claude Code has:** your `CLAUDE.md`, skills, plugins, claude.ai connectors and the Artifact tool. Antigravity CLI reads `GEMINI.md`, `AGENTS.md` and its own plugins.
- **Automatic concurrency for Antigravity:** set its limit to `auto` and the Board paces Antigravity runs by the Google quota, the same way it paces Claude Code by the 5-hour window. Neither ACP nor `agy -p` report that quota, so the Board reads it from agy's own `swarm` tool (`swarm{action:"models"}`, opened by a `/swarm` prompt in `agy -p --output-format stream-json`), never from agy's credentials. Each reading is one turn of the cheapest model, paid from that quota, so it happens at most every 20 minutes: after each Antigravity run, and every 20 minutes while Antigravity is in use. It is the default since the review of card #198. With the quota at zero no Antigravity run starts until it renews, unless AI credits pay for it.

### Codex CLI as the agent

A card can also run in [Codex CLI](https://github.com/openai/codex) (`codex`, OpenAI): pick "Codex CLI" in the card's "Agent" field, or make it the default in Settings → Agents → General. Install it with `npm i -g @openai/codex` and run `codex login` once in a terminal. The Board drives `codex exec --json` through a small client of its own (D125):

```text
node bin/codex-exec.mjs runs/<id>/codex-run.json
  └─ codex exec --json --skip-git-repo-check -c model=… -c sandbox_mode=… -c mcp_servers.dexm.url=… [resume <id>] -
```

- **Same card flow:** every option goes as a `-c` override of your `config.toml`, including the Board's MCP server over HTTP with the card's headers. The Board's tools are approved for that card-scoped server so `codex exec` can deliver questions and results despite its non-interactive `approval_policy=never`; this does not expand the shell/file sandbox. The Board's rules go at the top of the prompt, which codex reads on stdin. The client writes the run in Claude Code's stream format.
- **Sandbox:** `workspace-write` by default, `read-only` for a card in plan mode, `danger-full-access` when the card allows everything. `codexNetworkAccess` decides whether its commands reach the network.
- **Push rules:** codex takes no list of forbidden commands, so the client stops the run when a shell command the `prPolicy` forbids starts, and resumes the session telling codex why. The worktree's pre-push hook is the lock that does not race.
- **Sessions, effort and limits:** codex picks the session id (`thread_id`); a reply resumes it. The card effort goes as `model_reasoning_effort` (xhigh and max become `xhigh`). Codex runs have their own fixed limit, `codexConcurrency`; there is no automatic concurrency mode. The header shows the primary and secondary quota windows reported by Codex CLI while a Codex run is active.

### OpenRouter and Ollama as the agent

Two more agents run **Claude Code itself** against another Anthropic-compatible endpoint (D143): same flags, skills, hooks, plugins, MCP servers and push rules as a Claude Code run; only the endpoint, the credential and the model change. Pick "OpenRouter" or "Ollama" in the card's "Agent" field, or make one the default in Settings → Agents → General.

- **OpenRouter:** Settings → Agents → OpenRouter → "Sign in with OpenRouter". The Board opens openrouter.ai (OAuth with PKCE), OpenRouter sends a one-time code back to `/api/providers/openrouter/callback/<state>` and the Board trades it for an API key. The key is kept in `~/.dexm/openrouter.json`, never in `config.json`, in an API reply or in a run file; only the Claude Code process gets it, as `ANTHROPIC_AUTH_TOKEN`. OpenRouter sends a login back only to `localhost` or `https`: from another machine, paste a key instead, or set `OPENROUTER_API_KEY` in the Board's environment. The page lists the models the key reaches (`GET /api/v1/models/user`). OpenRouter guarantees Claude Code only with Anthropic models served by Anthropic.
- **Ollama:** install it (ollama.com/download), pull a model with tool calling and a 64k+ context (`ollama pull qwen3.5`), and choose it on Settings → Agents → Ollama, which lists the pulled models. No login: the token is the `ollama` Ollama ignores.
- **Environment of the run:** `ANTHROPIC_BASE_URL` (`https://openrouter.ai/api` or the Ollama address), `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_API_KEY` set to empty, and the model on every alias Claude Code resolves on its own (opus, sonnet, haiku, fable, subagents), so no call falls back to an Anthropic id the endpoint does not serve. Only an effort the card asks for is passed.
- **Limits and usage:** each has its own fixed limit (`openrouterConcurrency`, 2; `ollamaConcurrency`, 1) and does not count against the Claude plan; their `rate_limit_event` does not move the plan reading either. The header shows the tokens of the day and, for OpenRouter, the share of the key's own limit.

### Alternative agent at the limit

With `agentFallback` on (Settings → Agents → General), a card whose agent is at its limit runs on the first agent of `fallbackAgents` that is free and set up (D144). At the limit means: the Claude plan reading says the 5-hour or the weekly window is full or rejected; the Google quota of Antigravity is empty; or a run of that agent stopped on a usage-limit, rate-limit or credits error (held until the reset the error or the plan gives, else 30 minutes). Ollama is never at a limit. The card keeps its agent: the swap holds for that run, which leaves a comment on the card, and the next run checks again. While the swap lasts, the usage ticker shows the alternative agent and a warning stays in the footer.

### Cards with several items

When a card's description is a list (with or without surrounding context), the first run starts by asking the agent whether the items are independent tasks or steps of a single task.

- **Independent tasks:** the agent calls `card_split` and stops. The Board creates one card per task, already in "Ready for the agent", with that task's description, the shared context and the original card's settings (project, labels, priority, due date, repository, permissions, links). Each task has its own session and follows its own path. They run in parallel up to the concurrency limit ("Simultaneous Claude Code runs").
- **A single task:** the agent goes on with the card as usual.

The original card waits in "Waiting on others", with its tasks and their status on the cover, and moves to "Done" by itself when you approve the last one. To keep a card whole, say so in its description; to turn the question off for every card, untick "Split a card with a list into tasks" in Settings.

### Project contract (`.dexm/project.yml`)

A repository can say, in a versioned file, how to set up, check, preview and tear down a card's work. The Board only runs the commands, so the same mechanism serves an Android app, a web app or a Node library. A repository without the file works exactly as before.

```yaml
# .dexm/project.yml
setup:    scripts/dexm/setup.sh     # worktree created: copy local.properties, install dependencies
check:    scripts/dexm/check.sh     # tests; the Board runs it before accepting a delivery
preview:  scripts/dexm/preview.sh   # "Test" button of a card in review
teardown: scripts/dexm/teardown.sh  # card done or archived: drop the card's data and apps
ship:     scripts/dexm/ship.sh      # after the merge queue merges the card's PR (see "Merge queue on approval")
preview_stop: scripts/dexm/stop.sh  # optional: brings a preview down when another card takes its slot
preview_slots: 1                    # how many previews may stay up at once (default 1)
check_timeout: 30                   # minutes before the check is stopped (default 30)
env:                                # extra variables for every script
  PORT_OFFSET: "{card.slot * 10}"
```

- **Commands** run with `sh -c` from the worktree root. Every one gets `CARD_ID`, `WORKTREE`, `BRANCH` and `SLOT` (the preview slot the card holds, `0` when none), plus the `env` entries. Values in `env` may use `{card.id}`, `{card.slot}`, `{card.branch}`, `{worktree}` and simple arithmetic with an integer (`{card.slot * 10}`, `{card.id + 1000}`). The file is a small subset of YAML: `key: value` lines, comments, quotes and the indented `env` map. The contract is read from the card's worktree, so a branch can change it.
- **setup** runs when the runner creates the card's worktree. The result (and the output, on failure) goes to the card; a failing setup does not stop the run.
- **check locks "In review":** `card_submit_for_review` runs it in the card's worktree. When it fails, the delivery is refused, the card stays with the agent and the tool reply carries the end of the output, so the agent fixes it and delivers again. `build/dexm/` belongs to the Board: it is emptied before the check, and what the check leaves there is attached to the card (images shown in the comment; other files such as a video copied to `~/.dexm/attachments/<card>/` and added as file links). A delivery the agent did not report (the run just ended) is not checked.
- **"Test"** on a card in review runs `preview` in the background; the result arrives as a comment and the full log stays in `~/.dexm/runs/project-<card>-preview.log`. With all `preview_slots` taken, the oldest preview goes down: its process tree is stopped (a dev server, say) and `preview_stop` runs for that card, which gets a comment saying so.
- **Done or archived:** `teardown` runs, the preview slot is released, the worktree is removed with `git worktree remove` (never forced: a worktree with uncommitted work stays, and the card says why), and the branch is deleted locally and on `origin` only when it is already in `origin/<base>`. The remote branch is deleted by the Board's own code; agents still cannot delete branches. A protected branch or the base itself is never deleted.
- **Daily sweep:** once a day (the first one ten minutes after start; `POST /api/project/sweep` runs it now) the Board fetches each repository that has a contract (those of the projects and of the cards) and removes the worktrees whose branch is already in `origin`'s default branch, running their `teardown` first. It never touches the main checkout, protected branches, worktrees with uncommitted work, or worktrees of cards not done yet.

### Merge queue on approval

A project can ask the Board to merge approved cards by itself. It is **off by default**: a project that does not turn it on (a work project with Jira, say) approves exactly as before, and the card goes straight to "Done". Turn it on per project in Settings → Projects ("Merge queue on approval"; `autoMerge` in the API, `PATCH /api/apps/:id`). The same row has two more per-project settings, `prPolicy` and `protectedBranches`: they replace the global ones for that project's cards (the agent's rules, the prompt and both `pre-push` hooks read them); empty means "follow Settings".

Approving a card of such a project puts it in the queue of its repository, which works on **one card at a time**. The card stays in "In review" (its cover shows `queue 1/2`, and the modal shows the position and the step in progress) until the merge is done. For the card at the head:

1. `git merge origin/<base>` into the card's branch (a merge commit: no rebase, no forced push);
2. the contract's `check`, on the branch brought up to date;
3. push of the branch (by the Board's own code, from the main checkout) and the PR: an open PR is marked ready, otherwise one is opened ready, with the agent's delivery summary;
4. wait for the PR's CI (`gh pr checks`; a PR that shows no check at all for 3 minutes counts as a repository without CI, and the local check stands in);
5. `gh pr merge --merge`, run **by the Board's code**: agents may also run `gh pr merge` themselves, but only on a PR whose branch is `cb/*` (any base, `main` included) (`bin/merge-guard.mjs`, a PreToolUse hook of the run; card #166);
6. the contract's `ship`, in the card's worktree brought up to the merged base;
7. `teardown`, worktree and branch clean-up (see the project contract) and the card goes to "Done".

Because the queue is serial, the second of two cards approved in a row is updated with the first one's merge and checked on top of it before its own PR exists.

- **A conflict with the base, a red `check` or a red CI** sends the card back to the agent ("Ready for the agent", then "In progress"): the card gets a to-do ("Resolve conflict with main", "Fix the check…", "Fix the CI of the PR"), a comment with the log (the conflicting files and `git` output, the check's output, the failing checks and the end of their log) and a prompt with the task. When the agent delivers again, approve again.
- **Anything that is not the work's fault** (no `gh`, a push the remote refused, a PR GitHub will not merge, a CI that does not end in 60 minutes, a failing `ship` after the merge) leaves the card in "In review" with the reason; approve again once it is fixed. A card whose PR is already merged goes straight to the `ship`.
- **The base moved while the card waited for the CI:** the card is brought up to date again, up to 3 passes.
- **Cancel** from the card (or `POST /api/cards/:id/merge-cancel`): a card that waits leaves the queue at once; the one in progress stops at the end of its current step. A queued card cannot be moved, archived or sent back for adjustments by hand until it is cancelled.
- **A restart** resumes the queue: the card that was in progress waits its turn again; every step is safe to repeat.
- It needs a worktree with a branch, an `origin` on GitHub and `gh` signed in on this machine. A card of such a project with no worktree (research, say) is approved without a merge, and the card says why. The branch of a card is never pushed if it is protected or is the base itself.

### Working on the Board itself

With `autoPublish` on, a card whose branch lives in the Board's own repository is merged into `publishBranch`, tested, built and hot-restarted when it reaches "In review"; a strip at the foot of the window says which cards are being published and the step. This is meant for developing the Board with the Board; it is off by default. The maintainer's Board also copies each approved card to the public repository as a draft pull request (`mirrorRepoPath` and the other `mirror*` settings), after a scan for secrets and blocked terms. The copy merges what changed in `publishBranch` since its previous copy into the public branch, so what only the public branch has (another install publishing there) stays; when both changed the same lines it sends nothing and says so on the card.


### Branch status and the merge button

A card with a worktree of a GitHub repository shows a branch icon on its cover and, when open, the state of the branch against `origin/<base>` (the card's base branch, else the repository's default):

| Color | State |
|---|---|
| gray | no commits of its own |
| green | ready to merge |
| yellow | the base moved, no conflict (the merge updates the branch first) |
| red | merging the base would conflict |
| blue | uncommitted changes in the worktree |
| purple | already merged |

**Merge into `<base>`** runs the steps of the merge queue below for that card, whether or not its project has the queue on, without approving it: the card stays in its column and keeps its worktree until it is done. In a project with the queue on, a card still in review gets `ship` and the clean-up when you approve it. A conflict, a red check or a red CI sends a card in review back to the agent; on any other card it is only reported.

## Tracking

**Tracking**, the first item of the header menu (☰), shows the board over time, like a burndown. Pick a period (7, 14, 30 or 90 days, or everything) and a project. The view rebuilds each day from the list changes the Board already records, so it needs no setup and covers the whole history.

- **Numbers of the period**, next to the period of the same length before it: cards created and done, open now (and at the start), lead time from creation to approval (median and p85), the wait in "In review", the share approved without changes, the agent runs, and the share of the plan limit the runs used.
- **Tokens by agent and model**: the price-weighted tokens of the runs per day, cache included (writes × 1.25, reads × 0.1), stacked by agent and model, against a dashed line with the plan limit that stops a steady pace first, spread over a day (for Claude Code, the weekly limit divided by 7). Claude Code reports its plan only as a share of each window, so the limit in tokens is estimated from the readings every run keeps: the Board's tokens in a window divided by the share it used. Sessions outside the Board also use the plan, so the real limit is at least the estimate.
- **Open by situation (burndown)**: open cards at the end of each day, stacked by who has the turn (you, the agent, others, not started), with how long it takes to reach zero if the pace holds.
- **Created × done**: cumulative lines (the gap is how much the open work grew) and the daily pace.
- **Stuck the longest**: open cards by time in their current list, and a table by project.

Each chart has a hover tooltip and a table with its numbers.

## Automations

**Automations**, in the header menu (☰), holds recurring tasks. You describe one in plain words, such as "every Monday at 9am, list the open PRs that have been idle for 3 days" or "when an e-mail from a supplier arrives, summarize it and turn the requests into a checklist". Claude Code (the `classificationModel`, with no tools) reads the text into a name, a trigger and an instruction; if it does not answer, a simpler local reading of the text takes over and the Board says so. The list shows what it understood. To change an automation, rewrite its text. The agent can also create and edit automations through the MCP server.

Each firing creates a card in "Ready for the agent" with the instruction as its description. The rest is the same as for any other card: the runner, the questions, the review.

| Trigger | How it fires |
| --- | --- |
| Schedule | A 5-field cron in the Board's local time. While the previous card is still queued and has not started, the next turn is skipped. A turn missed while the Board was off fires once when it comes back. |
| Watch | Every few minutes (15 by default, 5 at least), a short `claude -p` session looks for new items in a claude.ai connector: Gmail, Slack, Google Calendar, Google Drive, Jira or Notion. Each new item becomes a card, and an item already seen never comes back. The session may only call the read tools of those connectors, so an e-mail cannot make it send or delete anything. |
| URL | `POST /api/automations/hook/<token>` from n8n, a script or a Slack workflow. The request body goes into the card. The URL works without the session cookie (the token in it is the secret); off the local machine it needs `--insecure-lan`. |

You can also turn each automation on and off, or run it now. An automation stays on the list after it runs until you delete it. Next to the list, **Latest runs** shows the latest 50 runs: when, which automation, why (schedule, by hand, URL, watch), how it ended (card created, skipped, failed, nothing new) and the card with its current list. **Hide done**, ticked by default, leaves out the runs whose card is already in "Done". A watch that keeps finding nothing updates one line with a count. The header shows the next automation to run and how long until it does; a click opens the list.

## MCP server

| Tool | Use |
| --- | --- |
| `board_list_cards` | List by status, project (`app`), label, owner or text |
| `card_get` | Full card: comments, checklist, links, runs |
| `card_create` | Create a card ("turn this into a card") |
| `card_update` | Edit title, description, priority, due date, project, repository, labels (`labels` replaces; `addLabels`/`removeLabels` adjust) |
| `card_rename` | Give the task the session name (keeps the original request) |
| `card_move` | Change list; never to "Done" |
| `card_comment` | Progress comment |
| `card_checklist_add`, `card_checklist_check`, `card_checklist_update` | Checklist: add items, tick them, change an item's text (by id or by its current text) |
| `card_link` | Attach a PR, Jira key, file or URL |
| `card_ask_user` | Question: card goes to "Waiting on you" |
| `card_wait_third_party` | Card goes to "Waiting on others" |
| `card_submit_for_review` | Delivery: card goes to "In review" |
| `card_split` | Split the card into independent tasks, each a queued card |
| `automation_list`, `automation_create`, `automation_update` | Recurring tasks: the agent reads the request itself and passes the trigger and the instruction |

The rules are enforced by the server, not only by the UI: the MCP refuses to move a card to "Done", and nobody but the runner moves a card while a run of it is going (a question or a delivery takes effect when the run ends). The agent can create and queue cards, even from inside a run, and comment on, link or update any card; it cannot change a card's owner or turn on the dangerous mode. `card_split` only splits the card of its own run, once. A repository path set from inside a run must be in the workspace or in a project folder.

There are two transports: HTTP at `http://127.0.0.1:4317/mcp`, which the runner uses, and stdio (`dexm mcp`), which forwards to HTTP. The server is named `dexm`, so its tools reach Claude Code as `mcp__dexm__card_*`.

## Hooks

`dexm hooks install` adds three hooks (`SessionStart`, `Stop`, `SessionEnd`) to `~/.claude/settings.json`, backing the file up first. They never call an LLM:

- a session opened in a card's worktree gets a summary of the card in its context;
- a session with no card is recorded and shows up in the incremental import;
- with the Board down, the hook exits in under a second, without error.

`dexm hooks uninstall` removes only the Board's hooks (also the ones installed under the previous name).

## Importing your history

1. `dexm import scan` (or the button in the UI) reads `~/.claude/projects` and `history.jsonl`, without an LLM. It looks for four signals: open todos, unanswered questions, a question at the end of the conversation, and errors. Sessions with a signal become cards in Triage. It can run any number of times and only rereads what changed.
2. `dexm import classify` sends each session's summary, in batches, to a cheap model that suggests a title, a list and a confidence. It shows the token estimate and only runs after you confirm.

In Triage you accept, adjust or ignore suggestions, one by one or in bulk by minimum confidence.

## Updates

A Board installed with `git clone` keeps itself up to date: every new commit on the branch it was cloned from (`origin/main`) counts as a new version. The Board checks 30 seconds after it starts and every 6 hours.

- **Notify** (default): a strip at the foot of the window shows how many changes are new, with **What's new** (the commits), **Update** and **Later** (hide until the next version).
- **Automatic**: the update starts on its own as soon as a check finds a new version.
- **Off**: the Board never checks.

Updating takes the same path as a publication of the Board's own cards: the new version is merged and built in a throwaway worktree, `npm install` runs when the lockfile changed, the database is backed up, and the server restarts only when its code changed. Runs in progress keep going through the restart. If anything fails, nothing changes and the strip turns red with the reason.

Changes you made to your own Board stay: when your branch has commits the remote does not, the update merges the two and runs the tests first. A conflict stops the update and names the files. Once you merge that version by hand, the next check clears the error.

Settings › Workspace and Git has the mode, the branch to follow and a **Check now** button. The Board that generates the public copy updates from it too: add the public repository as a remote of its own repository and set the branch to follow (for example `public/main`). Its own copies coming back are not a new version, and the update takes in what came before each of them without conflicting with later changes to the same lines.

When a check cannot reach the remote (no network, DNS, proxy, credentials), the panel says why and the Board checks again in 15 minutes.

### Automatic updates need signed commits

**Automatic** runs code from the remote with nobody watching, so it only applies a version when every new commit can be trusted. A commit is trusted when it has one of these:

- a good signature from a key this machine trusts (`git log --format=%G?` prints `G`);
- an author e-mail listed in **Authors trusted by the automatic update** (`selfUpdateAuthors`). This is weaker, because an author e-mail can be forged;
- two parents and exactly the tree git produces by merging them, as GitHub's "Create a merge commit" does. A merge like that brings no code of its own, and its parents are checked like any other commit.

If one commit fails, that version behaves as in **Notify**: the strip says the automatic update is waiting, the panel names the commit, and **Update** applies it once you have looked.

**On each machine that runs the Board in Automatic**, trust the maintainer's SSH signing key once (PowerShell):

```powershell
$signers = "$HOME\.ssh\allowed_signers"
$key = gh api users/fabriciopf/ssh_signing_keys --jq '.[0].key'
Add-Content -Encoding ascii $signers "maintainer namespaces=`"git`" $key"
git -C <Board folder> config gpg.ssh.allowedSignersFile $signers
git -C <Board folder> fetch origin
git -C <Board folder> log --no-merges -1 --format=%G? origin/main   # G = trusted
```

Then pick **Automatic** in Settings › Workspace and Git.

**On the maintainer's machine** (the Board that generates the public copy), sign the commits it pushes:

```powershell
ssh-keygen -t ed25519 -C "dexm signing" -N '""' -f "$HOME\.ssh\dexm_signing"
git -C <mirrorRepoPath> config gpg.format ssh
git -C <mirrorRepoPath> config user.signingkey "$HOME\.ssh\dexm_signing"
git -C <mirrorRepoPath> config commit.gpgsign true
gh ssh-key add "$HOME\.ssh\dexm_signing.pub" --type signing --title "dexm signing"
```

The Board signs each public commit when that checkout has `commit.gpgsign`. The key has no passphrase because the Board pushes on its own; keep it on that machine only. Publishing it as a signing key on GitHub gives the commits the Verified badge and lets other machines fetch it with the command above. Only the commits an install does not have yet are checked. An install that is behind on commits pushed before the key existed waits for one **Update**; after that, Automatic runs on its own. GitHub must merge the PRs with a merge commit: a squash or rebase merge makes a new commit that only GitHub signs, and Automatic waits for it.

## Configuration

Stored in `~/.dexm/config.json` and editable in Settings.

| Key | Default | What it does |
| --- | --- | --- |
| `port` | 4317 | Board port |
| `claudeBin` | `claude` | Claude Code executable |
| `claudeHome` | `~/.claude` | Claude Code folder |
| `defaultAgent` | `claude` | Agent of runs when the card does not choose: `claude` (Claude Code), `antigravity` (Antigravity CLI), `codex` (Codex CLI), `openrouter` or `ollama` (Claude Code on those endpoints) |
| `agentFallback` | `false` | Run a card on an alternative agent while its own is at its limit (D144) |
| `fallbackAgents` | `openrouter, ollama` | The alternatives, in order of preference |
| `openrouterModel` | `~anthropic/claude-opus-latest[1m]` | Model of OpenRouter runs when the card does not choose (vendor/model) |
| `openrouterFastModel` | empty | Model of Claude Code's background (Haiku-class) calls on OpenRouter; empty = the run model |
| `openrouterConcurrency` | 2 | Concurrent OpenRouter runs: 0 to 20 or `"unlimited"` |
| `ollamaUrl` | `http://localhost:11434` | Ollama server |
| `ollamaModel` | empty | Model of Ollama runs when the card does not choose; empty = no Ollama run starts |
| `ollamaConcurrency` | 1 | Concurrent Ollama runs: 0 to 20 or `"unlimited"` |
| `antigravityBin` | `agy` | Antigravity CLI executable |
| `antigravityModel` | empty | Model of Antigravity runs when the card does not choose; empty = Antigravity CLI's default (`agy models` lists them) |
| `antigravityEffort` | empty | Effort of Antigravity runs when the card does not choose: `low`, `medium` or `high`, swapped into the `-low/-medium/-high` suffix of the model id; empty = the model's own suffix |
| `antigravityConcurrency` | `"auto"` | Concurrent Antigravity CLI runs: `"auto"` (paced by the Google quota), 0 to 20 or `"unlimited"` |
| `codexBin` | `codex` | Codex CLI executable |
| `codexModel` | empty | Model of Codex runs when the card does not choose; empty = Codex CLI's default |
| `codexEffort` | `high` | Effort of Codex runs (`model_reasoning_effort`) when the card does not choose: `low`, `medium`, `high` or `xhigh`; empty = Codex CLI's default |
| `codexNetworkAccess` | `true` | Whether Codex commands reach the network inside its `workspace-write` sandbox |
| `codexConcurrency` | 2 | Concurrent Codex CLI runs, apart from the other agents: 0 to 20 or `"unlimited"` |
| `heartbeatSeconds` | 30 | Runner interval |
| `maxConcurrency` | `"auto"` | Concurrent Claude Code runs: `"auto"` (paces runs so the 5-hour usage tracks the window, and only opens a run when what is left until the reset pays for the runs in progress plus one more with slack), 0 (the queue stands still) to 20, or `"unlimited"` |
| `resumeMode` | `"handoff"` | How an adjustment, comment or requeue takes a delivered card back: `"handoff"` = new session with a handoff package, `"resume"` = the previous session (`--resume`). A reply and a retry always resume. A card can choose its own |
| `autoSplit` | `true` | On a card's first run, the agent decides whether a list description becomes separate tasks |
| `runTimeoutMinutes` | 0 | Maximum run time; 0 = no limit |
| `defaultMaxTurns` | 0 | Turns per run; 0 = no limit |
| `workspaceDir` | empty | Folder where runs start (your editor workspace) |
| `defaultPermissionMode` | empty | Permission mode; empty = the one in your settings.json |
| `defaultBaseBranch` | `main` | Base branch of the worktrees (falls back to the repo's default branch when missing) |
| `worktreeRoot` | empty | Worktree folder; empty = next to the repo |
| `prPolicy` | `none` | `none`, `push_branch` or `open_pr`; a project can set its own (Settings → Projects) |
| `protectedBranches` | `main, master, production, preproduction*` | Branches no run ever pushes to; comma-separated, a trailing `*` matches any suffix; a project can set its own |
| `jiraBaseUrl` | empty | Jira site (e.g. `https://acme.atlassian.net`); a Jira link holding an issue key opens there, and a key written in a card text becomes a link |
| `jiraProjectKeys` | empty | Jira project keys that become links in card texts (e.g. `PROJ, OPS`); empty = any `ABC-123` key |
| `defaultModel` | `claude-opus-5-5` | Model of runs (`--model`) when the card does not choose; empty = Claude Code's default |
| `defaultEffort` | `high` | Effort of Claude Code runs (`--effort`) when the card does not choose; empty = Claude Code's default |
| `runPlugins` | empty | Plugin rules of every Claude Code run, such as `-vercel -figma`; a project and a card add their own on top; empty = your `settings.json` decides |
| `tokenWeightInput`, `tokenWeightCacheWrite`, `tokenWeightCacheRead`, `tokenWeightOutput` | 1, 1.25, 0.1, 5 | Weights of the equivalent tokens (see "Plan usage and tokens"); the cache weights apply only to the token chart of the flow view, since cards and runs leave the cache out |
| `classificationModel` | `haiku` | Model used by the import, the automations and the calendar, Slack and e-mail readings |
| `agendaRefreshMinutes` | 30 | Interval of the calendar reading (header chip and the meeting going on now); 0 = off |
| `slackRefreshMinutes` | 15 | Interval of the reading of the Slack conversations waiting for you; 0 = off |
| `mailRefreshMinutes` | 15 | Interval of the reading of the unread e-mails of the inbox; 0 = off |
| `transcriptRetentionDays` | 90 | Retention of the Board's transcripts |
| `userProfile` | empty | A line about you that goes into every run's prompt (language, tone, conventions) |
| `runnerEntrypoint` | `claude-vscode` | `CLAUDE_CODE_ENTRYPOINT` of every run, so headless runs get the same tools as an editor session; empty = inherit the Board's own |
| `autoPublish` | `false` | Merge, test, build and restart the Board's own cards (see "Working on the Board itself") |
| `publishBranch` | `main` | Branch of the Board's repository that receives those cards |
| `selfUpdate` | `notify` | Update from the remote the Board was cloned from: `off`, `notify` (strip with a button) or `auto` (see "Updates") |
| `selfUpdateSource` | empty | Remote branch to follow, as `remote/branch`; empty = the branch the checkout tracks |
| `selfUpdateAuthors` | empty | Author e-mails, comma-separated, whose commits **Automatic** applies without a signature (see "Automatic updates need signed commits") |

The Board's folder is `~/.dexm`; `DEXM_HOME` changes it.

## Security

- The Board listens only on `127.0.0.1` and refuses any other host (`0.0.0.0`, a LAN address) unless started with `--insecure-lan`, which prints a warning on every start; the old `--allow-remote` still works as an alias. `dexm doctor` warns when `host` is not loopback. Requests whose `Host` header is not local get a 403, which blocks DNS rebinding.
- There is no account, but the REST API needs a session cookie (`dexm_session`, `HttpOnly`, `SameSite=Strict`). Each `dexm start` draws a new secret that lives only in the server's memory, and the browser gets it with the page, on a top-level navigation; a `curl`, a `fetch` or an iframe get the page without it. Without the cookie, every `/api/*` call answers 401, so a run cannot approve its own card or change the settings through the API. A tab left open reloads itself after a restart. The hooks, the automation URL, `/health` and the MCP server stay open: the MCP applies its own rules. The cookie keeps away the agents and scripts that call the API without a browser; a process that forges the browser headers still gets it, so it is not isolation between users of the same machine.
- Writes coming from another site get a 403 (`Origin` and `Sec-Fetch-Site` are checked), and a POST without a JSON body gets a 415, so a page open in your browser cannot drive the Board. Scripts send `-H "Content-Type: application/json" --data "{}"`.
- Opened from another machine (with `--insecure-lan`, for example over Tailscale), the page gets the session the same way; on the network the session protects from the local runs, not from whoever reaches the port.
- Transcripts may contain sensitive data. They live in `~/.dexm/transcripts` and are deleted after `transcriptRetentionDays`.
- The push rules are best effort: they block the common `git push` forms (also behind `git -C`, `git -c`, `sh -c`, and `gh api` writes that merge or move a branch; `gh pr merge` is checked by the merge guard hook: only a PR of a `cb/*` branch, whatever its base; anything it cannot resolve is refused. Antigravity has no such hook and keeps refusing `gh pr merge`), not every way a shell could reach a remote. Every run also gets a `pre-push` hook through `GIT_CONFIG_COUNT`/`GIT_CONFIG_KEY_0`/`GIT_CONFIG_VALUE_0` in its environment, with or without a worktree (the repository's own hooks still run), which checks what the push actually sends. `git push --no-verify` and `git -c core.hooksPath=…` skip it, and the agent rules refuse those forms. Neither lock is the real one: protect `main` and the other release branches on GitHub (required PR, no force push, no bypass for admins) and give the agents a credential without push to them.

## Renamed from the previous name

The project had another name until November 2026. A machine set up under the old name keeps working after the update, with nothing to do:

| Old | New | What happens with the old one |
| --- | --- | --- |
| `claude-board` command | `dexm` | Still installed by `npm link` as an alias |
| `~/.claude-board` folder | `~/.dexm` | Used while `~/.dexm` does not exist, so no card is lost. To move it, stop the Board and rename the folder |
| `CLAUDE_BOARD_*` variables | `DEXM_*` | Read when the new one is unset; runs get both |
| MCP server `claude-board` | `dexm` | The same endpoint answers both registrations; runs get `dexm` |
| Hooks marked `claude-board-hook` | `dexm-hook` | Keep working; `dexm hooks install` replaces them |

To finish the switch on a machine: run `npm link` again (for the `dexm` command), `dexm hooks install`, and register the MCP server as `dexm` (the old registration can stay, or go with `claude mcp remove --scope user claude-board`).

## Development

```bash
npm test          # Vitest: the whole suite (what the publication runs)
npm run test:unit # the suite without the 15 files that build git repositories or process trees (~40 s against ~17 min on Windows)
npm run test:integration
npx vitest run test/runner.test.ts   # one file
npm run typecheck
npm run dev:ui    # Vite on http://127.0.0.1:5317, proxying the API on 4317 (open 4317 once first: the API needs its session cookie, D112)
```

The runner tests use `test/fake-claude.mjs`, which accepts the same arguments as Claude Code, emits `stream-json` and calls the real MCP, without spending tokens. History fixtures live in `test/fixtures/claude-home` and are generated by `node test/fixtures/make-fixtures.mjs`.

`docs/demo.gif` was recorded the same way: a throwaway Board (its own `DEXM_HOME` and port) seeded with artificial cards and 30 days of history, a stand-in agent with paced scenarios as `claudeBin`, and headless Chrome capturing the screen. The calendar, Slack and e-mail notices in it are injected into the board payload, since that Board has no connectors.

## License

[MIT](LICENSE)
