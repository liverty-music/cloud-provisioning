import * as pulumi from '@pulumi/pulumi'
import { SupportEmailRouting } from './cloudflare/components/support-email-routing.js'
import type { CloudflareConfig } from './cloudflare/config.js'
import type { Environment } from './config.js'
import type { GcpConfig } from './gcp/components/project.js'
import { Gcp } from './gcp/index.js'
import {
	type BufConfig,
	type GitHubConfig,
	GitHubOrganizationComponent,
	GitHubRepositoryComponent,
	RepositoryName,
} from './github/index.js'
import { ErrorTracking } from './posthog/components/error-tracking.js'
import { ProductAnalytics } from './posthog/components/product-analytics.js'
import { WarehouseExport } from './posthog/components/warehouse-export.js'
import { DeploymentSettingsComponent } from './pulumi-cloud/index.js'
import {
	StripeBillingPortalConfiguration,
	StripePaymentMethodDomain,
	StripePaymentMethodPreferences,
	StripeProduct,
	StripeRecurringPrice,
	StripeWebhookEndpoint,
} from './stripe/dynamic/index.js'
import {
	followPlanPaidTiers,
	followPlanProductName,
	planScreenUrl,
} from './stripe/follow-plan.js'
import { stripeWebhookEvents } from './stripe/webhook-events.js'
import { SecretsComponent, Zitadel } from './zitadel/index.js'

const brandId = 'liverty-music'
const displayName = 'Liverty Music'

const config = new pulumi.Config('liverty-music')
const githubConfig = config.requireObject('github') as GitHubConfig
const gcpConfig = config.requireObject('gcp') as GcpConfig
const fanartTvApiKey = config.getSecret('fanartTvApiKey')
// PostHog Cloud EU public project API key, sourced via `esc env set
// liverty-music/<env> pulumiConfig.posthogProjectApiKey "phc_..." --secret`.
// Conditionally seeds a GSM secret read by the backend analytics-consumer
// via ESO. When unset, the backend's nil-client mode logs and acks each
// USER.created event without forwarding (local-dev convention).
const posthogProjectApiKey = config.getSecret('posthogProjectApiKey')
// Gemini API direct backend key for the concert searcher workload. REQUIRED
// post-#303: the two-step grounded-extract pipeline needs URLContext +
// TimeRangeFilter, which Vertex AI does not support. `gemini.NewConcertSearcher`
// fails fast when the env var is empty, so this secret SHALL be set in every
// stack where the backend workload runs (dev / prod).
const geminiSearchApiKey = config.getSecret('geminiSearchApiKey')
// Pocket Sign (PocketSign Stamp/Verify) Bearer token for the fan-api identity verification flow
// (spec: identity-verification), sourced via `esc env set liverty-music/<env>
// pulumiConfig.pocketSignToken "sk_..." --secret`. MVP DECISION: every env,
// INCLUDING prod, uses the FREE mock/sandbox token (verify.mock.p8n.app) — the
// paid 加盟契約 + Liverty Music's prod account at Pocket Sign are POST-MVP.
// Conditionally seeds a GSM secret read by fan-api via ESO; when unset the
// backend falls back to StubVerifier (UNAVAILABLE), so verification is simply unavailable rather than broken.
const pocketSignToken = config.getSecret('pocketSignToken')
// Stripe secret key for the lottery ticketing flow (④). For the current
// milestone this is a **test-mode** key (`sk_test_…`) so prod runs the lottery
// end-to-end with no real charges; the live-mode/Connect launch is deferred.
// Sourced via `esc env set liverty-music/<env> pulumiConfig.stripeSecretKey
// "sk_test_…" --secret`. When unset, the backend uses NoopAuthorizationPort and
// Apply returns Unavailable (local-dev convention). Consumed as STRIPE_SECRET_KEY
// by the fan-api deployment via the ESO ExternalSecret (added in a follow-up PR,
// AFTER this GSM secret exists — ESO fails the whole bundle on a missing key).
const stripeSecretKey = config.getSecret('stripeSecretKey')
// Stripe sandbox (test-mode) secret key for the backend's opt-in sandbox E2E
// (`make test-stripe-e2e`) when run in CI. Distinct from `stripeSecretKey` (the
// fan-api runtime key): this is the dedicated `ci` sandbox's `sk_test_…`, exposed
// as the repo-level Actions secret STRIPE_TEST_SECRET_KEY on the backend repo
// (managed in the prod stack only — repo-level secrets are singular per repo).
// Sourced via `esc env set liverty-music/prod pulumiConfig.stripeTestSecretKey
// "sk_test_…" --secret`. When unset, the secret is simply not created and the
// E2E job stays skipped.
const stripeTestSecretKey = config.getSecret('stripeTestSecretKey')
// PostHog personal API key the frontend's image build uses to upload source
// maps to Error Tracking (OpenSpec `capture-client-errors`, design D7), scoped
// to the prod project (190464) with the "Source map upload" preset
// (`error_tracking:write`, `organization:read`). A personal key is a workaround
// until PostHog's project secret API keys accept that scope (see the runbook's
// exit condition). Exposed as the repo-level Actions secret
// POSTHOG_SOURCEMAP_API_KEY on the frontend repo; repo-level and managed in the
// prod stack only, like STRIPE_TEST_SECRET_KEY, because the key belongs to the
// prod PostHog project while the image build runs in the `dev` environment.
// Sourced via `pulumi env set liverty-music/prod
// pulumiConfig.posthogSourcemapApiKey --file - --secret --string`. When unset,
// the secret is not created and the build uploads nothing. See
// docs/runbooks/frontend-error-tracking.md.
const posthogSourcemapApiKey = config.getSecret('posthogSourcemapApiKey')
// PostHog personal API key the weekly `analytics-drift` workflow of the
// specification repository reads production events with (OpenSpec change
// `prepare-fan-web-for-public-launch`): the "Query Read" scope only, limited to
// project 190464. Exposed as the repo-level Actions secret
// POSTHOG_PERSONAL_API_KEY there, in the prod stack only, like the keys above.
// Sourced via `pulumi env set liverty-music/prod
// pulumiConfig.posthogQueryApiKey --file - --secret --string`. When unset, the
// secret is not created and the workflow fails, naming it.
const posthogQueryApiKey = config.getSecret('posthogQueryApiKey')
// PostHog personal API key this program manages the prod PostHog project's
// error-tracking alerts, settings, insights and BigQuery exports with
// (`hog_function:write`, `project:write`, `insight:write`,
// `integration:read`, `batch_export:write`, limited to project 190464). Separate from
// posthogSourcemapApiKey, which a CI build holds and which must not be able to
// change alerts. Personal for the same reason: PostHog's project secret API
// keys accept neither scope yet. Sourced via `pulumi env set liverty-music/prod
// pulumiConfig.posthogManagementApiKey --file - --secret --string`. When
// unset, no PostHog resource is managed.
const posthogManagementApiKey = config.getSecret('posthogManagementApiKey')
// PostHog personal API key for the organization-scoped managed reverse proxy
// record, the one resource a project-scoped key cannot reach: not limited to a
// project, `organization:write` only. Sourced via `pulumi env set
// liverty-music/prod pulumiConfig.posthogOrganizationApiKey --file - --secret
// --string`. When unset, no proxy is managed. See
// docs/runbooks/posthog-project-settings.md.
const posthogOrganizationApiKey = config.getSecret('posthogOrganizationApiKey')
// Restricted Stripe key used ONLY to register the webhook endpoint below.
// Stripe recommends restricted keys over secret keys; this one should carry
// `Webhook Endpoints: write` and nothing else, so a compromised Pulumi run
// cannot reach payments, refunds, transfers or customer data. Sourced via
// `esc env set liverty-music/prod pulumiConfig.stripeWebhookAdminKey
// "rk_test_…" --secret`. A test-mode key: the prod stack points at the
// `pannpers.dev sandbox` preprod account, not a livemode one. When unset, no
// endpoint is registered and the backend handler fails closed (503).
// Switching to live keys: docs/runbooks/stripe-livemode-cutover.md.
const stripeWebhookAdminKey = config.getSecret('stripeWebhookAdminKey')
const bufConfig = config.requireObject('buf') as BufConfig
const cloudflareConfig = config.getObject('cloudflare') as CloudflareConfig
const postmarkConfig = config.requireObject(
	'postmark',
) as import('./gcp/components/network.js').PostmarkDnsConfig & {
	serverApiToken: string
}

