<poly-repo-context repo="cloud-provisioning">
  <responsibilities>GCP, Cloudflare, GitHub and Zitadel resources via Pulumi (TypeScript).
  Kubernetes manifests applied by ArgoCD from Kustomize base/overlays. Stacks: dev, prod.</responsibilities>
</poly-repo-context>

<agent-rules>

## OpenSpec (planning lives in the store)

This repository carries no planning of its own: `openspec/config.yaml` declares `store: openspec-store` (the `liverty-music/specification` repository), so every `openspec` command run here resolves to that store, as the `Using OpenSpec root: openspec-store` banner confirms. The procedure for a change, local and cloud, is the `specification` README "Development workflow"; what binds a session here:

- **Before implementing**, read the change and the affected specs inside the change's `specification` worktree (see below; `openspec show <change>`, `openspec instructions apply --change <change>`, `openspec show <spec-id> --type spec`) and implement against the spec, not against memory.
- **The store must resolve.** Run `openspec doctor` on a fresh machine and at the start of every cloud thread; when the store is not registered, register a `specification` checkout as the README says ("Local setup", "Cloud").
- **A change lives in its own `specification` worktree** (`specification/.claude/worktrees/<change>`). Run its `openspec` commands there without `--store`, and check off `tasks.md` and update `design.md` there, committed. Run from this repository, `openspec` reads the store checkout on `main`, which does not hold the progress of a change in flight; write nothing there. This overrides the `openspec-*` skills and `/opsx` commands, which tell you to keep `--store` on every command.
- **Every PR cites its change**: the `OpenSpec-Change` (or `OpenSpec-Spec`) field and the store commit in the template's OpenSpec Traceability section.
- **The close-out is not run from this repository.** The change's `specification` session closes it out once every implementing PR has merged and the release is confirmed in production (`specification` README "Lifecycle of a change", step 5). Never run `openspec archive` here: through the store pointer it would rewrite the store checkout instead of the change's branch.
- **Checks before a commit**: in a local session the commit hook runs `make lint` and `make test`; do not run them yourself just before committing. Cloud threads run no repository hooks: there, run `make check` before committing. CI is the gate.

## Cross-repo workflow (poly-repo)

This repo is one of four under `liverty-music/`: `specification` (proto schema + OpenSpec store), `backend`, `frontend`, `cloud-provisioning`. Infrastructure here is not gated by the proto release flow (that process lives in the specification repo's AGENTS.md). When a change spans repositories, keep this repo's PR independently mergeable and cite the same OpenSpec change in every PR so reviewers can follow the set.

## Scope of this file

General Pulumi practice comes from the `pulumi` plugin skills enabled in `.claude/settings.json` (`pulumi-best-practices`, `provider-upgrade`, `pulumi-debug-failed-operation`, ...). This file holds only what is specific to this repository; where it disagrees with a skill, this file wins.

## Deployments

- **dev is stopped indefinitely** to save cost (`liverty-music:workloadEnabled: "false"` in `Pulumi.dev.yaml`): its cluster and workloads do not exist. Verify changes in prod with unit tests and read-only checks, and do not plan work that needs dev running.
- **dev**: merging to `main` runs `pulumi up` via Pulumi Cloud Deployments. Agents may also run `pulumi up -s dev` locally after showing the preview and getting the user's approval; the next merge to `main` re-applies `main`, so a branch applied this way is temporary.
- **prod**: agents run `pulumi preview` and read-only state commands only. The user triggers `pulumi up` from the Pulumi Cloud console (https://app.pulumi.com/pannpers/liverty-music/prod/deployments). Write out any `destroy`, `refresh`, `import` or `state` command for the user instead of running it.
- **`fan-web` and `fan-api` releases go live on the pin bump.** Both are plain Deployments that roll with `minReadySeconds: 45`, `maxUnavailable: 0` and drain settings (no Rollout; OpenSpec change `add-prod-preview-release`, design D1). Each also has a candidate lane (`fan-web-candidate`, `fan-api-candidate`) with its own image pin, served on the preview hostname. A GitHub Release bumps both pins; a GitHub **pre-release** bumps only the candidate pin, so the owner can look at it on `https://preview.liverty-music.app` / `https://api.preview.liverty-music.app` before fans get it. Cut a pre-release only for a risky release or when the user asks. Promote (`bump-prod-pin.yml`, `mode: promote`) or abort (`mode: abort`) only when the user says so. See `docs/runbooks/prod-image-tag-pinning.md`, "Preview and promotion".
- **Pull-request previews** run on Pulumi Cloud Deployments, triggered by the `paths` in `src/pulumi-cloud/deployment-settings.ts`. Do not add a GitHub Actions preview or up job (design D6 of `automate-dependency-updates`), and do not add dependency manifests to `paths`.

## Changing Pulumi code

- **Persistent settings live in this program**, whether they belong to GCP, Cloudflare, GitHub, Zitadel or PostHog. This holds even when a plan says "by hand" or an MCP tool could make the change now.
  - Before choosing a manual step, check three places:
    - the providers, including the bridged ones in `sdks/` (for example `sdks/posthog/insight.ts`)
    - the service's REST API
    - the dynamic-resource precedents in `src/zitadel/dynamic/` and `src/posthog/dynamic/`
  - A manual step is right only in four cases, and its runbook says which one applies:
    - the service has no API (Data Studio reports)
    - the API refuses API keys (PostHog `integration:write`)
    - the action happens once (a backfill)
    - the owner has decided to tune the setting by hand because it changes often and review adds little (the Gemini API spend cap, `docs/runbooks/paid-api-limits.md`). Only the owner makes this decision
- **Repository visibility** is set per repository in `src/github/components/organization.ts` (`REPOSITORY_VISIBILITY`). Before changing it, follow `docs/runbooks/repository-visibility.md`.
- Introduce a `ComponentResource` only after working out which resources outside it will need to reference its children. Moving an existing resource under a parent changes its URN and needs `aliases`. `Gcp` in `src/gcp/index.ts` stays a plain class on purpose.
- Resource names are kebab-case. Regions and zones come from `src/gcp/region.ts`.
- **Provider upgrades** (the Renovate `pulumi` group, which never automerges and is not previewed by Pulumi Cloud): run the `provider-upgrade` skill on the Renovate branch against both stacks, and post its Upgrade Summary as a comment on that pull request instead of opening a new one. A preview of `main` is not empty: compare against the baseline table in "A Pulumi preview reports resource changes" (`liverty-music/.github` `renovate-runbook.md`) before attributing a diff to the upgrade. Run `pulumi preview --diff` without `--refresh` as well: Pulumi Cloud does not refresh, so only that preview shows what it will plan (a green `--refresh` preview hid the forceNew replace of #727, which failed every prod preview until #815).

## Configuration and secrets

- Stacks import the ESC environments `liverty-music/dev` and `liverty-music/prod`, which both import `liverty-music/common`. ESC `pulumiConfig.<key>` is the config key `liverty-music:<key>`.
- Set an environment-specific value with `pulumi env set liverty-music/<env> pulumiConfig.<key> --file <path|-> [--secret --string]`. Never use `pulumi config set --secret` (it writes to the stack file), and never pass a value as an argument: it lands in shell history, and a value starting with `-` (a PEM key) is parsed as a flag and echoed in the error.

## Before you act on

- **`pulumi state delete --target-dependents`, or recovery from a state cascade**: read `docs/runbooks/pulumi-state-recovery.md` first. The blast radius follows all transitive dependents, not just a component's subtree; one incident removed 87 resources instead of ~9.
- **Changes under `k8s/`**: follow `k8s/AGENTS.md`.

</agent-rules>
