# Changelog

## 0.1.5-star.5 (fork mlang-de/star-ui-kilo)

- The office chat shows the whole Copilot conversation: your messages, Copilot's answers, its reasoning and the tools it ran. Star UI reads Copilot's own transcript file (the `transcript_path` its hooks report), only while the chat is open in the office, and keeps nothing. The reader accepts the JSON Lines and JSON formats Copilot and VS Code use; when it recognizes nothing, the chat falls back to the tools reported by the hooks.
- The diagnostics report describes the transcript's structure (keys and types, no content), to adapt the reader if Copilot changes its format.

## 0.1.5-star.4 (fork mlang-de/star-ui-kilo)

- Fix: VS Code never ran the Copilot hooks. The hook file now uses the PascalCase event names VS Code's own agent harness knows (`SessionStart`, `PreToolUse`, `Stop`…; the Copilot harness accepts them too). On Windows the command is the bare launcher path (or `& "…"` when the path has spaces), which runs in PowerShell, where VS Code runs Windows hooks: a quoted path followed by an argument is a PowerShell syntax error.
- The connection check and the diagnostics report run the exact command line of the hook file, in PowerShell on Windows.

## 0.1.5-star.3 (fork mlang-de/star-ui-kilo)

- The office follows one coding agent at a time: GitHub Copilot or Kilo Code, never both. New setting `starUiKilo.agent` (`auto`: Copilot once it is connected, else Kilo; `copilot`; `kilo`), a *Use Kilo instead* / *Use Copilot instead* button in the office and the command *Star UI: Switch between Kilo Code and GitHub Copilot*. Events, agents and buttons of the other one are left out; switching starts over with an empty office. Connecting one of them switches to it.
- New command *Star UI: Create a Diagnostics Report*: versions, mode, hook files, settings (`chat.useHooks`, `chat.hookFilesLocations`…), a self-test, the hook log and this window's log, in one Markdown file that is opened and copied to the clipboard. No conversation text or file contents. Each Copilot hook call is also written to *Star UI: Show Log*.
- The link panel is now called *Agent link* and only shows the followed agent's status.

## 0.1.5-star.2 (fork mlang-de/star-ui-kilo)

