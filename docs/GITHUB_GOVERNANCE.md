# GitHub governance

Last checked: 2026-11-30. This page records what is configured, what is blocked,
and the exact owner steps. It does not claim that protections are enabled.

## Current state

| Control | Status | Evidence |
| --- | --- | --- |
| CI on `main` | PASS | CI run 46420410204 and Security run 46420410164 succeeded on `55bf153` (2026-11-30), including the 157-test contract suite; earlier green runs 46410992127/46410992116 on `43349d1` |
| Workflow action pinning | PASS | Every `uses:` in `.github/workflows` resolves to a 40-character commit SHA (checked 2026-11-30). `.github/dependabot.yml` opens one grouped `github-actions` update PR weekly so pins do not age silently |
| Dependency review | PASS (PR [#6](https://github.com/Win-Pay/W-Pay/pull/6)) | `actions/dependency-review-action` cannot run because the dependency graph has no manifests for this pnpm workspace (see below). The job calls the pinned `google/osv-scanner-action` v2.7.1 PR workflow (`32d3cd4`), which scanned `pnpm-lock.yaml` and `packages/contracts/Cargo.lock` on both the base and head revisions and uploaded SARIF in run [46420474061](https://github.com/Win-Pay/W-Pay/actions/runs/46420474061) |
| CodeQL, Trivy, Gitleaks, dependency audit | Configured | `.github/workflows/security.yml`; green in run 46406023987 |
| Branch protection on `main` | **BLOCKED** | `GET /repos/Win-Pay/W-Pay/branches/main/protection` returns `403 Resource not accessible by integration` with the current token (rechecked 2026-11-30) |
| Force-push / deletion protection | **NOT VERIFIED** | Requires the same branch-protection API/UI access |
| Required reviews / conversation resolution | **NOT VERIFIED** | Same |
| Required signed commits | **NOT CONFIGURED/VERIFIED** | No signed-commit evidence in this workspace |
| `production` environment | Exists, unprotected | API reports `protection_rules: []`, `can_admins_bypass: true`, no deployment branch policy |
| Production secrets | **BLOCKED** | Environment secret names return `403` with the current token; scheduled backup run 46409755454 (`70bacfe`, 2026-11-30) failed for the same reason: `DATABASE_URL` and `BACKUP_GPG_PASSPHRASE` are absent |
| Contributor issues | PASS | Genuine scoped issues [#1](https://github.com/Win-Pay/W-Pay/issues/1), [#2](https://github.com/Win-Pay/W-Pay/issues/2), [#3](https://github.com/Win-Pay/W-Pay/issues/3) opened; no synthetic activity |
| Freighter E2E workflow | Configured, manual only | `.github/workflows/freighter-e2e.yml` (`workflow_dispatch`); downloads the official extension, uses a runtime-generated Friendbot wallet, uploads sanitized evidence. Dispatch returns `403` with the current token, so the suite was run locally on 2026-11-23 and passed 5/5 |

The token used here has repository admin permissions in the API response but is
not granted the branch-protection or environment-secret scopes. Do not treat the
repository admin flag as proof that protections are enabled.

## Required checks

Use the job names that GitHub reports, not workflow names:

- `Soroban contracts`
- `Rust dependency audit`
- `TypeScript workspace`
- `Browser wallet flow`
- `k6 load test`
- `Container build (api, infra/docker/api.Dockerfile)`
- `Container build (indexer, infra/docker/indexer.Dockerfile)`
- `Gitleaks`
- `CodeQL (javascript-typescript)`
- `Dependency audit`
- `Trivy filesystem scan`

Dependency review runs only on pull requests. Do not add it as a required check
for pushes; it would never report.

`actions/dependency-review-action` cannot diff this repository: GraphQL reports
`dependencyGraphManifests.totalCount = 0` (the SBOM endpoint returns `404`), and
GitHub lists pnpm Dependabot graph jobs and automatic dependency submission as
unsupported for pnpm workspaces. The `Dependency review` job therefore delegates
to `google/osv-scanner-action` v2.7.1, pinned to commit
`32d3cd482bdadfb38b186c0ad1b031902d55d932`. That reusable workflow scans the
base and head revisions of the pull request with OSV-Scanner and fails the job
when the head introduces a vulnerability the base did not have (existing
findings are reported but do not block, matching dependency-review semantics).
It reads the lockfiles directly, so it does not depend on the dependency graph.

The scan covers `pnpm-lock.yaml` and `packages/contracts/Cargo.lock`. If a new
lockfile is added, add it to `scan-args` in
`.github/workflows/dependency-review.yml`; otherwise that ecosystem would be
silently unscanned. The push-time `Dependency audit`
(`pnpm audit --prod --audit-level=high`) and the Rust audit remain the operative
gates on `main`. If the owner later enables a working dependency graph for pnpm,
the original action can be restored; until then this is the supported
alternative rather than a skipped or silently green check.

### Dependency review validation

The workflow is exercised by pull requests, not pushes. PR
[#6](https://github.com/Win-Pay/W-Pay/pull/6) ran it on the change that
introduced it: run
[46420474061](https://github.com/Win-Pay/W-Pay/actions/runs/46420474061)
completed both base and head scans, ran the reporter, and uploaded the SARIF
file to code scanning. All 15 checks on that PR completed successfully,
including `Dependency review / osv-scan`. The job fails when a scan does not
produce results, so a green `Dependency review` check means both revisions were
scanned and compared.

## Action pinning

Third-party actions are referenced by immutable commit SHA with the original tag
in a trailing comment (`uses: actions/checkout@<sha> # v4`). To add or bump one:

```bash
# Resolve the tag to the commit it points at (dereference annotated tags).
gh api repos/actions/checkout/git/ref/tags/v4 --jq '.object | .type, .sha'
```

Use the 40-character commit SHA, not an annotated tag object SHA. Then run a
workflow to confirm it still starts; no permission is needed to update a
workflow file, but the change must pass the same required checks as any other
commit. Dependabot's grouped `github-actions` PR is the routine update path.

`dtolnay/rust-toolchain` derives the toolchain name from the ref after `@`, so a
pinned SHA needs an explicit `with: toolchain: stable`; the CI workflow sets it.

## Owner runbook: protect `main`

Requires a token with **Administration: read and write** on the repository
(a classic PAT with `repo` + admin rights, or a GitHub App with the equivalent
permission). The commands below were **not** executed here.

```bash
cat > /tmp/wpay-main-protection.json <<'JSON'
{
  "required_status_checks": {
    "strict": true,
    "contexts": [
      "Soroban contracts",
      "Rust dependency audit",
      "TypeScript workspace",
      "Browser wallet flow",
      "k6 load test",
      "Container build (api, infra/docker/api.Dockerfile)",
      "Container build (indexer, infra/docker/indexer.Dockerfile)",
      "Gitleaks",
      "CodeQL (javascript-typescript)",
      "Dependency audit",
      "Trivy filesystem scan"
    ]
  },
  "enforce_admins": true,
  "required_pull_request_reviews": {
    "dismiss_stale_reviews": true,
    "require_code_owner_reviews": false,
    "required_approving_review_count": 1,
    "require_last_push_approval": true
  },
  "restrictions": null,
  "required_linear_history": true,
  "allow_force_pushes": false,
  "allow_deletions": false,
  "required_conversation_resolution": true
}
JSON
gh api -X PUT repos/Win-Pay/W-Pay/branches/main/protection \
  --input /tmp/wpay-main-protection.json
```

Then verify:

```bash
gh api repos/Win-Pay/W-Pay/branches/main/protection \
  --jq '{enforce_admins: .enforce_admins.enabled, force: .allow_force_pushes.enabled, deletions: .allow_deletions.enabled, checks: .required_status_checks.contexts}'
```

If signed commits are required, enable **Require signed commits** in the same
settings page and confirm every contributor has a signing key configured. Do not
turn it on without warning contributors first.

## Owner runbook: protect `production`

The environment exists but is unprotected. In **Settings > Environments >
production**:

1. Add required reviewers (the repository owner plus one other person where
   available).
2. Set **Deployment branches and tags** to `main` only.
3. Disable admin bypass if the plan permits it.
4. Add `DATABASE_URL` and `BACKUP_GPG_PASSPHRASE` as environment secrets with
   `gh secret set ... --env production` (prompts without echoing).
5. Run `gh workflow run backup.yml --ref main` and require all jobs to pass
   before marking production backup PASS.

The current token cannot read or write these secrets; see
[DISASTER_RECOVERY.md](DISASTER_RECOVERY.md#enabling-production-backups) for the
full acceptance criteria.

## Contributor readiness

- The scoped backlog is [CONTRIBUTOR_ISSUES.md](CONTRIBUTOR_ISSUES.md); issues
  #1–#3 are the currently filed subset.
- Issue and pull-request templates exist under `.github/`.
- CI must be green before merge once protection is enabled.
- Do not open issues, comments or commits solely to produce Drips Wave activity.
  Evidence must correspond to real work.

## Verification commands

```bash
gh run list --workflow=ci.yml --limit 3
gh run list --workflow=security.yml --limit 3
gh api repos/Win-Pay/W-Pay/branches/main/protection
gh api repos/Win-Pay/W-Pay/environments/production
gh issue list --state open
```

Record the date, run ids and exact output in the engineering report after any
change. A green CI run does not prove branch protection, and an unprotected
environment does not prove secrets are absent or present.
