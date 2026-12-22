/**
 * When Cloud SQL may restart the instance for maintenance: Saturday 21:00 to
 * 22:00 UTC, which is Sunday 06:00 to 07:00 in Japan. Cloud SQL reads the hour
 * as UTC (https://docs.cloud.google.com/sql/docs/postgres/admin-api/rest/v1/instances#MaintenanceWindow)
 * and numbers the days from Monday = 1.
 *
 * Concerts open their doors from noon on, and the daily jobs start until 05:00
 * Japan time. A job that runs less often than every 15 minutes must not start
 * in this hour; `scripts/__tests__/maintenance-window.test.ts` checks it.
 */
export const MAINTENANCE_WINDOW = { day: 6, hour: 21 }
