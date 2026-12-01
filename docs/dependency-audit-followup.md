# Dependency audit follow-up

The security workflow runs `npm audit --audit-level=high` before the test, build and lint checks. Remaining advisories must be reviewed individually; do not suppress them by force-upgrading unrelated major dependencies.
