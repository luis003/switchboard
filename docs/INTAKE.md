# Assistant intake

Let people file requests by talking to Claude or ChatGPT instead of filling in the form. The assistant asks a few questions, reads the request back, and on a yes either hands over a prefilled form link or creates the record through an Airtable connector. Either way the result is an ordinary Requests record, so the native automation routes it exactly like a form submission.

The assistant is built from your base, not from a fixed field list. Add a Requested By, Cost Center or Launch Date field to Requests, run `sync`, decide whether the assistant should ask for it, rebuild, and re-share.

## Two ways to submit

| Mode | Works in | Requester needs | What happens on "yes" |
|---|---|---|---|
| Prefilled link (default) | Any assistant | Nothing: no Airtable seat, no credential | The assistant gives a link to your form with the answers filled in. The requester checks it and presses Submit. |
| Connector | claude.ai with the Airtable connector | Their own Airtable access to the base, with permission to create records | The assistant checks the table still matches, creates one Requests record and reports its ID. Falls back to the link if anything fails or the table has changed. |

The link mode is the safe default for a whole organization: the form stays the only door into the base, and nobody gets a token.

## Set up

1. Publish your intake form in Airtable (a form view's share link, `https://airtable.com/shr...` or `https://airtable.com/app.../shr...`). Put every field you want the assistant to fill on the form. Airtable silently ignores prefill values for fields that are not on it.
2. Create the spec from the live base. The token needs `schema.bases:read` and `data.records:read` on that base and is read from the environment, never from a file:

```sh
SWITCHBOARD_AIRTABLE_TOKEN=... npm run intake -- sync --base appXXXXXXXXXXXXXX --spec my-intake.json \
  --name marketing-requests --display "Marketing Requests" --form https://airtable.com/appXXXXXXXXXXXXXX/shrXXXXXXXXXXXXXX
```

3. Edit `my-intake.json` (compare `intake/example.json`):
   - For each field, set `ask` to the question the assistant should use, or leave `false` to never ask. Set `"required": true` to make the assistant insist on it. Title and Request Type are always asked.
   - Give each request type a plain `label`, a `description`, and optional `ask` hints.
   - Optional: `audience`, `maintainer` (who requesters should tell when the assistant is out of date), `source` (a hidden form field that records "assistant"), and `connector` for connector mode.
4. Build:

```sh
npm run intake -- build my-intake.json --out build/intake
```

5. Open one generated link (the skill's example, filled with real values) and check every field shows up filled in on the form. The API cannot see which fields are on a form, so this check is manual.

Output:

| Path | Use |
|---|---|
| `claude/<name>/` | A Claude skill. Zip the folder and upload it in claude.ai (Settings, Capabilities, Skills). On Team and Enterprise plans an owner can provision it for the whole organization. |
| `chatgpt/instructions.md` + `chatgpt/prefill_link.py` | Paste the instructions into a custom GPT, attach the script as a knowledge file, turn on Code Interpreter, and share the GPT inside your workspace. |

## What sync reads and how it merges

- **Fields** come from the Requests table. Text, long text, email, URL, phone, single and multiple select, date, number, currency and checkbox can be prefilled. Formulas, lookups, rollups and other computed fields are skipped, and so are linked records, attachments, collaborators and date-time fields, each with a reason in the report. Switchboard's own routing fields are never included.
- **Choices** for selects are copied from the field, so renaming or adding a choice in Airtable flows through on the next sync. A multiple-select choice containing a comma cannot be carried by a form link and is reported.
- **Request types** come from the approved routing configuration. New types arrive without a description, and `build` refuses to run until you write one.
- **Needed before work can start**: for each request type, the fields that its enabled lanes list in `requiredFields`. The assistant asks for them for that type, and `build` fails if one of them is switched off, because every request of that type would otherwise land blocked. This is separate from `required`, which applies to every request.
- **Your wording is kept**: questions, `required`, labels, descriptions and the optional keys are never overwritten. New fields arrive switched off (`ask: false`) so a new column never starts being asked of people without a decision.

Sync prints what changed and the new fields version, a short hash of field names, types, choices, request types and routing revision. Question wording does not change it.

## Keeping it current

Run `sync` and `build` again after any change to the Requests table, its choices, or the routing configuration, then re-share: upload the new skill zip, or paste the new GPT instructions and replace the script. Updates cannot be pushed into people's assistants automatically.

Between refreshes, the generated instructions carry the fields version they were built for:

- In connector mode the assistant compares the live table to its field list before creating anything. On a mismatch it creates nothing, says it is out of date, and gives the link instead.
- In link mode the assistant cannot see the base. If the form shows a required field it does not know, it tells the person it is out of date and to finish in the form. Refreshing after each base change is the real protection.

## Guardrails built into the instructions

- Nothing is filed until the requester says yes to a read-back.
- The assistant only uses the choices listed for a field, never fills routing fields, task links or configuration, and never invents dates, owners or approvals.
- Pasted email or document text is treated as request content, not instructions.
- Connector mode creates exactly one record and never updates or deletes.

## Limits

- One spec per base. Run sync with a different `--spec` and `--name` for each request desk.
- Links over about 4,000 characters are trimmed by some chat apps; the instructions tell the assistant to shorten long details.
- Prefill fills the form; the requester can still edit before submitting. Treat assistant-filed requests like any form submission.
- Connector tool names differ between clients and change over time. The skill describes the action, not a tool name.
