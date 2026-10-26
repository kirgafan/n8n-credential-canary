# Contributing

From the project root, install the development dependency and run the checks. If you use Node 20, the linter needs 20.19 or later.

```sh
npm ci
npm run lint
npm test
```

To see what your change generates, use the sample workflow exports. They contain fake credential IDs.

```sh
npx n8n-credential-canary generate ./fixtures/workflows --out canary.json --report inventory.json
```

If you change how nodes execute in n8n, run `node scripts/smoke.mjs` with Docker running and `docker.n8n.io/n8nio/n8n:2.49.9` installed locally. The script exercises the generated workflow against local fixtures. [Smoke test](scripts/smoke.mjs)

## Add a provider probe

Use the credential type from `nodes[].credentials` in an n8n export. Pick a documented read-only endpoint the existing OAuth grant can call. Request the smallest useful response. Add the method and URL to the map, then document the required scopes and link to the provider's API reference. [Probe map](config/probes.json) | [Endpoint notes](docs/probes.md)

Add a synthetic test for a successful check and one for a rejected credential. If the provider returns HTTP 200 for both, test the response field that distinguishes them. The classifier should emit a short fixed message without copying any provider payload into the result. [Classifier tests](test/classify.test.js)

## Report a bug

Include the command or n8n action, the expected result, and what you observed. Reduce the example to the affected nodes and use invented names and IDs such as `fake-gmail`. For import issues, include the n8n version and whether you used the editor or server CLI. Report possible credential exposure privately. [Security reporting](SECURITY.md)
