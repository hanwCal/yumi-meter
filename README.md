# Yumi Meter

A local dashboard for Codex and Claude. See how much of each subscription window you’ve used, which account resets next, and how much your API organizations have used this month.

![Yumi Meter showing synthetic Codex, Claude, and API accounts](docs/demo.png)

## Run locally

Install Node.js 22 or newer. Yumi Meter uses Node's built-in libraries and serves its fonts and UI from disk.

```sh
git clone https://github.com/hanwCal/yumi-meter.git
cd yumi-meter
npm start
```

Open [the live dashboard](http://127.0.0.1:47831). It starts with the default Codex and Claude CLI logins and refreshes every five minutes. **Refresh** requests an immediate reading. The summary shows the highest percentage used among current, unexpired windows for the selected providers.

Each subscription card counts down to its next reported reset. Open the [reset timeline](http://127.0.0.1:47831/?view=timeline) to see all upcoming subscription windows and dated API rate-limit observations in your local time zone. The provider filter applies to both views. Countdowns update every second between readings.

The [compact view](http://127.0.0.1:47831/?view=compact) groups plans by provider and sorts each group by **Quota used**, lowest first, with missing readings last. That column shows the session quota when available, then the general weekly quota, then the other reported quota that resets soonest. A single unambiguous reading can also appear without a reset time. The label under each percentage names its window. **Next reset** counts down to the earliest upcoming reset for the plan, and **Fable used** shows the percentage used of Claude’s dedicated Fable allowance. A dash means the collector has no current figure for that column.

For a preview with synthetic accounts, run `npm run demo` and open [the demo dashboard](http://127.0.0.1:47832). Demo profile changes last for that process. Run `npm test` to exercise the collectors, account management and server.

### Keep it running on macOS

Run `npm run service:install` from the checkout you want to keep. The user LaunchAgent starts the dashboard immediately, starts it again at login and restarts it after an unexpected exit. To update, pull the new code and rerun the install command. To stop and remove the service, run `npm run service:remove`. Logs are under `~/Library/Logs/YumiMeter/`. The optional `YUMI_METER_PORT` environment variable selects another local port.

## Connect accounts

In **Add account**, choose Codex or Claude and enter the email you use with that provider. Open the sign-in on your connected Mac or copy the Terminal command. Finish in the provider's sign-in window. Meter verifies the address and keeps each login in its own profile. Use the pencil on a card to edit its setup. The existing CLI directory option lets you use a profile you already manage.

| Account | Setup | Readings |
| --- | --- | --- |
| Codex subscription | Sign in using `codex login`. For a second login use a separate `CODEX_HOME`. | Plan, quota percentages used, reset times, and credits or an individual limit when provided. |
| Claude subscription | Sign in using `claude auth login`. For a second login use a separate `CLAUDE_CONFIG_DIR`. | Session and weekly windows, including model-specific windows, and extra-usage spending when reported. Requires a recent Claude Code CLI with the structured `/usage` report and an eligible claude.ai subscription. |
| OpenAI API | Choose an organization admin key by environment variable name. You can also enter a project ID. | UTC month-to-date costs, input/output tokens and model requests. A project ID scopes both reports and adds the project's configured rate limits. |
| Anthropic API | Choose a Console organization admin key by environment variable name. | UTC month-to-date usage and costs and configured organization limits. The UI shows report timestamps when supplied. Billing data can lag usage. |

The account editor generates a shell command for the selected profile. For example, to use additional work accounts:

```sh
mkdir -p "$HOME/.codex-work" "$HOME/.claude-work"
CODEX_HOME="$HOME/.codex-work" codex login
CLAUDE_CONFIG_DIR="$HOME/.claude-work" claude auth login
```

Select **Separate account directory** in each card and enter the matching directory. Browser-only logins need a corresponding CLI sign-in. If a refresh fails, the last successful reading stays visible with its timestamp and a stale indicator. A provider can omit individual windows or reset times.

Choose **Rename plan** on a Codex or Claude card to give that subscription a display name. **Use original name** clears it. The card also shows the provider’s reported tier and any registered Claude workspace. A connected collector syncs your display name to Console, where a name you set directly takes precedence.

### API credentials and local files

Start Yumi Meter with your API key variables in its environment, or put them in `~/.config/yumi-meter/keys.env` and restart the service. A file entry has the form `WORK_OPENAI_ADMIN_KEY=your-key`. Use that variable name in the account editor. To prepare the private file:

```sh
mkdir -p "$HOME/.config/yumi-meter"
touch "$HOME/.config/yumi-meter/keys.env"
chmod 600 "$HOME/.config/yumi-meter/keys.env"
```

Account names, profile directories and key variable names are saved in `~/.config/yumi-meter/accounts.json`. Setting `XDG_CONFIG_HOME` moves both configuration files. Subscription authentication stays with the provider CLI. Readings stay in memory. GitHub hosts the source code and the synthetic preview. The dashboard listens on loopback.

## Sync to the engineering console

Yumi engineers assigned to the Dev Console can use the [hosted Meter](https://console.yumihealth.ai/tools/meter). It has a private view for each engineer. Your Mac uploads subscription sign-in emails when available, display aliases, measured percentages and reset times. API billing profiles also report their usage and costs. Provider credentials, project IDs, profile paths, and collector error text stay on the device.

Open **Collector setup** in the console and copy the `npm run console:connect` command. This checks your Azure CLI sign-in against the engineer-only service and pins this device to the signed-in account. Then run:

```sh
npm run console:sync
npm run console:install
```

The macOS install registers the Yumi Meter sign-in helper for the **Add account** button and schedules outbound sync every five minutes. If you're updating an existing collector, pull the latest code and rerun `npm run console:install` once. It works without the local web server. To remove a previously installed local dashboard, run `npm run service:remove` after checking the first hosted reading. To remove background sync, run `npm run console:remove`.

### Multiple accounts and Claude plans

From **Accounts**, choose **Add account** for each provider email you want to monitor. The addresses can belong to different people or organizations you have permission to access, and can differ from your Console login. For another Claude workspace on the same email, choose **Add plan**, enter a name such as Personal or Team, and select that workspace during provider sign-in. You can also run the following from the collector checkout:

```sh
npm run account:login -- --provider codex --email personal@example.com
npm run account:login -- --provider codex --email engineer@work.example
npm run account:login -- --provider claude --email engineer@work.example --plan Personal
npm run account:login -- --provider claude --email engineer@work.example --plan Team
```

Successful sign-in triggers a sync on a connected device. Meter shows each workspace's reported plan type and quota windows, including when two workspaces have the same tier. Use `npm run profile:list` to see the local IDs. For a CLI directory you already manage, use `profile:add` with `--provider`, `--account`, `--home` and an optional Claude `--plan`. To edit a profile, pass its existing `--id`. Remove one plan with `npm run profile:remove -- --id ID`, then sync to update the hosted view. For API billing use `--provider openai-api` or `anthropic-api`, `--account` and `--key-env`.

## Local HTTP API

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/usage` | Current accounts, quotas, spend, update timestamps and errors. |
| POST | `/api/refresh` | Queue a refresh with `{}`. Poll `/api/usage` until `refreshing` is false. |
| PUT | `/api/accounts` | Add an account with `label` and `provider`. Include its existing `id` to edit. Subscription profiles accept `home`. API profiles take `keyEnv` and OpenAI also accepts `projectId`. |
| DELETE | `/api/accounts/{id}` | Remove the account from this dashboard. |
| POST | `/api/accounts/{id}/observations` | Report remaining API capacity and reset times from a normal provider response. |

Send `Content-Type: application/json` for writes. For example, read the current subscription windows:

```sh
curl -s http://127.0.0.1:47831/api/usage |
  jq '.accounts[] | {label, provider, plan, status, windows, updatedAt}'
```

API organizations report configured ceilings separately from active response-header observations. The dashboard shows the count used when the same observation supplies a valid limit and remaining count. If you control an API client, forward selected response headers to your dashboard as soon as the response arrives. The example below uses response data from an ordinary OpenAI call:

```js
const observedAt = new Date().toISOString();
const headers = {};
for (const name of ["x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests"]) {
  const value = providerResponse.headers.get(name);
  if (value !== null) headers[name] = value;
}
if (Object.keys(headers).length) {
  await fetch(`http://127.0.0.1:47831/api/accounts/${accountId}/observations`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model, observedAt, headers }),
  });
}
```

Use the account ID from `/api/usage` and the model used by your request. OpenAI durations are measured from `observedAt`. Anthropic supplies absolute reset timestamps. Only supported rate-limit header names are accepted. Observations disappear after the reset, or after five minutes when the reset was omitted. [OpenAI response headers](https://developers.openai.com/api/docs/guides/rate-limits) · [Anthropic response headers](https://platform.claude.com/docs/en/api/rate-limits)

## References

Yumi Meter is a personal project inspired by CodexBar's account overview and local API. The collectors use the provider CLIs and APIs directly. The visual design follows Yumi Focus Hours and Yumi Radar. The Yumi head mark is also used in the public Focus Hours project. The bundled IBM Plex Sans fonts include their SIL Open Font License. [CodexBar](https://github.com/steipete/CodexBar) · [Focus Hours](https://github.com/hanwCal/focus-hours) · [Font license](public/assets/fonts/OFL.txt)

The dashboard uses Claude’s starburst and the Codex icon from Lobe Icons. The bundled Codex SVG includes its MIT license. [Claude mark](https://claude.com/icon.svg) · [Codex icon source](https://github.com/lobehub/lobe-icons/blob/5034719d101444e1e5931831bdc1a858c9111f8a/packages/static-svg/icons/codex-color.svg)

Subscription protocols and organization reporting are documented by the providers. [Codex app server](https://developers.openai.com/codex/app-server/) · [Claude structured usage report](https://code.claude.com/docs/en/agent-sdk/typescript#sdkusagereport) · [OpenAI organization usage](https://developers.openai.com/api/reference/python/resources/admin/subresources/organization/subresources/usage) · [Anthropic usage and cost analytics](https://platform.claude.com/docs/en/manage-claude/usage-cost-analytics-api)
