import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'
import * as random from '@pulumi/random'
import * as tls from '@pulumi/tls'
import type { CloudflareConfig } from '../cloudflare/config.js'
import type { Environment } from '../config.js'
import { AnalyticsWarehouseComponent } from './components/analytics-warehouse.js'
import { BillingExportComponent } from './components/billing-export.js'
import { KmsComponent } from './components/kms.js'
import { KubernetesComponent } from './components/kubernetes.js'
import { MonitoringComponent } from './components/monitoring.js'
// import { ConcertDataStore } from './components/concert-data-store.js'
import {
	NetworkComponent,
	type PostmarkDnsConfig,
} from './components/network.js'
import { ObjectStorageComponent } from './components/object-storage.js'
import type { PostgresAvailabilityType } from './components/postgres.js'
import { PostgresComponent } from './components/postgres.js'
import { type GcpConfig, ProjectComponent } from './components/project.js'
import { WorkloadIdentityComponent } from './components/workload-identity.js'
import { ZitadelMonitoringComponent } from './components/zitadel-monitoring.js'
import { SpendCapBudget } from './dynamic/spend-cap-budget.js'
import { RegionNames, Regions } from './region.js'

export interface GcpArgs {
	brandId: string
	displayName: string
	environment: Environment
	gcpConfig: GcpConfig
	fanartTvApiKey?: pulumi.Output<string>
	/** PostHog Cloud EU public project API key for the backend
	 *  analytics-consumer workload. When set in ESC, stored in Secret
	 *  Manager as `posthog-public-project-key`. The corresponding K8s
	 *  ExternalSecret entry mounting it into `backend-secrets` as
	 *  `POSTHOG_PROJECT_API_KEY` is added in a follow-up PR after the
	 *  GSM secret exists — adding it now would block `backend-secrets`
	 *  sync for unrelated keys when the GSM secret is absent (ESO
	 *  v1beta1 fails the entire bundle when a referenced remote key
	 *  is missing). When unset in ESC, no GSM secret is provisioned
	 *  and the backend's nil-client mode logs and acks events without
	 *  forwarding (introduce-analytics-tool Task 1.2). */
	posthogProjectApiKey?: pulumi.Output<string>
	/** Gemini API direct backend API key for the concert searcher workload.
	 *  Stored in Secret Manager and synced into the `backend-secrets` K8s
	 *  Secret via ExternalSecret. `gemini.NewConcertSearcher` REQUIRES this
	 *  (no Vertex AI fallback as of backend #303). */
	geminiSearchApiKey?: pulumi.Output<string>
	/** Pocket Sign (PocketSign Stamp/Verify) Bearer token for the fan-api identity
	 *  verification flow (spec: identity-verification). Stored in Secret Manager as `pocket-sign-token`
	 *  and synced into `fan-api-backend-secrets` as `POCKET_SIGN_TOKEN` via
	 *  ExternalSecret. MVP uses the free mock/sandbox token in every env incl
	 *  prod. When unset, fan-api falls back to StubVerifier (verification
	 *  unavailable). */
	pocketSignToken?: pulumi.Output<string>
	/**
	 * Stripe secret key for the lottery ticketing flow. Test-mode (`sk_test_…`)
	 * for the current no-charge prod milestone. Seeds a GSM secret consumed as
	 * STRIPE_SECRET_KEY by the fan-api backend via ESO. Omitted → NoopAuthorizationPort.
	 */
	stripeSecretKey?: pulumi.Output<string>
	/**
	 * Stripe webhook signing secret (`whsec_…`) for the settlement/payout flow
	 * (ticket-settlement-and-payout §5.1). Seeds a GSM secret (`stripe-webhook-signing-secret`)
	 * consumed as STRIPE_WEBHOOK_SIGNING_SECRET by the fan-api backend via ESO; the
	 * webhook handler verifies the `Stripe-Signature` header on inbound
	 * transfer/payout/refund/dispute events against it. EXTERNAL 0.1: the VALUE only
	 * exists after the Stripe webhook endpoint is registered (Dashboard step, not IaC).
	 * Omitted → handler fails closed (503) until configured.
	 */
	stripeWebhookSigningSecret?: pulumi.Output<string>
	/**
	 * Postmark Server API token — the same token Zitadel's SMTP uses. Seeds a
	 * GSM secret (`postmark-server-token`) consumed as POSTMARK_SERVER_TOKEN by
	 * the event-consumer, which sends the purchase confirmation email
	 * (first-come-ticket-sales). Omitted → the consumer's no-op sender.
	 */
	postmarkServerToken?: string
	/** HMAC signing key Zitadel generated for the login-event Actions v2 Target
	 *  (PAYLOAD_TYPE_JSON). Stored in Secret Manager as
	 *  `webhook-login-event-signing-key` and synced into `backend-secrets` as
	 *  `WEBHOOK_LOGIN_EVENT_SIGNING_KEY`; the login-event webhook handler
	 *  verifies the `ZITADEL-Signature` header against it. Present only when the
	 *  Zitadel workload is provisioned. */
	loginEventSigningKey?: pulumi.Output<string>
	/** HMAC signing key Zitadel generated for the passkey-event Actions v2
	 *  Target (PAYLOAD_TYPE_JSON). Stored in Secret Manager as
	 *  `webhook-passkey-event-signing-key` and synced into the fan-api secrets
	 *  as `WEBHOOK_PASSKEY_EVENT_SIGNING_KEY`, exactly like the login-event key.
	 *  Present only when the Zitadel workload is provisioned. */
	passkeyEventSigningKey?: pulumi.Output<string>
	/** HMAC signing key Zitadel generated for the password-setup-refusal
	 *  Actions v2 Target (PAYLOAD_TYPE_JSON). Stored in Secret Manager as
	 *  `webhook-password-setup-refusal-signing-key` and synced into the fan-api
	 *  secrets as `WEBHOOK_PASSWORD_SETUP_REFUSAL_SIGNING_KEY`, like the
	 *  passkey-event key. Present only when the Zitadel workload is provisioned. */
	passwordSetupRefusalSigningKey?: pulumi.Output<string>
	cloudflareConfig: CloudflareConfig
	postmarkConfig: PostmarkDnsConfig
	/** Zitadel machine key JWT profile JSON. Stored in Secret Manager for backend use. */
	zitadelMachineKey?: pulumi.Output<string>
	/** Whether the self-hosted Zitadel workload is provisioned in this stack.
	 *  Gates the Login V2 client's X.509 keypair, which only a Zitadel
	 *  instance consumes. */
	zitadelEnabled?: boolean
	/** JWT profile JSON for the organizer-provisioner machine user. Stored in
	 *  Secret Manager (`zitadel-machine-key-for-organizer-provisioner`) with
	 *  ESO-only access and mounted only on the identity service. */
	zitadelOrganizerProvisionerKey?: pulumi.Output<string>
	/** JWT profile JSON for the fan-passkey-recovery machine user (ORG_OWNER on
	 *  the product org). Stored in Secret Manager
	 *  (`zitadel-machine-key-for-fan-passkey-recovery`) with ESO-only access and
	 *  mounted only on the identity service. */
	zitadelFanPasskeyRecoveryKey?: pulumi.Output<string>
	/** Introspection keys of the fan, admin console and organizer API servers
	 *  (one ZITADEL API application key each). Stored in Secret Manager as
	 *  `zitadel-introspection-key-for-<api>` with ESO-only access, each
	 *  mounted only on its own API. */
	zitadelIntrospectionKeys?: {
		fanApi: pulumi.Output<string>
		adminConsoleApi: pulumi.Output<string>
		organizerConsoleApi: pulumi.Output<string>
	}
	/** Gate for the workload tier (GKE / Cloud SQL / monitoring / GSM
	 *  Zitadel bootstrap secrets). When false (dev shutdown mode), these
	 *  resources are not provisioned. See
	 *  docs/runbooks/dev-shutdown-restart.md. */
	workloadEnabled: boolean
	/** Cloud SQL availability tier. `ZONAL` is the launch-phase default
	 *  for all environments to keep costs low; flip to `REGIONAL` per
	 *  environment by setting `liverty-music:postgresAvailabilityType`
	 *  when an HA SLA is required. See the `database` capability spec
	 *  for the staged rollout policy. */
	postgresAvailabilityType: PostgresAvailabilityType
}