// Google OAuth 2.0 Web Application client credentials for the admin
// Google IdP that gates Zitadel Admin Console sign-in. Set per-env via
// ESC: `pulumiConfig.zitadel.googleAdminIdp.clientId` (plaintext) and
// `pulumiConfig.zitadel.googleAdminIdp.clientSecret` (encrypted).
// See OpenSpec change `add-zitadel-console-admin-via-google-idp`.
//
// Read via the project-level config (matching the existing pattern
// `config.requireObject('postmark')`) — `pulumi.Config()` defaults to the
// `liverty-music` project namespace. A `pulumi.Config('zitadel')` would
// look in the unrelated `zitadel:` provider namespace and fail.
const zitadelConfig = config.requireSecretObject<{
	googleAdminIdp: { clientId: string; clientSecret: string }
	adminGoogleSubs: { pannpers: string }
	e2eTestUser: { password: string }
}>('zitadel')

const env = pulumi.getStack() as Environment

// Stripe webhook endpoint for the settlement/payout flow
// (ticket-settlement-and-payout §5.1). Registering it here rather than in the
// Dashboard means the `whsec_…` signing secret never has to be copied between
// two consoles: Stripe returns it in the creation response, and it flows
// straight into the GSM secret ESO syncs to the backend as
// STRIPE_WEBHOOK_SIGNING_SECRET. The subscribed event list is reviewable here
// instead of living in Dashboard state.
//
// Registered in every stack whose ESC sets `stripeWebhookAdminKey`. The backend
// refuses to start outside local without STRIPE_WEBHOOK_SIGNING_SECRET, so each
// deployed environment needs its own endpoint: prod points at the
// `pannpers.dev sandbox` preprod Stripe account, dev at the `dev` sandbox. No
// livemode account is involved.
//
// NOTE: destroying this resource deletes the endpoint at Stripe and stops
// delivery of the dispute/refund events the settlement flow depends on. Treat
// removing it — or renaming it such that its URN changes — as a production change.

