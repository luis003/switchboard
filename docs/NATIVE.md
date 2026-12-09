# Native Airtable automation

Switchboard runs through Airtable record events in one base containing Requests, linked Tasks and the receiving teams' work tables. The generated script uses Airtable's native scripting API and runs without a model, hosted Switchboard service or runtime token.

## Build and install

From a local copy of the builder, generate the installation input, sample configuration and paste-ready script.

```sh
node native/setup.mjs installation --workspace WORKSPACE_ID --name Switchboard > native-installation.json
node native/setup.mjs seed > native-seed.json
node native/build.mjs > switchboard-automation.js
```

Replace `WORKSPACE_ID` with the workspace for the new base. Save the outputs as UTF-8 if your shell uses a different encoding for redirection.

Follow the capture, plan and apply steps in [Installation and updates](INSTALLATION.md) with the generated installation input. The schema includes Requests, Tasks, IT Work, Facilities Work and Switchboard Config. The installer adds links from Tasks to Requests and from work records to Tasks. Airtable creates the reciprocal fields, which the script resolves by current metadata.

Use the generated seed to create one `routing` record in Switchboard Config. You may keep draft routing rows beside it with Approved set to `no`; exactly one `routing` row may be approved. None approved stops routing with `NATIVE_CONFIG_NOT_APPROVED`, more than one with `NATIVE_CONFIG_AMBIGUOUS`. The sample Requests record is optional. The seed uses field names and supports fresh Airtable IDs. The `nativeInstallationInput` and `nativeSeedRecords` exports in `native/schema.mjs` provide the same data for an installation harness.

For an existing scheduled installation, turn off its scheduled automation and use `withNativeEvents(previousInput)` from `native/schema.mjs`. Use the last installed `nextInput` with its previous bindings. The upgrade adds four fields to Requests and leaves its existing tables in place. After a validated event run, the script records existing linked tasks and deliveries in Routing Index.

## Configure triggers

Create these automations and paste the same generated script into each **Run a script** action. Use the trigger's Airtable record ID token for the `recordId` input. Enter the other inputs as literal text.

| Automation | Trigger | Script inputs beyond `recordId` |
| --- | --- | --- |
| Route new requests | **When record created** on Requests | `event` = `request-created` |
| Recheck an edited request | **When record matches conditions** on Requests, where `Recheck Intake` is exactly `yes` | `event` = `request-recheck` |
| Return IT status | **When record updated** on IT Work, watching only `Status` | `event` = `work-status`, `teamKey` = `it` |
| Return Facilities status | **When record updated** on Facilities Work, watching only `Status` | `event` = `work-status`, `teamKey` = `facilities` |

