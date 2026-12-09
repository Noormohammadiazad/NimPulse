# NimPulse Security Policy

## Reporting

Report suspected vulnerabilities through a private GitHub security advisory when possible. Do not include API keys, authorization headers, prompts, completions, credentials, private logs, or personal data in a public issue.

## Data handling

The gateway binds to loopback by default and does not inject or store an API key. It forwards the caller's Authorization header to the configured NVIDIA upstream. Request and response bodies, prompts, completions, cookies, and Authorization headers are excluded from application diagnostics.

Do not change `listen.host` to a non-loopback address unless you independently add authentication and network access controls. Review configuration backups before sharing them: OpenCode configuration can contain unrelated sensitive settings.

## Scope

The OpenCode recovery plugin is scoped to `providerID: "nvidia"`. It can start the local gateway through the project's service installer but does not read or modify provider credentials.
