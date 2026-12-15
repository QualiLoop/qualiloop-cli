# Developing the CLI

Not shipped in the npm package (`files` in package.json lists only `dist`,
`README.md`, `CHANGELOG.md` and `LICENSE`, and `test/package.test.mjs` fails on
any other file); README.md is the public page.

Node 20 or newer:

```bash
npm ci
npm run build      # clears dist, runs tsc, copies the bundled action catalog
npm link           # puts this copy's `qualiloop` and `ql` on your PATH
npm test           # unit tests, a smoke test of the CLI and MCP server against a mock API, and the package contents
```

The tests need no QualiLoop account: `test/mock-server.mjs` stands in for the API.
Sign in to another QualiLoop address with `qualiloop login --url <address>`.

`src/catalog.json` is the action catalog QualiLoop serves at `/v1/actions`,
exported from QualiLoop for each release. Do not edit it by hand: a change to an
action's name, description or arguments is made in QualiLoop and arrives with
the next export. The CLI asks the signed-in QualiLoop for the live catalog and
uses the bundled copy only before sign-in.

Test generation (`qualiloop generate`, the `generate_tests` tool) runs the
`generate_tests`, `get_generation` and `cancel_generation` actions.

`server.json` is the entry for `qualiloop mcp` in the MCP registry (name
`com.qualiloop/qualiloop`, matching `mcpName` in package.json). Its `version`
fields follow the version in package.json.

Report bugs and ask for features at
https://github.com/QualiLoop/qualiloop-cli/issues.