- Fix: Copilot activity never reached the office. Copilot's hook payloads do not name their event, so the hook now gets the event name as an argument. The hook file is rewritten automatically when the extension starts.
- The hook runs through small launchers in `~/.star-ui-kilo/bin/` (`copilot-hook.cmd` on Windows, like VS Code's own `code.cmd`, and `copilot-hook.sh`), which keep stdin and stdout connected to Copilot.
- New command *Star UI: Check the GitHub Copilot Connection*: runs the hook like Copilot does, checks that the window receives it, and tells whether Copilot has called the hook. Each hook call adds one line (event, session id prefix, counts) to `~/.star-ui-kilo/copilot-hook.log`.
- *Connect to GitHub Copilot* also lists `~/.copilot/hooks` in `chat.hookFilesLocations`, so VS Code's own (local) agent harness runs the hook too, not only the Copilot harness. The check command reports `chat.useHooks`.
- CI (fork): Linux and Windows only.
- Reading the agent files no longer counts as activity, so the link no longer says "Connected to Kilo Code" when only agent files changed.

## 0.1.5-star.1 (fork mlang-de/star-ui-kilo)

- **GitHub Copilot support**, next to Kilo Code. *Star UI: Connect to GitHub Copilot* installs a user-level hook file (`~/.copilot/hooks/star-ui.json`). Copilot agent sessions in VS Code (and in the Copilot CLI) then show up in the office: tool calls, sub-agents as teammates joining a meeting, permission requests, compaction, errors.
- Copilot custom agents (`.github/agents/*.agent.md`, `~/.copilot/agents`) appear as characters. Messages written in the office open Copilot Chat with that agent; *Stop* cancels the running Copilot request.
- *Create a Virtual Team of Agents* can write the team as Copilot custom agents. The manager gets the `agent` tool and its teammates as `agents`; read-only roles get no edit tools.
- Copilot agents receive the team briefing (role, teammates, profiles, memory) when a session or a sub-agent starts, and a `remember` tool (`#remember`) that saves notes in the same profiles as Kilo.
- New settings: `starUiKilo.copilot.briefing`, `starUiKilo.copilot.sendImmediately`.

## 0.1.5

- Agents walk around walls and furniture, and go to the room that matches what they do: office when working, lounge when idle, server room on errors, bedroom during retries and compaction.
- New animations for every state: laptop, terminal and gear, thought bubble, magnifying glass, book, coffee, beanbag, stretching, question marks, sleeping on a futon. Characters face the right way and pass behind furniture.
- Team briefing: at every turn, each agent is told its role, its teammates and their roles, and the cross-repository experts.
- Profiles for the team and for each agent: custom context, linked folders (readable without asking, summed up in the briefing) and memory. New `remember` tool for agents to save lasting notes. *Preview the briefing* in the office.
- Finished meetings move to *Past meetings*, where they can still be read.
- The office fits its panel without page scroll; panels become tabs in narrow views.
- The demo is only offered while Kilo Code is not connected.

## 0.1.4

- Office chat: click a character to open its conversation in a side panel, with messages, reasoning and tool calls, updated live; send it a message in its current conversation or a new one. Replaces the prompt dialog.
- Meetings: agents working in the same conversation tree (a lead and the sub-agents it started) gather around the lead's desk, with a *Meeting* marker. The meeting thread shows the briefs sent to each agent and their work; a message sent to a meeting goes to the lead, optionally after stopping the whole team.
- Stop buttons for one agent (with the sub-agents it started), a meeting, or everyone.
- Calmer office: slower walking, idle agents stay at quiet spots (coffee table, bookshelf, armchair) and move now and then; agents jump to their spot when the office becomes visible again.
- *Create a Virtual Team of Agents*: presets (*Software team*, *Kubernetes & Go*), rewritten role prompts with a shared report format, and new roles: k8s-architect, go-developer, go-tester, sre, security-reviewer. The manager must delegate with the `task` tool.
- Kilo plugin: `abort` and `messages` commands. Conversation text is only read while a chat or meeting is open in the office.
- README: English only.

## 0.1.3

- Prompts sent from the office use the same model as Kilo Code: the model picked for the agent, else the last model picked, else `model` from the Kilo config, else Kilo Code's default-model settings. Agents with their own `model` and continued conversations keep theirs. Also applies to `ask_teammate`.
- *Create a Virtual Team of Agents*: new `manager` (primary agent that dispatches work to the other agents) and `ux-designer` roles. Selected by default: manager, architect, ux-designer, developer, tester.

## 0.1.2

- README: what *Connect* and *Disconnect* change in the Kilo config folder, proxy handling, the ★ view.

## 0.1.1

- Kilo plugin: requests to the Star UI bridge use `node:http`; `127.0.0.1`, `localhost` and `::1` are added to `NO_PROXY` in the Kilo process.
- Kilo plugin: `ask_teammate` declares its arguments as JSON Schema and no longer imports `@kilocode/plugin`.
- *Connect to Kilo Code*: when Star UI's plugin is the only plugin in the Kilo config folder and `@kilocode/plugin` is not installed, records `@kilocode/plugin` in `package.json` and `package-lock.json` and creates `node_modules/`. Kilo then skips its `npm install @kilocode/plugin` step.
- ★ Star Office view in the activity bar; the office opens on first activation.
- Warning when Kilo Code is older than 7.
- Tested with Kilo Code 7.6.2 and 7.7.9.

## 0.1.0

First release: the Star-Office-UI pixel office, rebuilt as a VS Code extension for Kilo Code.

- Kilo plugin (`~/.config/kilo/plugin/star-ui-kilo.js`) that forwards a summary of Kilo Code activity to a local bridge, installed with *Connect to Kilo Code*.
- One character per Kilo agent: built-in agents, sub-agents, custom agents and cross-repo teammates, with live states (desk, bug corner, sync corner, lounge) and "needs you" alerts.
- Click a character to prompt it in Kilo Code, in a new or the current conversation; open its conversation in Kilo Code.
- *Create a Virtual Team of Agents*: ready-made Kilo agents (architect, developer, reviewer, tester, docs, devops).
- Cross-repository teammates (`~/.star-ui-kilo/team.json`) and the `ask_teammate` tool.
- Activity log, team list, Kilo link panel, status bar item, demo mode, English and French UI, "office" and "lodge" rooms.
