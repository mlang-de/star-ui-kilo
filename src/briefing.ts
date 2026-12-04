import * as fs from "node:fs"
import * as path from "node:path"
import { MAX_NOTES, readProfile } from "./profiles"
import type { RosterAgent } from "./protocol"

// The team briefing given to GitHub Copilot agents when a session or a sub-agent starts (through the
// additionalContext of the sessionStart / subagentStart hooks). Same content as the Kilo plugin's
// briefing, with Copilot's tool names.

const MAX_BRIEFING_CHARS = 24000

const short = (v: unknown, max: number) => {
  if (typeof v !== "string") return ""
  const t = v.replace(/\s+/g, " ").trim()
  return t.length > max ? t.slice(0, max - 1) + "…" : t
}

function readText(file: string, max: number): string | undefined {
  try {
    const fd = fs.openSync(file, "r")
    try {
      const buf = Buffer.alloc(max)
      const n = fs.readSync(fd, buf, 0, max, 0)
      return buf.subarray(0, n).toString("utf8")
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return undefined
  }
}

/** What a linked folder is, in a few lines: top-level layout and the start of its instructions. */
export function folderCard(dir: string): string {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => !e.name.startsWith(".") || e.name === ".github")
    const names = new Set(entries.map((e) => e.name))
    const layout = entries
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
      .slice(0, 30)
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
    const lines = [`Top level: ${layout.join(" ") || "(empty)"}`]
    const doc = ["AGENTS.md", "README.md", "readme.md"].find((n) => names.has(n))
    if (doc) {
      const excerpt = (readText(path.join(dir, doc), 1500) || "").trim()
      if (excerpt) lines.push(`${doc} (start):\n${excerpt.split("\n").map((l) => `> ${l}`).join("\n")}`)
    }
    return lines.join("\n")
  } catch {
    return "Not found on this machine."
  }
}

export function copilotBriefing(agent: string, roster: RosterAgent[], profilesFile: string): string {
  const me = roster.find((a) => a.name === agent)
  const team = roster.filter((a) => a.name !== agent && !a.builtIn && !a.hidden)
  const team_ = readProfile(profilesFile, { kind: "team" })
  const own = /^[\w.-]{1,60}$/.test(agent) ? readProfile(profilesFile, { kind: "agent", name: agent }) : { context: "", folders: [], memory: [] }
  const lead = !me || me.builtIn || me.mode === "primary"
  const out = ["# Team briefing (Star UI)"]
  out.push(`You are **${agent}**${me?.description ? `: ${short(me.description, 400)}` : "."}`)
  if (team.length) {
    out.push("", "## Your team", "These AI agents work with you. Each one owns its role:")
    for (const a of team) out.push(`- **${a.name}**${a.mode === "primary" ? " (lead)" : ""}: ${short(a.description, 240) || "no description"}`)
    out.push(
      "",
      lead
        ? "Delegate each part of the work to the teammate whose role fits best by running it as a subagent (the `agent` / `runSubagent` tool, with the teammate's name), and give it everything it needs: it does not see this conversation."
        : "Stay within your role. When part of the work belongs to another role, say so in your answer and name the teammate who should take it.",
    )
  }
  if (team_.context.trim()) out.push("", "## Team context", team_.context.trim())
  if (own.context.trim()) out.push("", "## Your context", own.context.trim())
  const notes = [...team_.memory.map((n) => ({ ...n, scope: "team" })), ...own.memory.map((n) => ({ ...n, scope: "you" }))]
  if (notes.length) {
    out.push("", "## Memory", "Notes saved in earlier conversations (newest last):")
    for (const n of notes.slice(-MAX_NOTES)) out.push(`- [${n.scope}${n.by && n.scope === "team" ? `, by ${n.by}` : ""}] ${n.text}`)
  }
  const folders: { path: string; note?: string }[] = []
  for (const f of [...team_.folders, ...own.folders]) if (!folders.some((x) => x.path === f.path)) folders.push(f)
  if (folders.length) {
    out.push("", "## Linked folders", "Besides the current project, these folders are relevant; use absolute paths with your tools:")
    for (const f of folders) out.push("", `### ${path.basename(f.path)}: ${f.path}${f.note ? ` (${f.note})` : ""}`, folderCard(f.path))
  }
  out.push(
    "",
    `Use the \`remember\` tool (#remember) to save a durable fact for future conversations (a decision, a convention, a pitfall): for yourself, or for the whole team. Pass your name, \`${agent}\`, as \`agent\`. Do not save task progress.`,
  )
  const text = out.join("\n")
  return text.length > MAX_BRIEFING_CHARS ? text.slice(0, MAX_BRIEFING_CHARS - 1) + "…" : text
}