export const NetworkConfig = {
	Osaka: {
		// Primary range for GKE Nodes + PSC Endpoints
		subnetCidr: '10.10.0.0/20',
		// Secondary ranges for GKE
		podsCidr: '10.20.0.0/16',
		servicesCidr: '10.30.0.0/20',
		// GKE Control Plane CIDR
		masterCidr: '172.16.0.0/28',
		// Target IP for Cloud SQL PSC Endpoint
		postgresPscIp: '10.10.10.10',
	},
} as const

/**
 * Gcp orchestrates all GCP resources.
 * It is a plain class (not a ComponentResource) to keep the resource URNs flat.
 */
export class Gcp {
	public readonly folder:
		| gcp.organizations.Folder
		| pulumi.Output<gcp.organizations.Folder>
	public readonly project: gcp.organizations.Project
	public readonly projectId: pulumi.Output<string>
	public readonly region: string = Regions.Osaka
	public readonly githubActionsSAEmail: pulumi.Output<string>
	public readonly incidentTriageSAEmail: pulumi.Output<string>
	public readonly githubWorkloadIdentityProvider: pulumi.Output<string>
	/** Prod only: the BigQuery side of the analytics warehouse, which the
	 *  PostHog export in `src/index.ts` writes into. */
	public readonly analyticsWarehouse?: AnalyticsWarehouseComponent
	/** Workload-tier resources — all defined together when
	 *  `workloadEnabled=true`, or the whole group is undefined when the
	 *  workload tier is destroyed (dev shutdown mode). Grouping the
	 *  cluster-tied outputs into one optional property lets call-sites
	 *  narrow the invariant with a single `if (gcp.workloadSAs)` check
	 *  instead of chaining truthiness on each `pulumi.Output<T>` (which
	 *  is always truthy at runtime, so chaining adds TS-only noise). */
	public readonly workloadSAs:
		| {
				/** Backend application GCP SA email. */
				backendAppEmail: pulumi.Output<string>
				/** Fan API GCP SA email (backend-app successor). */
				fanApiEmail: pulumi.Output<string>
				/** Series Image Consumer GCP SA email — needs its OWN IAM DB user
				 *  for the series cover cut-over (SeriesImage.Get + ReplaceCover), in
				 *  addition to bucket-scoped storage access. */
				seriesImageConsumerEmail: pulumi.Output<string>
				/** Artist Hero Mirror GCP SA email — needs its OWN IAM DB user
				 *  (reads artists, records the hero image id), in addition to
				 *  bucket-scoped storage access on the served bucket. */
				artistHeroMirrorEmail: pulumi.Output<string>
				/** Admin Console API GCP SA email. */
				adminConsoleApiEmail: pulumi.Output<string>
				/** Organizer Console API GCP SA email (least-privilege read-only). */
				organizerConsoleApiEmail: pulumi.Output<string>
				/** Reception API GCP SA email. */
				receptionApiEmail: pulumi.Output<string>
				/** Self-hosted Zitadel GCP SA email. */
				zitadelEmail: pulumi.Output<string>
				/** External Secrets Operator GCP SA email. */
				esoEmail: pulumi.Output<string>
				/** Cluster subnet ID — required for the PSC consumer
				 *  endpoint that lives inside this subnet. */
				subnetId: pulumi.Output<string>
				/** Served GCS bucket of ObjectStorageComponent. Injected into the
				 *  backend ConfigMaps as `STORAGE_BUCKET`. */
				storageBucketName: pulumi.Output<string>
				/** Cloud CDN serving base URL (`https://cdn.<publicDomain>`).
				 *  Injected into the backend ConfigMaps as `CDN_BASE_URL`. */
				cdnBaseUrl: pulumi.Output<string>
		  }
		| undefined

