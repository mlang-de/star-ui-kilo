import assert from "node:assert/strict"
import { spawnSync, spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { after, before, describe, it } from "node:test"
import { Bridge, type HookPayload } from "../src/bridge"
import { copilotBriefing } from "../src/briefing"
import {
  COPILOT_AGENT,
  CopilotActivity,
  CopilotHookInstaller,
  HOOK_EVENTS,
  hookConfig,
  hookToEvents,
  launchers,
  parseAgentFile,
  readCopilotAgents,
  toolHint,
} from "../src/copilot"
import { toolState } from "../src/mapping"
import { OfficeModel } from "../src/office"
import { addNote, readProfile, saveProfile } from "../src/profiles"
import { ROLE_TEMPLATES, copilotPrompt, renderCopilotAgent, writeRoles } from "../src/team"
import { parseTranscript, transcriptShape } from "../src/transcript"

const tmp = (prefix: string) => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

describe("Copilot hook events", () => {
  it("maps a session with its tools to office events (Copilot camelCase payloads)", () => {
    const start = hookToEvents({ sessionId: "s1", timestamp: 1, cwd: "/repo", source: "new", initialPrompt: "Fix the login bug" }, 5, "sessionStart")
    assert.equal(start.briefingFor, COPILOT_AGENT)
    assert.deepEqual(start.events, [{ ts: 5, dir: "/repo", host: "copilot", t: "session", sid: "s1", agent: COPILOT_AGENT, title: "Fix the login bug" }])

    const pre = hookToEvents({ sessionId: "s1", cwd: "/repo", toolName: "read_file", toolArgs: JSON.stringify({ filePath: "/repo/src/secret.ts" }) }, 6, "preToolUse")
    const tool = pre.events.find((e) => e.t === "tool")
    assert.deepEqual(tool, { ts: 6, dir: "/repo", host: "copilot", t: "tool", sid: "s1", callID: "read_file", tool: "read_file", status: "running", hint: "secret.ts" })

    const post = hookToEvents({ sessionId: "s1", toolName: "read_file", toolArgs: {}, toolResult: { resultType: "success" } }, 7, "postToolUse")
    assert.equal(post.events.find((e) => e.t === "tool" && e.status === "completed")?.t, "tool")

    const stop = hookToEvents({ sessionId: "s1", stopReason: "end_turn" }, 8, "agentStop")
    assert.deepEqual(stop.events.map((e) => (e.t === "status" ? e.status : e.t)), ["session", "idle"])
  })

  it("reads VS Code style payloads (snake_case, hook_event_name)", () => {
    const { events } = hookToEvents({
      hook_event_name: "PreToolUse",
      session_id: "s2",
      cwd: "/repo",
      tool_name: "run_in_terminal",
      tool_input: { command: "npm test -- --grep secret" },
      tool_use_id: "call-1",
    })
    const tool = events.find((e) => e.t === "tool")
    assert.ok(tool && tool.t === "tool")
    assert.equal(tool.callID, "call-1")
    // Only the command name: never its arguments.
    assert.equal(tool.hint, "npm")
  })

  it("gives sub-agents a session of their own, attached to the conversation", () => {
    const start = hookToEvents({ sessionId: "s1", cwd: "/r", agentId: "a1", agentName: "developer" }, 1, "subagentStart")
    assert.equal(start.briefingFor, "developer")
    assert.deepEqual(
      start.events.map((e) => [e.t, "sid" in e ? e.sid : "", e.t === "session" ? e.parentID : undefined]),
      [
        ["session", "s1/a1", "s1"],
        ["status", "s1/a1", undefined],
      ],
    )
    const inside = hookToEvents({ sessionId: "s1", agentId: "a1", agentType: "developer", toolName: "create_file", toolArgs: { filePath: "a.go" } }, 2, "preToolUse")
    assert.ok(inside.events.some((e) => e.t === "session" && e.sid === "s1/a1" && e.agent === "developer"))
    assert.ok(inside.events.some((e) => e.t === "tool" && e.sid === "s1/a1"))
    const stop = hookToEvents({ sessionId: "s1", agentId: "a1", agentName: "developer" }, 3, "subagentStop")
    assert.deepEqual(stop.events, [{ ts: 3, dir: undefined, host: "copilot", t: "status", sid: "s1/a1", status: "idle" }])
  })

  it("turns the events into a meeting in the office", () => {
    const office = new OfficeModel()
    const feed = (input: Record<string, unknown>, name: string, now: number) => {
      for (const ev of hookToEvents(input, now, name).events) office.apply(ev, now)
    }
    office.apply({ t: "roster", agents: readCopilotAgents([]) }, 0)
    feed({ sessionId: "s1", prompt: "Build it" }, "userPromptSubmitted", 1)
    feed({ sessionId: "s1", toolName: "runSubagent", toolArgs: { agentName: "developer" } }, "preToolUse", 2)
    feed({ sessionId: "s1", agentId: "a1", agentName: "developer" }, "subagentStart", 3)
    feed({ sessionId: "s1", agentId: "a1", agentType: "developer", toolName: "replace_string_in_file", toolArgs: { filePath: "x.ts" } }, "preToolUse", 4)
    const snap = office.snapshot({ pluginInstalled: false, kiloDetected: false, live: true, canPrompt: true, demo: false }, 5)
    assert.equal(snap.main?.name, COPILOT_AGENT)
    assert.equal(snap.main?.host, "copilot")
    assert.equal(snap.main?.state, "executing")
    const dev = snap.guests.find((g) => g.name === "developer")
    assert.equal(dev?.state, "writing")
    assert.equal(dev?.meetingID, "s1")
    assert.equal(snap.meetings[0]?.id, "s1")
    assert.deepEqual(snap.meetings[0]?.members, [COPILOT_AGENT, "developer"])
    assert.equal(office.hostOf("s1/a1"), "copilot")
  })

  it("maps permission requests to a waiting character", () => {
    const office = new OfficeModel()
    for (const ev of hookToEvents({ sessionId: "s1", toolName: "run_in_terminal", toolUseId: "c1" }, 1, "permissionRequest").events) office.apply(ev, 1)
    assert.equal(office.getCharacter(COPILOT_AGENT, 2)?.waiting?.kind, "permission")
    for (const ev of hookToEvents({ sessionId: "s1", toolName: "run_in_terminal", toolUseId: "c1" }, 3, "postToolUse").events) office.apply(ev, 3)
    assert.equal(office.getCharacter(COPILOT_AGENT, 4)?.waiting, undefined)
  })

  it("ignores payloads without a session or an event name", () => {
    assert.deepEqual(hookToEvents({ toolName: "x" }, 1, "preToolUse").events, [])
    assert.deepEqual(hookToEvents({ sessionId: "s" }, 1, "somethingElse").events, [])
  })

  it("keeps hints short and free of contents", () => {
    assert.equal(toolHint({ filePath: "C:\\code\\app\\main.go", content: "secret" }), "main.go")
    assert.equal(toolHint({ url: "https://example.com/a?token=1" }), "example.com")
    assert.equal(toolHint({ content: "secret" }), undefined)
  })

  it("knows Copilot's tool names", () => {
    assert.equal(toolState("read_file"), "researching")
    assert.equal(toolState("replace_string_in_file"), "writing")
    assert.equal(toolState("run_in_terminal"), "executing")
    assert.equal(toolState("runSubagent"), "executing")
  })
})

describe("Copilot hook file", () => {
  it("passes the event name to the launcher, for both hook harnesses", () => {
    const config = hookConfig("/home/me/.star-ui-kilo/bin", "linux") as { version: number; hooks: Record<string, any[]> }
    assert.equal(config.version, 1)
    assert.deepEqual(Object.keys(config.hooks), [...HOOK_EVENTS])
    // VS Code's own harness only knows PascalCase names.
    for (const name of ["SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolUse", "SubagentStart", "SubagentStop", "Stop", "PreCompact"]) {
      assert.ok(config.hooks[name], name)
    }
    const entry = config.hooks.PreToolUse[0]
    assert.equal(entry.bash, `sh "${path.join("/home/me/.star-ui-kilo/bin", "copilot-hook.sh")}" PreToolUse`)
    assert.equal(entry.command, entry.bash)
    assert.equal(entry.linux, entry.bash)
    assert.match(entry.windows, /copilot-hook\.cmd PreToolUse$/)
  })

  it("writes Windows commands that run in PowerShell and in cmd.exe", () => {
    const plain = (hookConfig("C:\\Users\\me\\.star-ui-kilo\\bin", "win32") as any).hooks.Stop[0]
    assert.equal(plain.command, `${path.join("C:\\Users\\me\\.star-ui-kilo\\bin", "copilot-hook.cmd")} Stop`)
    assert.equal(plain.windows, plain.command)
    assert.equal(plain.powershell, plain.command)
    const spaced = (hookConfig("C:\\Users\\Jane Doe\\.star-ui-kilo\\bin", "win32") as any).hooks.Stop[0]
    assert.match(spaced.windows, /^& ".+copilot-hook\.cmd" Stop$/)
  })

  it("maps the PascalCase names given as arguments", () => {
    assert.equal(hookToEvents({ sessionId: "s" }, 1, "Stop").events.some((e) => e.t === "status" && e.status === "idle"), true)
    assert.equal(hookToEvents({ sessionId: "s", prompt: "x" }, 1, "UserPromptSubmit").events.some((e) => e.t === "status" && e.status === "busy"), true)
  })

  it("launchers run the script with VS Code's runtime in node mode", () => {
    const { sh, cmd } = launchers("/opt/VS Code/code", "/ext/dist/copilot-hook.js")
    assert.match(sh, /\nELECTRON_RUN_AS_NODE=1 exec "\/opt\/VS Code\/code" "\/ext\/dist\/copilot-hook\.js" "\$@"\n$/)
    assert.match(cmd, /\r\nset ELECTRON_RUN_AS_NODE=1\r\n"\/opt\/VS Code\/code" "\/ext\/dist\/copilot-hook\.js" %\*\r\n$/)
  })

  it("installs, detects outdated paths and uninstalls", () => {
    const root = tmp("star-copilot-")
    const file = path.join(root, "hooks", "star-ui.json")
    const home = path.join(root, "star")
    const a = new CopilotHookInstaller("/a/node", "/ext1/hook.js", home, () => file)
    assert.equal(a.isInstalled(), false)
    a.install()
    assert.equal(a.isOutdated(), false)
    assert.ok(fs.existsSync(path.join(home, "bin", "copilot-hook.sh")))
    assert.ok(fs.existsSync(path.join(home, "bin", "copilot-hook.cmd")))
    assert.equal(new CopilotHookInstaller("/a/node", "/ext2/hook.js", home, () => file).isOutdated(), true)
    // A hook file from 0.1.5-star.1 (no launchers) counts as outdated, so it gets rewritten.
    fs.rmSync(path.join(home, "bin"), { recursive: true })
    assert.equal(a.isOutdated(), true)
    assert.equal(a.uninstall(), true)
    assert.equal(fs.existsSync(file), false)
  })
})

describe("Copilot agents and team", () => {
  it("reads custom agent files", () => {
    const agent = parseAgentFile("reviewer.agent.md", "---\ndescription: 'Reviews code'\ntools: ['read']\nuser-invocable: false\n---\nBody")
    assert.deepEqual(agent, { name: "reviewer", description: "Reviews code", mode: "subagent", color: undefined, host: "copilot" })
    assert.equal(parseAgentFile("x.agent.md", "---\nname: Lead\n---\n")?.name, "Lead")
  })

  it("writes the virtual team as Copilot agents and lists them", () => {
    const dir = path.join(tmp("star-agents-"), ".github", "agents")
    const roles = ["manager", "developer", "reviewer"].map((id) => ROLE_TEMPLATES.find((r) => r.id === id)!)
    const { created } = writeRoles(dir, roles, "copilot")
    assert.deepEqual(created, ["manager", "developer", "reviewer"])
    const manager = fs.readFileSync(path.join(dir, "manager.agent.md"), "utf8")
    assert.match(manager, /^---\nname: manager\ndescription: ".+"\ntools: \['read', 'search', 'web', 'todo', 'starui_remember', 'agent'\]\nagents: \['developer', 'reviewer'\]\n---\n/)
    assert.doesNotMatch(manager, /`task`|subagent_type/)
    const developer = fs.readFileSync(path.join(dir, "developer.agent.md"), "utf8")
    assert.doesNotMatch(developer, /\ntools:/)
    assert.match(fs.readFileSync(path.join(dir, "reviewer.agent.md"), "utf8"), /\ntools: \['read', 'search', 'web', 'todo', 'starui_remember', 'execute'\]\n/)
    const roster = readCopilotAgents([dir])
    assert.deepEqual(roster.map((a) => a.name), [COPILOT_AGENT, "developer", "manager", "reviewer"])
    assert.equal(writeRoles(dir, roles, "copilot").created.length, 0)
  })

  it("renders single agents too", () => {
    assert.match(renderCopilotAgent(ROLE_TEMPLATES.find((r) => r.id === "manager")!), /agents: \['\*'\]/)
    assert.equal(copilotPrompt("call the `task` tool"), "call the `agent` tool (run a subagent)")
  })

  it("briefs an agent with its team, profiles and memory", () => {
    const file = path.join(tmp("star-profiles-"), "profiles.json")
    saveProfile(file, { kind: "team" }, { context: "We use Go 1.24.", folders: [] })
    addNote(file, { kind: "agent", name: "developer" }, "Run make lint before pushing.", "developer")
    addNote(file, { kind: "team" }, "Releases happen on Tuesdays.", "manager")
    const roster = [
      ...readCopilotAgents([]),
      { name: "manager", description: "Plans and delegates", mode: "primary" as const, host: "copilot" as const },
      { name: "developer", description: "Writes code", mode: "all" as const, host: "copilot" as const },
    ]
    const text = copilotBriefing("developer", roster, file)
    assert.match(text, /You are \*\*developer\*\*: Writes code/)
    assert.match(text, /- \*\*manager\*\* \(lead\): Plans and delegates/)
    assert.doesNotMatch(text, /\*\*copilot\*\*/)
    assert.match(text, /We use Go 1\.24\./)
    assert.match(text, /\[team, by manager\] Releases happen on Tuesdays\./)
    assert.match(text, /\[you\] Run make lint before pushing\./)
    assert.equal(readProfile(file, { kind: "agent", name: "developer" }).memory.length, 1)
    assert.match(copilotBriefing(COPILOT_AGENT, roster, file), /Delegate each part of the work/)
  })

  it("keeps what each agent did for the office chat", () => {
    const activity = new CopilotActivity()
    for (const ev of [
      ...hookToEvents({ sessionId: "s1", prompt: "Add a login page" }, 1, "userPromptSubmitted").events,
      ...hookToEvents({ sessionId: "s1", toolName: "read_file", toolArgs: { filePath: "/r/app.ts" } }, 2, "preToolUse").events,
      ...hookToEvents({ sessionId: "s1", toolName: "read_file", toolArgs: {} }, 3, "postToolUse").events,
    ])
      activity.record(ev)
    const messages = activity.transcript("s1", "copilot")
    assert.equal(messages[0].role, "user")
    assert.equal(messages[0].parts[0].text, "Add a login page")
    assert.deepEqual(messages[1].parts, [{ type: "tool", tool: "read_file", status: "completed", title: "app.ts" }])
  })
})

describe("Copilot hook script", () => {
  const script = path.join(__dirname, "..", "..", "dist", "copilot-hook.js")
  const home = tmp("star-hook-")
  const received: HookPayload[] = []
  const bridge = new Bridge(home, () => {}, "test", (payload) => {
    received.push(payload)
    return payload.briefingFor ? { additionalContext: `briefing for ${payload.briefingFor}` } : undefined
  })
  const run = (input: unknown, env: Record<string, string> = {}) =>
    new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn(process.execPath, [script], { env: { ...process.env, STAR_UI_KILO_HOME: home, ...env } })
      let stdout = ""
      child.stdout.on("data", (c) => (stdout += c))
      child.on("close", (code) => resolve({ code, stdout }))
      child.stdin.end(JSON.stringify(input))
    })

  before(() => bridge.start())
  after(() => bridge.dispose())

  it("forwards events to the bridge and returns the briefing on session start", async () => {
    const res = await run({ hook_event_name: "SessionStart", session_id: "s9", cwd: "/repo", source: "new" })
    assert.equal(res.code, 0)
    const out = JSON.parse(res.stdout)
    assert.equal(out.hookSpecificOutput.hookEventName, "SessionStart")
    assert.equal(out.hookSpecificOutput.additionalContext, `briefing for ${COPILOT_AGENT}`)
    assert.equal(received.at(-1)?.events[0]?.t, "session")
    assert.equal(received.at(-1)?.source?.plugin, "copilot-hook")
  })

  it("answers {} for tool events", async () => {
    const res = await run({ hook_event_name: "PreToolUse", session_id: "s9", tool_name: "read_file", tool_input: { filePath: "a.ts" } })
    assert.equal(res.code, 0)
    assert.deepEqual(JSON.parse(res.stdout), {})
    assert.equal(received.at(-1)?.events.find((e) => e.t === "tool")?.t, "tool")
  })

  it("works through the launcher with Copilot payloads, which carry no event name", { skip: process.platform === "win32" }, async () => {
    const dir = tmp("star-launcher-")
    const installer = new CopilotHookInstaller(process.execPath, script, home, () => path.join(dir, "hooks", "star-ui.json"))
    installer.install()
    const before = received.length
    // Asynchronous: the bridge answering the hook runs in this very process.
    const res = await new Promise<{ code: number | null; stdout: string }>((resolve) => {
      const child = spawn("sh", [path.join(home, "bin", "copilot-hook.sh"), "PreToolUse"], { env: { ...process.env, STAR_UI_KILO_HOME: home } })
      let stdout = ""
      child.stdout.on("data", (c) => (stdout += c))
      child.on("close", (code) => resolve({ code, stdout }))
      child.stdin.end(JSON.stringify({ sessionId: "s10", timestamp: 1, cwd: "/repo", toolName: "view", toolArgs: { path: "/repo/a.go" } }))
    })
    assert.equal(res.code, 0)
    assert.deepEqual(JSON.parse(res.stdout), {})
    const got = received.slice(before).flatMap((p) => p.events)
    assert.ok(got.some((e) => e.t === "tool" && e.sid === "s10" && e.tool === "view" && e.hint === "a.go"))
    const log = fs.readFileSync(path.join(home, "copilot-hook.log"), "utf8")
    assert.match(log, /preToolUse sid=s10 events=\d+ windows=1 delivered=1/)
  })

  it("never fails, even with no window listening or garbage on stdin", () => {
    const empty = tmp("star-hook-empty-")
    for (const input of ["not json", JSON.stringify({ hook_event_name: "PreToolUse", session_id: "x", tool_name: "t" })]) {
      const res = spawnSync(process.execPath, [script], { input, env: { ...process.env, STAR_UI_KILO_HOME: empty }, timeout: 10_000 })
      assert.equal(res.status, 0)
      assert.deepEqual(JSON.parse(res.stdout.toString()), {})
    }
  })
})

