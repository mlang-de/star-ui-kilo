import { spawn } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { Bridge, type HookPayload } from "./bridge"
import { copilotBriefing } from "./briefing"
import { readTranscript, transcriptShape } from "./transcript"
import {
  COPILOT_AGENT,
  COPILOT_EXTENSION_ID,
  CopilotActivity,
  CopilotHookInstaller,
  agentDirs,
  copilotHome,
  hookConfig,
  launcherDir,
  readCopilotAgents,
} from "./copilot"
import { DemoDriver } from "./demo"
import { KILO_EXTENSION_ID, PluginInstaller, isLegacyKilo, kiloConfigDir, starHome } from "./kilo"
import { OfficeModel } from "./office"
import { addNote, forgetNote, profilesFile, readProfile, saveProfile } from "./profiles"
import type {
  BridgeEvent,
  BridgeSource,
  ConnectionInfo,
  RosterAgent,
  AgentHost,
  FromWebview,
  OfficeSnapshot,
  PluginResult,
  ProfileTarget,
  ToWebview,
  TranscriptMessage,
  WebviewCommand,
  WebviewSettings,
} from "./protocol"
import { type AgentFormat, ROLE_TEMPLATES, TEAMMATE_NAME, TEAM_PRESETS, upsertTeammate, writeRoles } from "./team"
import { renderOfficeHtml } from "./webview"

const VIEW_ID = "starUiKilo.office"
/** Session id of the event sent by "Check the GitHub Copilot Connection". */
const SELF_TEST_SESSION = "star-ui-self-test"
const CONFIG = "starUiKilo"

export function activate(context: vscode.ExtensionContext): void {
  const office = new StarOffice(context)
  context.subscriptions.push(office)
  void office.start()
}

export function deactivate(): void {}

// Older plugins answer "invalid command" to the commands they do not know yet.
const OUTDATED_PLUGIN_ERROR = "invalid command"
const OUTDATED_PLUGIN = "Kilo Code is still running the previous Star UI plugin: reload the window to use the new one."
const explainError = (error?: string) => (error === OUTDATED_PLUGIN_ERROR ? OUTDATED_PLUGIN : error)
const validTarget = (t: ProfileTarget | undefined): t is ProfileTarget =>
  !!t && (t.kind === "team" || (t.kind === "agent" && typeof t.name === "string" && /^[\w.-]{1,60}$/.test(t.name)))

