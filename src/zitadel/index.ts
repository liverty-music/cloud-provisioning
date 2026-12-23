import * as gcp from '@pulumi/gcp'
import * as pulumi from '@pulumi/pulumi'
import * as zitadel from '@pulumiverse/zitadel'

import type { Environment } from '../config.js'
import { ActionsV2Component } from './components/actions-v2.js'
import {
	ADMIN_CONSOLE_ROLE_ADMIN,
	AdminConsoleComponent,
} from './components/admin-console.js'
import { AdminOrgConfigComponent } from './components/admin-org-config.js'
import { E2eTestUserComponent } from './components/e2e-test-user.js'
import { FanPasskeyRecoveryComponent } from './components/fan-passkey-recovery.js'
import { FrontendComponent } from './components/frontend.js'
import { GoogleAdminIdpComponent } from './components/google-admin-idp.js'
import { HumanAdminComponent } from './components/human-admin.js'
import { MachineUserComponent } from './components/machine-user.js'
import { OrganizerConsoleComponent } from './components/organizer-console.js'
import { OrganizerProvisionerComponent } from './components/organizer-provisioner.js'
import { SigninProbeUserComponent } from './components/signin-probe-user.js'
import { SmtpComponent } from './components/smtp.js'
import {
	adminOrgIdMap,
	BACKEND_WEBHOOK_BASE_URL,
	e2eTestFanSlots,
	LOGIN_EVENT_PATH,
	PASSKEY_EVENT_PATH,
	PASSWORD_SETUP_REFUSAL_PATH,
	PRE_ACCESS_TOKEN_PATH,
	zitadelDomainMap,
} from './constants.js'
import { ZitadelHostedLoginTranslation } from './dynamic/index.js'

/**
 * Empty Hosted Login translation payload for the product org's `ja` locale.
 *
 * Historically this carried the COMPLETE Japanese key set, seeded because
 * Zitadel's backend hosted-login defaults omitted Japanese — so the Settings
 * API returned English for `ja` and the Login UI v2 rendered the Japanese login
 * in English. Zitadel v4.17.0 ships Japanese in its `v2-default.json`
 * hosted-login defaults, and `GetHostedLoginTranslation` merges the org
 * override over the system default: any key absent from the override now
 * back-fills from the Japanese system default (not English). The override is
 * therefore no longer needed to render Japanese.
 *
 * We set an EMPTY payload rather than removing the resource, on purpose:
 * Zitadel exposes no reset/delete RPC for hosted-login translations, and the
 * dynamic provider's `delete()` is a no-op, so removing the resource would
 * strand the stale full override in the DB. An empty override contributes no
 * keys, leaving `ja` served entirely by the upstream system default. See
 * OpenSpec change `retire-ja-hosted-login-override`.
 */
const jaLoginTranslationJson = '{}'

/**
 * Partial Hosted Login translation payload for the product org's `en` locale:
 * only the two product-org rebrand keys that drop the literal "Zitadel" in
 * favor of "Liverty Music". Every other key is back-filled from the running
 * Zitadel version's English system default, because `GetHostedLoginTranslation`
 * merges the override over the system translation. On matched versions that
 * system default equals the login image's bundled `en.json`, so the rendered
 * copy is unchanged apart from the two rebranded strings — and we no longer pin
 * and re-sync the full English payload on every Zitadel upgrade.
 */
const enLoginTranslationJson = JSON.stringify({
	common: { title: 'Log in to Liverty Music' },
	register: { description: 'Create your Liverty Music account.' },
})

export * from './components/actions-v2.js'
export * from './components/admin-console.js'
export * from './components/admin-org-config.js'
export * from './components/e2e-test-user.js'
export * from './components/fan-passkey-recovery.js'
export * from './components/frontend.js'
export * from './components/google-admin-idp.js'
export * from './components/human-admin.js'
export * from './components/machine-user.js'
export * from './components/organizer-console.js'
export * from './components/organizer-provisioner.js'
export * from './components/secrets.js'
export * from './components/signin-probe-user.js'
export * from './components/smtp.js'
export * from './constants.js'
export * from './dynamic/index.js'

