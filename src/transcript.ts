import * as fs from "node:fs"
import type { TranscriptMessage, TranscriptPart } from "./protocol"

// Copilot's transcript file (the `transcript_path` of its hooks). Its format is not a stable API, so this
// reader is deliberately tolerant: JSON Lines or one JSON document, with messages in the shapes Copilot
// and VS Code use (`role` + `content`, `type: "user" | "assistant"` + `message`, VS Code chat sessions
// with `requests` / `response`). Anything it does not recognize is skipped.

const MAX_FILE_BYTES = 8 * 1024 * 1024
const MAX_MESSAGES = 300
const MAX_TEXT = 4000

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v)
const clip = (t: string) => (t.length > MAX_TEXT ? t.slice(0, MAX_TEXT - 1) + "…" : t)

function textOf(v: unknown): string | undefined {
  if (typeof v === "string") return v.trim() || undefined
  if (Array.isArray(v)) {
    const parts = v.map((x) => textOf(x)).filter((x): x is string => !!x)
    return parts.length ? parts.join("\n") : undefined
  }
  if (isObj(v)) {
    for (const key of ["text", "value", "content", "message"]) {
      const t = textOf(v[key])
      if (t) return t
    }
  }
  return undefined
}

function hintOf(input: unknown): string | undefined {
  if (!isObj(input)) return undefined
  for (const key of ["filePath", "file_path", "path", "command", "pattern", "query", "url", "description"]) {
    const v = input[key]
    if (typeof v === "string" && v) return v.length > 120 ? v.slice(0, 119) + "…" : v
  }
  return undefined
}

/** Content parts in the Anthropic / OpenAI styles: text, thinking, tool use. */
function partsOf(content: unknown): TranscriptPart[] {
  if (typeof content === "string") return content.trim() ? [{ type: "text", text: clip(content.trim()) }] : []
  if (!Array.isArray(content)) {
    const t = textOf(content)
    return t ? [{ type: "text", text: clip(t) }] : []
  }
  const out: TranscriptPart[] = []
  for (const c of content) {
    if (typeof c === "string") {
      if (c.trim()) out.push({ type: "text", text: clip(c.trim()) })
      continue
    }
    if (!isObj(c)) continue
    const type = String(c.type ?? c.kind ?? "")
    if (type === "text" || type === "output_text" || type === "input_text" || type === "markdownContent") {
      const t = textOf(c.text ?? c.content ?? c.value)
      if (t) out.push({ type: "text", text: clip(t) })
    } else if (type === "thinking" || type === "reasoning") {
      const t = textOf(c.thinking ?? c.text ?? c.value)
      if (t) out.push({ type: "reasoning", text: clip(t) })
    } else if (type === "tool_use" || type === "tool_call" || type === "function_call" || type === "toolInvocationSerialized") {
      const tool = String(c.name ?? c.toolId ?? c.tool_name ?? (isObj(c.function) ? c.function.name : "") ?? "tool")
      out.push({ type: "tool", tool, status: "completed", title: hintOf(c.input ?? c.arguments ?? c.toolSpecificData) ?? textOf(c.invocationMessage) })
    }
    // tool_result and other parts: tool output, not part of the conversation shown in the office.
  }
  return out
}

function roleOf(v: unknown): "user" | "assistant" | undefined {
  const r = String(v ?? "").toLowerCase()
  if (r === "user" || r === "human") return "user"
  if (r === "assistant" || r === "model" || r === "ai") return "assistant"
  return undefined
}

