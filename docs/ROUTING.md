# Route a request through team views

The request runner plans central Tasks from a supplied request snapshot. It reads a configured view per team and creates records in ordinary Airtable tables. For example, put IT Work in the intake base and Facilities Work in a separate base. The runner accepts both placements through the same configuration.

## Install tables and configure views

1. Use `withRoutingSchema(input)` from `routing/schema.mjs` to add routing fields to an existing installer input. It adds a central Tasks table under the `core` pack and extends `core/requests` and each team pack's `work` table. Keep the previous bindings when upgrading and follow the reviewed capture, plan and apply steps in [Installation and updates](INSTALLATION.md).
2. In central Tasks, create a collaborative grid view per team and filter it on `SB Team Key` matching the team key exactly, such as `it` or `facilities`. The authenticated runner does not require a public share link. Configure any additional sharing separately for the intended audience in Airtable. The schema API gives the runner the view ID, table and type.
3. Pass the installed manifest and an object such as `{ it: "viw…", facilities: "viw…" }` to `routingBindingFromManifest(manifest, sourceViews)` from `routing/schema.mjs`. Supply the actual Airtable view IDs. The runner uses bearer-authenticated record requests and verifies that each configured ID belongs to a grid view in central Tasks. It rejects browser and share URLs as route inputs. Native Airtable Sync destinations are unsupported.

## Run one request

Save a private UTF-8 JSON file containing three properties.

| Property | Value |
| --- | --- |
| `binding` | Object returned by `routingBindingFromManifest`. It contains the central base, Requests and Tasks table and field IDs, and the source view and destination IDs for each team. |
| `config` | Version 1 intake planner configuration. Each enabled lane's `teamKey` must have a route. |
| `request` | Planner snapshot with matching `tenantId` and `installationId`, the Airtable Requests record ID as `requestId`, its `typeKey` and the request's scalar `fields`. Refresh the snapshot before each run. |

Set `SWITCHBOARD_AIRTABLE_TOKEN` in the process environment. Give the token access to the central base and each destination with `schema.bases:read`, `data.records:read` and `data.records:write`. The identity behind the token also needs permission to edit the bound records and fields.

```sh
node routing/cli.mjs run --live --input .local/routing.json --state .local/routing-state
```

The runner uses stable task keys across configuration revisions. New central Tasks and team records start with `queued`. Titles on new central Tasks come from the planner's template key. A destination receives that title, task key, request ID, team key and initial status. Team members update `SB Status` on their own work records. Existing team records receive no updates from the worker. Re-running a request returns each team's status to central Tasks even after the task leaves its dispatch view. The summary includes newly created and delivered task counts, synchronized statuses and tasks waiting for their view.

The supported team statuses are `queued`, `active`, `blocked` and `done`. A blocked team task or planner lane sets the request to `blocked`. All tasks done sets it to `complete`, all queued sets it to `queued`, and other combinations set it to `active`. A run with no tasks or an invalid identity or status fails before updating the request. Keep team assignments stable for any lane whose tasks already exist.

## Recover a run

Use one persistent private state directory on one runner for the installation. The lock serializes runs that share that directory. The saved binding pins destination IDs. Moving existing deliveries to different tables requires a migration.

Every mutation has a journaled intent with its destination and proposed fields. A confirmed write also records the Airtable record ID. If the runner times out or crashes after an intent, locate the journal named in `routing.lock` and reconcile the last intent with the target record or task key before any retry. Keep the journal private. Clear a stale lock only after verifying that no worker is active and the remote outcome is understood.

Automated tests use a synthetic Airtable transport. A disposable live acceptance test also verified one request creating two central Tasks, an IT work record in the intake base, and a Facilities work record in a separate base through filtered collaborative views. Replays created no duplicates, custom annotations survived, and status return correctly handled partial progress, blocking, completion and reopening. Original records and schema customizations were preserved. Public share links and native Airtable Sync were not used. This verifies a manually invoked routing cycle, not a deployed hosted service.