// Being replaced by the official Stripe provider (OpenSpec change
// `adopt-official-stripe-provider`). `retainOnDelete` makes Pulumi forget these
// entries without calling Stripe when the next change removes them; without it,
// that removal would archive the follow plan Product and deactivate the billing
// page configuration the new resources take over.
const retainedStripeResource: pulumi.CustomResourceOptions = {
	retainOnDelete: true,
}

const stripeWebhookUrl =
	env === 'prod'
		? 'https://api.liverty-music.app/stripe-webhook'
		: `https://api.${env}.liverty-music.app/stripe-webhook`
const stripeWebhookEndpoint = stripeWebhookAdminKey
	? new StripeWebhookEndpoint(
			'stripe-webhook-endpoint',
			{
				apiKey: stripeWebhookAdminKey,
				url: stripeWebhookUrl,
				description:
					'Liverty Music — completed card authentications and charges, transfer, payout, refund, dispute and follow plan subscription events',
				enabledEvents: stripeWebhookEvents,
			},
			// protect is off only while the endpoint moves to the official
			// provider: protect would stop Pulumi from dropping this entry, and
			// retainOnDelete keeps the endpoint at Stripe. The new resource sets
			// protect again.
			{ ...retainedStripeResource, protect: false },
		)
	: undefined

// Payment method domain for the fan web app, so the Payment Element shows Apple
// Pay and Google Pay on the lottery entry and checkout screens. Stripe hides
// both wallet buttons on an unregistered domain without any error, and each
// Stripe account (each sandbox, live mode) needs its own registration.
// Registered with `stripeSecretKey`: Stripe does not offer this permission to
// restricted keys, so the webhook admin key cannot do it.
//
// Prod only. The dev stack's `stripeSecretKey` is a restricted key (`rk_test_…`)
// and cannot register a domain, and the dev fan web app is stopped. Register
// dev's domain here with a secret key when dev runs again.
const stripePaymentMethodDomain =
	env === 'prod' && stripeSecretKey
		? new StripePaymentMethodDomain(
				'stripe-payment-method-domain-fan-web',
				{
					apiKey: stripeSecretKey,
					domainName: 'liverty-music.app',
				},
				retainedStripeResource,
			)
		: undefined
export const stripeApplePayStatus = stripePaymentMethodDomain?.applePayStatus
export const stripeGooglePayStatus = stripePaymentMethodDomain?.googlePayStatus

// The wallets must also be on in the account's default payment method
// configuration: the PaymentIntents use `automatic_payment_methods`, which offer
// only the methods turned on there, and Google Pay is off on a new account.
// Prod only, for the same restricted-key reason as the domain above.
const stripeWalletPreferences =
	env === 'prod' && stripeSecretKey
		? new StripePaymentMethodPreferences(
				'stripe-wallet-payment-methods',
				{
					apiKey: stripeSecretKey,
					preferences: { apple_pay: 'on', google_pay: 'on' },
				},
				retainedStripeResource,
			)
		: undefined
export const stripeWalletAvailability = stripeWalletPreferences?.available

// Follow plans (OpenSpec change `cap-follows-with-fan-plans`): the Product, the
// monthly Prices of the paid tiers and the billing page configuration. Their
// ids go to the backend's ConfigMap (STRIPE_FOLLOW_PLAN_*), which refuses to
// start without them or when a Price differs from its tier table.
//
// Prod only, with `stripeSecretKey`, for the same reason as the wallet
// settings above: the webhook admin key may write only webhook endpoints, and
// the dev stack's `stripeSecretKey` is a restricted key that cannot write
// Products, Prices or Billing Portal configurations. When dev runs again,
// create them there with a secret key and set the dev ConfigMap ids
// (docs/runbooks/stripe-follow-plans.md).
const followPlanApiKey = env === 'prod' ? stripeSecretKey : undefined
const followPlanProduct = followPlanApiKey
	? new StripeProduct(
			'stripe-follow-plan-product',
			{
				apiKey: followPlanApiKey,
				name: followPlanProductName,
			},
			retainedStripeResource,
		)
	: undefined
export const stripeFollowPlanPriceIds = followPlanProduct
	? Object.fromEntries(
			followPlanPaidTiers.map(
				({ tier, backendTier, resourceName, unitAmount }) => [
					tier,
					new StripeRecurringPrice(
						resourceName,
						{
							apiKey: followPlanApiKey as pulumi.Output<string>,
							productId: followPlanProduct.productId,
							unitAmount,
							currency: 'jpy',
							interval: 'month',
							taxBehavior: 'inclusive',
							nickname: tier,
							followPlanTier: backendTier,
						},
						retainedStripeResource,
					).priceId,
				],
			),
		)
	: undefined
export const stripeFollowPlanBillingPortalConfigurationId = followPlanApiKey
	? new StripeBillingPortalConfiguration(
			'stripe-follow-plan-billing-portal',
			{
				apiKey: followPlanApiKey,
				name: 'Follow plan: card and receipts only',
				defaultReturnUrl: planScreenUrl(env),
			},
			retainedStripeResource,
		).configurationId
	: undefined

