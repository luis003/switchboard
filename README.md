# Switchboard

Request routing for Airtable. Someone submits one request; Switchboard creates a task for each team that needs to act, drops it into that team's own table, and rolls their progress back up to the request.

- **Runs inside Airtable.** Native automations on record create, explicit recheck and team status changes. No hosted service, no model, no runtime token.
- **Configurable receiving teams.** Request types, which teams each one reaches, required details and task templates live in one validated configuration row. Up to six teams and 25 tasks per request.
- **Delay tracking.** Each task records when it was routed, started and closed, so queue time is separate from work time. An optional deadline per request type sets a due date in business days. See [Track delays](docs/NATIVE.md#track-delays).
- **File requests from Claude or ChatGPT.** Generate a skill and a custom GPT from your base and routing, refreshed with one command when fields change, so people can describe a request in chat and submit it through your form. See [Assistant intake](docs/INTAKE.md).
- **Safe schema changes.** Installation and upgrades are planned, fingerprinted and additive: customer-added fields and renamed fields survive.

## Example

Priya in product marketing needs a launch: positioning, a launch page, customer email and a sales one-pager. She files one "product launch" request, through the Airtable form or by describing it to Claude or ChatGPT. Switchboard creates six tasks across Product Marketing, Design and Marketing Operations, each in that team's own table and linked back to her request. As Design marks its work active and Product Marketing marks the brief done, her request moves from queued to active, shows blocked if any team is stuck, and turns complete when the last task closes.

## Quick start

Requires Node.js 22 or newer. No third-party dependencies.

```sh
npm test
node native/setup.mjs installation --workspace WORKSPACE_ID --name Switchboard > native-installation.json
node native/setup.mjs seed > native-seed.json
node native/build.mjs > switchboard-automation.js
```

Then follow [Native Airtable automation](docs/NATIVE.md) for the install, trigger and form steps, and [Installation and updates](docs/INSTALLATION.md) for the capture, plan and apply commands.

Prefer a guided setup? The **Switchboard Setup Kit** (paid download) packages this repository with an assistant workflow that interviews you about your teams, builds the configuration, and walks you through the Airtable steps. The code here stays free and complete.

## What is verified

- 170 automated tests on synthetic data, including the generated Airtable script run against a simulated base.
- Live event tests in disposable Airtable bases: request creation, explicit recheck, status return, missing-information handling, stable task IDs, preserved titles and notes, and independent requests created together.

## Boundaries

- One base: Requests, Tasks and the receiving tables live together for native automation. Cross-base routing uses the separate request runner in `routing/`.
- Airtable forms and automation triggers are configured in Airtable's UI; the docs list each step.
- Run state is per request. Overlapping edits to the same request can need an explicit recheck. The per-request journal is advisory, not an exactly-once guarantee.
- Not load-tested at production volume. Your Airtable plan's automation limits apply.

Read [contribution guidelines](CONTRIBUTING.md) before sharing fixtures or logs.

## Project layout

| Path | Purpose |
|---|---|
| `planner.mjs` | Pure intake planning |
| `airtable/` | Bounded schema reads and task previews |
| `config/` | Configuration compilation and local publication |
| `installation/` | Function packs, placement plans and additive schema installer |
| `routing/` | Request-scoped team delivery and status reconciliation |
| `native/` | Generated Airtable automation script and native schema |
| `intake/` | Claude skill and custom GPT generator for chat intake |
| `test/` | Synthetic regression tests |

Some environment variables and serialized artifact identifiers retain the earlier `intakeaxis` name for compatibility. Installation uses `SWITCHBOARD_AIRTABLE_TOKEN`; legacy read-only configuration/task-preview tools use `INTAKEAXIS_AIRTABLE_TOKEN`. Neither loads environment files implicitly.

## Support

All code is open source under Apache-2.0. Self-managed installs have no guaranteed support. Issues and pull requests are welcome.

## License

Apache-2.0. See [LICENSE](LICENSE).
