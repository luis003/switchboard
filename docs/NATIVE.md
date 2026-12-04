# Native Airtable automation

Switchboard can run as one scheduled Airtable automation in a base containing intake, central Tasks and the teams' work tables. The generated script uses Airtable's native scripting API. It runs without a model, hosted Switchboard service, runtime token or automation input parameters.

## Build and install

From a local copy of the builder, generate an installation input and the script. Replace `WORKSPACE_ID` with the workspace for the new base.

```sh
node native/setup.mjs installation --workspace WORKSPACE_ID --name Switchboard > native-installation.json
node native/setup.mjs seed > native-seed.json
node native/build.mjs > switchboard-automation.js
```

Use UTF-8 files for the installer JSON and script. If your shell redirects output as UTF-16, save the generated content as UTF-8 before using it.

Follow the capture, plan and apply steps in [Installation and updates](INSTALLATION.md) with the generated installation input. The schema includes Requests, Tasks, IT Work, Facilities Work, Switchboard Config and Switchboard State. The installer adds native links from Tasks to Requests and from work records to Tasks. Airtable supplies the reciprocal linked fields.

Use the generated seed to create one `routing` row in Switchboard Config and one `runtime` row in Switchboard State. The sample Requests row is optional. The seed uses field names, so it works with fresh Airtable IDs. The `nativeInstallationInput` and `nativeSeedRecords` exports in `native/schema.mjs` provide the same data for an installation harness.

In the new base, create a single automation with an **At a scheduled time** trigger at a 15-minute interval and a **Run a script** action. Paste `switchboard-automation.js` into the action. Keep the schedule off while testing. Testing the script action writes to the base. With the demo request in place, check for two central Tasks and one linked work record per team. Change the team statuses and test again to check synchronization. Apply the script edits in Airtable and enable the schedule when acceptance is complete. Airtable plan and account permissions determine availability. [Scheduled time trigger](https://support.airtable.com/articles/5624289784-airtable-automation-trigger-at-scheduled-time), [Run a script action](https://support.airtable.com/articles/6328053615-airtable-automation-action-run-a-script)

## Configure routing

| Definition property | Purpose |
| --- | --- |
| `version` | Use `1` for the current data contract. |
| `revision` | Your configuration revision identifier. This can change without changing existing task identities. |
| `inputFields` | Request field mappings with `key`, Airtable field `name`, and `type`. Supported types are `singleLineText`, `multilineText`, `number` and `checkbox`. |
| `routes` | `teamKey` and `tableName` pairs referencing receiving tables in this base. Each receiving table needs the bundled Work field contract. |
| `requestTypes` | Intake planner request types with their lanes, matching predicates, required fields and task templates. See the seed for `workspace-setup` and `equipment-help`. |

Review the Definition JSON and set Approved to `yes` when it is ready. This is an operator control. Configure Airtable editing permissions for the config, state, central Tasks and team routing link fields. Keep the installation's managed table and field names, or update the source contract and rebuild. Keep lane, template and destination identities stable after dispatch. Add lanes or templates for new work.

On each pass the script plans tasks for the selected requests, delivers new work, and returns the team-owned statuses to central Tasks and Requests. It derives the stable key from the current base, request, lane and template. Titles combine the request title and the template. A work row starts at `queued`. Team members can change `Status` to `active`, `blocked` or `done`, and can edit their own Notes and title. They need to keep the Task link present. Use the receiving tables for routed work.

A request is `blocked` if any task or planner lane is blocked, `complete` if every task is done, `queued` if all tasks are queued, or `active` when statuses are mixed or active. Reopening a task updates the request on a subsequent pass. An unplanned request with zero tasks receives no progress status unless a planner lane is blocked. Invalid config, broken links, duplicate task keys and invalid team status prevent new rollup writes.

## Operate and recover

- Run one scheduled writer per base. Turn it off before a manual test or recovery. The script checks for overlapping runs through its control row and holds a pending write plan until the run finishes. Airtable updates to that row are non-atomic. Keep manual tests, scripts and other writers from overlapping.
- A run checks up to 10 requests and their first 50 expected tasks in total. A cursor advances through the requests on successive schedules and wraps. The native queries load projected inventories. The script stops if the base exceeds 300 Requests or 1,500 central Tasks or receiving rows. The configuration accepts up to six teams and 25 templates per request type.
- If a run fails with Pending or Run Token set, turn off the schedule and confirm that no run remains active. Compare the pending central task keys, planned destination links and status changes against their records. Resolve duplicates or invalid rows first. Once you understand the outcome, clear Pending and Run Token and test a new run. Existing valid tasks and deliveries can be resumed without recreating them. Check the automation run history for errors and the summary of a completed pass.
- To copy an installation, keep the schema and reviewed configuration, then initialize a fresh runtime row with blank Run Token, Pending and Cursor. Use fresh requests and work tables. The script finds all tables and fields in the current base. A copy containing old task keys or operational records needs a data migration before activation.
