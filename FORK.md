# This fork

`mlang-de/star-ui-kilo` is a fork of [desanterre/star-ui-kilo](https://github.com/desanterre/star-ui-kilo). It adds GitHub Copilot support (see the README) on top of the original project and keeps following its updates.

## Branches

| Branch | Content | Rule |
|---|---|---|
| `upstream-main` | an exact mirror of the original project's `main` | never commit to it; only fast-forward it from upstream |
| `main` | the original project plus this fork's changes | all work and releases happen here |

## Taking updates from the original project

```bash
git remote add upstream https://github.com/desanterre/star-ui-kilo   # once
git fetch upstream
git checkout upstream-main && git merge --ff-only upstream/main && git push origin upstream-main
git checkout main && git merge upstream-main     # resolve conflicts, run npm test
git push origin main
```

On GitHub, *Sync fork* on the `upstream-main` branch does the first step too. Expect small conflicts in `package.json` (version) and `CHANGELOG.md`: keep the upstream entries and the fork's entries.

Merging (not rebasing) keeps the history of both projects, so the next update only brings the new upstream commits.

## Versions and releases

Fork releases use the upstream version they are based on, plus a suffix: `0.1.5-star.1`, `0.1.5-star.2`… After merging upstream `0.1.6`, the next fork release is `0.1.6-star.1`.

```bash
npm version 0.1.5-star.2 --no-git-tag-version
# add the entry to CHANGELOG.md
git commit -am "Release v0.1.5-star.2"
git push origin main
git tag v0.1.5-star.2 && git push origin v0.1.5-star.2
```

If GitHub Actions are enabled in the fork, the tag runs the release workflow: tests, `.vsix`, and a GitHub release. The fork has no Marketplace or Open VSX credentials, so nothing is published to a store. Without Actions, build with `npm ci && npm run package` and attach the `.vsix` to a GitHub release by hand.

Install a release with **Extensions › ⋯ › Install from VSIX…**. The extension keeps the original ID (`desanterre.star-ui-kilo`), so it replaces the original extension if that one is installed.
