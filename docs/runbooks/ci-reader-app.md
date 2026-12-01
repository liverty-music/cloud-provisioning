# CI reader (`liverty-music-ci-reader` App)

A read-only GitHub identity for CI that has to read another repository of the
organization. Today there is one user: the `openspec-checks` job of
`specification`, which clones `backend`, `frontend` and `cloud-provisioning` to
check scenario coverage when a change is archived. Those repositories are public,
so the clone works anonymously; it stops working for one that turns private
([repository-visibility.md](repository-visibility.md)). The job mints a
one-hour token from this App when its secrets exist, and clones anonymously
when they do not.

| | |
|---|---|
| App | `liverty-music-ci-reader` (https://github.com/organizations/liverty-music/settings/apps/liverty-music-ci-reader) |
| Permission | **Contents: Read-only** (plus the implicit Metadata: read), nothing else |
| Installed on | `backend`, `frontend`, `cloud-provisioning` (Only select repositories) |
| Private key lives in | the Actions secrets of `specification`: `CI_READER_APP_ID`, `CI_READER_APP_PRIVATE_KEY`, set by Pulumi from ESC |

## Why a separate App

An App is split by where its private key lives, because whoever holds the key
can mint tokens with all of that App's permissions. A fifth place to hold a key
(the `specification` Actions secrets) gets an App that can only read:

- `liverty-music-ci-bot` holds `Contents: write` and is the bypass actor of the
  `cloud-provisioning:main` ruleset.
- `liverty-music-cluster-bot` holds `Actions: write` and its key lives in the
  cluster; revoking it would also stop ArgoCD's repository credential.
- `liverty-music-pulumi` holds Administration and Secrets write on every
  repository.

A leaked reader key can read what the three repositories contain, which is
everything while they are public, and can be revoked without touching anything
else.

## One-time setup

This is manual: GitHub has no API that creates an App without a person
confirming it on a GitHub page, and the Pulumi GitHub provider cannot choose the
repositories of an App installation with App authentication
([github-app-credentials.md](github-app-credentials.md)).

1. **Your organizations → Settings → Developer settings → GitHub Apps → New
   GitHub App**. Name `liverty-music-ci-reader`; any Homepage URL (for example
   the organization's); uncheck **Webhook → Active**; under **Repository
   permissions** set **Contents: Read-only** and nothing else; **Where can this
   app be installed? → Only on this account**. Create.
2. **Install App → Only select repositories → `backend`, `frontend`,
   `cloud-provisioning`.**
3. On the App's **General** page, note the **App ID** and **Generate a private
   key** (downloads a `.pem`).
4. Store both in Pulumi ESC, prod only (repository secrets belong to one stack):
   ```bash
   printf '%s' "<app-id>" | pulumi env set liverty-music/prod pulumiConfig.github.ciReaderAppId --file - --string
   pulumi env set liverty-music/prod pulumiConfig.github.ciReaderAppPrivateKey \
     --file <path-to-pem> --secret --string
   ```
   Pass the key with `--file`, never as `"$(cat key.pem)"`: the value starts
   with `-----BEGIN`, the CLI parses it as a flag, and the error message prints the
   whole key. Delete the downloaded `.pem` once it is in ESC.
5. Run a prod `pulumi up` (Pulumi Cloud). `src/index.ts` creates the two
   secrets on `specification`; with the ESC keys absent it creates nothing.

## Verify

```bash
# The App holds only what it should.
gh api /apps/liverty-music-ci-reader --jq .permissions
# => {"contents":"read","metadata":"read"}

# The secrets exist (names only).
gh secret list -R liverty-music/specification

# The next pull request that archives a change shows the step
# "Mint a read-only token for the implementing repositories" as successful.
# It is skipped, and the clone is anonymous, on a pull request that archives nothing.
```

## Rotating the private key

1. On the App's settings page, generate a new private key and download it.
2. Set it in ESC with the command above.
3. Run a prod `pulumi up` and check that it succeeds.
4. Delete the old key on the App's settings page, then delete the downloaded `.pem`.

## When another repository must be read

Add it to the App's installation (Only select repositories), and to the
`repositories:` list of the mint step and the clone loop in the `openspec-checks`
job of `specification/.github/workflows/ci.yml`. A repository the App is not
installed on fails the mint step.
