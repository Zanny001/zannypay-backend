# Dependency security remediation

This change upgrades the direct bcrypt and Nodemailer dependencies and refreshes the npm lockfile using a non-forced remediation path. CI validates installation, the full Jest suite, the NestJS build, repository formatting and ESLint, and fails on high or critical npm audit findings. No production dependencies are deployed until the pull request is reviewed and merged.
