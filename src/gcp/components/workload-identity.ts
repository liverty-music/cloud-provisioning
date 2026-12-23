import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'

import type { Environment } from '../../config.js'
import { IamService, Roles } from '../services/iam.js'

export interface WorkloadIdentityComponentArgs {
	environment: Environment
	folder: gcp.organizations.Folder | pulumi.Output<gcp.organizations.Folder>
	project: gcp.organizations.Project
}

export class WorkloadIdentityComponent extends pulumi.ComponentResource {
	public readonly pool: gcp.iam.WorkloadIdentityPool
	public readonly provider: gcp.iam.WorkloadIdentityPoolProvider
	public readonly githubProvider: gcp.iam.WorkloadIdentityPoolProvider
	public readonly githubActionsSA: gcp.serviceaccount.Account
	public readonly incidentTriageSA: gcp.serviceaccount.Account

	private readonly iamService: IamService
	private readonly PULUMI_ORG = 'pannpers'
	private readonly PULUMI_OIDC_ISSUER = 'https://api.pulumi.com/oidc'

	constructor(
		args: WorkloadIdentityComponentArgs,
		opts?: pulumi.ComponentResourceOptions,
	) {
		super(
			'gcp:liverty-music:WorkloadIdentityFederation',
			'WorkloadIdentityFederation',
			args,
			opts,
		)

		const { environment, folder, project } = args

		this.iamService = new IamService(project)

		// 1. Create Workload Identity Pool (per environment)
		// This pool is for ALL external providers.
		this.pool = new gcp.iam.WorkloadIdentityPool(
			`external-providers`,
			{
				workloadIdentityPoolId: `external-providers`,
				project: project.projectId,
				displayName: `Workload Identity Pool`,
				description: `Workload Identity Pool for external providers in ${environment} environment`,
			},
			{ parent: this },
		)

		// 2. Create OIDC Provider for Pulumi Deployments
		this.provider = new gcp.iam.WorkloadIdentityPoolProvider(
			`pulumi-provider`,
			{
				workloadIdentityPoolId: this.pool.workloadIdentityPoolId,
				workloadIdentityPoolProviderId: 'pulumi-provider',
				project: project.projectId,
				displayName: 'Pulumi Deployments OIDC Provider',
				description:
					'OIDC Provider for Pulumi Deployments authentication',
				attributeMapping: {
					'google.subject': 'assertion.sub',
					// The stack of this project a Deployments token was issued
					// for, from its subject
					// `pulumi:deploy:org:<org>:project:<project>:stack:<stack>:operation:<op>:scope:write`.
					// Only this provider sets it, so a binding on it admits
					// Pulumi Deployments of this project and nothing else in the
					// pool (the GitHub provider shares the pool). A token of
					// another project leaves it empty.
					'attribute.pulumi_stack': `assertion.sub.extract('pulumi:deploy:org:${this.PULUMI_ORG}:project:${pulumi.getProject()}:stack:{stack}:')`,
				},
				attributeCondition: `assertion.sub.startsWith('pulumi:deploy:org:${this.PULUMI_ORG}:')`,
				oidc: {
					issuerUri: this.PULUMI_OIDC_ISSUER,
					allowedAudiences: [this.PULUMI_ORG],
				},
			},
			{ parent: this, dependsOn: [this.pool] },
		)

		// 3. Create OIDC Provider for GitHub Actions
		// Only these workflow files may authenticate, each only from the refs
		// it runs from: `main`, plus release tags for the two release
		// workflows. Every other workflow in the liverty-music repositories
		// that can mint an OIDC token (the Claude workflows read text anyone
		// can post on the public repositories) or a workflow edited on a
		// feature branch is refused here, before any service account binding
		// is considered. `job_workflow_ref` names the workflow file and the ref
		// it ran from, e.g.
		// `liverty-music/frontend/.github/workflows/push-image.yaml@refs/tags/v1.2.3`.
		// Workflows triggered by issue or pull request comments run with the
		// default branch as their ref, which is why the file is part of the
		// check and not only the ref. Tags are not protected by a ruleset, so
		// a workflow that never runs from a tag must not be admitted from one:
		// otherwise a tag on an edited commit would pass.
		const allowedGithubWorkflows: { file: string; releaseTags: boolean }[] =
			[
				{
					file: 'liverty-music/backend/.github/workflows/deploy.yml',
					releaseTags: true,
				},
				{
					file: 'liverty-music/frontend/.github/workflows/push-image.yaml',
					releaseTags: true,
				},
				{
					file: 'liverty-music/cloud-provisioning/.github/workflows/bump-prod-pin.yml',
					releaseTags: false,
				},
				{
					file: 'liverty-music/cloud-provisioning/.github/workflows/zitadel-login.yml',
					releaseTags: false,
				},
				{
					file: 'liverty-music/cloud-provisioning/.github/workflows/incident-triage.yml',
					releaseTags: false,
				},
			]
		const allowedWorkflowCondition = allowedGithubWorkflows
			.map(({ file, releaseTags }) =>
				[
					`attribute.job_workflow_ref == '${file}@refs/heads/main'`,
					...(releaseTags
						? [
								`attribute.job_workflow_ref.startsWith('${file}@refs/tags/')`,
							]
						: []),
				].join(' || '),
			)
			.join(' || ')
		this.githubProvider = new gcp.iam.WorkloadIdentityPoolProvider(
			`github-provider`,
			{
				workloadIdentityPoolId: this.pool.workloadIdentityPoolId,
				workloadIdentityPoolProviderId: 'github-provider',
				project: project.projectId,
				displayName: 'GitHub Actions OIDC Provider',
				description: 'OIDC Provider for GitHub Actions authentication',
				attributeMapping: {
					'google.subject': 'assertion.sub',
					'attribute.actor': 'assertion.actor',
					'attribute.repository': 'assertion.repository',
					'attribute.repository_owner': 'assertion.repository_owner',
					// A condition may only read mapped attributes.
					'attribute.job_workflow_ref': 'assertion.job_workflow_ref',
				},
				attributeCondition: `attribute.repository_owner == 'liverty-music' && (${allowedWorkflowCondition})`,
				oidc: {
					issuerUri: 'https://token.actions.githubusercontent.com',
				},
			},
			{ parent: this, dependsOn: [this.pool] },
		)

		// 3. Create Service Account for Pulumi Deployments
		const pulumiSAName = 'pulumi-cloud'
		const pulumiSA = this.iamService.createServiceAccount(
			pulumiSAName,
			pulumiSAName,
			'Pulumi Cloud Service Account',
			'Service Account for Pulumi Deployments to provision resources',
			this,
		)

		// 4. Grant workloadIdentityUser to Pulumi Deployments of this stack only.
		// The pool also holds the GitHub provider, so a pool-wide `*` member
		// would let any liverty-music GitHub Actions workflow impersonate this
		// project Owner account. `attribute.pulumi_stack` is set only by the
		// Pulumi provider (see above).
		this.iamService.bindWifUser(
			pulumiSAName,
			`attribute.pulumi_stack/${pulumi.getStack()}`,
			pulumiSA,
			this.pool,
			this,
		)

		// 5. Grant owner role to the service account on the project
		this.iamService.bindProjectRoles(
			[Roles.Project.Owner],
			pulumiSAName,
			pulumiSA.email,
			this,
		)

		// 6. Grant folderViewer role to the service account on the folder
		this.iamService.bindFolderRoles(
			[Roles.ResourceManager.FolderViewer],
			pulumiSAName,
			pulumiSA.email,
			folder,
			this,
		)

		// 7. GitHub Actions CI/CD Service Account
		const githubActionsSAName = 'github-actions'
		this.githubActionsSA = this.iamService.createServiceAccount(
			githubActionsSAName,
			githubActionsSAName,
			'GitHub Actions Service Account',
			'Service Account for GitHub Actions to push images to Artifact Registry',
			this,
		)

		// Grant Artifact Registry Writer to GitHub Actions SA
		this.iamService.bindProjectRoles(
			[Roles.ArtifactRegistry.Writer],
			githubActionsSAName,
			this.githubActionsSA.email,
			this,
		)

		// Enable backend CI job to impersonate GitHub Actions SA via WIF
		this.iamService.bindWifUser(
			`${githubActionsSAName}-backend`,
			`attribute.repository/liverty-music/backend`,
			this.githubActionsSA,
			this.pool,
			this,
		)

		// Enable frontend CI job to impersonate GitHub Actions SA via WIF
		this.iamService.bindWifUser(
			`${githubActionsSAName}-frontend`,
			`attribute.repository/liverty-music/frontend`,
			this.githubActionsSA,
			this.pool,
			this,
		)

		// Enable the cloud-provisioning `bump-prod-pin.yml` workflow to
		// impersonate the GitHub Actions SA via WIF. It only reads prod AR
		// (`crane manifest` provenance gate) before pushing the kustomize
		// pin-bump; without this binding the auth step fails with
		// `iam.serviceAccounts.getAccessToken denied`. See OpenSpec change
		// `automate-prod-pin-bump`.
		this.iamService.bindWifUser(
			`${githubActionsSAName}-cloud-provisioning`,
			`attribute.repository/liverty-music/cloud-provisioning`,
			this.githubActionsSA,
			this.pool,
			this,
		)

		// 8. Read-only identity for the cloud-provisioning `incident-triage.yml`
		// workflow, in which Claude investigates ArgoCD-detected incidents.
		// Exactly two roles: Kubernetes objects/events and Cloud Logging. No
		// `pods/log`, `pods/exec` or Secret access (every predefined GKE role
		// with `getLogs` also grants those); container logs come from Cloud
		// Logging instead. Kept separate from `github-actions` so the Artifact
		// Registry writer does not also gain read-everything. See OpenSpec
		// change `autonomous-incident-response` (D8).
		const incidentTriageSAName = 'incident-triage'
		this.incidentTriageSA = this.iamService.createServiceAccount(
			incidentTriageSAName,
			incidentTriageSAName,
			'Incident Triage Service Account',
			'Read-only identity for the incident-triage GitHub Actions workflow',
			this,
		)

		this.iamService.bindProjectRoles(
			[Roles.Container.Viewer, Roles.Logging.Viewer],
			incidentTriageSAName,
			this.incidentTriageSA.email,
			this,
		)

		this.iamService.bindWifUser(
			`${incidentTriageSAName}-cloud-provisioning`,
			`attribute.repository/liverty-music/cloud-provisioning`,
			this.incidentTriageSA,
			this.pool,
			this,
		)

		this.registerOutputs({
			pool: this.pool,
			provider: this.provider,
			githubProvider: this.githubProvider,
		})
	}
}
