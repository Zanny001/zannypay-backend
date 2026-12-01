# Environment example safety

`.env.example` contains placeholders only. Never copy real database URLs,
JWT secrets, provider keys, SMTP passwords, admin bootstrap secrets, or
encryption keys into this file or into Git.

Generate fresh secrets locally or in the deployment secret manager. The
customer PII and admin 2FA encryption keys must be different 32-byte values.
The Paystack secret key must be configured only in the deployment secret
manager and must match the intended test/live environment.

If any previously committed example value was ever used as a real credential,
rotate it through the relevant provider or database secret-management process.
Replacing a value in the current file does not erase it from Git history.
