# n8n-credential-canary

Check the OAuth credentials your n8n workflows depend on before their next scheduled run. The CLI builds one canary workflow from your workflow exports or the n8n API. Every hour, n8n makes one small read-only request per supported credential and records the result in a Data Table. Telegram and email alerts are optional.

**Run the canary in one environment only for each OAuth grant.** If development and production share a rotating refresh token, a refresh in either instance can invalidate the other copy. Run the canary in the instance that uses the credential. A successful probe can use a cached access token, so a revoked refresh token may only become visible when n8n tries to renew it.

```mermaid
flowchart LR
    Exports["Workflow exports or n8n API"] --> CLI["Generate one workflow"]
    CLI --> Schedule["Schedule Trigger"]
    Schedule --> Probe["Probe each supported credential"]
    Probe --> Classify["Check HTTP status and response fields"]
    Classify --> State["Compare with the previous Data Table row"]
    State -->|Failure or recovery| Alert["Telegram or email"]
```

## Setup in five steps

1. Clone the repository and try the generator with fake credentials. The CLI requires Node.js 20 or newer. If you use Node 20 for development, use 20.19 or later for the linter.

   ```sh
   git clone https://github.com/kirgafan/n8n-credential-canary.git
   cd n8n-credential-canary
   npm ci
   npx n8n-credential-canary generate ./fixtures/workflows --out canary.json
   ```

   This generates four probes and reports one unsupported credential type. It does not contact a provider. [Example workflow](examples/canary.json) · [Example inventory](examples/report.json)

