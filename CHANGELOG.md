# Changelog

All notable changes to overapi are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and
this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.2.0] - 2026-12-26

### Added
- `OVERAPI_PUBLIC_ONLY=1` for hosts that run overapi for other people: nothing
  the process opens can reach a private, loopback or link-local address. It
  checks each connection and each redirect where it connects, so DNS
  rebinding doesn't get around it. Off by default.

### Security
- Updated `hono` to 4.13.28 and the development-only `axios` to 1.23.0, past their
  open advisories. The `hono` one is in its Lambda adapters, which overapi
  doesn't use.

## [0.1.2] - 2026-12-18

### Fixed
- `overapi --version` and `--help` report the installed version. 0.1.1 said
  0.1.0, which failed checks that compare it with the release tag.
- When overapi connects to an MCP server, it announces its real version
  instead of a fixed 0.2.0.

### Security
- Updated `cross-spawn` to 7.1.2 and the updater's `semver` to 7.8.6. The
  `cross-spawn` advisories affect Windows only.
- Updated the build and test tools (`tar`, `minimatch`, `vitest`, `vite`) past
  their open advisories. The `vite` one needs a dev server reachable over the
  network; overapi's listens on localhost only.

## [0.1.1] - 2026-12-01

A security release. Updating is recommended, especially if you open
projects other people wrote.