// Consumed as STRIPE_WEBHOOK_SIGNING_SECRET by the fan-api deployment via the
// ESO ExternalSecret (GSM secret id `stripe-webhook-signing-secret`).
const stripeWebhookSigningSecret = stripeWebhookEndpoint?.signingSecret

// Workload tier gate. When false (dev shutdown mode), skip the
// in-cluster Zitadel orchestrator, GSM bootstrap secret shells, and
// (inside `Gcp`) GKE + Cloud SQL + Monitoring. Defaults to `true` so
// prod and active dev need no extra config. See
// docs/runbooks/dev-shutdown-restart.md.
//
// The flag is **dev-only** — a `workloadEnabled: "false"` accidentally
// committed to `Pulumi.prod.yaml`, leaked via ESC, or introduced by
// PR drift would otherwise turn this cost-shutdown switch into a prod
// destruction button. Fail loudly at the program-construct phase so
// the misconfiguration is impossible to apply silently (the
// `pulumi up` job will abort before computing any resource diff).
// Disabling prod requires a deliberate code change, not a config flip.
const workloadEnabled = config.getBoolean('workloadEnabled') ?? true

// Cloud SQL availability tier. Default `ZONAL` so new stacks land in the
// cost-priority configuration; promote to `REGIONAL` per stack by setting
// `liverty-music:postgresAvailabilityType: REGIONAL` in `Pulumi.<env>.yaml`
// once an HA SLA is required. See the `database` capability spec for the
// staged-rollout policy and the `prod-cost-optimization` change for the
// motivation. Validation is intentionally narrow (string literal pair) so
// a typo fails at program-construct time, not at Cloud SQL API time.
const postgresAvailabilityTypeRaw =
	config.get('postgresAvailabilityType') ?? 'ZONAL'
if (
	postgresAvailabilityTypeRaw !== 'ZONAL' &&
	postgresAvailabilityTypeRaw !== 'REGIONAL'
) {
	throw new Error(
		`liverty-music:postgresAvailabilityType must be 'ZONAL' or 'REGIONAL', ` +
			`got '${postgresAvailabilityTypeRaw}'.`,
	)
}
const postgresAvailabilityType = postgresAvailabilityTypeRaw as
	| 'ZONAL'
	| 'REGIONAL'
// Allow-list rather than block-list: any stack other than `dev`
// (today `prod`; tomorrow `staging` if added to `Environment`) is
// implicitly off-limits to the shutdown switch. Adding a new
// shut-down-capable env requires deliberately listing it here.
if (env !== 'dev' && !workloadEnabled) {
	throw new Error(
		`workloadEnabled=false is forbidden in the '${env}' stack. ` +
			'This flag is a dev-only cost-shutdown switch — see ' +
			'docs/runbooks/dev-shutdown-restart.md. To disable a non-dev ' +
			'workload tier, make a deliberate code change rather than ' +
			'flipping this flag.',
	)
}

// 1. GitHub Organization Configuration (Prod Only)
if (env === 'prod') {
	new GitHubOrganizationComponent({
		brandId,
		displayName,
		githubConfig: {
			...githubConfig,
			geminiApiKey: gcpConfig.geminiApiKey,
			anthropicApiKey: githubConfig.anthropicApiKey,
		},
		bufConfig,
	})
}

// 4. Zitadel Identity (self-hosted, all envs).
// Single unified `Zitadel` class per `refactor-unify-env-dispatch`. The
// admin SA JWT is read from GSM `zitadel-machine-key-for-pulumi-admin`
// (populated once by the in-cluster `bootstrap-uploader` sidecar on
// first-instance Zitadel boot) inside the class. Its credentials (e.g.
// `zitadelMachineKey`) flow through `Gcp` for all envs to create the
// corresponding GSM Secrets in the standard
// `KubernetesComponent.secrets` / `esoOnlySecrets` paths.
// Skipped when `workloadEnabled=false`: the Zitadel orchestrator talks
// to the in-cluster Zitadel API which is unreachable while the cluster
// is destroyed (dev shutdown mode).
const zitadel = workloadEnabled
	? new Zitadel('liverty-music', {
			env,
			gcpProjectId: `${brandId}-${env}`,
			postmarkServerApiToken: postmarkConfig.serverApiToken,
			// `zitadelConfig` is `pulumi.Output<{ googleAdminIdp: ... }>` because
			// `requireSecretObject` marks the entire object as secret. Derived
			// values are therefore secret-marked Outputs in Pulumi state.
			googleAdminIdpClientId: zitadelConfig.apply(
				(z) => z.googleAdminIdp.clientId,
			),
			googleAdminIdpClientSecret: zitadelConfig.apply(
				(z) => z.googleAdminIdp.clientSecret,
			),
			pannpersGoogleSub: zitadelConfig.apply(
				(z) => z.adminGoogleSubs.pannpers,
			),
			// E2E test user password (ESC `pulumiConfig.zitadel.e2eTestUser`,
			// seeded in every environment).
			e2eTestUserPassword: zitadelConfig.apply(
				(z) => z.e2eTestUser.password,
			),
		})
	: undefined
