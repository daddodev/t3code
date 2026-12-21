---
name: sync-fork
description: >-
  Run the full update when the user says "sync fork": merge upstream, update Codex
  and Claude Code, rebuild and push T3 Code, then update the CLIProxyAPI fork and
  deploy it to the home cluster. Also handles explicitly narrower merge, rebuild,
  or push requests.
---

# Sync fork

Run from the repository root and follow `AGENTS.md`. This is a merge workflow,
not a rebase or a replacement of the fork with upstream.

## Full sync is the default

"Sync fork" authorizes the complete sequence, including the scoped commits,
pushes, image publication, and CLIProxyAPI rollout. Do not ask for those
permissions again unless a blocker requires a destructive or unrelated change.

1. Preflight T3 Code, the CLIProxyAPI fork, and the Flux checkout.
2. Merge the fork's remote commits and upstream into T3 Code.
3. Update the flake-backed Codex and Claude Code CLIs and its nixpkgs input.
4. Verify, rebuild, commit the version updates, and push T3 Code.
5. Merge, verify, and push the CLIProxyAPI fork; wait for its image build.
6. Pin that image in Flux, push the manifest change, reconcile, and verify the
   running deployment and API.

Use the sections below in order and the
[CLIProxyAPI cluster procedure](references/cliproxy-cluster.md) for steps 1, 5,
and 6. A Git push alone is not a completed full sync. Report partial completion
when any repository, build, or rollout is blocked.

## Set the scope

| Request                  | Work                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------- |
| Merge upstream           | Merge the fork's remote commits, then upstream. Rebuild only if requested. Leave the result local.                           |
| Sync fork remote or push | Merge remote-only commits into local `main`, verify, and push to the fork. Do not pull newer upstream work unless requested. |
| Rebuild locally          | Build the current checkout without changing Git history or remotes.                                                          |

These narrower requests override the full-sync default. "Local only" or "do not
push" also excludes image publication and the cluster rollout. Installing an
AppImage, restarting the running T3 instance, and opening a PR remain separate
requests. Preserve the session the user is using to direct this work.

## Inspect and merge

1. Inspect before changing anything:

   ```sh
   git status --short --branch
   git branch --show-current
   git remote -v
   git log -5 --oneline --first-parent
   ```

   Confirm `origin` is the user's fork and `upstream` is the source repository.
   Before merging or pushing, require `main`, a clean working tree, and no merge
   or rebase in progress. Otherwise report the blocker. Leave pre-existing edits
   unstaged and ask the user to resolve them; do not stash or commit them.
   A build-only request may use a dirty checkout, but report that tested state.

2. For a merge or push, fetch only the fork's `main`:

   ```sh
   git fetch --no-tags origin refs/heads/main:refs/remotes/origin/main
   git log --oneline HEAD..origin/main
   git merge --no-edit origin/main
   ```

   Preserve remote-only commits even when local `main` is far ahead. If an
   upstream merge was requested, fetch and merge it next:

   ```sh
   git fetch --no-tags upstream refs/heads/main:refs/remotes/upstream/main
   git merge --no-edit upstream/main
   ```

3. If a merge conflicts, stop the sequence and resolve that merge first. Read
   the conflicting changes and the fork's commit history. Carry local behavior
   into upstream's current structure instead of choosing whole files with
   `ours` or `theirs`. Stage only resolved paths and commit the merge. Add focused
   proof for any behavior changed by the resolution.

   The merge stage is done when no conflict remains, the tree is clean, and
   `git merge-base --is-ancestor <remote>/main HEAD` succeeds for each merged
   remote. Record the resulting commit before starting checks or builds.

## Update agent CLIs on a full sync

Use the existing updater rather than editing release hashes by hand:

```sh
bash scripts/update-flake-agent-versions.sh
nix flake update nixpkgs
nix-instantiate --parse flake.nix
nix build --no-link .#codex .#claude
nix develop --command codex --version
nix develop --command claude --version
```

The updater resolves the latest releases and updates all supported platform
hashes. Check the resulting versions against the release metadata and the
version commands, not just the pins in `flake.nix`. Confirm that the flake's
Node runtime remains compatible with the merged `package.json`.

