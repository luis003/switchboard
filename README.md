# Switchboard

Switchboard aims to provide an open-source, collaborative core for project management in Airtable: a configurable request and routing engine with modular receiving functions, designed to adapt and scale across different organizations.

The core turns requests into team tasks and brings their status back to intake. Receiving functions, such as IT and Facilities, provide customizable workflows for the teams doing the work. Organizations can choose function packs, place their tables together or in separate bases, and extend their instance while preserving customizations through supported additive schema updates.

**Early-stage developer tooling, not a production hosted service.** The current implementation provides local CLIs. ax1om is the intended default managed hosting and installation path; no hosted signup or subscription is available from this repository.

## Quick start

Requires Node.js 22 or newer. No third-party runtime or test dependencies are required.

```sh
npm test
npm run demo
npm run demo:airtable
npm run demo:config
npm run demo:installation
```

Demos use synthetic data and make no external calls. Installation examples demonstrate schema layout; they are not complete deployable workflow applications.

## What works

- Deterministic request planning with per-team requirements and stable task identities.
- Read-only Airtable schema binding and task previews.
- Table-driven configuration validation, immutable local publications and pinned previews.
- Versioned function-pack definitions and shared, separate or existing-base placement.
- Installation and upgrade plans that preserve ID-bound renames and customer-added fields.
- Explicit additive schema application with preflight checks, local write journals and postflight verification.
- Request-scoped routing through authenticated Airtable views, with status return from ordinary team tables in shared or separate bases.

## Boundaries

Schema installation and routing are separate commands. The request runner is manually invoked. Scheduled execution, OAuth onboarding, hosted billing and the optional Marketplace extension remain future work. The schema installer reports cross-base native-link references as unavailable execution contracts.

Airtable-hosted forms require manual setup and publication. The planner produces a form field checklist, not a generated progressive form. Extension installation is optional and manual. A hosted service does not automatically update native Airtable interfaces.

Read the [installation instructions](docs/INSTALLATION.md) and [routing instructions](docs/ROUTING.md) before live commands. Read [contribution guidelines](CONTRIBUTING.md) before sharing fixtures or logs.

## Project layout

| Path | Purpose |
|---|---|
| `planner.mjs` | Pure intake planning |
| `airtable/` | Bounded schema reads and task previews |
| `config/` | Configuration compilation and local publication |
| `installation/` | Function packs, placement plans and additive schema installer |
| `routing/` | Request-scoped team delivery and status reconciliation |
| `test/` | Synthetic regression tests |

Some environment variables and serialized artifact identifiers retain the earlier `intakeaxis` name for compatibility. Installation uses `SWITCHBOARD_AIRTABLE_TOKEN`; legacy read-only configuration/task-preview tools use `INTAKEAXIS_AIRTABLE_TOKEN`. Neither loads environment files implicitly.

## Hosting and support

All included code is open source. You may modify and operate it independently. Managed deployment, installation and operational support are intended to be offered through ax1om. Self-managed deployments have no guaranteed support or response time.

## License

Apache-2.0. See [LICENSE](LICENSE).
