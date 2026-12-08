import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import type { BridgeEvent, RosterAgent, TranscriptMessage, TranscriptPart } from "./protocol"

// GitHub Copilot integration.
//
// Copilot has no plugin API that other extensions can listen to, but its agents run "hooks": commands
// started at fixed points of an agent session (session start, each tool call, sub-agents, stop...), with
// the event as JSON on stdin. The same hook files are read by Copilot in VS Code, the GitHub Copilot app
// and the Copilot CLI. Star UI installs one user-level hook file (~/.copilot/hooks/star-ui.json) that
// runs dist/copilot-hook.js with VS Code's own runtime. That script turns each hook event into the
// office's bridge events (below) and posts them to the 127.0.0.1 bridge of every open VS Code window.

export const COPILOT_EXTENSION_ID = "GitHub.copilot-chat"
export const HOOK_FILE = "star-ui.json"
/** Name of the character for a Copilot session whose agent we do not know (the main chat agent). */
export const COPILOT_AGENT = "copilot"

// Events we subscribe to. VS Code's own agent harness only knows the PascalCase names (the Copilot
// harness accepts them too, as aliases); the last four exist only in the Copilot harness.
export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "SubagentStart",
  "SubagentStop",
  "Stop",
  "PreCompact",
  "postToolUseFailure",
  "permissionRequest",
  "errorOccurred",
  "sessionEnd",
] as const

/** ~/.copilot, or $COPILOT_HOME. */
export function copilotHome(): string {
  return process.env.COPILOT_HOME || path.join(os.homedir(), ".copilot")
}

export function copilotHooksFile(home = copilotHome()): string {
  return path.join(home, "hooks", HOOK_FILE)
}

// ---------- hook file ----------

const quote = (p: string) => `"${p.replace(/"/g, '\\"')}"`

/** Folder of the small launchers the hook file points to (they hold VS Code's and the script's paths). */
export function launcherDir(home: string): string {
  return path.join(home, "bin")
}

/**
 * Launchers that run our script with the runtime of the extension host (VS Code's Electron in node mode,
 * or node on a remote host), so users need no Node.js of their own. On Windows a .cmd file, like VS Code's
 * own `code.cmd`: it keeps stdin and stdout connected to Copilot, which a direct call to Code.exe from
 * PowerShell does not guarantee.
 */
export function launchers(runtime: string, script: string): { sh: string; cmd: string } {
  return {
    sh: `#!/bin/sh\n# Star UI: GitHub Copilot hook launcher (generated, rewritten when VS Code or Star UI updates)\nELECTRON_RUN_AS_NODE=1 exec ${quote(runtime)} ${quote(script)} "$@"\n`,
    cmd: `@echo off\r\nrem Star UI: GitHub Copilot hook launcher (generated, rewritten when VS Code or Star UI updates)\r\nset ELECTRON_RUN_AS_NODE=1\r\n${quote(runtime)} ${quote(script)} %*\r\n`,
  }
}

/**
 * The hook file. Each entry passes the event name as an argument: Copilot's camelCase payloads do not
 * say which event they are. Keys for both hook harnesses: Copilot (bash / powershell) and VS Code's
 * local one (command / windows / linux / osx).
 */
export function hookConfig(dir: string, platform: NodeJS.Platform = process.platform): Record<string, unknown> {
  const sh = path.join(dir, "copilot-hook.sh")
  const cmd = path.join(dir, "copilot-hook.cmd")
  const hooks: Record<string, unknown[]> = {}
  for (const name of HOOK_EVENTS) {
    const posix = `sh ${quote(sh)} ${name}`
    // Without spaces the bare path runs the same in PowerShell and cmd.exe. A quoted path alone is only a
    // string in PowerShell, which then fails on the argument: VS Code runs Windows hooks in PowerShell.
    const win = /\s/.test(cmd) ? `& ${quote(cmd)} ${name}` : `${cmd} ${name}`
    hooks[name] = [
      {
        type: "command",
        bash: posix,
        powershell: win,
        command: platform === "win32" ? win : posix,
        windows: win,
        linux: posix,
        osx: posix,
        timeoutSec: 5,
      },
    ]
  }
  return { version: 1, hooks }
}

export class CopilotHookInstaller {
  constructor(
    private readonly runtime: string,
    private readonly script: string,
    private readonly home: string,
    private readonly file: () => string = () => copilotHooksFile(),
  ) {}

  get target(): string {
    return this.file()
  }

  private wanted(): [string, string][] {
    const dir = launcherDir(this.home)
    const { sh, cmd } = launchers(this.runtime, this.script)
    return [
      [path.join(dir, "copilot-hook.sh"), sh],
      [path.join(dir, "copilot-hook.cmd"), cmd],
      [this.target, JSON.stringify(hookConfig(dir), null, 2) + "\n"],
    ]
  }

