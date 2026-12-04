/**
 * Financial schedulers are enabled by default in production. In local,
 * test, and staging processes they remain dormant unless explicitly opted in.
 * This prevents a developer process connected to a shared database from
 * executing recurring transfers, accruing interest, or reconciling provider
 * transactions merely because the Nest application started.
 */
export function shouldRunScheduledJobs(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (
    env.NODE_ENV === 'production' ||
    env.ENABLE_DEV_SCHEDULED_JOBS === 'true'
  );
}
