import { shouldRunScheduledJobs } from './scheduled-jobs.util';

describe('shouldRunScheduledJobs', () => {
  it('enables scheduled jobs in production', () => {
    expect(shouldRunScheduledJobs({ NODE_ENV: 'production' })).toBe(true);
  });

  it.each(['development', 'test', undefined])(
    'keeps scheduled jobs disabled for NODE_ENV=%s by default',
    (nodeEnv) => {
      expect(
        shouldRunScheduledJobs({ NODE_ENV: nodeEnv }),
      ).toBe(false);
    },
  );

  it('allows an explicit non-production opt-in', () => {
    expect(
      shouldRunScheduledJobs({
        NODE_ENV: 'development',
        ENABLE_DEV_SCHEDULED_JOBS: 'true',
      }),
    ).toBe(true);
  });

  it('does not enable jobs for a truthy-looking but invalid flag', () => {
    expect(
      shouldRunScheduledJobs({
        NODE_ENV: 'test',
        ENABLE_DEV_SCHEDULED_JOBS: '1',
      }),
    ).toBe(false);
  });
});