  isInstalled(): boolean {
    return fs.existsSync(this.target)
  }

  /** The files point to another VS Code build or an older extension folder. */
  isOutdated(): boolean {
    return this.wanted().some(([file, text]) => {
      try {
        return fs.readFileSync(file, "utf8") !== text
      } catch {
        return true
      }
    })
  }

  install(): string {
    for (const [file, text] of this.wanted()) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text, { mode: file.endsWith(".sh") ? 0o755 : 0o644 })
    }
    return this.target
  }

  uninstall(): boolean {
    if (!this.isInstalled()) return false
    fs.rmSync(this.target, { force: true })
    return true
  }
}

// ---------- hook events -> office events ----------

/** What the hook script forwards to the extension: short metadata only. */
export interface HookResult {
  events: BridgeEvent[]
  /** Set on session and sub-agent starts: the extension answers with the agent's briefing. */
  briefingFor?: string
}

type Input = Record<string, unknown>

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined)
const pick = (input: Input, ...keys: string[]): unknown => {
  for (const k of keys) if (input[k] !== undefined && input[k] !== null) return input[k]
  return undefined
}

export function shorten(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined
  const text = value.replace(/\s+/g, " ").trim()
  if (!text) return undefined
  return text.length > max ? text.slice(0, max - 1) + "…" : text
}

const EVENT_ALIASES: Record<string, string> = {
  sessionstart: "sessionStart",
  userpromptsubmit: "userPromptSubmitted",
  userpromptsubmitted: "userPromptSubmitted",
  pretooluse: "preToolUse",
  posttooluse: "postToolUse",
  posttoolusefailure: "postToolUseFailure",
  permissionrequest: "permissionRequest",
  subagentstart: "subagentStart",
  subagentstop: "subagentStop",
  stop: "agentStop",
  agentstop: "agentStop",
  precompact: "preCompact",
  erroroccurred: "errorOccurred",
  sessionend: "sessionEnd",
}

/** Event name from the payload (hook_event_name) or from the command line. */
export function eventName(input: Input, fallback?: string): string | undefined {
  const raw = str(pick(input, "hook_event_name", "hookEventName", "event")) ?? fallback
  return raw ? EVENT_ALIASES[raw.toLowerCase()] : undefined
}

function toolArgs(input: Input): Input {
  let args = pick(input, "toolArgs", "tool_input", "toolInput")
  if (typeof args === "string") {
    try {
      args = JSON.parse(args)
    } catch {
      return {}
    }
  }
  return args && typeof args === "object" && !Array.isArray(args) ? (args as Input) : {}
}

/** A file name, a command name or a host: never file contents or full commands. */
export function toolHint(args: Input): string | undefined {
  const file = str(pick(args, "filePath", "file_path", "path", "notebook_path", "dirPath"))
  if (file) return path.basename(file.replace(/\\/g, "/").replace(/\/+$/, "")) || file
  const url = str(pick(args, "url")) ?? (Array.isArray(args.urls) ? str(args.urls[0]) : undefined)
  if (url) {
    try {
      return new URL(url).host
    } catch {
      return undefined
    }
  }
  const command = str(pick(args, "command"))
  if (command) return shorten(command.trim().split(/\s+/)[0]?.replace(/^.*[\\/]/, ""), 40)
  const query = str(pick(args, "query", "pattern"))
  if (query) return shorten(query, 40)
  const agent = str(pick(args, "agentName", "agent_name", "subagent_type", "subagentType", "agent"))
  if (agent) return agent
  const description = str(pick(args, "description"))
  return description ? shorten(description, 40) : undefined
}

/**
 * Converts one Copilot hook payload (Copilot camelCase or VS Code snake_case fields) into office events.
 * Sub-agents get a session of their own, `<session>/<agentId>`, attached to the conversation that started
 * them, so they show up as teammates joining a meeting.
 */