Leave Recheck Intake blank on newly created requests. If someone creates a blank row in the grid and fills in the details later, they can set Recheck Intake to `yes` once the record is ready. A successful recheck clears that field. Work updates return status only and leave team titles and notes intact. Watch only the listed trigger fields to avoid routing again when Switchboard updates a record. [Record-created trigger](https://support.airtable.com/articles/5081141887-airtable-automation-trigger-when-record-created), [Conditions trigger](https://support.airtable.com/articles/7369519794-airtable-automation-trigger-when-record-matches-conditions), [Record-updated trigger](https://support.airtable.com/articles/4192541920-airtable-automation-trigger-when-record-updated)

Keep automations off during manual tests. A script action test writes real records. Test a completed demo request and verify that each team receives linked work. Edit a team status and test that team's action. Verify that the linked central Task and Request statuses change. Apply the script edits in Airtable and enable the automations after acceptance. [Run a script action](https://support.airtable.com/articles/6328053615-airtable-automation-action-run-a-script)

## Configure routing

| Definition property | Purpose |
| --- | --- |
| `version` | Use `1` for the current data contract. |
| `revision` | Configuration revision identifier. Existing task identities survive revision changes. |
| `inputFields` | Request field mappings with `key`, Airtable field `name`, and `type`. Supported types are `singleLineText`, `multilineText`, `number` and `checkbox`. |
| `routes` | `teamKey` and `tableName` pairs for receiving tables in this base. Each receiving table needs the bundled Work field contract and its own status automation. |
| `requestTypes` | Intake planner request types with their lanes, matching predicates, required fields and task templates. The seed demonstrates `workspace-setup` and `equipment-help`. |
| `deadlines` | Optional. An object that maps a request type key to a whole number of business days from 1 to 365, such as `{ "workspace-setup": 3 }`. Requires the delay-tracking fields. |

Review the Definition JSON and set Approved to `yes`. Configure Airtable editing permissions for the configuration, routing fields and links. Keep the installed table and field names, or update the source contract and rebuild. Keep lane, template and destination identities stable after dispatch. Add lanes or templates for new work and recheck affected requests.

Each event reads one request and its linked records. Dispatch derives task keys from the current base, request, lane and template. Titles combine the request title and template. A new work record starts `queued`. Team members can set `Status` to `active`, `blocked` or `done` and edit their own Title and Notes. Keep Task links intact.

A request is `blocked` when a task or planner lane is blocked, `complete` when all tasks are done, `queued` when all tasks are queued, and `active` for other combinations. Reopening a task updates the rollup. If a status event finds new work waiting for dispatch, it reports that a recheck is required. Invalid configuration, broken links, duplicate keys and invalid team statuses prevent new rollup writes.

## Track delays

Delay tracking shows whether a request is late because work waited to start or because the work itself took long. New installations include four text fields that hold ISO 8601 UTC timestamps:

| Field | Table | Set when |
| --- | --- | --- |
| `Routed At` | Tasks | Switchboard creates the task. |
| `Started At` | Tasks | The team status moves out of `queued`. A reopen keeps the first value. |
| `Closed At` | Tasks | The team status becomes `done`. A reopen clears it, and the next `done` sets it again. |
| `Due At` | Requests | The first run that routes tasks for a request type listed in `deadlines`. It counts business days, Monday to Friday in UTC, from the earliest `Routed At` of the request's tasks, and does not change afterwards. A request routed before you add a deadline gets one on its next run, still counted from its `Routed At`; if none of its tasks has `Routed At`, it counts from that run. |

Queue time is `Started At` minus `Routed At`. Work time is `Closed At` minus `Started At`. In an Airtable formula, read a timestamp with `DATETIME_PARSE({Started At})`. Compare `Due At` with `NOW()` to find overdue requests.

Timing turns on only when all four fields exist as single line text fields with these exact names. Otherwise the script routes as before, writes no timestamps, and leaves any of your own fields with these names untouched. A `deadlines` entry without the four fields stops every run with `NATIVE_TIMING_FIELDS_MISSING`. To add the fields to an existing installation, use `withNativeTiming(previousInput)` from `native/schema.mjs` with the last installed input and its bindings, then rebuild and paste the script. The installation plan reports a name collision if one of your fields already uses a timing name; rename yours first. Tasks created before the upgrade have no `Routed At`, and tasks already past `queued` keep an empty `Started At`. While timing is on, `Due At` belongs to Switchboard: it cannot be a routing input field, and chat intake sync drops it from the spec and never asks for it. With timing off, a field of your own named `Due At` stays an ordinary field. Renaming or retyping any one of the four fields turns timing off for every run. Keep `Due At` off your forms: Switchboard keeps any value already there, and clearing the field makes the next run calculate it again.

## Operate and recover

- A pass handles up to 25 tasks for one request, across at most six configured teams. It uses the native reciprocal link IDs to query those records. The routing configuration is the only table read without a record ID filter.
- Routing Run Token and Routing Pending hold the intent during a write. The token check is advisory because Airtable does not offer an atomic lock or an enforced unique task key. Events for different requests can proceed independently. If a same-request event fails while another is working, review its run history and recheck that request if work or status still needs reconciliation.
- For a failure that leaves a token or pending journal, turn off the automations and confirm that no run remains active. Compare the pending task keys, work links and status changes against Airtable. Resolve duplicate or invalid rows. Once you understand the outcome, clear Routing Run Token and Routing Pending and run a recheck. If Recheck Intake was already `yes`, clear it and then set it to `yes` after re-enabling the recheck automation so the record enters the condition again.
- Keep Routing Index intact. It lets the script detect if an already confirmed task or work record is deleted, reassigned or detached. On upgrade, the first successful run adopts valid records from the current reciprocal graph. Detached records predating the index need manual reconciliation because the reciprocal links cannot identify them.
- For a new installation or copy, preserve the schema and reviewed configuration and start with fresh operational records. The script resolves the actual base and field IDs. Copied operational rows with task keys from another base require a data migration before activation.