function fromRecord(rec: Obj, index: number): TranscriptMessage[] {
  const time = Date.parse(String(rec.timestamp ?? rec.time ?? rec.created_at ?? "")) || Number(rec.timestamp) || undefined
  // { type: "user" | "assistant", message: { role, content } }
  const inner = isObj(rec.message) ? rec.message : isObj(rec.data) ? rec.data : undefined
  const role = roleOf(rec.role) ?? roleOf(inner?.role) ?? roleOf(rec.type)
  if (role) {
    const parts = partsOf(inner ? (inner.content ?? inner.text ?? inner.parts) : (rec.content ?? rec.text ?? rec.parts))
    // A user record that only carries tool results is the tool's output, not the user talking.
    if (!parts.length) return []
    return [{ id: String(rec.uuid ?? rec.id ?? `m${index}`), role, time, parts }]
  }
  // VS Code chat session: { message: { text }, response: [...] }
  if (isObj(rec.message) && Array.isArray(rec.response)) {
    const out: TranscriptMessage[] = []
    const ask = textOf(rec.message.text ?? rec.message)
    if (ask) out.push({ id: `r${index}u`, role: "user", time, parts: [{ type: "text", text: clip(ask) }] })
    const parts = partsOf(rec.response.map((r) => (isObj(r) && !r.kind && "value" in r ? { type: "text", text: r.value } : r)))
    if (parts.length) out.push({ id: `r${index}a`, role: "assistant", time, parts })
    return out
  }
  return []
}

function records(text: string): Obj[] {
  const trimmed = text.trim()
  if (!trimmed) return []
  try {
    const doc = JSON.parse(trimmed)
    if (Array.isArray(doc)) return doc.filter(isObj)
    if (isObj(doc)) {
      for (const key of ["messages", "requests", "entries", "events", "turns"]) {
        const list = doc[key]
        if (Array.isArray(list)) return list.filter(isObj)
      }
      return [doc]
    }
  } catch {}
  const out: Obj[] = []
  for (const line of trimmed.split(/\r?\n/)) {
    try {
      const v = JSON.parse(line)
      if (isObj(v)) out.push(v)
    } catch {}
  }
  return out
}

export function parseTranscript(text: string): TranscriptMessage[] {
  const out: TranscriptMessage[] = []
  records(text).forEach((rec, i) => out.push(...fromRecord(rec, i)))
  // Consecutive records of the same role (streamed chunks, tool calls) read better as one message.
  const merged: TranscriptMessage[] = []
  for (const m of out) {
    const last = merged[merged.length - 1]
    if (last && last.role === m.role && m.role === "assistant") last.parts.push(...m.parts)
    else merged.push({ ...m, parts: [...m.parts] })
  }
  return merged.slice(-MAX_MESSAGES)
}

export function readTranscript(file: string): TranscriptMessage[] {
  const size = fs.statSync(file).size
  const fd = fs.openSync(file, "r")
  try {
    const length = Math.min(size, MAX_FILE_BYTES)
    const buf = Buffer.alloc(length)
    fs.readSync(fd, buf, 0, length, size - length)
    let text = buf.toString("utf8")
    // Started mid-file: drop the partial first line.
    if (length < size) text = text.slice(text.indexOf("\n") + 1)
    return parseTranscript(text)
  } finally {
    fs.closeSync(fd)
  }
}

/** The structure of a transcript (keys and types, no values), for the diagnostics report. */
export function transcriptShape(file: string): string {
  try {
    const text = fs.readFileSync(file, "utf8").slice(0, 200_000)
    const shape = (v: unknown, depth: number): unknown => {
      if (Array.isArray(v)) return v.length ? [shape(v[0], depth + 1)] : []
      if (isObj(v)) {
        if (depth > 4) return "{…}"
        const out: Obj = {}
        for (const [k, x] of Object.entries(v).slice(0, 25)) {
          // Small enum-like values (type, role, kind) help recognize the format; nothing else is shown.
          out[k] = ["type", "role", "kind", "hook_event_name"].includes(k) && typeof x === "string" && x.length < 40 ? x : shape(x, depth + 1)
        }
        return out
      }
      return typeof v
    }
    const recs = records(text)
    const kinds = new Map<string, unknown>()
    for (const r of recs) {
      const key = JSON.stringify(Object.keys(r).sort()) + String(r.type ?? r.role ?? r.kind ?? "")
      if (!kinds.has(key)) kinds.set(key, shape(r, 0))
      if (kinds.size >= 8) break
    }
    return `${recs.length} records, ${parseTranscript(text).length} messages recognized\n` + [...kinds.values()].map((k) => JSON.stringify(k)).join("\n")
  } catch (err) {
    return `(${(err as NodeJS.ErrnoException).code ?? String(err)})`
  }
}