const zitadelMachineKey = zitadel?.machineKeyDetails
const zitadelOrganizerProvisionerKey = zitadel?.organizerProvisionerKeyDetails
const zitadelFanPasskeyRecoveryKey = zitadel?.fanPasskeyRecoveryKeyDetails
const zitadelIntrospectionKeys = zitadel?.introspectionKeyDetails

// 2. GCP Infrastructure (All Environments)
const gcp = new Gcp({
	brandId,
	displayName,
	environment: env,
	gcpConfig,
	fanartTvApiKey,
	posthogProjectApiKey,
	geminiSearchApiKey,
	pocketSignToken,
	stripeSecretKey,
	postmarkServerToken: postmarkConfig.serverApiToken,
	stripeWebhookSigningSecret,
	cloudflareConfig,
	postmarkConfig,
	zitadelMachineKey,
	zitadelEnabled: zitadel !== undefined,
	signinProbe: zitadel && {
		clientId: zitadel.signinProbe.clientId,
		clientSecret: zitadel.signinProbe.clientSecret,
	},
	zitadelOrganizerProvisionerKey,
	zitadelFanPasskeyRecoveryKey,
	zitadelIntrospectionKeys,
	// HMAC signing key Zitadel generated for the login-event Target
	// (PAYLOAD_TYPE_JSON). Plumbed to the backend as GSM secret
	// `webhook-login-event-signing-key` so the login-event handler can verify
	// the `ZITADEL-Signature` header. Present only when the Zitadel workload is
	// provisioned; JSON targets always return a signingKey.
	loginEventSigningKey: zitadel?.actionsV2.loginEventTarget.signingKey.apply(
		(key) => {
			if (!key) {
				throw new Error(
					'login-event Target signingKey missing — expected for PAYLOAD_TYPE_JSON',
				)
			}
			return key
		},
	),
	// HMAC signing key Zitadel generated for the passkey-event Target
	// (PAYLOAD_TYPE_JSON), plumbed to fan-api as GSM secret
	// `webhook-passkey-event-signing-key` exactly like the login-event key.
	passkeyEventSigningKey:
		zitadel?.actionsV2.passkeyEventTarget.signingKey.apply((key) => {
			if (!key) {
				throw new Error(
					'passkey-event Target signingKey missing — expected for PAYLOAD_TYPE_JSON',
				)
			}
			return key
		}),
	// HMAC signing key Zitadel generated for the password-setup-refusal Target
	// (PAYLOAD_TYPE_JSON), plumbed to fan-api as GSM secret
	// `webhook-password-setup-refusal-signing-key` like the keys above.
	passwordSetupRefusalSigningKey:
		zitadel?.actionsV2.passwordSetupRefusalTarget.signingKey.apply(
			(key) => {
				if (!key) {
					throw new Error(
						'password-setup-refusal Target signingKey missing — expected for PAYLOAD_TYPE_JSON',
					)
				}
				return key
			},
		),
	workloadEnabled,
	postgresAvailabilityType,
})

// 3. Pulumi Cloud Deployments (per stack)
//
// Declares the deployment settings that were previously console-only. The
// trigger `paths` inside are a security control — see the component's doc
// comment and OpenSpec change `automate-dependency-updates`, design D6.
//
// `deployCommits` is dev-only: prod is applied deliberately from the Pulumi
// Cloud console (CLAUDE.md, "Pulumi Deployments (Automated)").
new DeploymentSettingsComponent({
	organization: pulumi.getOrganization(),
	project: pulumi.getProject(),
	environment: env,
	gcpProjectNumber: gcp.project.number,
	gcpServiceAccount: pulumi.interpolate`pulumi-cloud@${gcp.projectId}.iam.gserviceaccount.com`,
	deployCommits: env === 'dev',
})

// 5. Self-hosted Zitadel GSM secret shells (all envs, always).
// Provisions the `zitadel-masterkey` + `zitadel-machine-key-for-pulumi-admin`
// Secret containers that the in-cluster Zitadel pod's bootstrap sidecar
// populates on first boot. The containers are unconditional so the
// masterkey RandomString (which encrypts Cloud SQL Zitadel data) and any
// bootstrap-uploaded admin SA key version survive a
// `workloadEnabled=false` cycle — destroying them and regenerating on
// restart would corrupt the preserved Cloud SQL data (the new masterkey
// can't decrypt rows written under the old one).
//
// `gcp.workloadSAs` (cluster Workload Identity SAs) is optional and gates
// only the IAM bindings inside `SecretsComponent`; the Secret + Version
// resources are created regardless.
new SecretsComponent('zitadel-secrets', {
	project: gcp.project,
	workloadSAs: gcp.workloadSAs,
})

// 3. GitHub Repository Environments (All Environments)
const sharedVariables = {
	REGION: gcp.region,
	PROJECT_ID: gcp.projectId,
	WORKLOAD_IDENTITY_PROVIDER: gcp.githubWorkloadIdentityProvider,
	SERVICE_ACCOUNT: gcp.githubActionsSAEmail,
}

