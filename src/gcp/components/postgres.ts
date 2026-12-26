import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

import type { Environment } from '../../config.js'
import { BACKEND_JOBS, type BackendJob, databaseRole } from '../backend-jobs.js'
import { MAINTENANCE_WINDOW } from '../maintenance-window.js'
import { ApiService } from '../services/api.js'

export type PostgresAvailabilityType = 'ZONAL' | 'REGIONAL'

/**
 * Share of its CPU each shared-core tier can use without end: "An f1-micro VM
 * instance sustains a single vCPU for up to 20% of CPU time. A g1-small VM
 * instance sustains a single vCPU for up to 50% of CPU time"
 * (https://cloud.google.com/compute/docs/general-purpose-machines). The
 * `Cloud SQL CPU High` alert opens above it, so it moves with the tier.
 */
const SUSTAINED_CPU_SHARE = {
	'db-f1-micro': 0.2,
	'db-g1-small': 0.5,
} as const

/** Machine type of the instance, in every environment. */
export const POSTGRES_TIER: keyof typeof SUSTAINED_CPU_SHARE = 'db-f1-micro'

export const POSTGRES_SUSTAINED_CPU_SHARE = SUSTAINED_CPU_SHARE[POSTGRES_TIER]

export interface PostgresComponentArgs {
	project: gcp.organizations.Project
	region: pulumi.Input<string>
	regionName: pulumi.Input<string>
	environment: Environment
	/**
	 * Cloud SQL availability tier. `ZONAL` runs a single primary in one
	 * zone (cost-priority, no automatic failover). `REGIONAL` adds a
	 * synchronous standby in a different zone of the same region,
	 * roughly doubling the instance cost in exchange for an HA SLA with
	 * automatic failover. Resolved upstream from
	 * `liverty-music:postgresAvailabilityType` and passed in by the
	 * caller; default at the call site is `ZONAL` (launch-phase policy).
	 * See the `prod-cost-optimization` OpenSpec change for the rationale
	 * and the `database` capability spec for the staged rollout policy.
	 */
	availabilityType: PostgresAvailabilityType
	/**
	 * Workload tier gate. When `false` (dev shutdown mode), the Cloud SQL
	 * instance is set to `activationPolicy: NEVER` (stopped — CPU/RAM
	 * billing halts, disk + backup retained, data preserved) and the
	 * cluster-coupled satellites (PSC consumer endpoint, IAM SQL users
	 * for in-cluster SAs) are not provisioned because the cluster + its
	 * subnet are gone. The Cloud SQL instance itself, default databases,
	 * DNS record, and human IAM users always persist. See
	 * `docs/runbooks/dev-shutdown-restart.md`.
	 */
	workloadEnabled: boolean
	/**
	 * The ID of the subnet where the PSC Endpoint (IP) will be placed.
	 * Required when `workloadEnabled` is true; the PSC consumer endpoint
	 * is co-destroyed with the cluster subnet when the workload tier is
	 * down.
	 */
	subnetId?: pulumi.Input<string>
	/**
	 * The network self link or ID, required for DNS Private Zone.
	 */
	networkId: pulumi.Input<string>
	/**
	 * Centralized PSC Endpoint IP.
	 */
	pscEndpointIp: pulumi.Input<string>
	/**
	 * Common DNS Zone name for PSC.
	 */
	dnsZoneName: pulumi.Input<string>
	/**
	 * GCP Service Account email for the backend application.
	 * Required when `workloadEnabled` is true (the matching IAM SQL user is
	 * created only when the in-cluster SA exists).
	 */
	appServiceAccountEmail?: pulumi.Input<string>
	/**
	 * GCP Service Account email for the isolated admin-console-api workload.
	 * When provided, a matching IAM SQL user is created so the admin backend
	 * (which runs the same binary and connects via the Cloud SQL Go connector
	 * with Workload Identity IAM auth) authenticates as its OWN IAM DB user
	 * rather than backend-app's. Only meaningful when `workloadEnabled` is true.
	 */
	adminServiceAccountEmail?: pulumi.Input<string>
	/**
	 * GCP Service Account email for the organizer-console-api workload. When
	 * provided, a matching IAM SQL user is created so the organizer backend
	 * (which runs the same binary and connects via the Cloud SQL Go connector
	 * with Workload Identity IAM auth) authenticates as its OWN IAM DB user
	 * (organizer-console-api@<project>.iam). Only meaningful when
	 * `workloadEnabled` is true.
	 */
	organizerServiceAccountEmail?: pulumi.Input<string>
	/**
	 * GCP Service Account email for the reception-api workload. When provided, a
	 * matching IAM SQL user (reception-api@<project>.iam) is created. Only
	 * meaningful when `workloadEnabled` is true.
	 */
	receptionServiceAccountEmail?: pulumi.Input<string>
	/**
	 * GCP Service Account email for self-hosted Zitadel. When provided, a
	 * dedicated `zitadel` database and matching IAM SQL user are created so
	 * Zitadel can connect through Cloud SQL Auth Proxy with IAM authentication.
	 */
	zitadelServiceAccountEmail?: pulumi.Input<string>
	/**
	 * GCP Service Account email for the fan-api workload (the `backend-app`
	 * successor under the audience-tier naming convention). When provided, a
	 * matching IAM SQL user is created so fan-api authenticates as its OWN IAM DB
	 * user via the Cloud SQL Go connector with Workload Identity IAM auth. Added
	 * additively alongside the backend-app user during the migration. Only
	 * meaningful when `workloadEnabled` is true.
	 */
	fanApiServiceAccountEmail?: pulumi.Input<string>
	/**
	 * workflow-worker GCP SA email. When provided (workload up), a matching IAM
	 * SQL user (workflow-worker@<project>.iam) is created so the worker
	 * authenticates as its OWN IAM DB user.
	 */
	workflowWorkerServiceAccountEmail?: pulumi.Input<string>
	/**
	 * artist-hero-mirror GCP SA email. When provided (workload up), a matching
	 * IAM SQL user (artist-hero-mirror@<project>.iam) is created so the daily
	 * CronJob authenticates as its OWN IAM DB user.
	 */
	artistHeroMirrorServiceAccountEmail?: pulumi.Input<string>
	/**
	 * GCP Service Account email of each backend CronJob program. A matching IAM
	 * SQL user is created for each, with the PostgreSQL role of the job.
	 * Required when `workloadEnabled` is true.
	 */
	jobServiceAccountEmails?: Record<BackendJob, pulumi.Input<string>>
	/**
	 * Human user emails that require IAM database authentication access.
	 */
	iamDatabaseUsers?: string[]
	/**
	 * Password for the Cloud SQL built-in postgres admin user.
	 * Used by Atlas Operator for schema management and migrations.
	 */
	postgresAdminPassword?: pulumi.Input<string>
}

