# Probe endpoints and permissions

Use the credential type from `nodes[].credentials` in the n8n export as the key in the probe map. Each bundled probe checks a JSON field as well as the HTTP status. A passing result means the credential worked for that request at `checkedAt`. A cached access token can continue working after the refresh grant has been revoked. [Probe map](../config/probes.json)

## Gmail

`gmailOAuth2` reads the signed-in user’s profile and requests only `historyId`. A successful response contains a nonempty string in that field.

```http
GET https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=historyId
```

The grant needs one of `gmail.metadata`, `gmail.readonly`, `gmail.compose`, `gmail.modify`, or the full mail scope. A send-only grant cannot read the profile. [Gmail method](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile) · [Partial responses](https://developers.google.com/workspace/gmail/api/guides/performance) · [n8n credential](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/credentials/GmailOAuth2Api.credentials.ts)

## Microsoft Outlook

`microsoftOutlookOAuth2Api` reads the Inbox folder on the global Microsoft Graph service. The probe requests only its `id` and expects a nonempty string.

```http
GET https://graph.microsoft.com/v1.0/me/mailFolders/inbox?$select=id
```

The signed-in user needs a mailbox and one of the delegated permissions `Mail.ReadBasic`, `Mail.Read`, or `Mail.ReadWrite`. n8n’s default Outlook credential includes `Mail.ReadWrite`. A shared mailbox or national cloud deployment may need a different endpoint. [Graph method](https://learn.microsoft.com/en-us/graph/api/mailfolder-get?view=graph-rest-1.0) · [Folder names](https://learn.microsoft.com/en-us/graph/api/resources/mailfolder?view=graph-rest-1.0) · [n8n credential](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/credentials/MicrosoftOutlookOAuth2Api.credentials.ts)

The Graph profile endpoint `GET /v1.0/me` needs a profile permission such as `User.Read`, which the default n8n Outlook grant omits. If your grant has profile access and the user has no mailbox, you can change the probe URL to `https://graph.microsoft.com/v1.0/me?$select=id`. [Graph profile permissions](https://learn.microsoft.com/en-us/graph/api/user-get?view=graph-rest-1.0)

## HubSpot

`hubspotOAuth2Api` requests at most one contact and selects `hs_object_id` as the contact property. HubSpot also returns record metadata. The response must contain a `results` array. An empty array passes, so an account with no contacts can use the same probe.

```http
GET https://api.hubapi.com/crm/v3/objects/contacts?limit=1&properties=hs_object_id
```

The grant needs `crm.objects.contacts.read`. [HubSpot method](https://developers.hubspot.com/docs/api-reference/legacy/crm/objects/contacts/get-contacts) · [n8n credential](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/credentials/HubspotOAuth2Api.credentials.ts)

## Slack

`slackOAuth2Api` uses `auth.test` to check which identity the token represents. The call requires no additional scopes and sends no message.

```http
POST https://slack.com/api/auth.test
```

Slack can reject the token inside an HTTP 200 response. The check expects the boolean `ok: true`. A recognized token error such as `invalid_auth` produces `auth_error`. Other responses that fail the check produce `error`. [Slack method and error codes](https://docs.slack.dev/reference/methods/auth.test/) · [n8n credential](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/credentials/SlackOAuth2Api.credentials.ts)

## Interpreting failures

HTTP 401, a recognized OAuth rejection such as `invalid_grant`, or a credential that n8n marks for reconnection produces `auth_error`. HTTP 403 produces `error`. Permissions, organization policy, or quota can cause a 403 while the grant is still valid. Rate limits (HTTP 429), timeouts, provider outages, and unusable responses also produce `error`. [Gmail error reasons](https://developers.google.com/workspace/gmail/api/guides/handle-errors)

If n8n has no usable HTTP status, the result contains `httpStatus: null`. The classifier emits a fixed message and discards the provider payload.

## Adding a probe

Add an entry to the probe map using the exact n8n credential type. Set `method` and `url` to a read-only HTTPS endpoint on the provider’s service, and check that the existing grant covers it. Choose a request that returns a JSON object or array on success. Regenerate the workflow after changing the map. [Probe map](../config/probes.json)

To check a top-level response property, add a `bodyRule`. Set `field` to the property name and `equals` to the expected value for strict equality. Use `type: "string"` to require a nonempty string, or `type: "array"` to accept an array, including an empty one. For providers with body-level error codes, the optional `errorField` names the code property and `authErrors` lists the codes that mean authentication failed. The Slack entry shows both settings.