// Shared org CI-automation GitHub App credential (`liverty-music-ci-bot`).
// Wired onto the backend + frontend `prod` environments so the
// `dispatch-prod-pin` job can mint an installation token (scoped to
// cloud-provisioning) and POST the `bump-prod-pin` `repository_dispatch`.
// Prod-only and optional: absent until the App is created and its credential
// is set in ESC (`pulumiConfig.github.ciBotAppId` / `...PrivateKey`). The
// secret is intentionally kept on the consuming repos' `prod` environments
// (not org-wide) so a compromised non-prod workflow cannot mint the token.
// See docs/runbooks/prod-image-tag-pinning.md "Automation setup" §1.
const ciBotSecrets =
	env === 'prod' && githubConfig.ciBotAppId && githubConfig.ciBotAppPrivateKey
		? {
				CI_BOT_APP_ID: githubConfig.ciBotAppId,
				CI_BOT_APP_PRIVATE_KEY: githubConfig.ciBotAppPrivateKey,
			}
		: undefined

// Read-only org App credential (`liverty-music-ci-reader`) for the
// `openspec-checks` job of `specification`, which clones the implementing
// repositories. Repository-level secrets are singular per repo, so the prod
// stack owns them, as for the ci-bot secrets above. Optional: absent until the
// App is created and its credential is set in ESC
// (`pulumiConfig.github.ciReaderAppId` / `...PrivateKey`); until then the job
// clones anonymously. See docs/runbooks/ci-reader-app.md.
const ciReaderSecrets =
	env === 'prod' &&
	githubConfig.ciReaderAppId &&
	githubConfig.ciReaderAppPrivateKey
		? {
				CI_READER_APP_ID: githubConfig.ciReaderAppId,
				CI_READER_APP_PRIVATE_KEY: githubConfig.ciReaderAppPrivateKey,
			}
		: undefined

// Backend Repository
new GitHubRepositoryComponent({
	brandId,
	githubConfig,
	repositoryName: RepositoryName.BACKEND,
	environment: env,
	// Release workflow admitted to GCP from tags (workload-identity.ts).
	protectReleaseTags: true,
	variables: sharedVariables,
	secrets: ciBotSecrets,
	requiredStatusCheckContexts: ['CI Success'],
	// Repo-level Stripe sandbox test key for the opt-in sandbox E2E job
	// (`make test-stripe-e2e`). Repo-level (not environment-scoped) so a
	// scheduled / workflow_dispatch job with no `environment:` can read it.
	// Managed in the prod stack only (repo-level secrets are singular per repo,
	// so a single stack must own them — mirrors the cloud-provisioning repo's
	// prod-gated repositorySecrets). Absent until the ESC value is set.
	repositorySecrets:
		env === 'prod' && stripeTestSecretKey
			? { STRIPE_TEST_SECRET_KEY: stripeTestSecretKey }
			: undefined,
})

// Frontend Repository
new GitHubRepositoryComponent({
	brandId,
	githubConfig,
	repositoryName: RepositoryName.FRONTEND,
	environment: env,
	// Release workflow admitted to GCP from tags (workload-identity.ts).
	protectReleaseTags: true,
	variables: sharedVariables,
	secrets: ciBotSecrets,
	requiredStatusCheckContexts: ['CI Success'],
	// Repo-level source-map upload key for `push-image.yaml` (see
	// `posthogSourcemapApiKey` above). Absent until the ESC value is set.
	repositorySecrets:
		env === 'prod' && posthogSourcemapApiKey
			? { POSTHOG_SOURCEMAP_API_KEY: posthogSourcemapApiKey }
			: undefined,
})

// Specification Repository
new GitHubRepositoryComponent({
	brandId,
	githubConfig,
	repositoryName: RepositoryName.SPECIFICATION,
	environment: env,
	variables: sharedVariables,
	requiredStatusCheckContexts: ['CI Success'],
	repositorySecrets:
		env === 'prod'
			? {
					...(ciReaderSecrets ?? {}),
					// `analytics-drift.yml` (see `posthogQueryApiKey` above).
					...(posthogQueryApiKey
						? { POSTHOG_PERSONAL_API_KEY: posthogQueryApiKey }
						: {}),
				}
			: undefined,
})

// Inbound mail for support@liverty-music.app. The zone is shared by every
// environment, so only prod manages it. The forwarding destination is a
// person's mailbox and lives in ESC only: `pulumi env set liverty-music/prod
// pulumiConfig.supportEmailForwardTo --file - --secret --string`. See
// docs/runbooks/support-email.md.
if (env === 'prod') {
	new SupportEmailRouting('support-email', {
		cloudflareConfig,
		domain: 'liverty-music.app',
		forwardTo: config.requireSecret('supportEmailForwardTo'),
	})
}