/**
 * PostgresDatabase provisions a PostgreSQL instance on Google Cloud SQL.
 * It follows 2026 best practices:
 * - PostgreSQL 18
 * - Enterprise edition (Standard)
 * - Private Service Connect (PSC)
 * - IAM Database Authentication
 * - High Availability (Regional)
 * - Integrated PSC Endpoint & Cloud DNS Record
 */
export class PostgresComponent extends pulumi.ComponentResource {
	// public readonly instance: gcp.sql.DatabaseInstance
	// public readonly database: gcp.sql.Database
	// public readonly pscAddress: gcp.compute.Address
	// public readonly pscForwardingRule: gcp.compute.ForwardingRule
	// public readonly dnsRecord: gcp.dns.RecordSet

	constructor(
		name: string,
		args: PostgresComponentArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super('gcp:liverty-music:PostgresComponent', name, args, opts)

		const {
			project,
			region,
			regionName,
			environment,
			availabilityType,
			workloadEnabled,
			subnetId,
			networkId,
			pscEndpointIp,
			dnsZoneName,
			appServiceAccountEmail,
			adminServiceAccountEmail,
			organizerServiceAccountEmail,
			receptionServiceAccountEmail,
			zitadelServiceAccountEmail,
			fanApiServiceAccountEmail,
			workflowWorkerServiceAccountEmail,
			artistHeroMirrorServiceAccountEmail,
			jobServiceAccountEmails,
			iamDatabaseUsers = [],
			postgresAdminPassword,
		} = args

		const apiService = new ApiService(project, environment)
		const enabledApis = apiService.enableApis([
			'sqladmin.googleapis.com', // Required for Cloud SQL
			'servicenetworking.googleapis.com', // Required for PSC
		])

		// 2. Provision Cloud SQL Instance (Producer).
		// `activationPolicy` flips to `NEVER` (stopped) when `workloadEnabled`
		// is false so CPU/RAM billing halts; disk + PITR backup retention
		// continues so the dev database survives the shutdown window. Both
		// `deletionProtection` (Pulumi side) and `deletionProtectionEnabled`
		// (Cloud SQL side) are hard-coded to `true` — dev shutdown is meant
		// to be reversible, not destructive, so accidentally calling
		// `pulumi destroy` on this instance should error rather than wipe
		// data.
		//
		// TODO(#287): the activationPolicy flip races with the Zitadel
		// orchestrator destroy (Zitadel destroys make HTTP API calls into
		// the in-cluster pod that writes to this instance; if GCP completes
		// the STOP first, those calls fail). Fix is to expose this
		// `instance` from `Gcp`, reorder `src/index.ts` to construct `Gcp`
		// before `Zitadel`, and add `dependsOn: [instance]` to the Zitadel
		// provider. Tracked separately; runbook §A5b documents the
		// operator-side mitigation until the reorder lands.
		//
		// To genuinely delete the instance (long-term decommission), apply
		// the two protection flags in this order across separate
		// `pulumi up` runs to avoid a half-protected state:
		//   1. `deletionProtectionEnabled: false`  → `pulumi up`
		//      (Cloud SQL API-side lock released)
		//   2. `deletionProtection: false`         → `pulumi up`
		//      (Pulumi resource-side guard released)
		//   3. `pulumi destroy --target <urn>`     (now safe)
		// Reversing 1↔2 leaves Pulumi willing to call delete but the API
		// rejects with HTTP 400 because the instance is still locked.
		// Connection budget (prod, one replica per workload). The default
		// `max_connections` of `db-f1-micro` is 25 (Cloud SQL sets it from the
		// memory: about 0.5 GB gives 25, 1.7 GB gives 50). A release exhausted the
		// 22 slots left after the superuser reserve, so prod sets `max_connections`
		// to 40 by flag below (dev keeps the default). PostgreSQL reserves 3 for superusers by default
		// (`superuser_reserved_connections`; Cloud SQL's own value was not
		// verified), which leaves 37 for the workloads below. Each number is the
		// pool ceiling set in that workload's manifest, and pools open connections
		// lazily. Update the table in the same change that edits a pool.
		//
		//   workload                ceiling  why this many
		//   Zitadel                    4     2 projection workers + 2 for requests
		//   workflow-worker            5     one pool shared by the workflows and DBOS (DBOS's minimum)
		//   fan-api                    3     the fan API; its DBOS client keeps 1 for LISTEN
		//   fan-api-candidate          2     the preview lane; it keeps 1 for LISTEN
		//   admin-console-api          2     the DBOS client keeps 1 for LISTEN
		//   organizer-console-api      1
		//   reception-api              1
		//   always on                 18
		//   CronJobs (UTC): sales-reminders (2) every 15 minutes; official-page-check
		//   (2) at 08:00; concert-discovery (2) at 09:00; artist-image-sync (1) at 10:00; artist-hero-mirror (1) at
		//   10:30; sales-phase-discovery (1) at 12:00; official-site-refresh (1) and venue-coordinates-refresh (1)
		//   together at 19:00; artist-refresh (1) at 20:00; musicbrainz-import (1) at
		//   18:00, which runs about 65 minutes and so is still running when the
		//   two 19:00 jobs start.
		//   At the ceilings the worst overlap is 5 (sales-reminders with the
		//   import and the two 19:00 jobs), so 23 of 37. A run that lasts past
		//   20:00 (activeDeadlineSeconds allows four hours) also meets
		//   artist-refresh; that is one more connection (24 of 37).
		//
		// What exhausts the slots is a release, not the steady state. 7 days to
		// 2026-11-25 averaged 12 connections for the application database and 4
		// for Zitadel (hourly maxima 18 and 8, not necessarily in the same hour),
		// and the pools are close to what the workloads use (peak active
		// connections: API Pods 2, workflow-worker 5, CronJobs 1), so there is little
		// to trim. But a backend release rolls every workload at once, and an old Pod
		// keeps its pool until it exits (a 120 s preStop, then the shutdown) while the
		// new Pod opens its own, so each rolled workload holds two pools for two to
		// three minutes. On 2026-11-25 that failed 37 fan-api requests. A strategy of
		// `maxSurge: 0` does not change this: the replacement starts as soon as the
		// old Pod begins to terminate.
		//
		// So the peak of a release is not bounded by the table. At the ceilings
		// it could reach twice the 18 always on (36 of the 37) if everything rolled
		// together, and a CronJob running at that time would go above the 37; it
		// holds because pools open lazily and the rollouts do not line up.
		// Zitadel exports no pool metrics, so its 4 is judged from the connection
		// count alone (hourly mean 4.1, which includes idle connections): if
		// login slows, raise it to 5 first.
		//
		// The overlap lasts as long as an old Pod's preStop plus shutdown. A
		// shorter preStop (the 120 s is there for load balancer draining; check
		// what each API needs) would shorten it, and a larger tier would raise the
		// limit. `maxSurge: 0` (also on the candidate lane) and ArgoCD sync waves
		// would not: a wave waits for the new Pods, not for the old ones to exit.
		// None of these has been tried.
		//
		// Restoring HA at launch (`replicas: 2`, overlays/prod/kustomization.yaml)
		// doubles every pool above, so it needs the larger tier below.
		//
		// Why 40, and what to watch. Over 7 days to 2026-11-25 the instance used
		// 21% of its 614 MiB of memory on average and 31% at the peak (Cloud
		// Monitoring `database/memory/components`), and CPU 16% on average (55%
		// at the hourly peak). More connections cost memory (the PostgreSQL docs
		// give no per-connection figure), and Google's docs warn that IAM database
		// authentication on a shared-core instance can be slow or time out when
		// CPU is high; `db-f1-micro` is also outside the Cloud SQL SLA. Remove the
		// flag if memory use passes 70% or connection latency and timeouts rise.
		//
		// If this budget is outgrown, the next step is a larger tier, not another
		// pool trimmed. `db-g1-small` defaults to 50 (the memory table above) and
		// costs about 7.2 yen per hour in Osaka against 2.2 now (list prices of
		// 2026-11-25, Cloud Billing Catalog), about 3,700 yen more per month.
		// Managed connection pooling needs Enterprise Plus, so it is not an option
		// on this tier.
		const postgresDbName = `postgres-${regionName}`
		const instance = new gcp.sql.DatabaseInstance(
			postgresDbName,
			{
				name: postgresDbName,
				project: project.projectId,
				region: region,
				databaseVersion: 'POSTGRES_18',
				deletionProtection: true,
				settings: {
					tier: POSTGRES_TIER, // Small Start (Shared CPU)
					edition: 'ENTERPRISE', // Standard Edition
					availabilityType,
					activationPolicy: workloadEnabled ? 'ALWAYS' : 'NEVER',
					diskSize: 10,
					diskType: 'PD_SSD',
					diskAutoresize: true,
					// Cap autoresize: Cloud SQL storage only grows and is
					// billed for its size even after data shrinks. Prod used
					// ~0.3 GB of 10 GB on 2026-10-06 (optimize-prod-gke-cost D8).
					//
					// Only while the instance runs: a STOPPED instance rejects
					// every settings change except activationPolicy and
					// deletionProtectionEnabled unless the same operation
					// starts it. Leaving the field unset keeps the stored value,
					// and a restart (activationPolicy -> ALWAYS) applies the
					// limit in that same update.
					diskAutoresizeLimit: workloadEnabled ? 20 : undefined,
					deletionProtectionEnabled: true,
					backupConfiguration: {
						enabled: true,
						startTime: '18:00', // 18:00 UTC = 03:00 JST (next day)
						pointInTimeRecoveryEnabled: true,
						transactionLogRetentionDays: 7,
					},
					maintenanceWindow: MAINTENANCE_WINDOW,
					ipConfiguration: {
						ipv4Enabled: false, // Private only
						sslMode: 'ENCRYPTED_ONLY',
						enablePrivatePathForGoogleCloudServices: true, // Optional but good for BQ etc.
						pscConfigs: [
							{
								pscEnabled: true,
								allowedConsumerProjects: [project.projectId],
							},
						],
					},
					insightsConfig: {
						queryInsightsEnabled: true,
						recordApplicationTags: true,
						recordClientAddress: false,
					},
					databaseFlags: [
						// Prod only. Dev keeps the tier default of 25: it is stopped,
						// and a stopped instance rejects a settings change, so a flag
						// tied to `workloadEnabled` would be proposed for removal
						// each time dev is stopped again. Changing it restarts the
						// database. See the connection budget above.
						...(environment === 'prod'
							? [{ name: 'max_connections', value: '40' }]
							: []),
						{ name: 'cloudsql.iam_authentication', value: 'on' },
						{ name: 'log_checkpoints', value: 'on' },
						{ name: 'log_connections', value: 'on' },
						{ name: 'log_disconnections', value: 'on' },
						{ name: 'log_lock_waits', value: 'on' },
						{ name: 'log_min_duration_statement', value: '1000' },
					],
				},
			},
			{
				dependsOn: enabledApis,
				parent: this,
				// A stopped instance rejects this change (see diskAutoresizeLimit
				// above). Ignoring it keeps the stored window until a restart,
				// whose update applies the new one.
				ignoreChanges: workloadEnabled
					? []
					: ['settings.maintenanceWindow'],
			},
		)

		// 4 + 5. PSC consumer endpoint and DNS A-record — gated on
		// `workloadEnabled`. The PSC Address is bound to the cluster
		// subnet (created inside `KubernetesComponent`), so when the
		// workload tier is destroyed the subnet goes with it; recreating
		// the same `10.10.10.10` address + forwarding rule on restart
		// reattaches to the same provider-side Cloud SQL service
		// attachment, and the same hashed `.sql.goog` DNS A-record
		// points at it. Cloud SQL itself never moves between cycles.
		if (workloadEnabled) {
			if (!subnetId) {
				throw new Error(
					'PostgresComponent: `subnetId` is required when ' +
						'`workloadEnabled` is true (the PSC consumer endpoint ' +
						'is bound to the cluster subnet).',
				)
			}
			// 4a. Static Internal IP Reservation
			const pscAddress = new gcp.compute.Address(
				`psc-endpoint-ip-${postgresDbName}`,
				{
					name: `psc-endpoint-ip-${postgresDbName}`,
					region: region,
					subnetwork: subnetId,
					addressType: 'INTERNAL',
					address: pscEndpointIp,
				},
				{ parent: this, deleteBeforeReplace: true }, // Static IPs can be finicky
			)

			// 4b. Forwarding Rule (The Endpoint)
			new gcp.compute.ForwardingRule(
				`psc-endpoint-${postgresDbName}`,
				{
					name: `psc-endpoint-${postgresDbName}`,
					region: region,
					network: networkId,
					subnetwork: subnetId,
					ipAddress: pscAddress.id,
					target: instance.pscServiceAttachmentLink, // Connect to SQL
					loadBalancingScheme: '', // Must be empty for PSC
				},
				{ parent: this },
			)

			// 5. DNS Record (Hashed .sql.goog domain required for Cloud SQL Connector)
			// The SDK/Auth Proxy internally resolves the instance connection name to this specific
			// hashed domain for TLS handshake and certificate validation.
			new gcp.dns.RecordSet(
				`private-db-a-record-${postgresDbName}`,
				{
					name: instance.dnsName,
					managedZone: dnsZoneName,
					type: 'A',
					ttl: 300,
					rrdatas: [pscAddress.address],
				},
				{ parent: this },
			)
		}

		const livertyMusicDbName = 'liverty-music'

		// 6. Create default database
		new gcp.sql.Database(
			livertyMusicDbName,
			{
				name: livertyMusicDbName,
				project: project.projectId,
				instance: instance.name,
				charset: 'UTF8',
				collation: 'en_US.UTF8',
			},
			{ parent: this },
		)

		// 7 + 7b. Cluster-SA IAM SQL users — gated on `workloadEnabled`.
		// `backend-app` and `zitadel` GCP SAs are created by
		// `KubernetesComponent` (Workload Identity bindings), so they only
		// exist while the workload tier is up. The Cloud SQL IAM users
		// referencing those SA emails are co-destroyed with the SAs on
		// shutdown and re-created on restart. The `zitadel` database
		// itself is created always (lives inside the preserved Cloud SQL
		// instance), so Zitadel's `Database.postgres.Admin.ExistingDatabase=true`
		// path keeps working through cycles.
		const zitadelDbName = 'zitadel'
		const zitadelDb = new gcp.sql.Database(
			zitadelDbName,
			{
				name: zitadelDbName,
				project: project.projectId,
				instance: instance.name,
				charset: 'UTF8',
				collation: 'en_US.UTF8',
			},
			{ parent: this },
		)
		if (workloadEnabled) {
			if (!appServiceAccountEmail) {
				throw new Error(
					'PostgresComponent: `appServiceAccountEmail` is required ' +
						'when `workloadEnabled` is true.',
				)
			}
			// What a backend user may do in the database is decided by its role
			// (`databaseRoles`): a backend migration creates the role of each
			// process and grants it what the code of that process uses, so the
			// role has to exist before the user is assigned it (OpenSpec change
			// `grant-each-process-only-what-it-uses`).
			//
			// backend-app has the roles of the two jobs that start workflows and
			// still run under it; it goes with them once their manifests name
			// their own users (OpenSpec change
			// `grant-each-process-only-what-it-uses`, migration plan step 3).
			const backendApp = 'backend-app'
			const iamUserName = pulumi
				.output(appServiceAccountEmail)
				.apply((email) => email.replace('.gserviceaccount.com', ''))

			new gcp.sql.User(
				backendApp,
				{
					name: iamUserName,
					project: project.projectId,
					instance: instance.name,
					type: 'CLOUD_IAM_SERVICE_ACCOUNT',
					databaseRoles: [
						databaseRole('concert-discovery'),
						databaseRole('sales-reminders'),
					],
				},
				{ parent: this, dependsOn: [instance] },
			)

			// admin-console-api IAM SQL user — only when the admin SA exists.
			// The isolated admin workload runs the same backend binary and
			// connects through the in-process Cloud SQL Go connector with
			// Workload Identity IAM auth, so it needs its OWN IAM DB user
			// (admin-console-api@<project>.iam) to log in — it must not reuse
			// backend-app's user. Same CLOUD_IAM_SERVICE_ACCOUNT pattern +
			// email-minus-suffix transform as backend-app above.
			if (adminServiceAccountEmail) {
				const adminIamUserName = pulumi
					.output(adminServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					'admin-console-api',
					{
						name: adminIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole('admin-console-api')],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}

			// organizer-console-api IAM SQL user — only when the organizer SA
			// exists. The organizer workload runs the same backend binary and
			// connects through the in-process Cloud SQL Go connector with Workload
			// Identity IAM auth, so it needs its OWN IAM DB user
			// (organizer-console-api@<project>.iam) to log in — it must not reuse
			// fan-api's or admin-console-api's user. Same CLOUD_IAM_SERVICE_ACCOUNT
			// pattern + email-minus-suffix transform as the users above.
			if (organizerServiceAccountEmail) {
				const organizerIamUserName = pulumi
					.output(organizerServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					'organizer-console-api',
					{
						name: organizerIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole('organizer-console-api')],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}

			// reception-api IAM SQL user — only when the reception SA exists. Same
			// pattern as the users above.
			if (receptionServiceAccountEmail) {
				const receptionIamUserName = pulumi
					.output(receptionServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					'reception-api',
					{
						name: receptionIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole('reception-api')],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}

			// Zitadel IAM SQL user — only when the Zitadel SA exists.
			// Self-hosted Zitadel connects via Cloud SQL Auth Proxy with
			// --auto-iam-authn, so no password is ever held. Ownership of the
			// `zitadel` database is granted by a separate Atlas/SQL task
			// because Cloud SQL IAM users cannot be made OWNER via
			// gcp.sql.User directly.
			if (zitadelServiceAccountEmail) {
				const zitadelIamUserName = pulumi
					.output(zitadelServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					zitadelDbName,
					{
						name: zitadelIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
					},
					{
						parent: this,
						dependsOn: [instance, zitadelDb],
					},
				)
			}

			// fan-api IAM SQL user — only when the fan-api SA exists. The
			// backend-app successor runs the same backend binary and connects
			// through the in-process Cloud SQL Go connector with Workload Identity
			// IAM auth, so it needs its OWN IAM DB user (fan-api@<project>.iam) to
			// log in. Created additively alongside the backend-app user; the
			// app-schema grants for this user are applied by a backend grant
			// migration before DATABASE_USER flips at cutover.
			if (fanApiServiceAccountEmail) {
				const fanApiIamUserName = pulumi
					.output(fanApiServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					'fan-api',
					{
						name: fanApiIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole('fan-api')],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}

			// workflow-worker IAM SQL user — only when its SA exists.
			if (workflowWorkerServiceAccountEmail) {
				const workflowWorkerIamUserName = pulumi
					.output(workflowWorkerServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					'workflow-worker',
					{
						name: workflowWorkerIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole('workflow-worker')],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}

			// artist-hero-mirror IAM SQL user — only when its SA exists. It holds
			// the `artist_hero_mirror` role, which a backend migration creates and
			// grants; assigning a role that does not exist fails.
			if (artistHeroMirrorServiceAccountEmail) {
				const artistHeroMirrorIamUserName = pulumi
					.output(artistHeroMirrorServiceAccountEmail)
					.apply((email) => email.replace('.gserviceaccount.com', ''))

				new gcp.sql.User(
					'artist-hero-mirror',
					{
						name: artistHeroMirrorIamUserName,
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole('artist-hero-mirror')],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}

			// One IAM SQL user for each backend CronJob program, with the role of
			// the job (OpenSpec change `grant-each-process-only-what-it-uses`). The
			// role has to exist first: a backend migration creates it.
			if (!jobServiceAccountEmails) {
				throw new Error(
					'PostgresComponent: `jobServiceAccountEmails` is required ' +
						'when `workloadEnabled` is true.',
				)
			}
			for (const job of BACKEND_JOBS) {
				new gcp.sql.User(
					job,
					{
						name: pulumi
							.output(jobServiceAccountEmails[job])
							.apply((email) =>
								email.replace('.gserviceaccount.com', ''),
							),
						project: project.projectId,
						instance: instance.name,
						type: 'CLOUD_IAM_SERVICE_ACCOUNT',
						databaseRoles: [databaseRole(job)],
					},
					{ parent: this, dependsOn: [instance] },
				)
			}
		}

		// 8. Create Cloud IAM SQL Users for human access (e.g., Cloud SQL Studio)
		for (const email of iamDatabaseUsers) {
			const sanitizedName = email.replace(/[@.]/g, '-')
			new gcp.sql.User(
				`iam-user-${sanitizedName}`,
				{
					name: email,
					project: project.projectId,
					instance: instance.name,
					type: 'CLOUD_IAM_USER',
				},
				{ parent: this, dependsOn: [instance] },
			)

			new gcp.projects.IAMMember(
				`iam-user-${sanitizedName}-x-cloudsql-instance-user`,
				{
					project: project.projectId,
					role: 'roles/cloudsql.instanceUser',
					member: `user:${email}`,
				},
				{ parent: this },
			)
		}

		// 9. Set password on built-in postgres admin user
		// Atlas Operator connects as postgres (cloudsqlsuperuser) to run migrations
		// that create schemas and grant permissions to the IAM SA user.
		if (postgresAdminPassword) {
			new gcp.sql.User(
				'postgres-admin',
				{
					name: 'postgres',
					project: project.projectId,
					instance: instance.name,
					password: postgresAdminPassword,
					type: 'BUILT_IN',
				},
				{ parent: this, dependsOn: [instance] },
			)
		}

		this.registerOutputs({
			instanceConnectionName: instance.connectionName,
			pscServiceAttachment: instance.pscServiceAttachmentLink,
		})
	}
}
