# Switchboard

An open-source foundation for configurable intake workflows and modular Airtable installations. Choose function packs, place their tables together or in separate bases, inspect the plan, and apply supported additive schema changes.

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

## Boundaries

Schema installation does not activate routing. Durable task execution, cross-base delivery/status reconciliation, OAuth onboarding, hosted billing and the optional Marketplace extension are not implemented. Cross-base references are reported as unavailable execution contracts, never created as invalid native links.

Airtable-hosted forms require manual setup and publication. The planner produces a form field checklist, not a generated progressive form. Extension installation is optional and manual. A hosted service does not automatically update native Airtable interfaces.

Read [installation instructions](docs/INSTALLATION.md) before any live command. Read [contribution guidelines](CONTRIBUTING.md) before sharing fixtures or logs.

## Project layout

| Path | Purpose |
|---|---|
| `planner.mjs` | Pure intake planning |
| `airtable/` | Bounded schema reads and task previews |
| `config/` | Configuration compilation and local publication |
| `installation/` | Function packs, placement plans and additive schema installer |
| `test/` | Synthetic regression tests |

Some environment variables and serialized artifact identifiers retain the earlier `intakeaxis` name for compatibility. Installation uses `SWITCHBOARD_AIRTABLE_TOKEN`; legacy read-only configuration/task-preview tools use `INTAKEAXIS_AIRTABLE_TOKEN`. Neither loads environment files implicitly.

## Hosting and support

All included code is open source. You may modify and operate it independently. Managed deployment, installation and operational support are intended to be offered through ax1om. Self-managed deployments have no guaranteed support or response time.

## License

Apache-2.0. See [LICENSE](LICENSE).
