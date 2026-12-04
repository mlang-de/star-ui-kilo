// GitHub Copilot hook: started by Copilot (VS Code, Copilot app or CLI) at each hook event, with the event
// as JSON on stdin. Bundled to dist/copilot-hook.js and registered in ~/.copilot/hooks/star-ui.json.
//
// It must never get in Copilot's way: it always exits 0 and prints a JSON object, even when no VS Code
// window is listening, and gives up after a short delay. Only short metadata leaves this process (agent
// names, tool names, a file name or command name as a hint), and only to 127.0.0.1.
import * as fs from "node:fs"
import * as http from "node:http"
import * as path from "node:path"
import { type HookResult, eventName, hookToEvents } from "./copilot"
import { starHome } from "./kilo"

const DEADLINE_MS = 2500
const REQUEST_MS = 1500

interface BridgeInfo {
  port: number
  token: string
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number" || !pid) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM"
  }
}

function bridges(): BridgeInfo[] {
  const dir = path.join(starHome(), "bridges")
  const out: BridgeInfo[] = []
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith(".json")) continue
      try {
        const info = JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"))
        if (info && Number.isInteger(info.port) && typeof info.token === "string" && alive(info.pid)) out.push(info)
      } catch {}
    }
  } catch {}
  return out
}

function post(bridge: BridgeInfo, body: unknown): Promise<{ additionalContext?: string } | undefined> {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body)
    const req = http.request(
      {
        host: "127.0.0.1",
        port: bridge.port,
        path: "/v1/hook",
        method: "POST",
        agent: false,
        timeout: REQUEST_MS,
        headers: {
          authorization: `Bearer ${bridge.token}`,
          "content-type": "application/json",
          "content-length": Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (c: Buffer) => chunks.push(c))
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")))
          } catch {
            resolve(undefined)
          }
        })
        res.on("error", () => resolve(undefined))
      },
    )
    req.on("timeout", () => req.destroy())
    req.on("error", () => resolve(undefined))
    req.end(payload)
  })
}

function readStdin(): Promise<string> {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) return resolve("")
    const chunks: Buffer[] = []
    process.stdin.on("data", (c: Buffer) => chunks.push(c))
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")))
    process.stdin.on("error", () => resolve(""))
  })
}

function finish(output: Record<string, unknown>): never {
  process.stdout.write(JSON.stringify(output))
  process.exit(0)
}

async function main(): Promise<void> {
  setTimeout(() => finish({}), DEADLINE_MS).unref()
  let input: Record<string, unknown> = {}
  try {
    input = JSON.parse((await readStdin()) || "{}")
  } catch {}
  const fallback = process.argv[2]
  const name = eventName(input, fallback)
  const result: HookResult = hookToEvents(input, Date.now(), fallback)
  if (!result.events.length) finish({})
  const targets = bridges()
  const replies = await Promise.all(
    targets.map((b) => post(b, { source: { plugin: "copilot-hook", pid: process.ppid }, events: result.events, briefingFor: result.briefingFor })),
  )
  const context = replies.map((r) => r?.additionalContext).find((t) => typeof t === "string" && t.trim())
  // Session and sub-agent starts may add the agent's team briefing to its context.
  if (context && (name === "sessionStart" || name === "subagentStart")) {
    const event = name === "sessionStart" ? "SessionStart" : "SubagentStart"
    finish({ additionalContext: context, hookSpecificOutput: { hookEventName: event, additionalContext: context } })
  }
  finish({})
}

main().catch(() => finish({}))
