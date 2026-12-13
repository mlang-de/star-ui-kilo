# CLAUDE.md

## Pull Requests und CI

- PRs immer als Draft anlegen.
- Erst nach ausdrücklicher Freigabe durch den Menschen auf „Ready for review“ stellen. Ist die Arbeit fertig, meldet die Claude-Session, dass der PR zur Freigabe bereit ist, und stellt ihn nicht selbst um.
- Erst dann läuft die CI: Für Draft-PRs läuft keine CI. Ab „Ready for review“ läuft sie bei jedem neuen Commit, und ein neuer Commit bricht den noch laufenden Lauf desselben PRs ab.
- Pushes auf `main` und Release-Tags bauen weiterhin wie bisher.
- Jeder neue Workflow, der bei `pull_request` läuft, braucht dieselben drei Teile wie `.github/workflows/ci.yml`: `types: [opened, synchronize, reopened, ready_for_review]`, die Job-Bedingung `if: github.event_name != 'pull_request' || !github.event.pull_request.draft` und die `concurrency`-Gruppe pro PR mit `cancel-in-progress` nur für PRs.