export interface ZitadelArgs {
	env: Environment
	/** GCP project ID (e.g. `liverty-music-dev`) holding the GSM secret
	 *  `zitadel-machine-key-for-pulumi-admin` populated by the in-cluster
	 *  bootstrap-uploader. */
	gcpProjectId: pulumi.Input<string>
	/** Postmark Server API Token — used as both SMTP username and password. */
	postmarkServerApiToken: string
	/** Google OAuth 2.0 Web Application client_id for the admin Google IdP.
	 *  Sourced from Pulumi config `zitadel:googleAdminIdp.clientId` (ESC
	 *  `pulumiConfig.zitadel.googleAdminIdp.clientId`). */
	googleAdminIdpClientId: pulumi.Input<string>
	/** Google OAuth 2.0 Web Application client_secret for the admin Google
	 *  IdP. Sourced from Pulumi config
	 *  `zitadel:googleAdminIdp.clientSecret` (ESC
	 *  `pulumiConfig.zitadel.googleAdminIdp.clientSecret`, marked secret).
	 *  MUST be passed wrapped in `pulumi.secret()` upstream. */
	googleAdminIdpClientSecret: pulumi.Input<string>
	/**
	 * Google OIDC `sub` claim for the human admin (`pannpers@pannpers.dev`).
	 * Sourced from ESC `pulumiConfig.zitadel.adminGoogleSubs.pannpers`.
	 * Stable numeric string per Google account; consumed by
	 * `ZitadelUserIdpLink` to pre-link the Google identity to the local
	 * `pannpers` HumanUser so first-sign-in on `/ui/console` works without
	 * userLogin or auto-creation.
	 */
	pannpersGoogleSub: pulumi.Input<string>
	/**
	 * Initial password for the Playwright E2E test user.
	 * Sourced from ESC `pulumiConfig.zitadel.e2eTestUser.password`
	 * (secret) of each environment. Consumed by `E2eTestUserComponent`.
	 * See OpenSpec change `playwright-password-test-user` for rationale;
	 * prod adopted the user for authenticated verification of
	 * `public-event-page` against production.
	 */
	e2eTestUserPassword: pulumi.Input<string>
}

/**
 * Zitadel orchestrates all Zitadel identity resources against the
 * in-cluster self-hosted Zitadel instance reachable at the env-specific
 * issuer hostname (`https://auth.dev.liverty-music.app` for dev,
 * `https://auth.liverty-music.app` for prod).
 *
 * ## Two-org topology
 *
 * Per OpenSpec change `add-zitadel-console-admin-via-google-idp`, the
 * instance is split into two orgs by responsibility:
 *
 * - **`admin` role org** — created by Zitadel at first-instance bootstrap
 *   because the configmap sets `ZITADEL_FIRSTINSTANCE_ORG_NAME=admin`.
 *   Hosts admin identities only: `pulumi-admin` (machine, IaC and
 *   break-glass) and human
 *   admins like `pannpers@pannpers.dev` (Google SSO via instance-level
 *   IdP). Holds an explicit `LoginPolicy` that disables username +
 *   password sign-in and exposes the Google IdP.
 *
 * - **`liverty-music` product org** — created by Pulumi as
 *   `zitadel.Org('liverty-music', { isDefault: false })`. Hosts product
 *   resources and end-user identities only: the `liverty-music` Project,
 *   the frontend `ApplicationOidc`, the passkey-only end-user
 *   `LoginPolicy`, the `backend-app` machine user (used by the backend
 *   Go service to call Zitadel Management APIs), and future fan
 *   accounts.
 *
 * Pulumi authenticates as `pulumi-admin` (admin org), reads the JWT
 * profile JSON from GSM `zitadel-machine-key-for-pulumi-admin`, and
 * provisions everything else from there.
 *
 * ## All-envs unified class (refactor-unify-env-dispatch)
 *
 * This class is the **single source of truth** for the Zitadel topology
 * across all envs. Previously two parallel "prod-only" wrapper classes
 * (`BackendMachineKeyComponent` from `enable-zitadel-prod-pulumi-provider`
 * and `ZitadelProdStackComponent` from `complete-zitadel-prod-pulumi-stack`)
 * cloned this assembly for prod with subset config — that pattern was
 * retired in `refactor-unify-env-dispatch` for being drift-prone and
 * fighting the env-aware leaf-component grain. Env-specific values
 * (admin org id, redirect URIs, sender address) are sourced from
 * `Record<Environment, T>` maps in `constants.ts` and downstream
 * leaf components.
 *
 * No resource at this layer is env-conditional: the password-based
 * `E2eTestUserComponent` (first dev-only per `playwright-password-test-user`)
 * is provisioned in prod too, so authenticated Playwright runs can verify
 * production (adopted for `public-event-page`).
 */
