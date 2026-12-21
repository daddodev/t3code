# Update CLIProxyAPI and the home cluster

Run this stage for a full "sync fork", not a narrower T3-only request. Read each
checkout's current `AGENTS.md` before working there. The cluster's instructions
are authoritative for deployment, credentials, and rollback.

## Preflight before starting the full sync

- Locate the CLIProxyAPI checkout, normally `../CLIProxyAPI` from T3 Code. Verify
  its `origin` points to `daddodev/CLIProxyAPI` and `upstream` points to
  `router-for-me/CLIProxyAPI`. Inspect its branch, status, and worktrees. Use
  clean `main`, not an arbitrary detached checkout left by another task.
- Locate the Flux checkout, normally `$HOME/development/cluster-setup/flux`.
  Read its `AGENTS.md` and the parent `cluster-setup/AGENTS.md`. Confirm its
  remote, `main` branch, cluster context, and CLIProxyAPI deployment location.
  Check access to Git, GitHub Actions, the image registry, and the cluster.
- Preserve pre-existing changes in every checkout. If the Flux checkout has
  unrelated edits, fetch its `origin/main` and make a clean sibling worktree
  from that revision for the manifest update. Use a detached checkout or a new
  maintenance branch, then push `HEAD:refs/heads/main`. Leave the original
  checkout untouched. If isolation is not possible, report the blocker.
- Record the current deployed image digest and source revision for recovery.
  Stop before publication if the target cluster or deployment is ambiguous.

## Sync and publish the proxy fork

1. In a clean CLIProxyAPI checkout, fetch only `main` from `origin` and
   `upstream`. Merge `origin/main` first, then `upstream/main`. Preserve the
   fork's changes, resolve conflicts by intent, and verify both ancestors.
   Review release notes for required configuration or data migrations. Credential
   resets, storage deletion, or irreversible migrations require a separate
   decision, not an automatic update.
2. Follow that repository's current build and focused-test requirements. Bound
   Go test parallelism with `GOMAXPROCS=2` and `go test -p 2`. Keep build outputs
   outside the checkout. Do not start a development proxy with real auth data.
3. Commit any resolved changes, push `main` without force, and record its full
   commit SHA. Inspect `.github/workflows/docker-image.yml` at that revision.
   Find the workflow run for that exact SHA and wait for successful completion,
   for example with `gh run watch <run-id> --exit-status` against the fork.
   If no image exists for an unchanged commit, use the workflow's supported
   manual dispatch rather than making an empty commit.
4. Resolve the published multi-architecture digest for that SHA in
   `ghcr.io/daddodev/cliproxyapi`. The current workflow publishes a
   `sha-<full-commit>` tag; verify the current workflow before relying on its
   naming. Inspect the image metadata and platform manifests to confirm source
   revision and support for the target nodes. A successful build, a mutable
   `latest` tag, or an older successful workflow alone is not deployment proof.

## Deploy through Flux

1. In the clean Flux checkout, edit only
   `clusters/home/ai/cliproxyapi/deployment.yml`. Pin both the init container
   and application container to the same published index digest, and set
   `cliproxyapi-image-revision` to the proxy's full source SHA. Preserve the
   configuration revision, keys, OAuth files, PVC, and unrelated manifests.
   If the exact digest and revision are already deployed and healthy, verify
   them and skip the no-op commit and rollout.
2. Validate the manifest using the checkout's existing tooling. Inspect the
   diff, explicitly stage only that file, and commit and push it to the Flux
   remote's `main`. Fetch before pushing and reconcile remote changes without
   force. Avoid `update.sh` when it would stage unrelated files with `git add -A`.
3. Announce the rollout before reconciling. The current single-replica
   `Recreate` deployment briefly interrupts proxy requests. From the Flux
   checkout, use its development shell to reconcile:

   ```sh
   nix develop --command flux reconcile kustomization flux-system --with-source
   nix develop --command kubectl -n ai rollout status deployment/cliproxyapi --timeout=10m
   ```

   Manage the rollout through committed manifests, not imperative
   `kubectl apply`, `patch`, `set image`, `delete`, or `rollout restart` commands.

4. Confirm Flux applied the intended Git revision, the Deployment annotation
   matches the source SHA, and both container image references match the pinned
   digest. Check readiness and the running container image ID against the
   appropriate platform manifest of that index. The index and platform digests
   need not be identical.
5. Make an authenticated read-only request to the deployed `/v1/models` endpoint
   and verify a successful response with models. Use the existing persisted
   client key as described in the cluster guide, without printing or logging
   it. Keep keys out of command arguments, captured output, Git, and chat.
   Do not spend tokens on a model generation just to test the update.

The stage is complete only after Git, Flux, the running image, and the API all
match the intended update. On failure, report what was published versus applied
and diagnose with read-only checks. If recovery is needed, restore the previous
digest and source revision through a scoped Git commit and Flux reconciliation,
then verify readiness and the API again. Never reset credential storage.