// Cloud Provisioning Repository
new GitHubRepositoryComponent({
	brandId,
	githubConfig,
	repositoryName: RepositoryName.CLOUD_PROVISIONING,
	environment: env,
	// `incident-triage.yml` (prod only) reads these from the `prod`
	// environment, alongside the shared WORKLOAD_IDENTITY_PROVIDER and
	// PROJECT_ID. Environment-scoped because the Pulumi GitHub token cannot
	// create repository-level variables (see the repositorySecrets note below).
	// See docs/runbooks/incident-triage.md.
	variables:
		env === 'prod'
			? {
					...sharedVariables,
					INCIDENT_TRIAGE_SA_EMAIL: gcp.incidentTriageSAEmail,
				}
			: sharedVariables,
	// Kill switch for automated incident triage. Created disabled; admins
	// flip it in the GitHub UI and Pulumi does not revert it.
	operatorOwnedVariables:
		env === 'prod' ? { INCIDENT_TRIAGE_ENABLED: 'false' } : undefined,
	// `Zitadel Login` (zitadel-login.yml) builds the patched Login V2 image on
	// every pull request that touches zitadel-login/ and is skipped otherwise,
	// so a patch that no longer applies cannot merge.
	requiredStatusCheckContexts: ['CI Success', 'Zitadel Login'],
	requireUpToDateBranch: true,
	// Express prod `main` protection as a RepositoryRuleset whose sole bypass
	// actor is the org-owned ci-bot App, so the bump workflow (pushing as a
	// ci-bot installation token) can land the pin-bump on main past the PR +
	// strict up-to-date rules. The global `github-actions` integration can't be
	// a repo-ruleset bypass actor, and org rulesets need a Team plan — hence the
	// org-owned App. `botBypassAppId` resolves the bypass actor; only set in
	// prod where `ciBotAppId` exists (else classic BranchProtection is used).
	mainBranchBotBypass: true,
	botBypassAppId: env === 'prod' ? githubConfig.ciBotAppId : undefined,
	// REPO-level secrets the `bump-prod-pin.yml` `repository_dispatch` path
	// (empty environment) needs: the ci-bot App credential (to mint the push
	// token) AND the prod WIF provider + SA (to authenticate `crane` for the
	// provenance gate). Stored as SECRETS because the workflows read them as
	// `secrets.*` (bump-prod-pin.yml, zitadel-login.yml). The WIF provider + SA
	// are not sensitive; masking in logs is a harmless side effect.
	repositorySecrets:
		env === 'prod'
			? {
					// Spread the ci-bot credential only when present (optional —
					// absent before the App is provisioned); the WIF provider + SA
					// are always written for prod so the crane provenance auth works
					// regardless.
					...(ciBotSecrets ?? {}),
					WORKLOAD_IDENTITY_PROVIDER:
						gcp.githubWorkloadIdentityProvider,
					SERVICE_ACCOUNT: gcp.githubActionsSAEmail,
				}
			: undefined,
})

// PostHog Error Tracking for the fan app (prod project only; OpenSpec
// `capture-client-errors`). Manual settings it cannot hold are in
// docs/runbooks/frontend-error-tracking.md.
if (env === 'prod' && posthogManagementApiKey) {
	new ErrorTracking('posthog-error-tracking', {
		apiKey: posthogManagementApiKey,
	})
}

// The fan app's PostHog project settings and its managed reverse proxy
// (OpenSpec `expand-product-analytics`). Manual settings it cannot hold are in
// docs/runbooks/posthog-project-settings.md.
export const posthogProxyHost =
	env === 'prod' && posthogManagementApiKey
		? new ProductAnalytics('posthog-product-analytics', {
				apiKey: posthogManagementApiKey,
				organizationApiKey: posthogOrganizationApiKey,
				publicDomain: 'liverty-music.app',
				cloudflareConfig,
			}).proxyHost
		: undefined

// The prod PostHog project's hourly BigQuery exports into the analytics
// warehouse (OpenSpec `build-analytics-warehouse`). See
// docs/runbooks/posthog-bigquery-export.md.
if (env === 'prod' && posthogManagementApiKey && gcp.analyticsWarehouse) {
	new WarehouseExport(
		'posthog-warehouse-export',
		{
			apiKey: posthogManagementApiKey,
			serviceAccountEmail: gcp.analyticsWarehouse.posthogExportSaEmail,
			datasetId: gcp.analyticsWarehouse.posthogRaw.datasetId,
		},
		{ dependsOn: [gcp.analyticsWarehouse] },
	)
}

// Export common resources
export const folder = gcp.folder
export const project = gcp.project
// Export for debug/reference
export const githubEnv = env

// Frontend SPA OIDC client_id + product-org id — consumed by the
// frontend repo's `.env.{dev,prod}` to bake into the SPA bundle at
// build time. Retrieved via `pulumi stack output
// webFrontendClientId` / `pulumi stack output productOrgId` after
// `pulumi up`. See OpenSpec change `prepare-prod-service-in` §1.2 /
// §2.3 for the prod consumption path; the identity-management spec's
// "Manage OIDC Application" requirement makes these per-env values
// the contract surface the frontend build depends on.
//
// Emit the `DEV_SHUTDOWN_SENTINEL` placeholder instead of `undefined`
// while `workloadEnabled=false` (dev shutdown mode). Two Pulumi
// behaviors interact here and both bite the naive `?.` chain:
//
//   1. `undefined` exports are omitted from the stack output
//      registry entirely — `pulumi stack output webFrontendClientId`
//      hard-fails with "Output not found" rather than returning a
//      falsy value, breaking frontend CI steps that don't `--json`-
//      guard the call.
//   2. Empty-string exports are *also* treated as absent by Pulumi's
//      preview/diff display (and by some `pulumi stack output`
//      paths), so a `?? ''` fallback would not solve (1) reliably.
//
// A non-empty, recognizable sentinel keeps the output key present
// in every state and signals intent to the consumer ("dev is down,
// fall back to cached `.env.dev` or skip the build"). Frontend CI
// must check for this exact string before treating the value as a
// usable OIDC client id.
// Exported so frontend CI consumers can import the canonical
// value (`import { DEV_SHUTDOWN_SENTINEL } from '...'` or read it
// via `pulumi stack output DEV_SHUTDOWN_SENTINEL`) rather than
// hardcoding the literal string. The trade-off is that the
// constant lands as a stack output on every stack including prod,
// where it has no purpose — accepted because consumer-side type
// safety > one redundant prod output key. The name's `DEV_` prefix
// makes the intent obvious to anyone introspecting prod outputs.
// See docs/runbooks/dev-shutdown-restart.md gotcha table for the
// consumer contract.
export const DEV_SHUTDOWN_SENTINEL = 'DEV_SHUTDOWN_workloadEnabled=false'
export const webFrontendClientId: string | pulumi.Output<string> =
	zitadel?.frontend.application.clientId ?? DEV_SHUTDOWN_SENTINEL