export class Zitadel {
	public readonly provider: zitadel.Provider
	/** Instance-level OIDC token lifetimes (access 30m, refresh idle 30d,
	 *  refresh absolute 90d). */
	public readonly defaultOidcSettings: zitadel.DefaultOidcSettings
	/** Instance default branding (Zitadel's stock colors) with the login name
	 *  suffix hidden; applies to every org without its own LabelPolicy. */
	public readonly defaultLabelPolicy: zitadel.DefaultLabelPolicy
	public readonly adminOrg: zitadel.Org
	public readonly productOrg: zitadel.Org
	public readonly project: zitadel.Project
	/** API application of the product project that the fan API authenticates
	 *  as to introspect tokens issued for the fan app. */
	public readonly productBackendApi: zitadel.ApplicationApi
	/** Key of `productBackendApi` (JSON with `keyId`, `key`, `clientId`). */
	public readonly productBackendApiKey: zitadel.ApplicationKey
	public readonly frontend: FrontendComponent
	/** Internal admin console OIDC surface in the admin role org. */
	public readonly adminConsole: AdminConsoleComponent
	/** Empty `ja` Hosted Login override, retained only to clear the historical
	 *  full override now that upstream ships Japanese defaults (v4.17.0). */
	public readonly jaLoginTranslation: ZitadelHostedLoginTranslation
	/** English Hosted Login override for the product org — carries only the
	 *  two "Liverty Music" rebrand keys of the login/register copy. */
	public readonly enLoginTranslation: ZitadelHostedLoginTranslation
	public readonly smtp: SmtpComponent
	public readonly actionsV2: ActionsV2Component
	public readonly machineUser: MachineUserComponent
	/** Role-less machine user the sign-in uptime check signs in as. */
	public readonly signinProbe: SigninProbeUserComponent
	public readonly googleAdminIdp: GoogleAdminIdpComponent
	public readonly adminOrgConfig: AdminOrgConfigComponent
	public readonly humanAdmin: HumanAdminComponent
	public readonly adminRoleGrant: zitadel.UserGrant
	/** Password-based Playwright E2E test user (every environment). */
	public readonly e2eTestUser: E2eTestUserComponent
	/** Extra E2E fans (`e2eTestFanSlots`), sharing the main user's password. */
	public readonly e2eTestFans: E2eTestUserComponent[]

	/** Shared `organizer-console` project (`owner` role + OIDC/API apps) in
	 *  the product org, the static scaffolding shared by every Organizer's
	 *  Organization. */
	public readonly organizerConsole: OrganizerConsoleComponent

	/** Dedicated `organizer-provisioner` machine user (IAM_ORG_MANAGER) used by
	 *  the backend to provision each Organizer's Organization at runtime. */
	public readonly organizerProvisioner: OrganizerProvisionerComponent

	/** JWT profile JSON for the organizer-provisioner machine user. Store in
	 *  Secret Manager (`zitadel-machine-key-for-organizer-provisioner`). */
	public readonly organizerProvisionerKeyDetails: pulumi.Output<string>

	/** JWT profile JSON for the backend-app machine user. Store in Secret Manager. */
	public readonly machineKeyDetails: pulumi.Output<string>

	/** Dedicated `fan-passkey-recovery` machine user (ORG_OWNER on the product
	 *  org) the identity service uses to issue passkey registration links. */
	public readonly fanPasskeyRecovery: FanPasskeyRecoveryComponent