class StarOffice implements vscode.Disposable, vscode.WebviewViewProvider {
  private readonly output = vscode.window.createOutputChannel("Star UI for Kilo")
  private readonly model: OfficeModel
  private readonly bridge: Bridge
  private readonly installer: PluginInstaller
  private readonly copilotHooks: CopilotHookInstaller
  private readonly copilotActivity = new CopilotActivity()
  private copilotRoster: RosterAgent[] = []
  private copilotLastEventAt?: number
  private selfTestReceived = false
  private readonly logLines: string[] = []
  private transcriptCache?: { key: string; messages: TranscriptMessage[] }
  private readonly demo: DemoDriver
  private readonly webviews = new Set<vscode.Webview>()
  private readonly statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90)
  private panel?: vscode.WebviewPanel
  private disposables: vscode.Disposable[] = []
  private broadcastTimer?: NodeJS.Timeout
  private ticker?: NodeJS.Timeout
  private lastSent = ""
  private kiloLive?: boolean
  private readonly diagnostics = { webviewReady: 0, webviewErrors: [] as string[] }

  constructor(private readonly context: vscode.ExtensionContext) {
    this.model = new OfficeModel({ accept: (source, dir) => this.accept(source, dir) })
    this.applyModelOptions()
    this.bridge = new Bridge(
      starHome(),
      (payload) => this.onPayload(payload.events, payload.source),
      context.extension.packageJSON.version,
      (payload) => this.onCopilotHook(payload),
    )
    // The hook runs with this extension host's runtime: VS Code's Electron in node mode, or node remotely.
    this.copilotHooks = new CopilotHookInstaller(process.execPath, path.join(context.extensionPath, "dist", "copilot-hook.js"), starHome())
    this.installer = new PluginInstaller(
      path.join(context.extensionPath, "plugin", "star-ui-kilo.js"),
      () => kiloConfigDir(this.cfg().get<string>("kiloConfigDir")),
    )
    this.demo = new DemoDriver((ev) => this.onPayload([ev], { pid: -1, parentPid: process.pid }))
  }

  async start(): Promise<void> {
    const reg = (id: string, fn: (...args: unknown[]) => unknown) =>
      this.disposables.push(vscode.commands.registerCommand(id, fn))
    reg("starUiKilo.openOffice", () => this.openPanel())
    reg("starUiKilo.connect", () => this.connect())
    reg("starUiKilo.disconnect", () => this.disconnect())
    reg("starUiKilo.toggleDemo", () => this.toggleDemo())
    reg("starUiKilo.createTeam", () => this.createTeam())
    reg("starUiKilo.addTeammate", () => this.addTeammate())
    reg("starUiKilo.editTeamFile", () => this.editTeamFile())
    reg("starUiKilo.openKilo", () => this.openKilo())
    reg("starUiKilo.connectCopilot", () => this.connectCopilot())
    reg("starUiKilo.disconnectCopilot", () => this.disconnectCopilot())
    reg("starUiKilo.openCopilot", () => this.openCopilotChat())
    reg("starUiKilo.checkCopilot", () => this.checkCopilot())
    reg("starUiKilo.switchAgent", () => this.switchHost())
    reg("starUiKilo.diagnostics.report", () => this.diagnosticsReport())
    reg("starUiKilo.showLog", () => this.output.show())
    // Not contributed to the palette: used by the integration tests and for bug reports.
    reg("starUiKilo.diagnostics", () => ({ ...this.diagnostics, bridgePort: this.bridge.port, snapshot: this.snapshot() }))

    // Activity bar entry: an empty view whose welcome content holds the main actions.
    // Clicking the ★ icon opens the office itself.
    const home = vscode.window.createTreeView("starUiKilo.home", { treeDataProvider: { getTreeItem: (e: vscode.TreeItem) => e, getChildren: () => [] } })
    home.onDidChangeVisibility((e) => {
      if (e.visible) this.openPanel(true)
    })
    this.disposables.push(
      home,
      vscode.window.registerWebviewViewProvider(VIEW_ID, this, { webviewOptions: { retainContextWhenHidden: true } }),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration(CONFIG)) return
        if (e.affectsConfiguration(`${CONFIG}.agent`)) this.onHostChanged()
        this.applyModelOptions()
        this.post({ type: "settings", settings: this.settings() })
        this.scheduleBroadcast()
      }),
    )

    this.registerCopilotTools()
    this.onHostChanged()
    const agentWatcher = vscode.workspace.createFileSystemWatcher("**/.github/{agents,chatmodes}/*.md")
    for (const ev of [agentWatcher.onDidCreate, agentWatcher.onDidChange, agentWatcher.onDidDelete]) {
      this.disposables.push(ev(() => this.refreshCopilotRoster()))
    }
    this.disposables.push(
      agentWatcher,
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshCopilotRoster()),
      vscode.extensions.onDidChange(() => this.refreshCopilotRoster()),
    )

    this.statusBar.command = "starUiKilo.openOffice"
    this.updateStatusBar(this.snapshot())

    try {
      await this.bridge.start()
      this.log(`Bridge listening on 127.0.0.1:${this.bridge.port} (${this.bridge.registryFile})`)
    } catch (err) {
      this.log(`Could not start the local bridge: ${String(err)}`)
      void vscode.window.showErrorMessage(`Star UI for Kilo: could not start the local bridge (${String(err)}).`)
    }

    this.ticker = setInterval(() => {
      this.model.prune()
      this.scheduleBroadcast()
    }, 1000)

    await this.maybeUpdatePlugin()
    this.maybeUpdateCopilotHooks()
    if (!this.context.globalState.get("welcomed")) {
      await this.context.globalState.update("welcomed", true)
      this.openPanel(true)
    }
    await this.warnLegacyKilo()
    await this.maybeOfferConnect()
    await this.maybeOfferCopilot()
  }

  dispose(): void {
    this.demo.stop()
    this.bridge.dispose()
    if (this.ticker) clearInterval(this.ticker)
    if (this.broadcastTimer) clearTimeout(this.broadcastTimer)
    this.panel?.dispose()
    this.statusBar.dispose()
    this.output.dispose()
    for (const d of this.disposables) d.dispose()
  }

  // ---------- webviews ----------
  resolveWebviewView(view: vscode.WebviewView): void {
    this.attach(view.webview)
    view.onDidDispose(() => this.webviews.delete(view.webview))
  }

  private openPanel(preserveFocus = false): void {
    if (this.panel) {
      try {
        this.panel.reveal(undefined, preserveFocus)
        return
      } catch {
        // Closed a moment ago: its dispose event has not reached us yet.
        this.panel = undefined
      }
    }
    const panel = vscode.window.createWebviewPanel("starUiKilo.officePanel", "Star Office", { viewColumn: vscode.ViewColumn.Active, preserveFocus }, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(this.context.extensionUri, "media")],
    })
    panel.iconPath = vscode.Uri.joinPath(this.context.extensionUri, "images", "icon.png")
    this.panel = panel
    this.attach(panel.webview)
    panel.onDidDispose(() => {
      this.webviews.delete(panel.webview)
      this.panel = undefined
    })
  }

  private attach(webview: vscode.Webview): void {
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media")
    webview.options = { enableScripts: true, localResourceRoots: [media] }
    const settings = this.settings()
    webview.html = renderOfficeHtml({
      mediaUri: webview.asWebviewUri(media).toString(),
      cspSource: webview.cspSource,
      language: settings.language,
      officeName: settings.officeName,
      room: settings.room,
    })
    webview.onDidReceiveMessage((msg: FromWebview) => this.onMessage(webview, msg))
    this.webviews.add(webview)
  }

  private async onMessage(webview: vscode.Webview, msg: FromWebview): Promise<void> {
    switch (msg?.type) {
      case "ready":
        await webview.postMessage({ type: "init", settings: this.settings(), snapshot: this.snapshot() } satisfies ToWebview)
        return
      case "command":
        await this.runWebviewCommand(msg.command)
        return
      case "prompt": {
        const result = await this.prompt(msg.agent, msg.text, msg.continueSession)
        await webview.postMessage({
          type: "promptResult",
          requestId: msg.requestId,
          ok: result.ok,
          error: result.error,
          sessionID: result.sessionID,
        } satisfies ToWebview)
        return
      }
      case "openSession":
        return this.openSession(msg.agent)
      case "stop":
        await this.stop(msg.agent, msg.meetingID)
        return
      case "transcript": {
        const reply = msg.target.kind === "meeting" ? await this.meetingTranscript(msg.target.id) : await this.transcript(msg.target.name)
        await webview.postMessage({ type: "transcript", requestId: msg.requestId, target: msg.target, ...reply } satisfies ToWebview)
        return
      }
      case "meetingPrompt": {
        const result = await this.meetingPrompt(msg.meetingID, msg.text, msg.stopFirst)
        await webview.postMessage({
          type: "promptResult",
          requestId: msg.requestId,
          ok: result.ok,
          error: result.error,
          sessionID: result.sessionID,
        } satisfies ToWebview)
        return
      }
      case "profileLoad": {
        const reply = this.loadProfile(msg.target)
        await webview.postMessage({ type: "profile", requestId: msg.requestId, target: msg.target, ...reply } satisfies ToWebview)
        return
      }
      case "profileSave": {
        const reply = this.saveProfile(msg.target, msg.context, msg.folders)
        await webview.postMessage({ type: "profileSaved", requestId: msg.requestId, ...reply } satisfies ToWebview)
        if (reply.reloadNeeded) {
          const pick = await vscode.window.showInformationMessage(
            "Star UI: reload the window so Kilo gives access to the linked folders.",
            "Reload Window",
          )
          if (pick) await vscode.commands.executeCommand("workbench.action.reloadWindow")
        }
        return
      }
      case "profileForget": {
        try {
          if (validTarget(msg.target)) forgetNote(profilesFile(starHome()), msg.target, String(msg.id))
        } catch (err) {
          this.log(`Could not delete the note: ${String(err)}`)
        }
        const reply = this.loadProfile(msg.target)
        await webview.postMessage({ type: "profile", requestId: msg.requestId, target: msg.target, ...reply } satisfies ToWebview)
        return
      }
      case "pickFolders": {
        const uris = await vscode.window.showOpenDialog({
          canSelectFolders: true,
          canSelectFiles: false,
          canSelectMany: true,
          openLabel: "Link",
          title: "Folders the agent can read",
          defaultUri: vscode.workspace.workspaceFolders?.[0] ? vscode.Uri.joinPath(vscode.workspace.workspaceFolders[0].uri, "..") : undefined,
        })
        await webview.postMessage({ type: "folders", requestId: msg.requestId, paths: (uris ?? []).map((u) => u.fsPath) } satisfies ToWebview)
        return
      }
      case "briefing": {
        const reply = await this.briefing(msg.agent)
        await webview.postMessage({ type: "briefing", requestId: msg.requestId, ...reply } satisfies ToWebview)
        return
      }
      case "log":
        if (msg.level === "error") this.diagnostics.webviewErrors.push(String(msg.message).slice(0, 500))
        else if (msg.message === "office ready") this.diagnostics.webviewReady++
        this.log(`[webview] ${msg.level}: ${String(msg.message).slice(0, 500)}`)
        return
    }
  }

  private runWebviewCommand(command: WebviewCommand): unknown {
    switch (command) {
      case "connect":
        return this.connect()
      case "disconnect":
        return this.disconnect()
      case "toggleDemo":
        return this.toggleDemo()
      case "openKilo":
        return this.openKilo()
      case "createTeam":
        return this.createTeam()
      case "connectCopilot":
        return this.connectCopilot()
      case "disconnectCopilot":
        return this.disconnectCopilot()
      case "openCopilot":
        return this.openCopilotChat()
      case "switchAgent":
        return this.switchHost()
      case "openSettings":
        return vscode.commands.executeCommand("workbench.action.openSettings", CONFIG)
    }
  }

  private post(msg: ToWebview): void {
    for (const webview of this.webviews) void webview.postMessage(msg)
  }

  private scheduleBroadcast(): void {
    if (this.broadcastTimer) return
    this.broadcastTimer = setTimeout(() => {
      this.broadcastTimer = undefined
      const snapshot = this.snapshot()
      // The timestamp moves on every event; compare without it to avoid useless repaints.
      const key = JSON.stringify({ ...snapshot, connection: { ...snapshot.connection, lastEventAt: 0 } })
      this.updateStatusBar(snapshot)
      if (key === this.lastSent) return
      this.lastSent = key
      this.post({ type: "snapshot", snapshot })
    }, 120)
  }

  // ---------- which coding agent: Kilo Code or GitHub Copilot, never both ----------
  /** The coding agent the office follows: the `starUiKilo.agent` setting, or Copilot once it is connected. */
  private activeHost(): AgentHost {
    const pref = this.cfg().get<string>("agent", "auto")
    if (pref === "copilot" || pref === "kilo") return pref
    return this.copilotHooks.isInstalled() ? "copilot" : "kilo"
  }

  private lastHost?: AgentHost

  /** Starts over with an empty office when the followed agent changes. */
  private onHostChanged(): void {
    const host = this.activeHost()
    if (host === this.lastHost) return
    this.lastHost = host
    this.log(`The office follows ${host === "copilot" ? "GitHub Copilot" : "Kilo Code"}`)
    if (!this.demo.active) this.model.clear()
    this.refreshCopilotRoster()
    void vscode.commands.executeCommand("setContext", "starUiKilo.host", host)
    this.scheduleBroadcast()
  }

  private async switchHost(): Promise<void> {
    const next: AgentHost = this.activeHost() === "copilot" ? "kilo" : "copilot"
    await this.cfg().update("agent", next, vscode.ConfigurationTarget.Global)
    this.onHostChanged()
  }

  private hostOfEvent(ev: BridgeEvent): AgentHost {
    if (ev.host) return ev.host
    if (ev.t === "roster" && ev.agents.length && ev.agents.every((a) => a.host === "copilot")) return "copilot"
    return "kilo"
  }

  // ---------- model ----------
  private onPayload(events: BridgeEvent[], source: BridgeSource | undefined): void {
    let changed = false
    const now = Date.now()
    // Demo events (pid -1) always pass; otherwise only the followed agent's events reach the office.
    const host = this.activeHost()
    if (source?.pid !== -1) events = events.filter((ev) => this.hostOfEvent(ev) === host)
    for (const ev of events) {
      try {
        if (this.model.apply(ev, now, source)) changed = true
      } catch (err) {
        this.log(`Ignored malformed event: ${String(err)}`)
      }
    }
    if (changed) this.scheduleBroadcast()
  }

  private accept(source: BridgeSource | undefined, dir: string | undefined): boolean {
    if (this.cfg().get<string>("scope", "workspace") === "all") return true
    // Kilo Code started by this very VS Code window (same extension host).
    if (source?.parentPid && source.parentPid === process.pid) return true
    const folders = vscode.workspace.workspaceFolders ?? []
    if (!dir || !folders.length) return true
    return folders.some((f) => isInside(dir, f.uri.fsPath))
  }

  private applyModelOptions(): void {
    const cfg = this.cfg()
    this.model.opts.showBuiltInAgents = cfg.get<boolean>("showBuiltInAgents", true)
    this.model.opts.lingerMs = Math.max(0, cfg.get<number>("lingerSeconds", 20)) * 1000
  }

  private connection(): ConnectionInfo {
    const lastEventAt = this.model.lastEventAt
    const live = this.model.liveInstances().length > 0 || (!!lastEventAt && Date.now() - lastEventAt < 90_000)
    const kiloVersion = vscode.extensions.getExtension(KILO_EXTENSION_ID)?.packageJSON?.version as string | undefined
    const copilotLive = !!this.copilotLastEventAt && Date.now() - this.copilotLastEventAt < 10 * 60_000
    const copilotConnected = this.copilotHooks.isInstalled()
    const host = this.activeHost()
    return {
      host,
      pluginInstalled: this.installer.isInstalled(),
      kiloDetected: !!kiloVersion || fs.existsSync(kiloConfigDir(this.cfg().get("kiloConfigDir"))),
      kiloLegacyVersion: isLegacyKilo(kiloVersion) ? kiloVersion : undefined,
      live: (host === "copilot" ? copilotLive : live) && !this.demo.active,
      // Messages to Copilot agents go through Copilot Chat, which is always there when Copilot is.
      canPrompt: this.demo.active || (host === "copilot" && copilotConnected && this.copilotDetected()),
      demo: this.demo.active,
      copilotConnected,
      copilotDetected: this.copilotDetected(),
      copilotLive: copilotLive && !this.demo.active,
    }
  }

  private snapshot(): OfficeSnapshot {
    return this.model.snapshot(this.connection())
  }

  private settings(): WebviewSettings {
    const cfg = this.cfg()
    const pref = cfg.get<string>("language", "en")
    return {
      language: pref === "auto" ? (vscode.env.language.startsWith("fr") ? "fr" : "en") : pref === "fr" ? "fr" : "en",
      officeName: cfg.get<string>("officeName", ""),
      room: cfg.get<string>("room", "office") === "lodge" ? "lodge" : "office",
    }
  }

  private updateStatusBar(snapshot: OfficeSnapshot): void {
    if (snapshot.connection.live !== this.kiloLive) {
      // Hides "Try the demo" in the ★ view while Kilo Code is connected.
      this.kiloLive = snapshot.connection.live
      void vscode.commands.executeCommand("setContext", "starUiKilo.kiloLive", this.kiloLive)
    }
    if (!this.cfg().get<boolean>("statusBar", true)) {
      this.statusBar.hide()
      return
    }
    const chars = [snapshot.main, ...snapshot.guests].filter((c) => !!c)
    const busy = chars.filter((c) => c!.busy).length
    const waiting = chars.filter((c) => c!.waiting).length
    this.statusBar.text = waiting ? `$(bell-dot) Star Office · ${waiting}` : busy ? `$(sync~spin) Star Office · ${busy}` : "$(star-full) Star Office"
    this.statusBar.tooltip = waiting
      ? `${waiting} agent(s) waiting for you in Kilo Code`
      : busy
        ? `${busy} agent(s) at work`
        : snapshot.connection.pluginInstalled
          ? "Open the Star Office"
          : "Star Office is not connected to Kilo Code"
    this.statusBar.backgroundColor = waiting ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined
    this.statusBar.show()
  }

  // ---------- prompting ----------
  private async prompt(agent: string, text: string, continueSession: boolean): Promise<PluginResult> {
    const clean = String(text ?? "").trim()
    if (!clean) return { id: "", ok: false, error: "Empty prompt" }
    const char = this.model.getCharacter(agent)
    const sessionID = continueSession && char && !char.isSubagent ? char.sessionID : undefined
    return this.sendPrompt(agent, clean, sessionID, char && !char.teammate ? char.sessionDir : undefined)
  }

  private async sendPrompt(agent: string, clean: string, sessionID?: string, dir?: string): Promise<PluginResult> {
    if (this.demo.active) {
      const sid = this.demo.prompt(agent, clean)
      this.model.notePrompt(agent, clean)
      this.scheduleBroadcast()
      return { id: "", ok: true, sessionID: sid }
    }
    const char = this.model.getCharacter(agent)
    if (char?.host === "copilot" || (!char && this.copilotRoster.some((a) => a.name === agent))) {
      return this.promptCopilot(agent, clean)
    }
    const target = this.model.liveInstances(dir, process.pid)[0]
    if (!target) {
      return {
        id: "",
        ok: false,
        error: this.installer.isInstalled()
          ? "Kilo Code is not answering yet. Open Kilo Code once (or reload the window) and try again."
          : "Star Office is not connected to Kilo Code. Click “Connect Kilo” first.",
      }
    }
    this.log(`Prompting ${agent} via Kilo pid ${target.pid} (${target.dir ?? "?"})${sessionID ? ` in ${sessionID}` : ""}`)
    const result = await this.bridge.sendCommand(
      { pid: target.pid, dir: target.dir },
      { kind: "prompt", agent, mode: char?.mode ?? "primary", text: clean, sessionID, model: this.kiloDefaultModel() },
    )
    if (result.ok) {
      this.model.notePrompt(agent, clean)
      this.scheduleBroadcast()
      if (result.sessionID && this.cfg().get<boolean>("openConversationAfterPrompt", false)) {
        void this.openKiloSession(result.sessionID, agent, char?.teammate ? char.repo : target.dir)
      }
    } else {
      this.log(`Prompt to ${agent} failed: ${result.error}`)
    }
    return result
  }

  /** Kilo Code's "default model for new sessions" settings (kilo-code.new.model.*). */
  private kiloDefaultModel(): { providerID: string; modelID: string } | undefined {
    const cfg = vscode.workspace.getConfiguration("kilo-code.new.model")
    const providerID = cfg.get<string>("providerID")
    const modelID = cfg.get<string>("modelID")
    return providerID && modelID ? { providerID, modelID } : undefined
  }

  /** Stops a meeting, one character's running sessions, or everyone's. */
  private async stop(agent?: string, meetingID?: string): Promise<void> {
    let sessions = meetingID ? this.model.busySessionsOfMeeting(meetingID) : this.model.busySessions(agent)
    if (!sessions.length) return
    this.log(`Stopping ${meetingID ? `meeting ${meetingID}` : (agent ?? "everyone")}: ${sessions.map((s) => s.sessionID).join(", ")}`)
    if (this.demo.active) {
      this.demo.abort(sessions.map((s) => s.sessionID))
      return
    }
    const copilot = sessions.filter((s) => this.model.hostOf(s.sessionID) === "copilot")
    if (copilot.length) {
      // Copilot offers no per-session stop to other extensions: this cancels the request of the chat in view.
      try {
        await vscode.commands.executeCommand("workbench.action.chat.cancel")
      } catch (err) {
        this.log(`Could not stop Copilot: ${String(err)}`)
      }
      sessions = sessions.filter((s) => !copilot.includes(s))
      if (!sessions.length) return
    }
    const target = this.model.liveInstances(sessions[0].dir, process.pid)[0]
    if (!target) {
      void vscode.window.showWarningMessage("Kilo Code is not connected: nothing was stopped.")
      return
    }
    const result = await this.bridge.sendCommand({ pid: target.pid, dir: target.dir }, { kind: "abort", sessions })
    if (result.ok) return
    this.log(`Stop failed: ${result.error}`)
    if (result.error === OUTDATED_PLUGIN_ERROR) {
      const pick = await vscode.window.showWarningMessage(`Nothing was stopped. ${OUTDATED_PLUGIN}`, "Reload Window")
      if (pick) await vscode.commands.executeCommand("workbench.action.reloadWindow")
    }
  }

  /** Conversation of a character's current session, for the office chat. */
  private async transcript(agent: string): Promise<{ sessionID?: string; messages?: TranscriptMessage[]; error?: string }> {
    const char = this.model.getCharacter(agent)
    if (!char?.sessionID) return { messages: [] }
    if (this.demo.active) return { sessionID: char.sessionID, messages: this.demo.transcript(agent, char.sessionTitle) }
    if (char.host === "copilot") return { sessionID: char.sessionID, messages: this.copilotTranscript(char.sessionID, agent) }
    const target = this.model.liveInstances(char.teammate ? undefined : char.sessionDir, process.pid)[0]
    if (!target) return { sessionID: char.sessionID, error: "Kilo Code is not connected." }
    const result = await this.bridge.sendCommand(
      { pid: target.pid, dir: target.dir },
      { kind: "messages", sessionID: char.sessionID, dir: char.sessionDir },
      10_000,
    )
    if (!result.ok) return { sessionID: char.sessionID, error: explainError(result.error) }
    const messages = (result.data ?? []).map((m) => ({ ...m, speaker: m.role === "user" ? undefined : agent }))
    return { sessionID: char.sessionID, messages }
  }

  /** Every conversation of a meeting, merged in time order, with who talks to whom. */
  private async meetingTranscript(meetingID: string): Promise<{ sessionID?: string; messages?: TranscriptMessage[]; error?: string }> {
    const sessions = this.model.meetingSessions(meetingID)
    if (!sessions.length) return { messages: [] }
    const rootSpeaker = sessions[0].sessionID === meetingID ? sessions[0].speaker : undefined
    if (this.demo.active) return { sessionID: meetingID, messages: this.demo.meetingTranscript(sessions.map((s) => s.speaker)) }
    if (this.model.hostOf(meetingID) === "copilot") {
      // The root conversation's transcript holds the sub-agents' work too.
      const full = this.readCopilotTranscript(meetingID, sessions[0]?.speaker)
      if (full) return { sessionID: meetingID, messages: full }
      const merged = sessions.flatMap((s) => this.copilotActivity.transcript(s.sessionID, s.speaker).filter((m) => m.role === "assistant" || s.sessionID === meetingID))
      merged.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
      return { sessionID: meetingID, messages: merged }
    }
    const target = this.model.liveInstances(sessions[0].dir, process.pid)[0]
    if (!target) return { sessionID: meetingID, error: "Kilo Code is not connected." }
    const results = await Promise.all(
      sessions.map((s) =>
        this.bridge.sendCommand({ pid: target.pid, dir: target.dir }, { kind: "messages", sessionID: s.sessionID, dir: s.dir }, 10_000),
      ),
    )
    const merged: TranscriptMessage[] = []
    results.forEach((result, i) => {
      const s = sessions[i]
      const isRoot = s.sessionID === meetingID
      for (const m of result.ok ? (result.data ?? []) : []) {
        if (m.role === "assistant") merged.push({ ...m, speaker: s.speaker })
        else if (isRoot) merged.push({ ...m, speaker: undefined })
        else merged.push({ ...m, speaker: rootSpeaker ?? "manager", to: s.speaker })
      }
    })
    merged.sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    const failed = results.find((r) => !r.ok)
    return { sessionID: meetingID, messages: merged, error: merged.length ? undefined : explainError(failed?.error) }
  }

  /** Talks to a whole meeting through its root agent; optionally stops the team first to redirect it. */
  private async meetingPrompt(meetingID: string, text: string, stopFirst: boolean): Promise<PluginResult> {
    const clean = String(text ?? "").trim()
    if (!clean) return { id: "", ok: false, error: "Empty message" }
    const root = this.model.meetingSessions(meetingID).find((s) => s.sessionID === meetingID)
    if (!root) return { id: "", ok: false, error: "This conversation is not available any more." }
    if (stopFirst) {
      await this.stop(undefined, meetingID)
      await new Promise((r) => setTimeout(r, 600))
    }
    return this.sendPrompt(root.speaker, clean, meetingID, root.dir)
  }

  // ---------- profiles ----------
  private loadProfile(target: ProfileTarget): { profile?: ReturnType<typeof readProfile>; error?: string } {
    if (!validTarget(target)) return { error: "Unknown profile" }
    try {
      return { profile: readProfile(profilesFile(starHome()), target) }
    } catch (err) {
      return { error: String(err) }
    }
  }

  private saveProfile(
    target: ProfileTarget,
    context: unknown,
    folders: unknown,
  ): { ok: boolean; error?: string; reloadNeeded?: boolean } {
    if (!validTarget(target)) return { ok: false, error: "Unknown profile" }
    const list = (Array.isArray(folders) ? folders : [])
      .filter((f): f is { path: string; note?: string } => !!f && typeof f.path === "string")
      .map((f) => ({ path: f.path, note: typeof f.note === "string" ? f.note : undefined }))
    try {
      const { foldersChanged } = saveProfile(profilesFile(starHome()), target, { context: String(context ?? ""), folders: list })
      this.log(`Saved the ${target.kind === "team" ? "team" : target.name} profile`)
      return { ok: true, reloadNeeded: foldersChanged && this.installer.isInstalled() }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  }

  /** The exact text the plugin adds to an agent's system prompt. */
  private async briefing(agent: string): Promise<{ text?: string; error?: string }> {
    if (this.demo.active) return { error: "Connect Kilo Code or GitHub Copilot to see the briefing." }
    if (this.isCopilotAgent(agent)) return { text: this.copilotBriefingFor(agent) }
    const target = this.model.liveInstances(undefined, process.pid)[0]
    if (!target) return { error: "Kilo Code is not connected." }
    const result = await this.bridge.sendCommand({ pid: target.pid, dir: target.dir }, { kind: "briefing", agent }, 10_000)
    return result.ok ? { text: result.text ?? "" } : { error: explainError(result.error) }
  }

  private async openSession(agent: string): Promise<void> {
    const char = this.model.getCharacter(agent)
    if (char?.host === "copilot" || this.isCopilotAgent(agent)) return this.openCopilotChat()
    if (!char?.sessionID) return this.openKilo()
    await this.openKiloSession(char.sessionID, char.sessionTitle ?? agent, char.sessionDir)
  }

  private async openKiloSession(sessionID: string, title: string, dir?: string): Promise<void> {
    try {
      await vscode.commands.executeCommand("kilo-code.new.openSubAgentViewer", sessionID, title, dir)
    } catch (err) {
      this.log(`Could not open session ${sessionID} in Kilo Code: ${String(err)}`)
      await this.openKilo()
    }
  }

  private async openKilo(): Promise<void> {
    if (!vscode.extensions.getExtension(KILO_EXTENSION_ID)) {
      const pick = await vscode.window.showInformationMessage("Kilo Code is not installed in this VS Code.", "Show Kilo Code")
      if (pick) await vscode.commands.executeCommand("workbench.extensions.search", KILO_EXTENSION_ID)
      return
    }
    try {
      await vscode.commands.executeCommand("kilo-code.SidebarProvider.focus")
    } catch {
      await vscode.commands.executeCommand("workbench.view.extension.kilo-code-ActivityBar")
    }
  }

  // ---------- plugin install ----------
  private kiloVersion(): string {
    return vscode.extensions.getExtension(KILO_EXTENSION_ID)?.packageJSON?.version ?? "latest"
  }

  private prepareOffline(): void {
    try {
      this.log(`Kilo config dependency check: ${this.installer.prepareOffline(this.kiloVersion())}`)
    } catch (err) {
      this.log(`Could not prepare the Kilo config folder: ${String(err)}`)
    }
  }

  private async connect(): Promise<void> {
    try {
      const file = this.installer.install()
      this.prepareOffline()
      if (this.activeHost() !== "kilo") await this.cfg().update("agent", "kilo", vscode.ConfigurationTarget.Global)
      this.onHostChanged()
      this.log(`Installed Kilo plugin at ${file}`)
      await this.context.globalState.update("pluginVersion", this.context.extension.packageJSON.version)
      this.scheduleBroadcast()
      const pick = await vscode.window.showInformationMessage(
        `Star Office is connected: the Kilo plugin was installed in ${file}. Reload the window so Kilo Code loads it.`,
        "Reload Window",
      )
      if (pick) await vscode.commands.executeCommand("workbench.action.reloadWindow")
    } catch (err) {
      void vscode.window.showErrorMessage(`Star UI for Kilo: could not install the Kilo plugin (${String(err)}).`)
    }
  }

  private async disconnect(): Promise<void> {
    const removed = this.installer.uninstall()
    this.log(removed ? `Removed ${this.installer.target}` : "Plugin was not installed")
    this.scheduleBroadcast()
    const pick = await vscode.window.showInformationMessage(
      removed ? "The Kilo plugin was removed. Reload the window to stop it." : "The Kilo plugin was not installed.",
      ...(removed ? ["Reload Window"] : []),
    )
    if (pick) await vscode.commands.executeCommand("workbench.action.reloadWindow")
  }

  private async maybeUpdatePlugin(): Promise<void> {
    if (!this.installer.isInstalled()) return
    this.prepareOffline()
    if (!this.installer.isOutdated()) return
    try {
      this.installer.install()
      this.log("Updated the Kilo plugin to the version bundled with this extension")
      const pick = await vscode.window.showInformationMessage(
        "Star UI for Kilo updated its Kilo plugin. Reload the window to use the new version.",
        "Reload Window",
      )
      if (pick) await vscode.commands.executeCommand("workbench.action.reloadWindow")
    } catch (err) {
      this.log(`Could not update the Kilo plugin: ${String(err)}`)
    }
  }

  private async maybeOfferConnect(): Promise<void> {
    if (this.installer.isInstalled() || this.context.globalState.get("connectOffered") || this.activeHost() !== "kilo") return
    if (!this.connection().kiloDetected) return
    await this.context.globalState.update("connectOffered", true)
    const pick = await vscode.window.showInformationMessage(
      "Star UI for Kilo: connect the pixel office to Kilo Code? This installs a small local plugin in your Kilo config folder.",
      "Connect",
      "Try the demo",
      "Not now",
    )
    if (pick === "Connect") await this.connect()
    if (pick === "Try the demo") {
      if (!this.demo.active) this.toggleDemo()
      this.openPanel()
    }
  }

  private async warnLegacyKilo(): Promise<void> {
    const version = this.connection().kiloLegacyVersion
    if (!version) return
    this.log(`Kilo Code ${version} predates the Kilo engine (7.0); it cannot load the Star UI plugin`)
    const pick = await vscode.window.showWarningMessage(
      `Star UI needs Kilo Code 7 or later. This VS Code has Kilo Code ${version}, which uses the legacy engine without plugins.`,
      "Update Kilo Code",
    )
    if (pick) await vscode.commands.executeCommand("workbench.extensions.search", KILO_EXTENSION_ID)
  }

  private toggleDemo(): void {
    if (this.demo.active) {
      this.demo.stop()
      this.model.clear()
    } else {
      this.model.clear()
      this.demo.start()
    }
    if (!this.demo.active) this.refreshCopilotRoster()
    this.scheduleBroadcast()
  }

  // ---------- team ----------
  private async createTeam(): Promise<void> {
    const preset = await vscode.window.showQuickPick(
      TEAM_PRESETS.map((p) => ({ label: p.label, detail: p.detail, preset: p })),
      { title: "Create a virtual team of agents", placeHolder: "Pick a kind of team" },
    )
    if (!preset) return
    const roles = preset.preset.roles.map((id) => ROLE_TEMPLATES.find((r) => r.id === id)).filter((r) => !!r)
    const picks = await vscode.window.showQuickPick(
      roles.map((r) => ({ label: r.label, description: r.id, detail: r.description, picked: preset.preset.selected.includes(r.id), role: r })),
      { canPickMany: true, title: `${preset.preset.label}: team members`, placeHolder: "Pick the team members" },
    )
    if (!picks?.length) return
    const format = await this.pickAgentFormat()
    if (!format) return
    const folders = vscode.workspace.workspaceFolders ?? []
    const targets: { label: string; description: string; dir: string }[] =
      format === "copilot"
        ? folders.map((f) => ({
            label: `Project: ${f.name}`,
            description: ".github/agents/ (can be committed and shared)",
            dir: path.join(f.uri.fsPath, ".github", "agents"),
          }))
        : folders.map((f) => ({
            label: `Project: ${f.name}`,
            description: ".kilo/agent/ (can be committed and shared)",
            dir: path.join(f.uri.fsPath, ".kilo", "agent"),
          }))
    targets.push(
      format === "copilot"
        ? { label: "Global", description: "~/.copilot/agents/ (all your projects)", dir: path.join(copilotHome(), "agents") }
        : { label: "Global", description: "~/.config/kilo/agent/ (all your projects)", dir: path.join(kiloConfigDir(this.cfg().get("kiloConfigDir")), "agent") },
    )
    const target = targets.length === 1 ? targets[0] : await vscode.window.showQuickPick(targets, { title: "Where should the team live?" })
    if (!target) return
    try {
      const { created, skipped } = writeRoles(
        target.dir,
        picks.map((p) => p.role),
        format,
      )
      this.refreshCopilotRoster()
      this.log(`Team written to ${target.dir}: created ${created.join(", ") || "none"}, kept ${skipped.join(", ") || "none"}`)
      const pick = await vscode.window.showInformationMessage(
        `Team ready in ${target.dir}` +
          (created.length ? ` (new: ${created.join(", ")})` : "") +
          (skipped.length ? ` (already there: ${skipped.join(", ")})` : "") +
          (format === "copilot"
            ? ". Pick the manager in the agent picker of Copilot Chat."
            : ". Reload the window so Kilo Code meets them."),
        "Reload Window",
        "Open folder",
      )
      if (pick === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow")
      if (pick === "Open folder") await vscode.commands.executeCommand("revealFileInOS", vscode.Uri.file(target.dir))
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not create the team: ${String(err)}`)
    }
  }

  private async addTeammate(): Promise<void> {
    const folder = await vscode.window.showOpenDialog({
      canSelectFolders: true,
      canSelectFiles: false,
      canSelectMany: false,
      title: "Pick the repository this teammate specializes in",
      openLabel: "Select repository",
    })
    if (!folder?.[0]) return
    const repo = folder[0].fsPath
    const name = await vscode.window.showInputBox({
      title: "Teammate name",
      value: `${path.basename(repo).replace(/[^\w.-]/g, "-")}-expert`.slice(0, 40),
      validateInput: (v) => (TEAMMATE_NAME.test(v) ? undefined : "Letters, digits, dot, dash or underscore (max 40)"),
    })
    if (!name) return
    const agent = await vscode.window.showInputBox({
      title: "Kilo agent used by this teammate (in its repository)",
      value: "code",
      prompt: "Use a read-only agent (e.g. 'ask' or a custom agent with edit: deny) for a safe consultant.",
    })
    if (agent === undefined) return
    const description = await vscode.window.showInputBox({
      title: "What does this teammate know? (shown to the other agents)",
      value: `Specialist of the ${path.basename(repo)} repository`,
    })
    if (description === undefined) return
    const file = path.join(starHome(), "team.json")
    try {
      upsertTeammate(file, { name, repo, agent: agent || "code", description })
      const pick = await vscode.window.showInformationMessage(
        `${name} joined the team (${file}). Reload the window so Kilo Code gets the ask_teammate tool.`,
        "Reload Window",
        "Edit team file",
      )
      if (pick === "Reload Window") await vscode.commands.executeCommand("workbench.action.reloadWindow")
      if (pick === "Edit team file") await this.editTeamFile()
    } catch (err) {
      void vscode.window.showErrorMessage(`Could not add the teammate: ${String(err)}`)
    }
  }

  private async editTeamFile(): Promise<void> {
    const file = path.join(starHome(), "team.json")
    if (!fs.existsSync(file)) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(
        file,
        JSON.stringify(
          {
            members: [
              { name: "api-expert", repo: "~/code/my-api", agent: "code", description: "Specialist of the backend API repository" },
            ],
          },
          null,
          2,
        ) + "\n",
      )
    }
    await vscode.window.showTextDocument(vscode.Uri.file(file))
  }

  // ---------- GitHub Copilot ----------
  /** The whole conversation from Copilot's transcript file, or what the hooks told us when it is unreadable. */
  private copilotTranscript(sessionID: string, speaker: string): TranscriptMessage[] {
    const root = sessionID.split("/")[0]
    if (root === sessionID) {
      const full = this.readCopilotTranscript(sessionID, speaker)
      if (full) return full
    }
    return this.copilotActivity.transcript(sessionID, speaker)
  }

  private readCopilotTranscript(sessionID: string, speaker?: string): TranscriptMessage[] | undefined {
    const file = this.copilotActivity.transcriptFile(sessionID)
    if (!file) return undefined
    try {
      // The office chat asks again every few seconds: read the file only when it changed.
      const stat = fs.statSync(file)
      const key = `${file}|${stat.size}|${stat.mtimeMs}`
      const messages = this.transcriptCache?.key === key ? this.transcriptCache.messages : readTranscript(file)
      this.transcriptCache = { key, messages }
      if (!messages.length) return undefined
      return messages.map((m) => (m.role === "assistant" ? { ...m, speaker: speaker ?? COPILOT_AGENT } : m))
    } catch (err) {
      this.log(`Could not read the Copilot transcript ${file}: ${String(err)}`)
      return undefined
    }
  }

  private copilotDetected(): boolean {
    return !!vscode.extensions.getExtension(COPILOT_EXTENSION_ID) || !!vscode.extensions.getExtension("GitHub.copilot")
  }

  private isCopilotAgent(agent: string): boolean {
    const char = this.model.getCharacter(agent)
    if (char?.host) return char.host === "copilot"
    return this.copilotRoster.some((a) => a.name === agent)
  }

  /** Copilot custom agents of the workspace and of the user, plus Copilot itself. */
  private refreshCopilotRoster(): void {
    if (!this.copilotHooks.isInstalled() || this.activeHost() !== "copilot") {
      this.copilotRoster = []
      return
    }
    const folders = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
    this.copilotRoster = readCopilotAgents(agentDirs(folders))
    // Reading agent files is not activity: keep "Last activity" and the link status as they were.
    const lastEventAt = this.model.lastEventAt
    this.onPayload([{ t: "roster", agents: this.copilotRoster }], undefined)
    this.model.lastEventAt = lastEventAt
  }

  private copilotBriefingFor(agent: string): string {
    return copilotBriefing(agent, this.copilotRoster, profilesFile(starHome()))
  }

  private onCopilotHook(payload: HookPayload): { additionalContext?: string } | undefined {
    if (payload.events.some((e) => "sid" in e && e.sid === SELF_TEST_SESSION)) {
      this.selfTestReceived = true
      return undefined
    }
    // The office follows Kilo Code: Copilot sessions are ignored, and get no briefing from Star UI.
    if (this.activeHost() !== "copilot") {
      this.log("Copilot hook ignored: the office follows Kilo Code")
      return undefined
    }
    const dir = payload.events.find((e) => e.dir)?.dir
    if (!this.accept(payload.source, dir)) return undefined
    this.copilotLastEventAt = Date.now()
    this.log(`Copilot hook: ${payload.events.map((e) => (e.t === "tool" ? `tool ${e.tool} ${e.status}` : e.t === "status" ? `status ${e.status}` : e.t)).join(", ")}`)
    for (const ev of payload.events) this.copilotActivity.record(ev)
    if (!this.demo.active) this.onPayload(payload.events, payload.source)
    if (!payload.briefingFor || !this.cfg().get<boolean>("copilot.briefing", true)) return undefined
    try {
      return { additionalContext: this.copilotBriefingFor(String(payload.briefingFor)) }
    } catch (err) {
      this.log(`Could not build the briefing of ${payload.briefingFor}: ${String(err)}`)
      return undefined
    }
  }

  /** Opens Copilot Chat with the message, in the agent's mode (custom agent) when it has one. */
  private async promptCopilot(agent: string, text: string): Promise<PluginResult> {
    const info = this.copilotRoster.find((a) => a.name === agent)
    const subagent = info?.mode === "subagent"
    const mode = agent === COPILOT_AGENT || subagent || !info ? "agent" : agent
    const query = subagent ? `Run the ${agent} agent as a subagent for this: ${text}` : text
    const autoSend = this.cfg().get<boolean>("copilot.sendImmediately", true)
    try {
      try {
        await vscode.commands.executeCommand("workbench.action.chat.open", { query, mode, isPartialQuery: !autoSend })
      } catch {
        await vscode.commands.executeCommand("workbench.action.chat.open", { query, isPartialQuery: !autoSend })
      }
    } catch (err) {
      return { id: "", ok: false, error: `Could not open Copilot Chat (${String(err)})` }
    }
    this.model.notePrompt(agent, text)
    this.scheduleBroadcast()
    return { id: "", ok: true }
  }

  private async openCopilotChat(): Promise<void> {
    if (!this.copilotDetected()) {
      const pick = await vscode.window.showInformationMessage("GitHub Copilot Chat is not installed in this VS Code.", "Show GitHub Copilot Chat")
      if (pick) await vscode.commands.executeCommand("workbench.extensions.search", COPILOT_EXTENSION_ID)
      return
    }
    try {
      await vscode.commands.executeCommand("workbench.action.chat.open")
    } catch (err) {
      this.log(`Could not open Copilot Chat: ${String(err)}`)
    }
  }

  /**
   * Star UI: Check the GitHub Copilot Connection. Runs the hook launcher like Copilot does, checks that
   * this window receives the event, and reads the hook log to tell whether Copilot calls the hook at all.
   */
  private async checkCopilot(): Promise<void> {
    this.output.show(true)
    this.log("--- Copilot connection check ---")
    if (!this.copilotHooks.isInstalled()) {
      const pick = await vscode.window.showWarningMessage("Star UI is not connected to GitHub Copilot.", "Connect Copilot")
      if (pick) await this.connectCopilot()
      return
    }
    this.maybeUpdateCopilotHooks()
    this.log(`Hook file: ${this.copilotHooks.target}`)
    const chat = vscode.workspace.getConfiguration("chat")
    const useHooks = chat.get<boolean>("useHooks")
    this.log(`chat.useHooks: ${useHooks ?? "(not set)"}, chat.hookFilesLocations: ${JSON.stringify(chat.get("hookFilesLocations") ?? null)}`)
    const { launcher, run, launcherOk } = await this.selfTest()
    this.log(`Launcher ${launcher}: exit ${run.code ?? "none"}${run.error ? ` (${run.error})` : ""}, output ${JSON.stringify(run.stdout.slice(0, 200))}, reached this window: ${this.selfTestReceived}`)
    const real = this.hookLog().filter((l) => !this.selfTestLine(l))
    for (const line of real.slice(-15)) this.log(`hook log: ${line}`)
    this.reportCheck(launcherOk, real, useHooks)
  }

  /** Runs the hook launcher like Copilot does, with a test event, and checks that this window gets it. */
  private async selfTest(): Promise<{ launcher: string; run: { code: number | null; stdout: string; error?: string }; launcherOk: boolean }> {
    this.selfTestReceived = false
    const launcher = path.join(launcherDir(starHome()), process.platform === "win32" ? "copilot-hook.cmd" : "copilot-hook.sh")
    const run = await new Promise<{ code: number | null; stdout: string; error?: string }>((resolve) => {
      // The exact command line of the hook file, in the shell VS Code uses for hooks (PowerShell on Windows).
      const entry = (hookConfig(launcherDir(starHome())) as { hooks: Record<string, { windows: string; bash: string }[]> }).hooks.Stop[0]
      const child =
        process.platform === "win32"
          ? spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", entry.windows], { windowsHide: true })
          : spawn("sh", ["-c", entry.bash])
      let stdout = ""
      const timer = setTimeout(() => child.kill(), 10_000)
      child.stdout?.on("data", (c: Buffer) => (stdout += c.toString()))
      child.on("error", (err) => {
        clearTimeout(timer)
        resolve({ code: null, stdout, error: String(err) })
      })
      child.on("close", (code) => {
        clearTimeout(timer)
        resolve({ code, stdout })
      })
      child.stdin?.end(JSON.stringify({ sessionId: SELF_TEST_SESSION, cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath }))
    })
    return { launcher, run, launcherOk: run.code === 0 && this.selfTestReceived }
  }

  private hookLog(): string[] {
    try {
      return fs
        .readFileSync(path.join(starHome(), "copilot-hook.log"), "utf8")
        .split(/\r?\n/)
        .filter((l) => !!l)
    } catch {
      return []
    }
  }

  private async reportCheck(launcherOk: boolean, real: string[], useHooks: boolean | undefined): Promise<void> {
    if (!launcherOk) {
      void vscode.window.showErrorMessage(
        "Star UI: the Copilot hook does not reach this window. See Star UI: Show Log for details, and please report it.",
      )
    } else if (!real.length && useHooks === false) {
      const pick = await vscode.window.showWarningMessage(
        "Star UI works, but agent hooks are turned off in VS Code (chat.useHooks is false), so Copilot never calls it.",
        "Open setting",
      )
      if (pick) await vscode.commands.executeCommand("workbench.action.openSettings", "chat.useHooks")
    } else if (!real.length) {
      void vscode.window.showWarningMessage(
        "Star UI works, but GitHub Copilot has not called its hook yet. Start a new agent session in Copilot Chat. If it stays silent, check that hooks are allowed (setting chat.useHooks, or your organization's Copilot policy).",
      )
    } else {
      void vscode.window.showInformationMessage(`Star UI: the Copilot connection works. Last hook call: ${real[real.length - 1].slice(0, 19).replace("T", " ")} (UTC).`)
    }
  }

  private selfTestLine(line: string): boolean {
    return line.includes(`sid=${SELF_TEST_SESSION.slice(0, 12)}`)
  }

  /**
   * VS Code's own ("local") agent harness reads hook files from the folders listed in
   * chat.hookFilesLocations; the Copilot harness reads ~/.copilot/hooks by itself. List our folder there
   * too, so the hooks run whichever harness the chat uses.
   */
  private async registerHookFolder(add: boolean): Promise<void> {
    const dir = path.dirname(this.copilotHooks.target)
    const home = os.homedir()
    const key = dir.startsWith(home) ? "~" + dir.slice(home.length).replace(/\\/g, "/") : dir
    try {
      const cfg = vscode.workspace.getConfiguration("chat")
      const current = cfg.inspect<Record<string, boolean>>("hookFilesLocations")?.globalValue ?? {}
      if (add ? current[key] === true : !(key in current)) return
      const next = { ...current }
      if (add) next[key] = true
      else delete next[key]
      await cfg.update("hookFilesLocations", next, vscode.ConfigurationTarget.Global)
      this.log(`${add ? "Added" : "Removed"} ${key} ${add ? "to" : "from"} chat.hookFilesLocations`)
    } catch (err) {
      this.log(`Could not update chat.hookFilesLocations: ${String(err)}`)
    }
  }

  private async connectCopilot(): Promise<void> {
    try {
      await this.registerHookFolder(true)
      const file = this.copilotHooks.install()
      this.log(`Installed the Copilot hooks at ${file}`)
      if (this.cfg().get<string>("agent", "auto") === "kilo") await this.cfg().update("agent", "copilot", vscode.ConfigurationTarget.Global)
      this.onHostChanged()
      this.refreshCopilotRoster()
      this.scheduleBroadcast()
      void vscode.window.showInformationMessage(
        `Star Office is connected to GitHub Copilot: hooks were written to ${file}. They apply to new Copilot agent sessions, in VS Code and in the Copilot CLI.`,
      )
    } catch (err) {
      void vscode.window.showErrorMessage(`Star UI: could not install the Copilot hooks (${String(err)}).`)
    }
  }

  private async disconnectCopilot(): Promise<void> {
    const removed = this.copilotHooks.uninstall()
    await this.registerHookFolder(false)
    this.onHostChanged()
    this.log(removed ? `Removed ${this.copilotHooks.target}` : "Copilot hooks were not installed")
    this.refreshCopilotRoster()
    this.scheduleBroadcast()
    void vscode.window.showInformationMessage(removed ? "The Star UI hooks were removed from GitHub Copilot." : "The Star UI hooks were not installed.")
  }

  /** The hook file holds absolute paths to VS Code's runtime and to this extension: keep them current. */
  private maybeUpdateCopilotHooks(): void {
    if (!this.copilotHooks.isInstalled()) return
    void this.registerHookFolder(true)
    if (!this.copilotHooks.isOutdated()) return
    try {
      this.copilotHooks.install()
      this.log("Updated the Copilot hooks for this VS Code and extension version")
    } catch (err) {
      this.log(`Could not update the Copilot hooks: ${String(err)}`)
    }
  }

  private async maybeOfferCopilot(): Promise<void> {
    if (this.copilotHooks.isInstalled() || this.context.globalState.get("copilotOffered") || !this.copilotDetected()) return
    await this.context.globalState.update("copilotOffered", true)
    const pick = await vscode.window.showInformationMessage(
      "Star UI: show your GitHub Copilot agents in the pixel office? This adds a small hook file to ~/.copilot/hooks.",
      "Connect Copilot",
      "Not now",
    )
    if (pick === "Connect Copilot") await this.connectCopilot()
  }

  private async pickAgentFormat(): Promise<AgentFormat | undefined> {
    return this.activeHost()
  }

  /** The `remember` tool for Copilot agents: notes land in the same profiles as Kilo's. */
  private registerCopilotTools(): void {
    const lm = (vscode as { lm?: typeof vscode.lm }).lm
    if (typeof lm?.registerTool !== "function") return
    try {
      this.disposables.push(
        lm.registerTool<{ note?: string; scope?: string; agent?: string }>("starui_remember", {
          prepareInvocation: (options) => ({
            invocationMessage: `Remembering: ${String(options.input?.note ?? "").slice(0, 80)}`,
          }),
          invoke: async (options) => {
            const note = String(options.input?.note ?? "").trim()
            const text = (t: string) => new vscode.LanguageModelToolResult([new vscode.LanguageModelTextPart(t)])
            if (!note) return text("Nothing to remember: the note is empty.")
            const rawAgent = String(options.input?.agent ?? "").trim()
            const agent = /^[\w.-]{1,60}$/.test(rawAgent) ? rawAgent : COPILOT_AGENT
            const team = options.input?.scope === "team"
            addNote(profilesFile(starHome()), team ? { kind: "team" } : { kind: "agent", name: agent }, note, agent)
            this.log(`${agent} saved a note for ${team ? "the team" : "itself"}`)
            return text(team ? "Saved in the team memory." : `Saved in the memory of ${agent}.`)
          },
        }),
      )
    } catch (err) {
      this.log(`Could not register the remember tool: ${String(err)}`)
    }
  }

  // ---------- misc ----------
  private cfg(): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG)
  }

  private log(line: string): void {
    const text = `[${new Date().toISOString()}] ${line}`
    this.output.appendLine(text)
    this.logLines.push(text)
    if (this.logLines.length > 400) this.logLines.splice(0, this.logLines.length - 300)
  }

  /**
   * Star UI: Create a Diagnostics Report. Everything needed to understand a connection problem, in one
   * Markdown file that is opened and copied to the clipboard. Holds paths, settings, versions, counts and
   * this window's log: no conversation text, no file contents.
   */
  private async diagnosticsReport(): Promise<void> {
    const out: string[] = []
    const section = (title: string) => out.push("", `## ${title}`, "")
    const code = (lines: string[]) => out.push("```", ...(lines.length ? lines : ["(empty)"]), "```")
    const read = (file: string, max = 6000) => {
      try {
        const text = fs.readFileSync(file, "utf8")
        return text.length > max ? text.slice(-max) : text
      } catch (err) {
        return `(${(err as NodeJS.ErrnoException).code ?? String(err)})`
      }
    }
    const list = (dir: string) => {
      try {
        return fs.readdirSync(dir).join(", ") || "(empty)"
      } catch (err) {
        return `(${(err as NodeJS.ErrnoException).code ?? String(err)})`
      }
    }
    const ext = (id: string) => vscode.extensions.getExtension(id)?.packageJSON?.version ?? "not installed"

    out.push(`# Star UI diagnostics, ${new Date().toISOString()}`)
    section("Versions")
    out.push(
      `- Star UI: ${this.context.extension.packageJSON.version}`,
      `- VS Code: ${vscode.version} (${vscode.env.appName}, ${vscode.env.remoteName ?? "local"})`,
      `- Platform: ${process.platform} ${process.arch}, runtime ${process.execPath}`,
      `- GitHub Copilot Chat: ${ext(COPILOT_EXTENSION_ID)}, GitHub Copilot: ${ext("GitHub.copilot")}, Kilo Code: ${ext(KILO_EXTENSION_ID)}`,
    )
    section("Mode and connection")
    const conn = this.connection()
    out.push(
      `- Office follows: ${this.activeHost()} (setting starUiKilo.agent = ${this.cfg().get("agent")})`,
      `- Copilot hooks installed: ${conn.copilotConnected}, outdated: ${this.copilotHooks.isOutdated()}, last Copilot event: ${this.copilotLastEventAt ? new Date(this.copilotLastEventAt).toISOString() : "never"}`,
      `- Kilo plugin installed: ${conn.pluginInstalled}, live: ${conn.live}`,
      `- Bridge: 127.0.0.1:${this.bridge.port}, registry ${this.bridge.registryFile ?? "?"}`,
      `- Open windows (bridges): ${list(path.join(starHome(), "bridges"))}`,
      `- Workspace folders: ${(vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath).join(", ") || "(none)"}`,
      `- Copilot agents found: ${this.copilotRoster.map((a) => a.name).join(", ") || "(none)"}`,
    )
    section("Settings")
    const chat = vscode.workspace.getConfiguration("chat")
    for (const key of ["useHooks", "hookFilesLocations", "useClaudeHooks", "useCustomAgentHooks", "hooks.showWarnings"]) {
      const i = chat.inspect(key)
      out.push(`- chat.${key}: user ${JSON.stringify(i?.globalValue)}, workspace ${JSON.stringify(i?.workspaceValue)}, default ${JSON.stringify(i?.defaultValue)}`)
    }
    out.push(`- starUiKilo: ${JSON.stringify(this.cfg())}`)
    section("Hook files")
    out.push(`- ${this.copilotHooks.target}`, `- Folder ${path.dirname(this.copilotHooks.target)}: ${list(path.dirname(this.copilotHooks.target))}`)
    for (const f of vscode.workspace.workspaceFolders ?? []) out.push(`- ${path.join(f.uri.fsPath, ".github", "hooks")}: ${list(path.join(f.uri.fsPath, ".github", "hooks"))}`)
    out.push(`- Launchers ${launcherDir(starHome())}: ${list(launcherDir(starHome()))}`)
    code(read(this.copilotHooks.target, 3000).split("\n").slice(0, 40))
    section("Copilot transcript (structure only: keys and types, no content)")
    const lastTranscript = this.copilotActivity.lastTranscriptFile()
    out.push(`- File: ${lastTranscript ?? "(no hook has reported one yet)"}`)
    if (lastTranscript) code(transcriptShape(lastTranscript).split("\n"))
    section("Self-test (runs the launcher like Copilot does)")
    if (conn.copilotConnected) {
      const { launcher, run, launcherOk } = await this.selfTest()
      out.push(`- ${launcher}: exit ${run.code ?? "none"}${run.error ? `, error ${run.error}` : ""}, output ${JSON.stringify(run.stdout.slice(0, 200))}, reached this window: ${launcherOk}`)
    } else {
      out.push("- skipped: Copilot hooks are not installed")
    }
    section("Hook log (one line per call from Copilot, last 60)")
    code(this.hookLog().slice(-60))
    section("Star UI log (this window, last 150 lines)")
    code(this.logLines.slice(-150))

    const text = out.join("\n") + "\n"
    const file = path.join(starHome(), "diagnostics.md")
    try {
      fs.mkdirSync(starHome(), { recursive: true })
      fs.writeFileSync(file, text)
      await vscode.window.showTextDocument(vscode.Uri.file(file), { preview: false })
    } catch (err) {
      this.log(`Could not write ${file}: ${String(err)}`)
    }
    await vscode.env.clipboard.writeText(text)
    void vscode.window.showInformationMessage(`Star UI: diagnostics report copied to the clipboard (also saved in ${file}).`)
  }
}

function isInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child)
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}
