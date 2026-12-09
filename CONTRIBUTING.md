# Contributing

## Development

Use Node.js 22 or newer:

```sh
npm install
npm test
npm run check
```

Do not run `npm run setup` on a machine unless you intend to change its OpenCode configuration and install a background service.

## Tests

Add unit tests for policy changes and integration tests with a mock upstream for proxy changes. Never use a real NVIDIA key in tests or fixtures. Test that a successful stream is never replayed after partial output.

## Platform changes

The project verifies macOS locally and runs unit/integration tests locally on macOS, Linux, and Windows. Service-manager changes should be tested on the corresponding real platform before release. No hosted CI is required.

## Security and privacy

Do not log request bodies, response bodies, Authorization headers, cookies, API keys, or full URLs containing sensitive query strings. Keep the gateway bound to loopback by default and keep the OpenCode plugin scoped to NVIDIA.
