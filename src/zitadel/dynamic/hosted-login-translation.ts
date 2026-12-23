import * as pulumi from '@pulumi/pulumi'

import { type JwtProfile, zitadelApiCall } from './api-client.js'

export interface ZitadelHostedLoginTranslationArgs {
	/** Zitadel domain, e.g. `auth.liverty-music.app`. */
	domain: pulumi.Input<string>
	/** Admin machine user JWT profile JSON (stringified) for Settings v2 auth. */
	jwtProfileJson: pulumi.Input<string>
	/**
	 * Organization id to scope the override to (org-level translation). When
	 * omitted, the override is applied at instance level. Scoping to the
	 * product org keeps the admin/console org login unaffected.
	 */
	organizationId?: pulumi.Input<string>
	/** BCP 47 locale, e.g. `ja`. */
	locale: pulumi.Input<string>
	/**
	 * Full translation payload (Hosted Login translation schema, identical to
	 * the upstream `apps/login/locales/<locale>.json`). MUST be the COMPLETE
	 * key set: the Settings API English-fills any key omitted here, and the
	 * login app merges the API result OVER its bundled locale file, so a
	 * partial override leaves the un-supplied keys in English.
	 */
	translationsJson: pulumi.Input<string>
}

interface Inputs {
	domain: string
	jwtProfileJson: string
	organizationId?: string
	locale: string
	translationsJson: string
}

interface Outputs extends Inputs {
	/** sha256 of `translationsJson` so payload edits produce a clean diff. */
	translationsHash: string
	appliedAt: string
}

function sha256(s: string): string {
	const crypto = require('node:crypto') as typeof import('node:crypto')
	return crypto.createHash('sha256').update(s).digest('hex')
}

/** Build the SetHostedLoginTranslation request body (level oneof + payload). */
function buildBody(inputs: Inputs): Record<string, unknown> {
	const level = inputs.organizationId
		? { organizationId: inputs.organizationId }
		: { instance: true }
	return {
		...level,
		locale: inputs.locale,
		translations: JSON.parse(inputs.translationsJson) as unknown,
	}
}

async function setTranslation(inputs: Inputs): Promise<void> {
	const profile = JSON.parse(inputs.jwtProfileJson) as JwtProfile
	const res = await zitadelApiCall({
		domain: inputs.domain,
		profile,
		method: 'POST',
		path: '/zitadel.settings.v2.SettingsService/SetHostedLoginTranslation',
		body: buildBody(inputs),
	})
	if (res.statusCode < 200 || res.statusCode >= 300) {
		throw new Error(
			`Zitadel SetHostedLoginTranslation failed (${res.statusCode}): ${res.body}`,
		)
	}
}

/**
 * Provider for `ZitadelHostedLoginTranslation`. `SetHostedLoginTranslation`
 * is an idempotent upsert (it overwrites the stored translation for the given
 * level + locale), so `create` and `update` both POST the full payload.
 *
 * - `create()` / `update()` POST the complete translation payload.
 * - `delete()` is a no-op by design: removing the Pulumi record should not
 *   wipe the live override (mirrors `ZitadelSmtpActivation`). Retiring the
 *   override once upstream ships the language defaults (see OpenSpec change
 *   `fix-zitadel-login-ja-i18n`, exit condition) is a deliberate manual step.
 * - `read()` is a no-op returning current outputs; drift detection against the
 *   live translation is not needed — the payload hash drives diffs.
 */
export const hostedLoginTranslationProvider: pulumi.dynamic.ResourceProvider = {
	async create(
		inputs: Inputs,
	): Promise<pulumi.dynamic.CreateResult<Outputs>> {
		await setTranslation(inputs)
		const idScope = inputs.organizationId ?? 'instance'
		return {
			id: `hosted-login-translation:${idScope}:${inputs.locale}`,
			outs: {
				...inputs,
				translationsHash: sha256(inputs.translationsJson),
				appliedAt: new Date().toISOString(),
			},
		}
	},

	async update(
		_id: string,
		_olds: Outputs,
		news: Inputs,
	): Promise<pulumi.dynamic.UpdateResult<Outputs>> {
		await setTranslation(news)
		return {
			outs: {
				...news,
				translationsHash: sha256(news.translationsJson),
				appliedAt: new Date().toISOString(),
			},
		}
	},

	async delete(_id: string, _state: Outputs): Promise<void> {
		// No-op by design — see class doc. Removing the resource record does
		// not clear the upstream override.
	},

	async read(
		id: string,
		state: Outputs,
	): Promise<pulumi.dynamic.ReadResult<Outputs>> {
		return { id, props: state }
	},
}

/**
 * `ZitadelHostedLoginTranslation` provisions a Zitadel Hosted Login Translation
 * override (Settings v2 `SetHostedLoginTranslation`) for a single locale.
 *
 * Why this exists: `GetHostedLoginTranslation` merges an org/instance override
 * over Zitadel's backend hosted-login system defaults, so this resource lets us
 * declaratively override specific login/register strings per locale (e.g. the
 * product-org "Liverty Music" rebrand of the English copy).
 *
 * It was originally introduced to supply Japanese, which Zitadel's backend
 * defaults (`internal/query/v2-default.json`) omitted until v4.17.0 — before
 * that, the Settings API fell back to English for `ja` and the Login UI v2
 * merged that over its bundled `ja.json`, rendering the Japanese login in
 * English. Since v4.17.0 ships `ja`, that override is no longer needed; see
 * OpenSpec change `retire-ja-hosted-login-override`.
 */
/**
 * Bake `jwtProfileJson` into `additionalSecretOutputs` so the admin machine-user
 * RS256 private key cannot regress to plaintext in the Pulumi state checkpoint.
 * `pulumi.secret(...)` on an INPUT does NOT auto-propagate secret status to an
 * identically-named OUTPUT across the dynamic-resource RPC boundary, and the
 * provider echoes `...inputs` into `outs` in `create()`/`update()`. Merge with
 * caller-supplied additions rather than overwrite. Module-private (the
 * barrel re-exports every module with `export *`, and `permanent-password.ts`
 * already exports a `mergeSecretOutputs`); mirrors that helper's contract.
 */
function mergeSecretOutputs(
	opts?: pulumi.CustomResourceOptions,
): pulumi.CustomResourceOptions {
	return {
		...opts,
		additionalSecretOutputs: [
			'jwtProfileJson',
			...(opts?.additionalSecretOutputs ?? []),
		],
	}
}

export class ZitadelHostedLoginTranslation extends pulumi.dynamic.Resource {
	public readonly translationsHash!: pulumi.Output<string>
	public readonly appliedAt!: pulumi.Output<string>

	constructor(
		name: string,
		args: ZitadelHostedLoginTranslationArgs,
		opts?: pulumi.CustomResourceOptions,
	) {
		super(
			hostedLoginTranslationProvider,
			name,
			{
				...args,
				translationsHash: undefined,
				appliedAt: undefined,
			},
			mergeSecretOutputs(opts),
		)
	}
}
