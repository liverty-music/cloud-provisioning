# Runbook: PostHog keys

Which PostHog keys exist, where each is stored, and how to rotate them. PostHog
is the EU Cloud project `190464` ("liverty-music-prod").

## The keys

Personal API keys belong to the owner's PostHog account and are labelled
`<who uses it>-<what for>-<YYYYMMDD>`, so the list in PostHog says what breaks
when one is deleted.

| Label | Scopes | Used by | ESC `liverty-music/prod` key | Details |
| --- | --- | --- | --- | --- |
| `frontend-sourcemap-upload-<YYYYMMDD>` | Source map upload preset | the frontend's CI build | `posthogSourcemapApiKey` | [frontend-error-tracking.md](frontend-error-tracking.md#the-upload-key) |
| `pulumi-posthog-management-<YYYYMMDD>` | see its section | the prod Pulumi program | `posthogManagementApiKey` | [frontend-error-tracking.md](frontend-error-tracking.md#the-management-key) |
| `pulumi-posthog-proxy-<YYYYMMDD>` | Organization: Write | the prod Pulumi program (reverse proxy) | `posthogOrganizationApiKey` | [posthog-project-settings.md](posthog-project-settings.md#the-organization-key) |
| `specification-analytics-drift-<YYYYMMDD>` | Query: Read | the weekly `analytics-drift` workflow of `specification` | `posthogQueryApiKey` | [below](#the-query-key) |

The **project token** (`phc_…`) is not a secret: it ships in the fan app's
bundle. It is written in the ConfigMaps ([below](#the-project-token)).

## The query key

The `analytics-drift` workflow compares the events production PostHog received
with `specification` `docs/analytics/event-catalog.md` every Monday and keeps
one issue labelled `analytics-drift`. It reads PostHog with this key, which can
query events and change nothing.

### Issue and store

1. In PostHog EU, [Account → Personal API keys](https://eu.posthog.com/settings/user-api-keys)
   → **Create personal API key**:
   - **Label:** `specification-analytics-drift-<YYYYMMDD>`.
   - **Organization & project access:** project `190464` only.
   - **Scopes:** **Query: Read** only.

   Copy the value; PostHog does not show it again.
2. Store it in ESC through stdin, so it never appears in shell history or a
   process list. `tr` drops the line break that pressing Enter after the paste
   adds.

   ```sh
   tr -d '\r\n' | pulumi env set liverty-music/prod \
     pulumiConfig.posthogQueryApiKey --file - --secret --string
   # paste the key, press Enter, then Ctrl-D
   ```

3. Run `pulumi up` on the prod stack from the Pulumi Cloud console. It writes
   the Actions secret `POSTHOG_PERSONAL_API_KEY` of `liverty-music/specification`.
4. Check that the secret is there and the workflow succeeds:

   ```sh
   gh secret list --repo liverty-music/specification
   ```

   ```sh
   gh workflow run analytics-drift.yml --repo liverty-music/specification
   ```

## Rotate

Rotate the personal API keys every 6 months, when one may have leaked, or when
its owner leaves.

1. Issue a new key as its section says, with today's date in the label. Leave
   the old one active.
2. Store it under the same ESC key and run the prod `pulumi up`.
3. Run the check of its section.
4. Delete the old key in PostHog.

If the check fails, the old key still works: store it again, or issue another,
before deleting anything.

## The project token

Reset it only if events are being sent to the project by someone else. Resetting
is in PostHog's project settings. Put the new token in every place below in one
pull request:

- `k8s/namespaces/frontend/overlays/{prod,dev}/fan-web-configmap.yaml`
  (`posthogProjectKey`)
- `k8s/namespaces/backend/overlays/{prod,dev}/event-consumer/configmap.env`
  (`POSTHOG_PROJECT_API_KEY`)
- `k8s/namespaces/backend/overlays/{prod,dev}/workflow-worker/configmap.env`
  (`POSTHOG_PROJECT_API_KEY`)
- `k8s/namespaces/backend/overlays/{prod,dev}/cronjob/sales-phase-discovery/configmap.env`
  (`POSTHOG_PROJECT_API_KEY`)

dev uses its own project's token. After ArgoCD syncs, restart the backend
Deployments that read it, and check that new events arrive in PostHog's
Activity page.