	/** JWT profile JSON for the fan-passkey-recovery machine user. Store in
	 *  Secret Manager (`zitadel-machine-key-for-fan-passkey-recovery`). */
	public readonly fanPasskeyRecoveryKeyDetails: pulumi.Output<string>

	/** Introspection keys of the three API applications, one per API server.
	 *  Store each in Secret Manager (`zitadel-introspection-key-for-<api>`)
	 *  and mount it only on that API. See OpenSpec change
	 *  `verify-sign-in-tokens-with-introspection`. */
	public readonly introspectionKeyDetails: {
		fanApi: pulumi.Output<string>
		adminConsoleApi: pulumi.Output<string>
		organizerConsoleApi: pulumi.Output<string>
	}

	constructor(name: string, args: ZitadelArgs) {
		const {
			env,
			gcpProjectId,
			postmarkServerApiToken,
			googleAdminIdpClientId,
			googleAdminIdpClientSecret,
			pannpersGoogleSub,
			e2eTestUserPassword,
		} = args

		const domain = zitadelDomainMap[env]

		// Pull the bootstrap-uploaded admin machine user JWT-profile JSON from
		// GSM. `secretData` is a `pulumi.Output<string>` that resolves at
		// preview/up time via the GCP Secret Manager API — no Pulumi-graph
		// dependency on `SecretsComponent` is needed (the secret is created
		// by SecretsComponent and populated out-of-band by the bootstrap
		// sidecar; we only read the latest version here).
		//
		// CRITICAL: wrap the result in `pulumi.secret()` so Pulumi marks the
		// value `[secret]` in state and preview output. Without this, the RSA
		// private key embedded in the JWT-profile JSON leaks into preview
		// logs, CI output, and Pulumi service history.
		const jwtProfileJson = pulumi.secret(
			gcp.secretmanager
				.getSecretVersionOutput({
					project: gcpProjectId,
					secret: 'zitadel-machine-key-for-pulumi-admin',
					version: 'latest',
				})
				.apply((v) => v.secretData),
		)

		this.provider = new zitadel.Provider(`${name}-provider`, {
			domain,
			jwtProfileJson,
		})

		// Instance-level OIDC token lifetimes. Previously unset, so all OIDC
		// apps in the instance (frontend SPA, admin console) ran on Zitadel's
		// built-in defaults (access 12h). Pinning these makes the intent durable
		// and reviewable: a 30m access token shrinks the revocation-relevant
		// exposure window, while the long refresh window (idle 30d / absolute
		// 90d, matching the prior defaults) keeps fans signed in across gaps.
		// All four fields are required inputs in @pulumiverse/zitadel ^0.2.0.
		// See OpenSpec change `extend-auth-session-lifetime`.
		this.defaultOidcSettings = new zitadel.DefaultOidcSettings(
			`${name}-oidc-settings`,
			{
				accessTokenLifetime: '0h30m0s',
				// Keep Zitadel's default — the ID token is refreshed alongside the
				// access token on silent renew, so there is no need to shorten it.
				idTokenLifetime: '12h0m0s',
				refreshTokenExpiration: '2160h0m0s', // 90d (absolute)
				refreshTokenIdleExpiration: '720h0m0s', // 30d (idle)
			},
			{ provider: this.provider },
		)

		// Instance default label policy. It is the branding of every org that
		// has no LabelPolicy of its own: the admin org and each runtime-created
		// Organizer Organization (the product org has its own, see
		// `FrontendComponent.labelPolicy`). The organizer console signs in with
		// the scope `urn:zitadel:iam:org:domain:primary:<org primary domain>`,
		// and Login v2 then renders `@<short name>.auth.liverty-music.app`
		// after the login-name input. People type their full email anyway (the
		// email fallback finds the identity), so the suffix only confuses them:
		// `hideLoginNameSuffix` removes it.
		//
		// @spec-manual components/infrastructure/organizer/web/global/hosted-login "Sign-in screen asks for the email alone" -- open https://organizer.liverty-music.app/?org=<short name> signed out and check that nothing follows the login-name field; this policy is what hides the suffix
		//
		// Every other value is the instance's value at creation (Zitadel's
		// stock palette, read from prod on 2026-10-16), kept unchanged so this
		// resource only flips the suffix. `setActive` activates the policy
		// instead of leaving it as a preview. See OpenSpec change
		// `reuse-fan-email-for-organizer-sign-in`.
		this.defaultLabelPolicy = new zitadel.DefaultLabelPolicy(
			`${name}-default-label-policy`,
			{
				primaryColor: '#5469d4',
				warnColor: '#cd3d56',
				backgroundColor: '#fafafa',
				fontColor: '#000000',
				primaryColorDark: '#2073c4',
				backgroundColorDark: '#111827',
				warnColorDark: '#ff3b5b',
				fontColorDark: '#ffffff',
				themeMode: 'THEME_MODE_AUTO',
				disableWatermark: false,
				hideLoginNameSuffix: true,
				setActive: true,
			},
			{ provider: this.provider },
		)

		// Admin role org — bootstrap-created (`ZITADEL_FIRSTINSTANCE_ORG_NAME=
		// admin` in configmap), brought into Pulumi state via a one-time
		// `pulumi import zitadel:index/org:Org admin <admin-org-id>` so the
		// `isDefault` flag and downstream config are reviewable in git.
		// `protect: true` is critical because `pulumi destroy` against this
		// resource would lock everyone out: the bootstrap-created
		// `pulumi-admin` machine user (which the @pulumiverse/zitadel provider
		// authenticates as) lives inside it.
		//
		// Why admin must be the default org (not liverty-music): empirically
		// verified in dev (Console deployment 282 follow-up) — the Zitadel
		// Console's OIDC AuthN does not include an `org_id`, so Login V2 uses
		// the **default org's own LoginPolicy**. If `liverty-music` is
		// default, Console hits the product org's policy (passkey + register,
		// no IdPs) and the admin's Google sign-in button never appears.
		// Making `admin` the default routes Console to the admin org's
		// LoginPolicy (Google IdP + `userLogin = false`), which is the
		// intended path. End-user OIDC traffic from the frontend SPA is
		// unaffected because its `ApplicationOidc` client is owned by the
		// `liverty-music` Project (in the product org), and Zitadel resolves
		// the AuthN's `client_id` to that org regardless of the default flag.
		// See OpenSpec change `add-zitadel-console-admin-via-google-idp`,
		// design D8 update.
		this.adminOrg = new zitadel.Org(
			'admin',
			{
				name: 'admin',
				isDefault: true,
			},
			{
				provider: this.provider,
				protect: true,
				// Inline `import:` resource option (per `refactor-unify-env-dispatch`
				// D2 + spec scenario "Admin org imported via inline import:"). Pulumi
				// resolves this on first apply only; once the resource is in state,
				// the value is a no-op. Each env's bootstrap-created admin org id
				// is in `adminOrgIdMap` — dev's was imported via the legacy
				// `pulumi import` CLI before this field existed, so its first
				// apply post-refactor is the FIRST time Pulumi evaluates the
				// `import:` against existing state (should be a no-op match).
				import: adminOrgIdMap[env],
			},
		)

		// Product org — Pulumi-created. NOT the default org (admin is). The
		// frontend SPA's `ApplicationOidc` client below carries this org's
		// id, so end-user OIDC AuthN routes here automatically.
		this.productOrg = new zitadel.Org(
			'liverty-music',
			{
				name: 'liverty-music',
				isDefault: false,
			},
			{ provider: this.provider },
		)

		// Topology invariant — no third IaC-managed org. Pulumi declares
		// exactly these two `zitadel.Org` resources (`admin`, `liverty-music`)
		// and NEVER enumerates the instance's orgs (no `getOrgs` data source, no
		// import of any other org). Runtime-provisioned Organizer Organizations
		// (one per vetted Organizer, created out-of-band via the Zitadel
		// Management API by the `organizer-provisioner` machine user) are
		// therefore invisible to Pulumi state — they are neither reconciled nor
		// reverted on `pulumi up`, so they are not drift. Adding an org-listing
		// data source here would break this guarantee. See the
		// `identity-management` "No third org" scenario and OpenSpec change
		// `organizer-tenancy`.

		this.project = new zitadel.Project(
			name,
			{
				name: name,
				orgId: this.productOrg.id,
				// Minimal role settings for initial setup
				projectRoleAssertion: false,
				projectRoleCheck: false,
				hasProjectCheck: false,
				// Enforce the product org's own LabelPolicy (see
				// `FrontendComponent.labelPolicy`) for this app's login flow,
				// regardless of the logging-in user's resource-owner org. Zitadel
				// has no application-level label policy; this project setting is
				// the per-application control that selects which org's branding
				// the hosted Login UI v2 renders. The admin/console org login is
				// a separate org and stays unaffected. Supersedes the prior
				// defensive `UNSPECIFIED` (its SMTP-conflict caution was unrelated
				// to label policy). See OpenSpec change `brand-zitadel-login-ui`.
				privateLabelingSetting:
					'PRIVATE_LABELING_SETTING_ENFORCE_PROJECT_RESOURCE_OWNER_POLICY',
			},
			{ provider: this.provider, dependsOn: [this.productOrg] },
		)

		// Backend API application of the product project: the client the fan
		// API authenticates as when it asks ZITADEL whether a token is active
		// (introspection, RFC 7662), signing the request with the key below
		// (private-key JWT). ZITADEL only introspects tokens whose `aud` names
		// this project, and an API application has no management API access.
		// See OpenSpec change `verify-sign-in-tokens-with-introspection`.
		this.productBackendApi = new zitadel.ApplicationApi(
			'product-backend-api',
			{
				projectId: this.project.id,
				orgId: this.productOrg.id,
				name: 'backend-api',
				authMethodType: 'API_AUTH_METHOD_TYPE_PRIVATE_KEY_JWT',
			},
			{ provider: this.provider },
		)
		// Effectively non-expiring like the machine keys: replacing the key
		// revokes the old one at once, and a rotation is a Pulumi replace.
		this.productBackendApiKey = new zitadel.ApplicationKey(
			'product-backend-api-key',
			{
				projectId: this.project.id,
				orgId: this.productOrg.id,
				appId: this.productBackendApi.id,
				keyType: 'KEY_TYPE_JSON',
				expirationDate: '2099-01-01T00:00:00Z',
			},
			{ provider: this.provider },
		)

		this.frontend = new FrontendComponent(name, {
			env,
			orgId: this.productOrg.id,
			projectId: this.project.id,
			provider: this.provider,
		})

		// Internal admin console — its own project + ApplicationOidc in the
		// admin role org (a sibling of `frontend`, not a modification of it).
		// Authentication runs against the admin org's Google-Workspace
		// LoginPolicy (provisioned by `AdminOrgConfigComponent` below), which
		// is the access boundary. See OpenSpec change `add-admin-console`.
		this.adminConsole = new AdminConsoleComponent(name, {
			env,
			adminOrgId: this.adminOrg.id,
			provider: this.provider,
		})

		// Japanese Hosted Login translation override, scoped to the product
		// org. Now an EMPTY payload: Zitadel v4.17.0 ships `ja` in its
		// hosted-login system defaults, so the login renders Japanese without
		// an override. The (empty) resource is retained to reliably clear the
		// historical full-`ja` override — there is no reset RPC and the
		// provider's delete is a no-op, so an empty upsert is how we neutralize
		// it. See OpenSpec change `retire-ja-hosted-login-override`.
		this.jaLoginTranslation = new ZitadelHostedLoginTranslation(
			`${name}-ja-login-translation`,
			{
				domain,
				jwtProfileJson,
				organizationId: this.productOrg.id,
				locale: 'ja',
				translationsJson: jaLoginTranslationJson,
			},
		)

		// English Hosted Login translation override, also scoped to the product
		// org. English already resolves (it is the instance default language),
		// so this override exists purely to rebrand the login/register copy:
		// `common.title` and `register.description` drop the literal "Zitadel"
		// for "Liverty Music". The payload carries only those two keys; every
		// other key back-fills from the running version's English system
		// default (see `enLoginTranslationJson` doc). Org-scoped, so the
		// admin/console org login keeps the upstream wording.
		this.enLoginTranslation = new ZitadelHostedLoginTranslation(
			`${name}-en-login-translation`,
			{
				domain,
				jwtProfileJson,
				organizationId: this.productOrg.id,
				locale: 'en',
				translationsJson: enLoginTranslationJson,
			},
		)

		this.smtp = new SmtpComponent(name, {
			env,
			serverApiToken: postmarkServerApiToken,
			provider: this.provider,
			domain,
			jwtProfileJson,
		})

		this.actionsV2 = new ActionsV2Component(name, {
			domain,
			jwtProfileJson,
			preAccessTokenEndpoint: `${BACKEND_WEBHOOK_BASE_URL}${PRE_ACCESS_TOKEN_PATH}`,
			loginEventEndpoint: `${BACKEND_WEBHOOK_BASE_URL}${LOGIN_EVENT_PATH}`,
			passkeyEventEndpoint: `${BACKEND_WEBHOOK_BASE_URL}${PASSKEY_EVENT_PATH}`,
			passwordSetupRefusalEndpoint: `${BACKEND_WEBHOOK_BASE_URL}${PASSWORD_SETUP_REFUSAL_PATH}`,
			provider: this.provider,
		})

		// Product service machine user — backend-app calls Zitadel Management
		// APIs from the backend Go service. Lives in the product org per the
		// "Place Machine Users by Responsibility" requirement.
		this.machineUser = new MachineUserComponent(name, {
			orgId: this.productOrg.id,
			provider: this.provider,
		})

		this.machineKeyDetails = this.machineUser.keyDetails

		this.signinProbe = new SigninProbeUserComponent(name, {
			orgId: this.productOrg.id,
			provider: this.provider,
		})

		// Dedicated passkey-recovery machine user (ORG_OWNER on the product org,
		// the only org role with `user.passkey.write`). Its key flows to GSM
		// (`zitadel-machine-key-for-fan-passkey-recovery`) via the parent stack
		// and is mounted only on the identity service, never on the
		// internet-facing `fan-api`. See OpenSpec change `fan-passkey-recovery-and-management`,
		// design D2.
		this.fanPasskeyRecovery = new FanPasskeyRecoveryComponent(name, {
			orgId: this.productOrg.id,
			provider: this.provider,
		})

		this.fanPasskeyRecoveryKeyDetails = this.fanPasskeyRecovery.keyDetails

		// Scaffolding shared by every Organizer's Organization — the shared
		// `organizer-console` project (its `owner` role + OIDC/API apps) owned
		// by the product org. It is Project-Granted to each Organizer's
		// Organization at runtime (the grant is NOT IaC-managed). Only the
		// static project/role/apps live here; the Organizations, grants, and
		// login policy per Organizer are the runtime
		// concern of the later `organizer-accounts` change. See OpenSpec change
		// `organizer-tenancy`.
		this.organizerConsole = new OrganizerConsoleComponent(name, {
			env,
			productOrgId: this.productOrg.id,
			provider: this.provider,
		})

		this.introspectionKeyDetails = {
			fanApi: this.productBackendApiKey.keyDetails,
			adminConsoleApi: this.adminConsole.backendApiKey.keyDetails,
			organizerConsoleApi: this.organizerConsole.backendApiKey.keyDetails,
		}

		// Dedicated provisioner machine user (IAM_ORG_MANAGER at instance
		// level) — the credential the backend uses at runtime to create
		// Organizer Organizations and their cross-org Project/User Grants.
		// Isolated from the single-org `backend-app` user for blast-radius
		// control. Its JWT key flows to GSM
		// (`zitadel-machine-key-for-organizer-provisioner`) via the parent
		// stack, mirroring `machineKeyDetails`.
		this.organizerProvisioner = new OrganizerProvisionerComponent(name, {
			orgId: this.productOrg.id,
			provider: this.provider,
		})

		this.organizerProvisionerKeyDetails =
			this.organizerProvisioner.keyDetails

		// Instance-level Google IdP for human admin sign-in. The admin org's
		// LoginPolicy below references this IdP id; the product org's policy
		// does not, keeping end-user passkey-only sign-in unaffected.
		this.googleAdminIdp = new GoogleAdminIdpComponent(name, {
			clientId: googleAdminIdpClientId,
			clientSecret: googleAdminIdpClientSecret,
			provider: this.provider,
		})

		// Login policies on admin org + instance default. Both reference the
		// Google IdP so Console login surfaces the Google button regardless
		// of which routing path Login V2 takes.
		this.adminOrgConfig = new AdminOrgConfigComponent(name, {
			adminOrgId: this.adminOrg.id,
			googleIdpId: this.googleAdminIdp.idp.id,
			provider: this.provider,
			// Environment-specific console URL (from the per-env Zitadel domain)
			// so the admin-org LoginPolicy `defaultRedirectUri` lands on THIS
			// environment's console — prod no longer redirects to the dev console.
			consoleUrl: pulumi.interpolate`https://${domain}/ui/console`,
		})

		// Human admin user (pannpers@pannpers.dev) in the admin org, with
		// IAM_OWNER granted at instance level. The Google identity is
		// pre-linked via `ZitadelUserIdpLink` (inside the component) so the
		// very first `/ui/console` sign-in resolves directly to this user
		// — required because the admin org's userLogin/auto-create policy
		// leaves no native first-link path. See
		// `dynamic/user-idp-link.ts` for the rationale.
		this.humanAdmin = new HumanAdminComponent(name, {
			adminOrgId: this.adminOrg.id,
			email: 'pannpers@pannpers.dev',
			firstName: 'Kyosuke',
			lastName: 'Hamada',
			googleIdpId: this.googleAdminIdp.idp.id,
			googleSub: pannpersGoogleSub,
			domain,
			jwtProfileJson,
			provider: this.provider,
		})

		// Grant the admin-console `admin` role to the human admin so their
		// access token carries the role claim the backend RBAC gate requires.
		// Lives here (not inside AdminConsoleComponent) because it joins two
		// siblings — the admin-console project and the human admin user — that
		// are constructed separately in this stack.
		this.adminRoleGrant = new zitadel.UserGrant(
			'admin-console-admin-grant',
			{
				orgId: this.adminOrg.id,
				projectId: this.adminConsole.project.id,
				userId: this.humanAdmin.humanUser.id,
				roleKeys: [ADMIN_CONSOLE_ROLE_ADMIN],
			},
			// `roleKeys` is a plain string constant, so Pulumi infers no
			// dependency on the ProjectRole that defines it — the grant could be
			// created before the role exists, which Zitadel rejects with
			// `Errors.Project.Role.NotFound`. Order the grant after the role.
			{
				provider: this.provider,
				dependsOn: [this.adminConsole.adminRole],
			},
		)

		// E2E test user — password-based HumanUser for Playwright headless
		// capture. Lives in `productOrg` to ride on the same end-user
		// LoginPolicy that real users hit; password sign-in only works
		// because `productOrg.loginPolicy.userLogin = true` (see
		// `components/frontend.ts` and the upstream Zitadel issue cited
		// there). See OpenSpec change `playwright-password-test-user`
		// for the full design + risk record, and `zitadel-permanent-password`
		// for the `ZitadelHumanUserPasswordPermanent` marker resource that
		// makes the user's password permanent at provision time.
		//
		// Provisioned in every environment so authenticated Playwright runs
		// can drive both dev and prod (prod adopted it for the
		// public-event-page verification).
		this.e2eTestUser = new E2eTestUserComponent(name, {
			env,
			orgId: this.productOrg.id,
			initialPassword: e2eTestUserPassword,
			domain,
			jwtProfileJson,
			provider: this.provider,
		})
		// Extra fans for stories with more than one fan (official resale:
		// one fan buys another's listing, two fans race for one).
		this.e2eTestFans = e2eTestFanSlots.map(
			(slot) =>
				new E2eTestUserComponent(`${name}-${slot}`, {
					env,
					orgId: this.productOrg.id,
					initialPassword: e2eTestUserPassword,
					domain,
					jwtProfileJson,
					provider: this.provider,
					slot,
				}),
		)
	}
}
