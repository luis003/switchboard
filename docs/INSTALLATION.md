# Installation and updates

The installer consumes a JSON document containing versioned packs, base placements, projected schema snapshots and optional previous installation bindings. A pack supplies stable logical table/field identities, supported field definitions and optional form checklists. Core intake is required exactly once.

## Offline planning

```sh
node installation/cli.mjs example --layout shared
node installation/cli.mjs example --layout split
node installation/cli.mjs plan --input .local/input.json
```

Save an example as UTF-8 JSON, replace synthetic target IDs with your intended workspace or base, and review every selected component. Pack revisions are positive integers. New base slots require a workspace ID; existing slots require a base ID. The supported managed types are single-line text, multiline text, number and local linked records. Unsupported types and options are rejected.

Choose `extension: "none"` unless you want an optional manual extension installation step. No extension implementation is included. Cross-base placement describes logical references; it does not implement task dispatch.

## Live capture and additive apply

Supply a narrowly scoped token through the process environment variable `SWITCHBOARD_AIRTABLE_TOKEN`. Do not paste credentials into files, command arguments, issues or logs. Never commit real base snapshots or installation reports. Schema reads need schema-read scope; writes need schema-write scope and appropriate creator permissions. New bases also require authorization for the selected workspace.

Capture current schema without writing to Airtable:

```sh
node installation/apply-cli.mjs capture --live --input .local/input.json
```

Save the result privately as `.local/captured.json`, then generate and review its plan:

```sh
node installation/cli.mjs plan --input .local/captured.json
```

The plan includes operations, blockers, manual form steps and a fingerprint. Any blocker prevents application. Confirm the intended targets, then use that exact fingerprint:

```sh
node installation/apply-cli.mjs apply --live --input .local/captured.json --fingerprint REVIEWED_FINGERPRINT --state .local/state
```

The installer fetches current schema again before writing. It creates supported bases, tables and fields only. It never deletes fields, changes field types, writes business records, installs extensions or activates processing. A fingerprint establishes consistency, not authentication.

Success returns `schema-installed`, an actual-ID manifest and `nextInput` for upgrades. `runtimeReady` is always false. Save `nextInput` privately; it is the starting point for future changes. Increment the relevant pack revision, capture current schema and review a new plan. Never discard previous bindings to bypass a conflict.

## Recovery and limitations

Every write has a persisted intent before it is sent. Failed or uncertain writes retain a local lock and require reconciliation. A remote operation may have succeeded even when its response was lost: never remove the lock and retry blindly. Inspect the journal and remote schema before deciding a recovery action. No automatic recovery command is provided yet.

Use one persistent private state directory. Locking coordinates that local directory only, not multiple machines or different directories. A hosted installer needs a durable authenticated registry and coordinated recovery. Pause structural editing during installation. Preserve customer data and local fields; backend rollback is not a data rollback.

Linked fields can generate inverse fields in their target tables. Capacity planning accounts for these additions; inverse fields are not automatically adopted as managed components. Native form layouts, visibility rules and publishing require an Airtable administrator and submission tests. This initial form contract lists fields but does not encode progressive visibility rules.

The tests use synthetic in-memory transports. They do not establish live installation acceptance, account plan limits, production reliability or cross-base execution.