### Security
- **Projects from other people:** a secret reached through a `{{var}}`, a
  test step or a borrowed sign-in no longer gets past the approval check
  (#60, #61, #62). The review shows the real host (#73); a symlinked `.env`
  is refused (#74); secret names are validated (#72).
- **Requests:** redirects are followed only on the same origin, so API keys
  and custom auth headers never go to another host (#63). `.` and `..` path
  arguments are refused (#81); bodies are capped at 20 MB (#82); OAuth's
  reserved parameters are locked and token URLs must be https (#83);
  encoded secrets are scrubbed from responses (#84).
- **Agents:** GraphQL recorded in a HAR imports with its query fixed and
  mutations as writes, and a POST whose whole body the agent writes is no
  longer a read by its path alone (#64). SOAP element names are checked (#80).
- **AI runs:** codex runs without your config or MCP servers, in an empty
  folder (#65). The Ask server's key stays off the command line (#88).
  Spec links a docs page or model points to are fetched from the docs site
  only (#87).
- **The app:** the main process resolves projects and paths itself, and asks
  before starting an MCP program or saving a token command (#66-#70).
  Electron fuses are on (#71).
- **Recording:** Chrome is driven over a pipe, with no debugging port (#85);
  the explorer checks link addresses (#76); the read-only guard covers
  popups and service workers (#77); other websites can't use the recorder
  (#86); *Save as test* keeps secrets out of the project file (#75).
- **Importers:** fixed exponential slowdowns in WSDL detection and `$ref` /
  YAML alias expansion (#78, #79); `__proto__` keys are safe (#89).
- **CI:** least-privilege workflow tokens (#90).

### Changed
- Approving a project, starting a stdio MCP server and saving a token command
  each confirm in a dialog. Token commands saved before this release confirm
  once on first use.
- Sign-in checks say *Got a token* or *Signed in* instead of showing part of
  the token.
- Reading a service's source code needs claude.
- Tests saved from a recording use `${VAR}` placeholders for secrets.
- A Chrome window left open from before restarting overapi must be quit
  before recording again.

## [0.1.0] - 2026-11-15

### Added
- **Ways in:** OpenAPI 3, Swagger 2, HAR, Postman v2 and WSDL import; from a
  cURL; from documentation (PDFs, pages, a docs URL) with your claude or codex;
  from a local server — its served spec in one click, a spec behind a login
  fetched with a token, or the service's own source code read to draft every
  endpoint.
- **Recording:** sign in and use a web app in overapi's browser or your own
  Chrome, and its calls become requests; **Explore for me** clicks around on
  its own, skipping anything destructive; a coverage view of what was seen.
- **SOAP:** WSDL import, SOAP 1.1/1.2 envelopes, WS-Security UsernameToken,
  JSON in and out for agents, Faults as errors. A sample service to try.
- **Workbench:** params as a query — what's sent on top, the rest as chips,
  a control per kind of value, a live URL and paste-to-fill; values seen in
  earlier responses offered by name, picked from a table of the records
  they came from so look-alikes can be told apart; copy as cURL, fetch,
  Python or HTTPie; replay; history; a readable response view with full
  JSON when truncated.
- **Chains:** which request gives the ids another needs, kept between calls;
  run-first steps; login requests that refresh themselves.
- **Environments and sign-in:** bearer, API key, basic, WS-Security, OAuth 2
  (client credentials, or authorization code with PKCE and refresh tokens
  kept in the keychain, for agents too; set up from the provider's address,
  with presets for Google, Microsoft, Okta and Auth0), a token printed by a
  command (gcloud, az, an SSO CLI), a login request, a browser session,
  or another API's sign-in; *Sign in again* redoes whichever it is and
  resends. Client certificates (mutual TLS) per environment.
- **Bodies:** JSON, form, multipart with file uploads (agents send content,
  never paths), GraphQL with variables, and SOAP.
- **GraphQL:** import from an endpoint or an introspection file; every query
  a read tool and every mutation a write, with its query written out.
- **Sharing through git:** a project is a folder with `overapi.json` and a
  `.gitignore` that keeps `.env` out.
- **Workspaces:** APIs that belong together, with one sign-in, a grid of
  where each runs in every environment, and one MCP server for all of them.
- **Tests:** scenarios from recordings checking status and shape, run in the
  app or `overapi test` (JUnit for CI). Load tests of reads with a live chart
  and failures explained, behind a setting that's off by default.
- **Agent-ready:** one reviewed pass — tidy, fixed values, chains, then AI
  descriptions, argument help, names, what to hide, an agent brief and
  example questions. A tool budget with suggestions, and a security scan that
  blocks team publishing on critical findings.
- **Try as an agent:** ask in plain words and watch claude answer through
  this API's own read-only MCP server; follow-up questions build on the
  conversation, and *New chat* starts over.
- **Bracketed parameters:** names like `type[]` or `filter[status]` reach
  agents as `type` and `filter_status`, and go out under their real names,
  so model APIs no longer reject those tools.
- **Publish:** Add to Claude Code, snippets for any MCP client, a file, or
  your team's overgo through overcli.
- **CLI:** `import`, `tools`, `check`, `call`, `serve`, `install`, `test`,
  `load` and `scan`.

- **Docs:** guides for getting started, recording a web app, sign-in,
  sharing and safety, and the command line, in `docs/`. A sample web app
  to record, `npm run example:webapp`. **Help** in the menu bar and a
  **?** in the header open them, with the release notes and where to
  report a problem.

### Fixed
- Recording coverage no longer counts short ids like `T-4821` or a
  workspace slug before `/me` as kinds of things to find, so its
  suggestions match what Build API makes.
- `overapi <command> --help` prints help instead of looking for a file
  named `--help`; the help lists every format `import` takes.

### Security
- Projects from other people — a clone, or a pull that changes where an API
  sends its secrets — can't use your secrets until you review a summary of
  where they'd go and allow them, in the app and for agents. Your own edits
  keep a project approved; projects with nothing secret aren't asked about.
- Token commands are read only from the keychain; only files you pick are
  uploaded; agents' own arguments can't name secrets; OAuth sign-in pages
  open only over https; the recorder answers only localhost; requests with a
  client certificate get their own connection.

[Unreleased]: https://github.com/overcodelions/overapi/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/overcodelions/overapi/releases/tag/v0.2.0
[0.1.2]: https://github.com/overcodelions/overapi/releases/tag/v0.1.2
[0.1.1]: https://github.com/overcodelions/overapi/releases/tag/v0.1.1
[0.1.0]: https://github.com/overcodelions/overapi/releases/tag/v0.1.0
