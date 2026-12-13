# CLAUDE.md

## Pull Requests und CI

PRs immer als Draft anlegen. Erst nach ausdrücklicher Freigabe durch den Menschen auf Ready for review stellen. Erst dann läuft die CI (bis dahin nur der Schnellcheck je Push).

- Ist die Arbeit fertig, meldet die Claude-Session, dass der PR zur Freigabe bereit ist, und stellt ihn nicht selbst um. Nach der Freigabe darf sie ihn selbst umstellen.
- Push auf einen Arbeitszweig: nur der Job „Schnellcheck“ (Typecheck und Unit-Tests in einem Job, weil jeder Job auf volle Minuten abgerechnet wird). Hat der Zweig schon einen offenen PR, der auf Ready for review steht, entfällt er. Im Zweifel, z. B. wenn die API nicht antwortet, läuft er.
- Draft-PR: keine CI. Ab Ready for review laufen alle Gates (Tests auf Linux und Windows, `.vsix`-Paket, E2E mit `npm run test:vscode`), danach bei jedem neuen Commit.
- Ein neuer Commit bricht den noch laufenden Lauf desselben PRs bzw. Zweigs ab. Push- und PR-Läufe haben getrennte Gruppen. Läufe auf `main` werden nicht abgebrochen.
- Pushes auf `main`, Release-Tags und der Tag-Workflow bauen weiterhin wie bisher.
- Jeder neue Workflow, der bei `pull_request` läuft, folgt `.github/workflows/ci.yml`: `types: [opened, synchronize, reopened, ready_for_review]`, `paths-ignore` für reine Doku (nicht `paths`), Gate-Jobs mit `if: github.event_name == 'workflow_dispatch' || (github.event_name == 'pull_request' && !github.event.pull_request.draft)` und die `concurrency`-Gruppe `${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}`.