export function hookToEvents(input: Input, now = Date.now(), fallbackEvent?: string): HookResult {
  const name = eventName(input, fallbackEvent)
  const root = str(pick(input, "sessionId", "session_id"))
  if (!name || !root) return { events: [] }
  const dir = str(pick(input, "cwd"))
  const base = { ts: now, dir, host: "copilot" as const }
  const agentId = str(pick(input, "agentId", "agent_id"))
  const agentType = str(pick(input, "agentName", "agent_name", "agentType", "agent_type"))
  const parentAgent = str(pick(input, "parentAgentId", "parent_agent_id"))
  const subSid = (id: string) => `${root}/${id}`
  const transcript = str(pick(input, "transcript_path", "transcriptPath"))

  // The session this event belongs to: the root one, or the sub-agent's.
  const inSub = !!agentId && name !== "subagentStart" && name !== "subagentStop"
  const sid = inSub ? subSid(agentId!) : root
  const events: BridgeEvent[] = []
  // Each hook is a separate process that knows nothing of earlier events: name the agent every time, so a
  // session that started before the office opened still gets the right character.
  if (!inSub && name !== "sessionStart" && name !== "subagentStart" && name !== "subagentStop") {
    events.push({ ...base, t: "session", sid: root, agent: COPILOT_AGENT, ...(transcript ? { transcript } : {}) })
  }
  if (inSub) {
    events.push({
      ...base,
      t: "session",
      sid,
      parentID: parentAgent ? subSid(parentAgent) : root,
      ...(agentType ? { agent: agentType } : {}),
    })
  }

  switch (name) {
    case "sessionStart": {
      const title = shorten(pick(input, "initialPrompt", "initial_prompt"), 60)
      events.push({ ...base, t: "session", sid: root, agent: COPILOT_AGENT, ...(title ? { title } : {}), ...(transcript ? { transcript } : {}) })
      return { events, briefingFor: COPILOT_AGENT }
    }
    case "userPromptSubmitted": {
      const title = shorten(pick(input, "prompt"), 60)
      if (title && !inSub) events.push({ ...base, t: "session", sid, title })
      events.push({ ...base, t: "status", sid, status: "busy" })
      return { events }
    }
    case "preToolUse":
    case "postToolUse":
    case "postToolUseFailure":
    case "permissionRequest": {
      const tool = str(pick(input, "toolName", "tool_name")) ?? "tool"
      const args = toolArgs(input)
      const callID = str(pick(input, "toolUseId", "tool_use_id", "toolCallId", "tool_call_id")) ?? `${tool}`
      const hint = toolHint(args)
      if (name === "permissionRequest") {
        events.push({ ...base, t: "ask", sid, rid: callID, kind: "permission", label: tool })
        return { events }
      }
      if (name === "preToolUse") {
        events.push({ ...base, t: "compaction", sid, phase: "end" })
        events.push({ ...base, t: "tool", sid, callID, tool, status: "running", ...(hint ? { hint } : {}) })
        return { events }
      }
      events.push({ ...base, t: "answered", sid, rid: callID })
      const failed = name === "postToolUseFailure" || resultFailed(input)
      const error = failed ? shorten(pick(input, "error") ?? resultText(input), 160) : undefined
      events.push({ ...base, t: "tool", sid, callID, tool, status: failed ? "error" : "completed", ...(error ? { error } : {}) })
      return { events }
    }
    case "subagentStart": {
      const id = agentId ?? agentType ?? "subagent"
      events.push({
        ...base,
        t: "session",
        sid: subSid(id),
        parentID: parentAgent ? subSid(parentAgent) : root,
        agent: agentType ?? "subagent",
      })
      events.push({ ...base, t: "status", sid: subSid(id), status: "busy" })
      return { events, briefingFor: agentType }
    }
    case "subagentStop": {
      const id = agentId ?? agentType ?? "subagent"
      events.push({ ...base, t: "status", sid: subSid(id), status: "idle" })
      return { events }
    }
    case "agentStop":
      events.push({ ...base, t: "status", sid, status: "idle" })
      return { events }
    case "preCompact":
      events.push({ ...base, t: "compaction", sid, phase: "start" })
      return { events }
    case "errorOccurred": {
      const err = pick(input, "error")
      const message =
        typeof err === "object" && err ? shorten((err as Input).message, 200) : shorten(err ?? pick(input, "message"), 200)
      const errName = typeof err === "object" && err ? str((err as Input).name) : undefined
      events.push({ ...base, t: "error", sid, ...(errName ? { name: errName } : {}), ...(message ? { message } : {}) })
      return { events }
    }
    case "sessionEnd": {
      const reason = str(pick(input, "reason"))
      if (reason === "error" || reason === "timeout") events.push({ ...base, t: "error", sid: root, message: `Session ended (${reason})` })
      if (reason === "abort") events.push({ ...base, t: "error", sid: root, name: "AbortError" })
      events.push({ ...base, t: "status", sid: root, status: "idle" })
      return { events }
    }
  }
  return { events: [] }
}

function resultFailed(input: Input): boolean {
  const result = pick(input, "toolResult", "tool_result")
  if (result && typeof result === "object") {
    const type = str((result as Input).resultType ?? (result as Input).result_type)
    return type === "failure" || type === "error" || type === "denied"
  }
  return false
}

function resultText(input: Input): unknown {
  const result = pick(input, "toolResult", "tool_result")
  return result && typeof result === "object" ? ((result as Input).textResultForLlm ?? (result as Input).text) : undefined
}

// ---------- custom agents (.github/agents/*.agent.md, ~/.copilot/agents) ----------

