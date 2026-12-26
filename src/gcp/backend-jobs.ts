/**
 * The backend CronJob programs that use PostgreSQL, one identity each: a
 * Google Cloud service account, its Workload Identity binding and a Cloud SQL
 * IAM user (OpenSpec `backend/process/database-privileges`). Two CronJobs that
 * run the same program (`concert-discovery` and `official-page-check`) share
 * one. `artist-hero-mirror` is not listed: it had its own identity before the
 * others and is declared next to the APIs.
 */
export const BACKEND_JOBS = [
	'artist-image-sync',
	'artist-refresh',
	'concert-discovery',
	'musicbrainz-import',
	'official-site-refresh',
	'sales-phase-discovery',
	'sales-reminders',
	'venue-coordinates-refresh',
] as const

export type BackendJob = (typeof BACKEND_JOBS)[number]

/**
 * The PostgreSQL role of a backend process: the process name with underscores.
 * A migration of the backend repository creates the role and grants it what the
 * code of the process uses; Pulumi only says which database user has it.
 */
export const databaseRole = (process: string): string =>
	process.replace(/-/g, '_')