describe("Copilot transcript", () => {
  it("reads Claude-style JSON Lines", () => {
    const lines = [
      { type: "user", uuid: "u1", timestamp: "2026-12-07T16:40:00Z", message: { role: "user", content: "Fix the build" } },
      { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "thinking", thinking: "Look at the errors" }, { type: "text", text: "Reading the log." }, { type: "tool_use", name: "Read", input: { file_path: "build.log" } }] } },
      { type: "user", uuid: "u2", message: { role: "user", content: [{ type: "tool_result", content: "secret output" }] } },
      { type: "assistant", uuid: "a2", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } },
    ]
    const messages = parseTranscript(lines.map((l) => JSON.stringify(l)).join("\n"))
    assert.deepEqual(messages.map((m) => m.role), ["user", "assistant"])
    assert.equal(messages[0].parts[0].text, "Fix the build")
    assert.deepEqual(messages[1].parts.map((p) => p.type), ["reasoning", "text", "tool", "text"])
    assert.equal(messages[1].parts[2].title, "build.log")
    assert.doesNotMatch(JSON.stringify(messages), /secret output/)
  })

  it("reads role/content documents and VS Code chat sessions", () => {
    const doc = { messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: [{ type: "text", text: "Hello" }] }] }
    assert.deepEqual(parseTranscript(JSON.stringify(doc)).map((m) => m.parts[0].text), ["Hi", "Hello"])
    const session = {
      requests: [
        { message: { text: "Explain main.go" }, response: [{ value: "It starts the server." }, { kind: "toolInvocationSerialized", toolId: "read_file", invocationMessage: "Read main.go" }] },
      ],
    }
    const messages = parseTranscript(JSON.stringify(session))
    assert.equal(messages[0].parts[0].text, "Explain main.go")
    assert.equal(messages[1].parts[0].text, "It starts the server.")
    assert.equal(messages[1].parts[1].tool, "read_file")
  })

  it("learns the transcript file from the hooks", () => {
    const { events } = hookToEvents({ hook_event_name: "PreToolUse", session_id: "s1", transcript_path: "C:\\t\\s1.jsonl", tool_name: "Read" })
    const activity = new CopilotActivity()
    for (const ev of events) activity.record(ev)
    assert.equal(activity.transcriptFile("s1"), "C:\\t\\s1.jsonl")
    assert.equal(activity.lastTranscriptFile(), "C:\\t\\s1.jsonl")
  })

  it("describes a transcript's structure without its content", () => {
    const file = path.join(tmp("star-transcript-"), "t.jsonl")
    fs.writeFileSync(file, JSON.stringify({ type: "user", message: { role: "user", content: "my secret prompt" } }) + "\n")
    const shape = transcriptShape(file)
    assert.match(shape, /1 records, 1 messages recognized/)
    assert.doesNotMatch(shape, /secret/)
  })
})