/** Reads the frontmatter fields we show in the office. */
export function parseAgentFile(file: string, text: string): RosterAgent | undefined {
  const base = path.basename(file).replace(/\.(agent|chatmode)\.md$/i, "").replace(/\.md$/i, "")
  const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)
  const fields: Record<string, string> = {}
  if (fm) {
    for (const line of fm[1].split(/\r?\n/)) {
      const m = /^([\w-]+):\s*(.*)$/.exec(line)
      if (m) fields[m[1]] = m[2].trim().replace(/^(["'])(.*)\1$/, "$2")
    }
  }
  const name = (fields.name || base).trim()
  if (!name || !/^[\w. -]{1,60}$/.test(name)) return undefined
  const userInvocable = fields["user-invocable"] ?? fields["user-invokable"]
  const subOnly = userInvocable === "false"
  const noSub = fields["disable-model-invocation"] === "true"
  return {
    name,
    description: fields.description || undefined,
    mode: subOnly ? "subagent" : noSub ? "primary" : "all",
    color: /^#[0-9a-f]{6}$/i.test(fields.color ?? "") ? fields.color : undefined,
    host: "copilot",
  }
}

export function agentDirs(workspaceFolders: string[], home = copilotHome()): string[] {
  return [
    ...workspaceFolders.flatMap((f) => [path.join(f, ".github", "agents"), path.join(f, ".github", "chatmodes")]),
    path.join(home, "agents"),
  ]
}

export function readCopilotAgents(dirs: string[]): RosterAgent[] {
  const out = new Map<string, RosterAgent>()
  out.set(COPILOT_AGENT, {
    name: COPILOT_AGENT,
    displayName: "Copilot",
    description: "GitHub Copilot's own agent in VS Code chat",
    mode: "primary",
    builtIn: true,
    host: "copilot",
  })
  for (const dir of dirs) {
    let names: string[] = []
    try {
      names = fs.readdirSync(dir).filter((f) => /\.(agent|chatmode)\.md$/i.test(f) || (dir.endsWith("agents") && f.endsWith(".md")))
    } catch {
      continue
    }
    for (const f of names.sort()) {
      try {
        const agent = parseAgentFile(f, fs.readFileSync(path.join(dir, f), "utf8"))
        if (agent && !out.has(agent.name)) out.set(agent.name, agent)
      } catch {}
    }
  }
  return [...out.values()]
}

// ---------- what the office chat shows for a Copilot session ----------


const MAX_PARTS = 80
const MAX_SESSIONS = 60

/**
 * Copilot conversations live in Copilot Chat, out of reach of other extensions. The office chat shows
 * what the hooks told us instead: the session's title, the tools each agent ran and how they ended.
 * Kept in memory only.
 */
export class CopilotActivity {
  private readonly sessions = new Map<
    string,
    { title?: string; transcript?: string; at: number; parts: (TranscriptPart & { callID?: string; time: number })[] }
  >()

  private lastTranscript?: string

  lastTranscriptFile(): string | undefined {
    return this.lastTranscript
  }

  /** Copilot's own transcript file of a session, when the hooks told us where it is. */
  transcriptFile(sessionID: string): string | undefined {
    return this.sessions.get(sessionID)?.transcript
  }

  record(ev: BridgeEvent): void {
    if (ev.host !== "copilot" || !("sid" in ev) || !ev.sid) return
    const now = ev.ts ?? Date.now()
    let rec = this.sessions.get(ev.sid)
    if (!rec) {
      rec = { at: now, parts: [] }
      this.sessions.set(ev.sid, rec)
      if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value as string)
    }
    if (ev.t === "session" && ev.title) rec.title = ev.title
    if (ev.t === "session" && ev.transcript) rec.transcript = this.lastTranscript = ev.transcript
    if (ev.t !== "tool") return
    const existing = rec.parts.find((p) => p.callID === ev.callID && p.status === "running")
    if (existing) {
      existing.status = ev.status
      if (ev.error) existing.error = ev.error
      return
    }
    if (ev.status !== "running" && ev.status !== "pending") return
    rec.parts.push({ type: "tool", tool: ev.tool, status: "running", title: ev.hint, callID: ev.callID, time: now })
    if (rec.parts.length > MAX_PARTS) rec.parts.shift()
  }

  transcript(sessionID: string, speaker?: string): TranscriptMessage[] {
    const rec = this.sessions.get(sessionID)
    if (!rec) return []
    const out: TranscriptMessage[] = []
    if (rec.title) out.push({ id: `${sessionID}:title`, role: "user", time: rec.at, parts: [{ type: "text", text: rec.title }] })
    if (rec.parts.length) {
      out.push({
        id: `${sessionID}:tools`,
        role: "assistant",
        speaker,
        time: rec.parts[0].time,
        parts: rec.parts.map(({ callID: _c, time: _t, ...p }) => p),
      })
    }
    return out
  }
}