export const productOrgId: string | pulumi.Output<string> =
	zitadel?.productOrg.id ?? DEV_SHUTDOWN_SENTINEL

// Admin console OIDC client_id + admin-org id — consumed by the admin
// runtime ConfigMap (`admin-app-runtime-config`) that serves the admin
// pod's `/config.json` (admin org id + admin client id). Retrieved
// via `pulumi stack output adminConsoleClientId` / `pulumi stack
// output adminOrgId` after `pulumi up`. Same `DEV_SHUTDOWN_SENTINEL`
// fallback contract as the consumer exports above (the Zitadel
// orchestrator is skipped while `workloadEnabled=false`). The admin org
// id is the bootstrap-created `admin` role org (see `adminOrgIdMap` in
// `zitadel/constants.ts`); exporting `adminConsole`'s resolved org id
// keeps the ConfigMap value sourced from one canonical place.
// See OpenSpec change `add-admin-console`.
export const adminConsoleClientId: string | pulumi.Output<string> =
	zitadel?.adminConsole.application.clientId ?? DEV_SHUTDOWN_SENTINEL
export const adminOrgId: string | pulumi.Output<string> =
	zitadel?.adminOrg.id ?? DEV_SHUTDOWN_SENTINEL

// Organizer console OIDC client_id — the shared client the organizer console
// SPA will bake into its bundle at build time (consumed by the later
// `organizer-console` change). The product-org id is already exported above as
// `productOrgId` (the console authenticates each member in their Organizer's
// Organization, but the OIDC app is owned by the product org). Same
// `DEV_SHUTDOWN_SENTINEL` fallback contract as the other Zitadel exports. See
// OpenSpec change `organizer-tenancy`.
export const organizerConsoleClientId: string | pulumi.Output<string> =
	zitadel?.organizerConsole.application.clientId ?? DEV_SHUTDOWN_SENTINEL

// Organizer console Zitadel project id — the backend admin workload
// (admin-console-api) needs this to grant each newly provisioned Organizer's
// Organization access to the organizer-console project (via a runtime User
// Grant) during Organizer provisioning. Same `DEV_SHUTDOWN_SENTINEL` fallback
// contract as the other Zitadel exports. See OpenSpec change `organizer-accounts`.
export const organizerConsoleProjectId: string | pulumi.Output<string> =
	zitadel?.organizerConsole.project.id ?? DEV_SHUTDOWN_SENTINEL

// Product and admin console Zitadel project ids: the audience the fan API and
// the admin console API require in a token's `aud` (`ZITADEL_PRODUCT_PROJECT_ID`
// and `ZITADEL_ADMIN_CONSOLE_PROJECT_ID` in their ConfigMaps). The organizer
// API uses `organizerConsoleProjectId` above. Same `DEV_SHUTDOWN_SENTINEL`
// fallback contract. See OpenSpec change `verify-sign-in-tokens-with-introspection`.
export const productProjectId: string | pulumi.Output<string> =
	zitadel?.project.id ?? DEV_SHUTDOWN_SENTINEL
export const adminConsoleProjectId: string | pulumi.Output<string> =
	zitadel?.adminConsole.project.id ?? DEV_SHUTDOWN_SENTINEL

// Served GCS bucket of ObjectStorageComponent, injected into the backend
// workloads as `STORAGE_BUCKET`. The bucket is PRIVATE and served through an
// external HTTPS LB + Cloud CDN (see `cdnBaseUrl`), NOT via
// `storage.googleapis.com` (the org's Domain Restricted Sharing rejects
// `allUsers`). Same `DEV_SHUTDOWN_SENTINEL` fallback contract as the other
// workload-gated outputs (the bucket is only provisioned when
// `workloadEnabled=true`).
export const storageBucketName: string | pulumi.Output<string> =
	gcp.workloadSAs?.storageBucketName ?? DEV_SHUTDOWN_SENTINEL

// Cloud CDN serving base URL (`https://cdn.<publicDomain>`), injected into
// the backend workloads as `CDN_BASE_URL`. Same workload gate + sentinel
// fallback.
export const cdnBaseUrl: string | pulumi.Output<string> =
	gcp.workloadSAs?.cdnBaseUrl ?? DEV_SHUTDOWN_SENTINEL