2. Choose how to read your workflows. For file input, place the JSON exports in `./workflows`. The CLI also reads subfolders. For API input, copy `.env.example` to `.env` in the directory where you run the CLI. Set `N8N_URL` to your instance URL, including any path prefix, and `N8N_API_KEY` to a key with workflow list access. The CLI reads each page of `GET /api/v1/workflows`. The OAuth tokens stay in n8n. [Example settings](.env.example) · [API authentication](https://docs.n8n.io/api/authentication/)

3. Choose where to send alerts. Set the variables for either channel or both in `.env`. Point `N8N_URL` at the editor address recipients can open. If the API uses a different address, keep `N8N_URL` for the API and pass the editor URL with `--base-url`.

   | Channel | Settings |
   | --- | --- |
   | Telegram | `TELEGRAM_CREDENTIAL_ID`, `TELEGRAM_CHAT_ID` |
   | Email | `SMTP_CREDENTIAL_ID`, `EMAIL_FROM`, `EMAIL_TO` |
   | Data Table only | Leave both sets of alert settings unset. |

   On its first run, the workflow creates or reuses **Credential canary state** in its n8n project. Keep the same table when regenerating to preserve delivery history. To use an existing table, pass `--table-id` or set `CANARY_TABLE_ID`. It must belong to the same project and have these columns. [n8n Data Tables](https://docs.n8n.io/data/data-tables/)

   | Column type | Column names |
   | --- | --- |
   | String | `credentialId`, `name`, `type`, `status`, `message`, `checkedAt`, `telegramHealth`, `emailHealth` |
   | Number | `httpStatus` (can be empty) |

4. Generate the canary for your workflows. Use either the folder command or the API command below. Add `--report` to write the credential inventory. For a different schedule, set `--interval-hours` to a whole number from 1 to 23.

   ```sh
   npx n8n-credential-canary generate ./workflows --out canary.json --report inventory.json
   ```

   ```sh
   npm exec -- n8n-credential-canary generate --from-api --out canary.json
   ```

   The generator reports unknown types and name-only references as “not monitored” and gives the reason for each. For an entry with `id: null`, select the credential in the source workflow and export it again.

5. Import the draft into a project that can access all the probe and alert credentials. On self-hosted n8n 2.49.9, the server CLI preserves the credential bindings and execution-saving settings and leaves the workflow inactive. The example below uses a Docker container named `n8n`. Substitute your container name and target project ID. [Server CLI import](https://docs.n8n.io/hosting/cli-commands/#import-workflows-and-credentials)

   ```sh
   docker cp ./canary.json n8n:/tmp/credential-canary-import.json
   docker exec -u node n8n n8n import:workflow --input=/tmp/credential-canary-import.json --projectId=YOUR_PROJECT_ID
   ```

   In the editor, use **Workflow menu → Import → From file**. The n8n 2.49.9 editor drops the execution-saving settings on import. It can also select a different Telegram bot if the specified credential is missing. Before any run with real credentials, open **Workflow menu → Settings**. Select **Do not save** for **Save failed production executions**, **Save successful production executions**, **Save manual executions**, and **Save execution progress**. Save the draft. [Workflow settings](https://docs.n8n.io/workflows/settings/)

   Choose **Export JSON** on the saved draft and compare the download with the file you generated. This local check flags differences in credential IDs, alert destinations, table bindings, node settings, connections, and execution saving.

   ```sh
   npx n8n-credential-canary check-import canary.json saved-from-n8n.json
   ```

   Correct any differences and export the draft again. Once the check passes, publish the workflow and inspect its Data Table after the first scheduled run. If you import a replacement as a new workflow, unpublish the old copy before publishing the new one.

## Reading the results

There is one row per credential ID and type. `checkedAt` gives the UTC time of the latest check. Each HTTP node has a ten-second timeout and node retries disabled. n8n can still refresh an OAuth token and repeat the request as part of authentication.

| Status | Meaning |
| --- | --- |
| `ok` | The provider accepted the request and the response passed the configured checks. |
| `auth_error` | The provider rejected the credential or n8n says it needs reconnecting. |
| `error` | The check failed for another reason, such as missing permissions, a rate limit, a timeout, or a provider outage. |

The first run records the starting state silently, even if a credential is already failing. After that, a healthy credential that starts failing sends an alert like this one.

```text
Credential failing: Router Gmail
gmailOAuth2 - auth_error (HTTP 401)
Provider rejected the credentials.
https://n8n.example.org/home/credentials/fake-gmail
Reconnect: open the link and click Reconnect.
```

The next successful check sends a recovery alert. A change between `auth_error` and `error` updates the row without another incident alert. If one channel fails to deliver an alert, a later check retries that channel while the transition still applies. Avoid overlapping runs. If a run stops after delivery but before recording the acknowledgment, the next run can send the alert again.

The HTTP node reads the response as text, so an HTML error page still carries its HTTP status. The classifier checks the expected JSON fields and discards the payload. The state table and alerts contain credential metadata, the result, and a fixed short message. Keep execution saving disabled as described in step 5. Use fake credentials for manual debugging because the editor can display and temporarily retain intermediate responses.

## Supported providers

The default map covers Gmail, Outlook, HubSpot, and Slack. The Outlook probe reads the Inbox ID with a mail scope. Slack can return HTTP 200 for an invalid token, so the probe also checks the body’s `ok` field. To add a credential type, choose a read-only endpoint covered by its existing grant, add it to the map, and regenerate. [Probe map](config/probes.json) · [Endpoints and required scopes](docs/probes.md)

The template comes from a Schedule Trigger and HTTP Request configured by hand in n8n 2.49.9 and downloaded with **Export JSON**. It preserves the exported node settings, including predefined credential authentication and the separate error output. Instance and workflow-version identifiers are omitted. [Exported template](templates/probe.n8n.json)

## Used with n8n-inbound-router

Scanning five `n8n-inbound-router` workflow exports found one distinct Gmail credential. The generator created one mailbox profile probe for that ID. It requests only `historyId`. Grants such as `gmail.readonly` and `gmail.modify` cover the request. A `gmail.send` grant alone cannot read the profile. [Gmail profile permissions](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)

## Development

```sh
npm ci
npm run lint
npm test
```

The unit tests use `node:test` and fake credentials. GitHub Actions also installs the packed CLI in a clean project. For a native n8n test, start Docker, pull the pinned image, and run the smoke test. It uses an isolated container with local provider, Telegram, and SMTP fixtures and no external network. [CI workflow](.github/workflows/ci.yml)

```sh
docker pull docker.n8n.io/n8nio/n8n:2.49.9
node scripts/smoke.mjs
```

[Contributing](CONTRIBUTING.md) · [Reporting a security issue](SECURITY.md) · [MIT license](LICENSE)