Leave global CLI installations and unrelated providers alone. Commit only this
run's flake changes after verification, before pushing. If no version or input
changed, record that the CLIs were already current instead of making an empty
commit. Builds and version checks must succeed even when no pin changes.

## Prepare, verify, and rebuild

1. Read the merged `package.json` for `engines.node` and `packageManager`.
   Verify `node --version` and `pnpm --version` in the build shell. Use Vite+'s
   managed runtime or the Nix development shell; if an exact version is missing,
   install it in an isolated tool prefix outside the checkout. Do not replace
   system Node or reuse version numbers and temporary paths from an earlier run.
   If `vp` is absent from `PATH` but installed locally, prepend
   `$PWD/node_modules/.bin`. For a fresh install, follow
   [development setup](../../../docs/operations/00_development.md#first-checkout).

2. Respect any active `.t3/setup-running` process. Once setup is idle, install
   from the merged lockfile:

   ```sh
   vp i --frozen-lockfile
   ```

   A frozen-lockfile failure is a blocker to investigate, not permission to
   regenerate the lockfile or approve new dependency scripts automatically.

3. On a full sync or before any push, run the changed-file checks against upstream so the fork's
   changes remain in scope even after merging `origin/main`:

   ```sh
   VITEST_MAX_WORKERS=2 vp run check:changed upstream/main --concurrency 1
   ```

   For a local-only merge, run focused checks for conflict resolutions. When
   the flake changes, also parse it with `nix-instantiate --parse flake.nix`.
   Run heavy checks sequentially, with at most two test workers in total.

4. On a full sync or when a rebuild was requested, build after all merges,
   resolutions, and version updates:

   ```sh
   vp run build:desktop
   node apps/server/dist/bin.mjs --version
   ```

   This task builds the web, server, and desktop bundles. It does not package or
   install a release. Leave running services and live T3 data untouched.

Wait for background commands to finish before proceeding. A dry run or a
still-running check is not completion. If a check fails, repair its cause and
rerun the failed check rather than repeating successful suites. Report remaining
failures as blockers to pushing.

### Missing browser on NixOS

If Playwright cannot find its browser, install the version it expects:

```sh
pnpm --dir apps/web exec playwright install chromium --only-shell
```

If the downloaded binary cannot run on NixOS, use a compatible system Chromium
through a temporary `PLAYWRIGHT_BROWSERS_PATH` outside the checkout. Use
`pnpm --dir apps/web exec playwright install --dry-run chromium --only-shell`
to find the expected executable layout, then link that executable to system
Chromium inside the temporary directory. Leave the shared browser cache and
tracked test configuration unchanged. Rerun the failed browser test with
`--maxWorkers=2` and record that system Chromium was used.

## Publish T3 Code

Publish on a full sync or an explicit push request. For local-only work, stop
after the requested checks and build.

1. Commit only this run's verified version updates or conflict fixes. Confirm
   the working tree is clean and the verified contents still match `HEAD`.
   Fetch `origin/main` again. If it advanced beyond local history, merge it and
   verify the new result before continuing. Rebuild if it changed build inputs.

2. Push only `main`, without force or tags:

   ```sh
   git push --dry-run --no-follow-tags origin refs/heads/main:refs/heads/main
   git push --no-follow-tags origin refs/heads/main:refs/heads/main
   ```

   If the remote advances and rejects the push, fetch and reconcile it instead
   of forcing. A successful dry run does not replace the real push.

3. Compare `git rev-parse HEAD` with `git ls-remote --heads origin main` and
   confirm `git status --short --branch` is clean and synchronized.

On a full sync, continue with the
[CLIProxyAPI cluster procedure](references/cliproxy-cluster.md). Finish only when
every requested stage has a verified result or a reported blocker. Include the
T3 and proxy commits, Codex and Claude Code versions, build and check results,
Flux commit, deployed image digest, and rollout/API status. Distinguish a
successful rerun from an aggregate check command that originally failed. Do not
include credentials in the report.