	constructor(args: GcpArgs) {
		const {
			brandId,
			displayName,
			environment,
			gcpConfig,
			fanartTvApiKey,
			posthogProjectApiKey,
			geminiSearchApiKey,
			pocketSignToken,
			stripeSecretKey,
			stripeWebhookSigningSecret,
			postmarkServerToken,
			loginEventSigningKey,
			passkeyEventSigningKey,
			passwordSetupRefusalSigningKey,
			cloudflareConfig,
			postmarkConfig,
			zitadelMachineKey,
			zitadelEnabled,
			zitadelOrganizerProvisionerKey,
			zitadelFanPasskeyRecoveryKey,
			zitadelIntrospectionKeys,
			workloadEnabled,
			postgresAvailabilityType,
		} = args

		const cloudSqlUsers = gcpConfig.cloudSqlUsers ?? []

		// 1. Project and Folders
		const projectBasis = new ProjectComponent({
			brandId,
			displayName,
			environment,
			gcpConfig,
		})
		this.folder = projectBasis.folder
		this.project = projectBasis.project
		this.projectId = this.project.projectId

		// 2. Identity Management (GSA + Workload Identity)
		// 3. Network (VPC, Subnets, NAT) - Osaka
		const network = new NetworkComponent('network', {
			region: Regions.Osaka,
			regionName: RegionNames.Osaka,
			project: this.project,
			environment,
			gatewayEnabled: workloadEnabled,
			cloudflareConfig,
			postmarkConfig,
		})
		// 4. Concert Data Store (Vertex AI Search)
		// new ConcertDataStore({
		//   project: this.project,
		//   region: Regions.Osaka,
		// })

		// 4. Artifact Registry
		// immutableTags: non-dev only; dev stays mutable for ArgoCD Image Updater
		const dockerConfig =
			environment !== 'dev' ? { immutableTags: true } : undefined

		// Cleanup policies (optimize-prod-gke-cost D8). Every push leaves
		// versions behind (hundreds per package by 2026-10), and storage is
		// billed per GB. KEEP wins over DELETE, so each package keeps its most
		// recent versions and drops the rest once older than the age limit.
		//
		// keepCount counts versions, not releases: each release pushes an OCI
		// index plus an image manifest and an attestation manifest, so 30
		// versions keep about 10 releases (prod rollback re-pins an earlier
		// semver tag, see docs/runbooks/prod-image-tag-pinning.md) and 15 keep
		// about 5 in dev. AR never deletes a manifest that a kept index still
		// references, so a kept image is never left without its children.
		//
		// Enforced since 2026-10-07. The dry run logged nothing (Data Access
		// audit logs are off), so the policies were checked by replaying them
		// over the version listings instead: every image running in prod is
		// kept, and about 6 GB (prod) / 30 GB (dev) of old versions go.
		const retention =
			environment === 'prod'
				? { keepCount: 30, olderThan: '5184000s' } // 60 days
				: { keepCount: 15, olderThan: '1209600s' } // 14 days
		// Listed in id order, the order the API returns them in; any other
		// order shows as a diff on every preview. Order does not affect
		// precedence: KEEP always wins over DELETE.
		const cleanupPolicies = [
			{
				id: 'delete-old',
				action: 'DELETE',
				condition: { tagState: 'ANY', olderThan: retention.olderThan },
			},
			{
				id: 'keep-most-recent',
				action: 'KEEP',
				mostRecentVersions: { keepCount: retention.keepCount },
			},
		]
		const cleanupPolicyDryRun = false

		const backendArtifactRegistry = new gcp.artifactregistry.Repository(
			'github-backend-repository',
			{
				repositoryId: 'backend',
				location: Regions.Osaka,
				format: 'DOCKER',
				project: this.project.projectId,
				description: 'Docker repository for GitHub Backend Repository',
				dockerConfig,
				cleanupPolicies,
				cleanupPolicyDryRun,
			},
			{ parent: this.project },
		)

		const frontendArtifactRegistry = new gcp.artifactregistry.Repository(
			'github-frontend-repository',
			{
				repositoryId: 'frontend',
				location: this.region,
				format: 'DOCKER',
				project: this.project.projectId,
				description: 'Docker repository for GitHub Frontend Repository',
				dockerConfig,
				cleanupPolicies,
				cleanupPolicyDryRun,
			},
			{ parent: this.project },
		)

		// The patched Zitadel Login V2 image (remove-password-setup-from-hosted-login
		// D3/D4), built from `zitadel-login/` by its GitHub Actions workflow.
		// Prod only: dev's workload is disabled and its overlay keeps the
		// upstream image. Only the GKE node service account pulls it.
		const zitadelLoginArtifactRegistry =
			environment === 'prod'
				? new gcp.artifactregistry.Repository(
						'zitadel-login-repository',
						{
							repositoryId: 'zitadel-login',
							location: this.region,
							format: 'DOCKER',
							project: this.project.projectId,
							description:
								'Docker repository for the patched Zitadel Login V2 image',
							dockerConfig,
							cleanupPolicies,
							cleanupPolicyDryRun,
						},
						{ parent: this.project },
					)
				: undefined

		// The `series-image-consumer` image ships from the backend build into the
		// SHARED `backend` Artifact Registry repo (as `backend/series-image-consumer`),
		// exactly like the other backend binaries (consumer, concert-discovery,
		// …) — the backend deploy workflow pushes all targets to one repo. No
		// dedicated repo, prod-CI reader, or workload AR-reader binding is needed
		// beyond what the `backend` repo already provides.

		// 4.1. Cross-project AR reader for the prod CI service account.
		//
		// Per OpenSpec changes `promote-prod-image-via-retag` (frontend,
		// archived) and `backend-symmetric-retag` (backend), the prod
		// release path stops rebuilding and instead retags the dev AR
		// digest into prod AR. The prod `github-actions` service account
		// needs READ on the dev project's `frontend` and `backend` AR
		// repos to resolve the digest. Scope is intentionally minimal:
		// per-repository READ only, exactly one direction
		// (prod CI → dev AR). The cluster-SA cross-project prohibition
		// (see `prod-image-pipeline` spec) is untouched — CI SAs are
		// ephemeral Workflow-run identities, structurally distinct from
		// the persistent cluster identities the prohibition targets.
		//
		// Lives in the dev stack because the AR resources being granted on
		// live in the dev project. The prod SA email is constructed by
		// mirroring `WorkloadIdentityComponent`'s naming convention:
		// SA short name `github-actions` (literal in workload-identity.ts)
		// + project ID `${brandId}-prod` (the codebase-wide
		// `${brandId}-${environment}` pattern; see project.ts). If the
		// SA short name OR the project-ID pattern ever changes, the
		// derivation here MUST be updated in lock-step.
		//
		// A pulumi.StackReference to the prod stack's exported
		// githubActionsSAEmail would decouple this, but is heavier
		// machinery (cross-stack dependency, additional output to maintain)
		// for what is functionally a single static value derivable from
		// `brandId` already in scope.
		//
		// The frontend and backend grants are declared side-by-side
		// (rather than collapsed into a loop) because Pulumi's
		// `RepositoryIamMember` is one-resource-per-binding and the
		// two AR repos are distinct named resources; pairing the
		// declarations keeps code review and Pulumi state human-readable.
		if (environment === 'dev') {
			const PROD_PROJECT_ID = `${brandId}-prod`
			const PROD_CI_SA_EMAIL = `serviceAccount:github-actions@${PROD_PROJECT_ID}.iam.gserviceaccount.com`

			new gcp.artifactregistry.RepositoryIamMember(
				'prod-ci-frontend-ar-reader',
				{
					repository: frontendArtifactRegistry.name,
					location: this.region,
					project: this.project.projectId,
					role: 'roles/artifactregistry.reader',
					member: PROD_CI_SA_EMAIL,
				},
				// protect: true — the grant is on the prod CI critical
				// path. A `pulumi destroy --target` or operator slip
				// silently breaks every subsequent release. Removal
				// requires deliberate `pulumi state unprotect` first,
				// which is the blast-radius-proportional barrier we want.
				{ parent: this.project, protect: true },
			)

			new gcp.artifactregistry.RepositoryIamMember(
				'prod-ci-backend-ar-reader',
				{
					repository: backendArtifactRegistry.name,
					location: this.region,
					project: this.project.projectId,
					role: 'roles/artifactregistry.reader',
					member: PROD_CI_SA_EMAIL,
				},
				// protect: true — same critical-path rationale as the
				// frontend grant; the backend matrix has 4 images and
				// loss of this binding breaks every subsequent backend
				// release at the digest-resolve step.
				{ parent: this.project, protect: true },
			)
		}

		// 4.5. Cloud KMS — etcd CMEK key for the prod GKE cluster.
		// Application-layer Secrets Encryption is irreversible at cluster
		// creation, so the key must exist before KubernetesComponent runs.
		// Skipped for dev: dev cluster does not enable etcd CMEK to keep the
		// dev resource footprint minimal.
		const kms =
			environment === 'prod'
				? new KmsComponent('gke-cluster-kms', {
						project: this.project,
						region: Regions.Osaka,
						environment,
					})
				: undefined

		// 4.6. GCP Billing Export — BigQuery sink for cost analysis SQL.
		// Prod-only: the dataset lives in the prod project and aggregates
		// billing data for the entire billing account (across all
		// projects). The Console-side enable step is documented in
		// docs/runbooks/enable-billing-export.md. See OpenSpec change
		// `prod-cost-optimization` §3 for the motivation.
		if (environment === 'prod') {
			const billingExport = new BillingExportComponent(
				'gcp-billing-export',
				{
					project: this.project,
					environment,
				},
			)

			// 4.7. Analytics warehouse — PostHog events and the backend's
			// analytics log lines next to billing_export, in the same location
			// so one query joins them. Depends on the billing export for the
			// BigQuery API it enables. OpenSpec change `build-analytics-warehouse`.
			this.analyticsWarehouse = new AnalyticsWarehouseComponent(
				'analytics-warehouse',
				{ project: this.project },
				{ dependsOn: [billingExport] },
			)
		}

		const osakaConfig = NetworkConfig.Osaka

		// 5. GKE Autopilot Cluster — gated by `workloadEnabled` to enable
		// the dev shutdown flow described in
		// docs/runbooks/dev-shutdown-restart.md. The Cloud SQL instance
		// (§6) is hoisted out of this guard so it can be `STOPped` rather
		// than destroyed (data preservation). WIF (§7) and Cost Guardrails
		// (§9) remain unguarded so GitHub Actions OIDC and billing alerts
		// persist while the workload tier is down.
		if (workloadEnabled) {
			// Keypair the Login V2 pod authenticates to the Zitadel API with.
			// Zitadel chart 10.x replaced the login client's PAT with a
			// SystemAPIUsers X.509 key; left to the chart, it is generated with
			// `lookup` + `genSelfSignedCert`, and `lookup` is always empty under
			// kustomize/ArgoCD — every render would mint a new key and roll the
			// API and login pods, rejecting logins mid-roll. Owning it here makes
			// the render stable (`login.loginServiceKeySecretName`). RSA because
			// the login container signs its JWTs with RS256.
			const zitadelLoginServiceKey = zitadelEnabled
				? new tls.PrivateKey('zitadel-login-service-key', {
						algorithm: 'RSA',
						rsaBits: 2048,
					})
				: undefined
			const zitadelLoginServiceCert = zitadelLoginServiceKey
				? new tls.SelfSignedCert('zitadel-login-service-cert', {
						privateKeyPem: zitadelLoginServiceKey.privateKeyPem,
						subject: { commonName: 'zitadel-login-client' },
						validityPeriodHours: 24 * 365 * 10,
						allowedUses: ['digital_signature'],
					})
				: undefined
			// Secret the Login V2 pod signs its session cookie with (Zitadel
			// v4.19.2+, chart `login.sessionCookieSecretName`). Without it the
			// Login UI derives the key from the login service key above
			// (deprecated), so rotating that key signs every user out. Kept in
			// Pulumi state so re-applying the stack keeps the same value; a
			// new value signs users out of the Login UI once. Alphanumeric so
			// the value cannot be read as a list separator (the Login UI splits
			// on commas to allow rotation).
			const zitadelLoginSessionCookieSecret = zitadelEnabled
				? new random.RandomString(
						'zitadel-login-session-cookie-secret',
						{
							length: 64,
							special: false,
						},
					)
				: undefined

			const kubernetes = new KubernetesComponent('kubernetes-cluster', {
				project: this.project,
				environment,
				region: Regions.Osaka,
				regionName: RegionNames.Osaka,
				networkId: network.network.id,
				subnetCidr: osakaConfig.subnetCidr,
				podsCidr: osakaConfig.podsCidr,
				servicesCidr: osakaConfig.servicesCidr,
				masterCidr: osakaConfig.masterCidr,
				etcdCmekKeyName: kms?.keyName,
				artifactRegistries: [
					backendArtifactRegistry,
					frontendArtifactRegistry,
				],
				zitadelLoginArtifactRegistry,
				secrets: [
					...(gcpConfig.postgresAdminPassword
						? [
								{
									name: 'postgres-admin-password',
									value: pulumi.secret(
										gcpConfig.postgresAdminPassword,
									),
								},
							]
						: []),
					...(gcpConfig.vapidPrivateKey
						? [
								{
									name: 'vapid-private-key',
									value: pulumi.secret(
										gcpConfig.vapidPrivateKey,
									),
								},
							]
						: []),
					...(fanartTvApiKey
						? [
								{
									name: 'fanarttv-api-key',
									value: fanartTvApiKey,
								},
							]
						: []),
					// PostHog public project API key (introduce-analytics-tool
					// Task 1.2). Conditional-spread matches every other optional
					// secret in this file. Empty payloads cannot be sent to GCP
					// Secret Manager — it rejects `AddSecretVersion` calls with
					// zero-byte `secret_data` (INVALID_ARGUMENT, "Resource
					// payload must have data") — so skipping creation entirely
					// when the ESC config is unset is the only safe option.
					// The corresponding K8s ExternalSecret entry lands in a
					// follow-up PR once the operator runs
					// `esc env set liverty-music/<env> pulumiConfig.posthogProjectApiKey`
					// and `pulumi up` has provisioned this GSM secret.
					...(posthogProjectApiKey
						? [
								{
									name: 'posthog-public-project-key',
									value: posthogProjectApiKey,
								},
							]
						: []),
					...(geminiSearchApiKey
						? [
								{
									name: 'gemini-search-api-key',
									value: geminiSearchApiKey,
								},
							]
						: []),
					// Pocket Sign Bearer token for the fan-api identity verification flow
					// (spec: identity-verification). Synced into `fan-api-backend-secrets`
					// as `POCKET_SIGN_TOKEN` via ExternalSecret. Conditional-spread
					// matches every other optional secret: skip creation when the ESC
					// config is unset (GCP rejects zero-byte AddSecretVersion). The
					// K8s ExternalSecret entry lands in a follow-up PR once
					// `esc env set liverty-music/<env> pulumiConfig.pocketSignToken`
					// is set and `pulumi up` has provisioned this GSM secret.
					...(pocketSignToken
						? [
								{
									name: 'pocket-sign-token',
									value: pulumi.secret(pocketSignToken),
								},
							]
						: []),
					// Stripe secret key (test-mode for the no-charge prod milestone).
					// Consumed as STRIPE_SECRET_KEY by fan-api via the ESO
					// ExternalSecret, which is added ONLY after this GSM secret exists
					// (ESO fails the whole fan-api bundle on a missing referenced key).
					...(stripeSecretKey
						? [
								{
									name: 'stripe-secret-key',
									value: pulumi.secret(stripeSecretKey),
								},
							]
						: []),
					// Stripe webhook signing secret (`whsec_…`) for the
					// settlement/payout flow (ticket-settlement-and-payout §5.1).
					// Consumed as STRIPE_WEBHOOK_SIGNING_SECRET by fan-api via the
					// ESO ExternalSecret, which references this GSM secret only after
					// it exists (ESO fails the whole fan-api bundle on a missing key).
					// EXTERNAL 0.1: the VALUE is populated only after the Stripe
					// webhook endpoint is registered in the Dashboard — until then the
					// ESC config is unset, this secret is not provisioned (GCP rejects
					// zero-byte AddSecretVersion), and the backend handler fails closed
					// (503). Conditional-spread matches every other optional secret.
					...(stripeWebhookSigningSecret
						? [
								{
									name: 'stripe-webhook-signing-secret',
									value: pulumi.secret(
										stripeWebhookSigningSecret,
									),
								},
							]
						: []),
					// Postmark Server API token for the purchase confirmation email
					// (first-come-ticket-sales). Consumed as POSTMARK_SERVER_TOKEN by
					// the event-consumer via the `backend-secrets` ExternalSecret, whose
					// entry is added only after this GSM secret exists (ESO fails the
					// whole bundle on a missing referenced key).
					...(postmarkServerToken
						? [
								{
									name: 'postmark-server-token',
									value: pulumi.secret(postmarkServerToken),
								},
							]
						: []),
					// HMAC signing key for the login-event Actions v2 Target
					// (PAYLOAD_TYPE_JSON). Zitadel generates it at Target creation;
					// the login-event webhook handler verifies the ZITADEL-Signature
					// header against it. Present only when the Zitadel workload is
					// provisioned (conditional-spread as every other optional secret).
					...(loginEventSigningKey
						? [
								{
									name: 'webhook-login-event-signing-key',
									value: pulumi.secret(loginEventSigningKey),
								},
							]
						: []),
					// HMAC signing key for the passkey-event Actions v2 Target
					// (PAYLOAD_TYPE_JSON), verified by the fan-api `/passkey-event`
					// webhook handler. Same lifecycle as the login-event key above.
					...(passkeyEventSigningKey
						? [
								{
									name: 'webhook-passkey-event-signing-key',
									value: pulumi.secret(
										passkeyEventSigningKey,
									),
								},
							]
						: []),
					// HMAC signing key for the password-setup-refusal Actions v2
					// Target (PAYLOAD_TYPE_JSON), verified by the fan-api
					// `/refuse-password-setup` webhook handler. Same lifecycle as
					// the passkey-event key above.
					...(passwordSetupRefusalSigningKey
						? [
								{
									name: 'webhook-password-setup-refusal-signing-key',
									value: pulumi.secret(
										passwordSetupRefusalSigningKey,
									),
								},
							]
						: []),
				],
				esoOnlySecrets: [
					// The identity-provider keys. ESO-only: no workload Service
					// Account may read them from Secret Manager. ESO syncs them into
					// `identity-secrets`, mounted only on the identity service. See
					// OpenSpec change `identity-service`, design D5.
					//   - backend-app (ORG_USER_MANAGER on the product org):
					//     verification emails and fan identity removal
					//   - organizer-provisioner (IAM_ORG_MANAGER): Organizers'
					//     Organizations
					//   - fan-passkey-recovery (ORG_OWNER on the product org):
					//     passkey registration links
					...(zitadelMachineKey
						? [
								{
									name: 'zitadel-machine-key-for-backend-app',
									value: pulumi.secret(zitadelMachineKey),
								},
							]
						: []),
					...(zitadelOrganizerProvisionerKey
						? [
								{
									name: 'zitadel-machine-key-for-organizer-provisioner',
									value: pulumi.secret(
										zitadelOrganizerProvisionerKey,
									),
								},
							]
						: []),
					...(zitadelFanPasskeyRecoveryKey
						? [
								{
									name: 'zitadel-machine-key-for-fan-passkey-recovery',
									value: pulumi.secret(
										zitadelFanPasskeyRecoveryKey,
									),
								},
							]
						: []),
					// Introspection keys, one per API server. Each lets its API ask
					// ZITADEL whether a token issued for its own project is active,
					// and nothing else. ESO syncs each into its own Kubernetes
					// Secret, mounted only on that API (`fan-api` and its
					// candidate share one). See OpenSpec change
					// `verify-sign-in-tokens-with-introspection`.
					...(zitadelIntrospectionKeys
						? [
								{
									name: 'zitadel-introspection-key-for-fan-api',
									value: pulumi.secret(
										zitadelIntrospectionKeys.fanApi,
									),
								},
								{
									name: 'zitadel-introspection-key-for-admin-console-api',
									value: pulumi.secret(
										zitadelIntrospectionKeys.adminConsoleApi,
									),
								},
								{
									name: 'zitadel-introspection-key-for-organizer-console-api',
									value: pulumi.secret(
										zitadelIntrospectionKeys.organizerConsoleApi,
									),
								},
							]
						: []),
					...(gcpConfig.argocdGoogleChatWebhookUrl
						? [
								{
									name: 'argocd-google-chat-webhook-url',
									value: pulumi.secret(
										gcpConfig.argocdGoogleChatWebhookUrl,
									),
								},
							]
						: []),
					// Private key of the `liverty-music-cluster-bot` GitHub App. The
					// ESO `GithubAccessToken` generator in the `argocd` namespace
					// mints 1-hour installation tokens (Actions: write) from it so
					// ArgoCD Notifications can dispatch `incident-triage.yml`.
					...(gcpConfig.argocdClusterBotPrivateKey
						? [
								{
									name: 'argocd-cluster-bot-private-key',
									value: pulumi.secret(
										gcpConfig.argocdClusterBotPrivateKey,
									),
								},
							]
						: []),
					// X.509 keypair for the Login V2 client (Zitadel chart 10.x). ESO
					// mirrors both halves into the `zitadel-login-service-key` TLS
					// Secret named by `login.loginServiceKeySecretName`.
					...(zitadelLoginServiceKey && zitadelLoginServiceCert
						? [
								{
									name: 'zitadel-login-service-key-crt',
									value: zitadelLoginServiceCert.certPem,
								},
								{
									name: 'zitadel-login-service-key-key',
									value: pulumi.secret(
										zitadelLoginServiceKey.privateKeyPem,
									),
								},
							]
						: []),
					// Session cookie signing secret for the Login V2 pod. ESO mirrors
					// it into the Secret named by `login.sessionCookieSecretName`.
					...(zitadelLoginSessionCookieSecret
						? [
								{
									name: 'zitadel-login-session-cookie-secret',
									value: pulumi.secret(
										zitadelLoginSessionCookieSecret.result,
									),
								},
							]
						: []),
				],
			})

			// 5b. Object storage: a PRIVATE served bucket (`<brandId>-<env>`)
			// fronted by an external HTTPS LB + Cloud CDN at `cdn.<publicDomain>`,
			// and a PRIVATE internal bucket for uploaded originals.
			// Provisioned inside the `workloadEnabled` gate because it grants
			// bucket-scoped IAM bindings to Workload Identity SAs that only exist
			// when the cluster is up; the bindings would dangle without them.
			// Consistent with how Postgres PSC endpoint + SQL IAM users are gated
			// inside KubernetesComponent.
			// NOTE on Domain Restricted Sharing (DRS): the org enforces
			// `iam.allowedPolicyMemberDomains`, which rejects the Cloud CDN
			// cache-fill service agent grant (`Error 412`). The DRS override
			// that unblocks it is NOT managed here — org-policy management requires
			// org/folder-level permission the Pulumi deployer (project Owner + folder
			// Viewer) neither has nor can self-grant (`roles/orgpolicy.policyAdmin`
			// is not project-bindable). It is set out-of-band, once, by an org admin
			// (`gcloud org-policies set-policy` allowAll on this project).
			const objectStorage = new ObjectStorageComponent('object-storage', {
				project: this.project,
				brandId,
				environment,
				location: Regions.Osaka,
				organizerConsoleApiSaEmail:
					kubernetes.organizerConsoleApiServiceAccountEmail,
				seriesImageConsumerSaEmails: {
					'series-image-consumer':
						kubernetes.seriesImageConsumerServiceAccountEmail,
				},
				artistHeroMirrorSaEmail:
					kubernetes.artistHeroMirrorServiceAccountEmail,
				adminConsoleApiSaEmail:
					kubernetes.adminConsoleApiServiceAccountEmail,
				cloudflareConfig,
			})

			this.workloadSAs = {
				backendAppEmail: kubernetes.backendAppServiceAccountEmail,
				fanApiEmail: kubernetes.fanApiServiceAccountEmail,
				seriesImageConsumerEmail:
					kubernetes.seriesImageConsumerServiceAccountEmail,
				artistHeroMirrorEmail:
					kubernetes.artistHeroMirrorServiceAccountEmail,
				adminConsoleApiEmail:
					kubernetes.adminConsoleApiServiceAccountEmail,
				organizerConsoleApiEmail:
					kubernetes.organizerConsoleApiServiceAccountEmail,
				receptionApiEmail: kubernetes.receptionApiServiceAccountEmail,
				zitadelEmail: kubernetes.zitadelServiceAccountEmail,
				esoEmail: kubernetes.esoServiceAccountEmail,
				subnetId: kubernetes.subnet.id,
				storageBucketName: objectStorage.bucketName,
				cdnBaseUrl: objectStorage.cdnBaseUrl,
			}
		}

		// 6. Cloud SQL Instance (Postgres).
		// Always provisioned regardless of `workloadEnabled`. When the
		// workload tier is down, the instance is set to
		// `activationPolicy: NEVER` (stopped — CPU/RAM billing halts, disk
		// + PITR backup retention continues) so dev data survives the
		// shutdown window. The PSC consumer endpoint + cluster-SA IAM SQL
		// users are still gated on `workloadEnabled` inside the component
		// because they bind to cluster-only resources (subnet + Workload
		// Identity SAs).
		new PostgresComponent('postgres', {
			project: this.project,
			region: Regions.Osaka,
			regionName: RegionNames.Osaka,
			environment,
			availabilityType: postgresAvailabilityType,
			workloadEnabled,
			subnetId: this.workloadSAs?.subnetId,
			networkId: network.network.id,
			pscEndpointIp: osakaConfig.postgresPscIp,
			dnsZoneName: network.sqlZone.name,
			appServiceAccountEmail: this.workloadSAs?.backendAppEmail,
			adminServiceAccountEmail: this.workloadSAs?.adminConsoleApiEmail,
			organizerServiceAccountEmail:
				this.workloadSAs?.organizerConsoleApiEmail,
			receptionServiceAccountEmail: this.workloadSAs?.receptionApiEmail,
			zitadelServiceAccountEmail: this.workloadSAs?.zitadelEmail,
			fanApiServiceAccountEmail: this.workloadSAs?.fanApiEmail,
			seriesImageConsumerServiceAccountEmail:
				this.workloadSAs?.seriesImageConsumerEmail,
			artistHeroMirrorServiceAccountEmail:
				this.workloadSAs?.artistHeroMirrorEmail,
			iamDatabaseUsers: cloudSqlUsers,
			postgresAdminPassword: gcpConfig.postgresAdminPassword
				? pulumi.secret(gcpConfig.postgresAdminPassword)
				: undefined,
		})

		// 7. Workload Identity Federation
		const wif = new WorkloadIdentityComponent({
			environment,
			folder: this.folder,
			project: this.project,
		})
		this.githubWorkloadIdentityProvider = wif.githubProvider.name
		this.githubActionsSAEmail = wif.githubActionsSA.email
		this.incidentTriageSAEmail = wif.incidentTriageSA.email

		// 8. Monitoring (Log-Based Alerts + Notification Channels).
		// Runs in all envs (per `refactor-unify-env-dispatch` D4). The outer
		// `gcpConfig.monitoring?.slackNotificationChannels` guard remains as
		// the materialization gate — ESC seeding (Slack channel ID from the
		// GCP Console OAuth flow) controls whether these resources exist
		// in any given env's stack state. Also gated on `workloadEnabled`:
		// alert policies reference cluster log filters that match nothing
		// while the cluster is destroyed (dev shutdown mode).
		if (
			workloadEnabled &&
			gcpConfig.monitoring?.slackNotificationChannels
		) {
			const { slackNotificationChannels, googleChatSpaces } =
				gcpConfig.monitoring
			// Cluster name + location are env-keyed so log-based alert
			// filters target the cluster actually deployed in the current
			// env. Without env-keying, prod alerts would silently match
			// dev cluster log entries (the §refactor-unify-env-dispatch
			// devil's-advocate-C4 bug fix).
			const clusterNameByEnv: Record<Environment, string> = {
				dev: `standard-cluster-${RegionNames.Osaka}`,
				prod: `autopilot-cluster-${RegionNames.Osaka}`,
			}
			// `resource.labels.location` is the zone for dev's zonal Standard
			// cluster, but the bare region for prod's regional Autopilot
			// cluster.
			const clusterLocationByEnv: Record<Environment, string> = {
				dev: `${Regions.Osaka}-a`,
				prod: Regions.Osaka,
			}
			const monitoring = new MonitoringComponent('monitoring', {
				project: this.project,
				slackNotificationChannelIds: [
					slackNotificationChannels.alertBackend,
				],
				googleChatSpaceIds: googleChatSpaces
					? [googleChatSpaces.alertBackend]
					: undefined,
				clusterLocation: clusterLocationByEnv[environment],
				clusterName: clusterNameByEnv[environment],
			})

			// Zitadel observability: latency p99 alert + JWT error rate
			// alert + connection-pool dashboard. Runs in all envs (per
			// `refactor-unify-env-dispatch` D4). Threshold values are
			// generous (50× over steady-state) and won't page on pre-launch
			// prod traffic; future threshold tuning is operational concern.
			new ZitadelMonitoringComponent('zitadel-monitoring', {
				project: this.project,
				slackNotificationChannelIds: [
					slackNotificationChannels.alertBackend,
				],
				googleChatChannels: monitoring.googleChatChannels,
			})
		}

		// 9. Cost Guardrails (all envs).
		// The project budget runs in any env that has
		// `gcpConfig.billingAlertEmail` seeded in ESC (prod: `budgetAmountJpy:
		// '10000'`) and only alerts. The hard caps on paid APIs are the Gemini
		// spend cap below and the Places quotas in §10; see
		// docs/runbooks/paid-api-limits.md.
		// Cloud Billing Budget needs `billingbudgets.googleapis.com`
		// enabled on the consuming project. The `gcp.billing.Budget`
		// resource itself doesn't have an implicit dependency on the
		// API, so we declare it explicitly and dependsOn-link below.
		// First prod up of this block on 2026-05-15 failed at
		// `gcp.billing.Budget` because the API wasn't yet enabled;
		// codifying the API enable here is the IaC fix.
		const billingBudgetsApi = new gcp.projects.Service(
			'billingbudgets',
			{
				project: this.projectId,
				service: 'billingbudgets.googleapis.com',
				// Mirrors `ApiService` — dev gets `false` to avoid
				// re-enable latency on shutdown/restart cycles; prod
				// gets `true` so a clean `pulumi destroy` flips the
				// API off and `gcloud projects delete` can finish
				// without a manual `gcloud services disable` pass.
				disableOnDestroy: environment !== 'dev',
			},
			{ parent: this.project },
		)

		if (gcpConfig.billingAlertEmail) {
			const billingEmailChannel = new gcp.monitoring.NotificationChannel(
				'billing-alert-email',
				{
					project: this.projectId,
					displayName: 'Billing alert email',
					type: 'email',
					labels: {
						email_address: gcpConfig.billingAlertEmail,
					},
				},
				{ parent: this.project },
			)

			new gcp.billing.Budget(
				'cost-budget',
				{
					billingAccount: gcpConfig.billingAccount,
					displayName: `liverty-music-${environment} monthly budget`,
					budgetFilter: {
						projects: [
							pulumi.interpolate`projects/${this.project.number}`,
						],
					},
					amount: {
						specifiedAmount: {
							currencyCode: 'JPY',
							units: gcpConfig.budgetAmountJpy ?? '3000',
						},
					},
					thresholdRules: [
						{ thresholdPercent: 0.5 },
						{ thresholdPercent: 0.9 },
						{ thresholdPercent: 1.0 },
					],
					allUpdatesRule: {
						disableDefaultIamRecipients: false,
						monitoringNotificationChannels: [
							billingEmailChannel.name,
						],
					},
				},
				{ parent: this.project, dependsOn: [billingBudgetsApi] },
			)
		}

		// The Gemini API's monthly spend cap: Cloud Billing refuses further
		// calls once the month's gross cost reaches it. prod only.
		if (environment === 'prod') {
			new SpendCapBudget(
				'gemini-spend-cap',
				{
					accessToken: pulumi.secret(
						gcp.organizations.getClientConfigOutput({
							parent: this.project,
						}).accessToken,
					),
					billingAccount: gcpConfig.billingAccount,
					projectNumber: this.project.number,
					// "Gemini API" in the Cloud Billing catalog.
					serviceId: 'AEFD-7695-64FA',
					displayName: `liverty-music-${environment} Gemini API spend cap`,
					amountJpy: '5500',
					thresholdPercents: [0.5, 0.8, 1],
				},
				{ parent: this.project, dependsOn: [billingBudgetsApi] },
			)
		}

		// 10. Compute Engine quota for GKE nodes.
		// Autopilot manages the nodes, but their VMs and boot disks still draw
		// on this project's Compute Engine quota, and GKE "can only provision
		// infrastructure for your workloads if your project has enough quota"
		// (GKE Autopilot overview). Every Autopilot node boots from a
		// pd-balanced disk of about 100 GB, which counts against the regional
		// SSD-TOTAL-GB quota. At the new-project default of 500 GB, the four prod
		// nodes (~437 GB) left no room for a fifth, so every node auto-upgrade
		// (which surges one extra node) and every scale-up failed with
		// QUOTA_EXCEEDED from 2026-09-27. 1000 GB fits about nine nodes,
		// including the upgrade surge.
		//
		// Requested through the Cloud Quotas API; an increase needs a contact
		// email, so the preference exists only where `quotaContactEmail` is set
		// in ESC.
		if (gcpConfig.quotaContactEmail) {
			const cloudQuotasApi = new gcp.projects.Service(
				'cloudquotas',
				{
					project: this.projectId,
					service: 'cloudquotas.googleapis.com',
					disableOnDestroy: environment !== 'dev',
				},
				{ parent: this.project },
			)

			new gcp.cloudquota.SQuotaPreference(
				'ssd-total-gb-quota',
				{
					parent: pulumi.interpolate`projects/${this.projectId}`,
					service: 'compute.googleapis.com',
					quotaId: 'SSD-TOTAL-GB-per-project-region',
					dimensions: { region: this.region },
					quotaConfig: { preferredValue: '1000' },
					contactEmail: gcpConfig.quotaContactEmail,
					justification:
						'GKE Autopilot node boot disks (pd-balanced) need room for node auto-upgrade surge and scale-up.',
				},
				{ parent: this.project, dependsOn: [cloudQuotasApi] },
			)

			// The project-wide vCPU cap. Once SSD-TOTAL-GB was raised, node
			// creation hit this one next (CPUS_ALL_REGIONS 32/32 during the
			// 2026-10-05 node upgrade). The project runs in one region, so match
			// the regional CPUS limit (100) instead of leaving a lower global cap.
			new gcp.cloudquota.SQuotaPreference(
				'cpus-all-regions-quota',
				{
					parent: pulumi.interpolate`projects/${this.projectId}`,
					service: 'compute.googleapis.com',
					quotaId: 'CPUS-ALL-REGIONS-per-project',
					quotaConfig: { preferredValue: '100' },
					contactEmail: gcpConfig.quotaContactEmail,
					justification:
						'GKE Autopilot node auto-upgrade surge and scale-up in the single region this project uses.',
				},
				{ parent: this.project, dependsOn: [cloudQuotasApi] },
			)

			// Paid-API spend cap (OpenSpec `cap-paid-api-spend`): per-day
			// request caps on Places API (New). The defaults let one looping
			// bug cost about ¥377,000 a day on Text Search alone (75,000/day at
			// $32 per 1,000); a daily quota refuses the request at once, while
			// a budget acts only after billing data lands hours later. Places
			// is not eligible for Cloud Billing spend caps. Values sit a little
			// above observed use (Text Search peaked at 588/day, 2026-05-30 to
			// 2026-10-20); methods the backend never calls get 0. Get Place
			// covers the venue-coordinates-refresh job (at most 1,000 Place
			// Details Essentials calls a run; its first run reads about 900
			// Venues, later runs about 45 a day) plus the consoles' place picks.
			const placesDailyCaps: [
				name: string,
				quotaId: string,
				value: string,
			][] = [
				['search-text', 'SearchTextRequestPerDayPerProject', '1000'],
				['get-place', 'GetPlaceRequestPerDayPerProject', '1200'],
				[
					'autocomplete',
					'AutocompletePlacesRequestPerDayPerProject',
					'100',
				],
				[
					'get-photo-media',
					'GetPhotoMediaRequestPerDayPerProject',
					'0',
				],
				['lookup-media', 'LookupMediaRequestPerDayPerProject', '0'],
				[
					'lookup-review-posts',
					'LookupReviewPostsRequestPerDayPerProject',
					'0',
				],
				[
					'lookup-user-content-summary',
					'LookupUserContentSummaryRequestPerDayPerProject',
					'0',
				],
				['search-media', 'SearchMediaRequestPerDayPerProject', '0'],
				['search-nearby', 'SearchNearbyRequestPerDayPerProject', '0'],
				[
					'search-review-posts',
					'SearchReviewPostsRequestPerDayPerProject',
					'0',
				],
			]
			for (const [name, quotaId, preferredValue] of placesDailyCaps) {
				new gcp.cloudquota.SQuotaPreference(
					`places-${name}-daily-quota`,
					{
						parent: pulumi.interpolate`projects/${this.projectId}`,
						service: 'places.googleapis.com',
						quotaId,
						quotaConfig: { preferredValue },
						// Every value is a decrease of more than 10% from the
						// default, which the Cloud Quotas API rejects unless
						// this check is waived. Each value is still above
						// observed use, so QUOTA_DECREASE_BELOW_USAGE stays on.
						ignoreSafetyChecks:
							'QUOTA_DECREASE_PERCENTAGE_TOO_HIGH',
						contactEmail: gcpConfig.quotaContactEmail,
						justification:
							'Cap paid Places API use near observed volume so a looping bug cannot run up charges.',
					},
					{ parent: this.project, dependsOn: [cloudQuotasApi] },
				)
			}
		}
	}
}
