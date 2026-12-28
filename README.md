# Alexa Echo MCP

A small MCP server that lets an AI assistant drive **your own** Amazon Echo
devices and the smart-home devices on your Alexa account. It runs on a Mac as a
LaunchAgent and exposes these tools:

| Tool | What it does |
| --- | --- |
| `alexa_speak` | Make a named Echo say a message out loud (any length; a long one is split into parts and spoken in order). |
| `alexa_run_routine` | Run an existing, enabled Alexa routine by its **exact** name, on a named Echo. Disabled routines are refused. |
| `alexa_text_command` | Send a command to a named Echo as if it had been spoken to it, e.g. "turn off the kitchen light" or "play jazz". |
| `alexa_list_routines` | Read-only. Lists every enabled routine (disabled ones are left out) with its voice phrases, other triggers and what each step does, in plain words. When you describe what you want ("make it dark for bed") rather than naming a routine, the AI reads this list, picks the routine by meaning, and runs it with `alexa_run_routine`. Routine steps name the devices they touch. |
| `alexa_list_devices` | Read-only. Lists reachable smart-home devices (lights, plugs, TV, …) and Echoes with a built-in thermometer, what they can do and their last reported state (on/off, brightness, `temperatureF`), when available. `temperature_only` lists and reads just the thermometers. Offline and disabled devices are left out. |
| `alexa_control_device` | Turn an online device on or off, or set a light's brightness (0–100%), by its exact name. Refuses offline devices and controls the device doesn't have, and returns the state afterwards. |

That's all it does. There's no Drop In, calling, or Echo volume/playback
control. Echoes and speakers aren't in the device list; use the speak and
text-command tools for them. There's no matching logic in the server: picking a
routine or device from loose wording is left to the AI model calling the tools.

## ⚠️ Unofficial: read this first

Amazon has **no official API** for controlling Echo devices like this. This
package uses [alexa-remote2](https://github.com/Apollon77/alexa-remote), which
talks to the same private web/app endpoints the Alexa app uses, with a session
from your own Amazon sign-in.

- **It can break at any time.** When Amazon changes those endpoints, or
  expires or blocks the session, the tools fail until alexa-remote2 is updated
  or you sign in again.
- **The Echo's spoken reply doesn't come back.** A success result only means
  Amazon accepted the request. If you ask "what's the weather", the Echo says
  it out loud in the room and the caller gets nothing back.
- It isn't an Alexa skill, Home Assistant or a cloud automation service. It's
  one process on your Mac using your account.

## Requirements

- macOS (the Amazon session is kept in the login Keychain)
- Node.js 22.5+
- An Amazon account that owns the Echoes, with app-based 2-step verification
  (the older SMS/e-mail 2FA flow may not work with the sign-in proxy)

## Setup

```bash
npm install -g alexa-echo-mcp      # or: clone, npm install && npm run build
alexa-echo-mcp login
```

`login` serves a copy of Amazon's sign-in page on
`http://127.0.0.1:8427/` and opens it in your browser. Sign in there, on the
same Mac, in a desktop browser (a phone with the Alexa app installed may jump
into the app instead). When it finishes, the session is saved to the Keychain
(service `alexa-echo-mcp`, account `amazon-session`) and the command prints the
Echo names on the account.

Check it any time:

```bash
alexa-echo-mcp status
```

### Optional: your own names for the Echoes

By default callers use each Echo's name from the Alexa app. If you name them
differently elsewhere (say, in your router or another tool), map your names
to the Alexa app names in `~/.alexa-echo-mcp/config.json`:

```json
{
  "echoes": {
    "Upstairs Speaker": "Den Echo"
  }
}
```

Only names that really exist are accepted, either a mapped name or an Echo's
Alexa app name. The tools list the valid names in their `echo` argument and
reject anything else. See `examples/config.json.example` for every setting
(`serverHost` 0.0.0.0, `serverPort` 8426, `loginPort` 8427, `amazonPage` e.g.
`amazon.co.uk`, `locale` e.g. `en-GB`). `alexa-echo-mcp check-config` prints
the settings it resolved.

`ALEXA_ECHO_MCP_HOME` moves the whole settings folder and is for tests and development only.

### Run it as a LaunchAgent

From a global install:

```bash
sh "$(npm root -g)/alexa-echo-mcp/examples/install-launchagent.sh" "$(command -v node)"
```

From a clone, after `npm run build`: `sh examples/install-launchagent.sh "$(command -v node)"`.

Run it again after an upgrade. If you put a wrapper in front of the command
(for example a secrets manager that injects `ALEXA_ECHO_MCP_TOKEN`), a
reinstall keeps it. If the installed command is not one the script wrote, it
stops and leaves the file and the running server alone; move the plist aside
to replace it. Other edits to the plist are not kept.

This installs `com.alexa-echo-mcp.server` (KeepAlive, `ProcessType` `Standard`:
macOS throttles a `Background` job, and on a busy Mac that made tool calls
several times slower). It serves Streamable
HTTP MCP on `0.0.0.0:8426/mcp` (all network interfaces; set `serverHost` to
`127.0.0.1` to accept only clients on this Mac), logging to
`~/Library/Logs/alexa-echo-mcp.server.log`. Every request needs a bearer
token, generated on first start and kept in the Keychain (service
`alexa-echo-mcp-http`, account `http-auth-token`). If the server starts with
`ALEXA_ECHO_MCP_TOKEN` set and not blank (for example injected by a secrets
manager), it uses that value instead and never reads the Keychain item.
Only a missing item (`security` exit 44) creates a new token. A locked or
failing Keychain is an error, and the saved token is left alone.
Print the Keychain token with:

```bash
alexa-echo-mcp http-token
```

The server reconnects to Amazon when the first tool call arrives, so you can
run `login` again while it's running.

## Connecting clients

HTTP clients (Claude Code or any client that speaks Streamable HTTP):

```json
{
  "mcpServers": {
    "alexa-echo": {
      "url": "http://127.0.0.1:8426/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

```bash
claude mcp add --transport http alexa-echo http://127.0.0.1:8426/mcp \
  -H "Authorization: Bearer <token>" -s user
```

Clients that only launch stdio servers can run `alexa-echo-mcp stdio` on the
same Mac, or `alexa-echo-mcp http-proxy http://<mac>.local:8426/mcp` with
`ALEXA_ECHO_MCP_TOKEN` set, from another machine on the LAN. Don't
port-forward 8426. For access away from home, use a VPN such as Tailscale.

## Security notes

- The Amazon session (refresh token and cookies) is equivalent to being signed
  in to your Alexa app. It's stored only in the Keychain. It's never written
  to config, logs or tool output, and alexa-remote2's verbose logger (which
  prints tokens) is never turned on.
- Your Amazon password is typed only into Amazon's own page, through the
  loopback proxy. This program never stores it.
- The session refreshes itself about every 4 days, and the refreshed session
  replaces the old one in the Keychain.
- `alexa-echo-mcp logout` deletes the saved session. To cut access from
  Amazon's side, remove the registered device from **Amazon account → Content
  & Devices → Devices**.
- `~/.alexa-echo-mcp/login-device.json` holds the sign-in proxy's random device
  ID, so repeated sign-ins reuse one registered device. It contains no password
  or token.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `Not signed in to Amazon` | Run `alexa-echo-mcp login`. |
| `Amazon session no longer works` | Amazon expired or revoked it. Run `login` again. |
| Sign-in page shows "Sorry! Something went wrong!" | Use a normal desktop browser on the same Mac, at `127.0.0.1`, not another host name. |
| `Amazon refused the request: …` | Amazon answered but did not do it, and the text after the colon is its reason. `Too many requests` means the account is being rate limited; wait a few minutes before trying again. |
| Requests accepted but nothing happens | Check the Echo is online in the Alexa app. For routines, check the name matches exactly, including capitals. |
| A device's state looks stale, or shows no state | Amazon's reported on/off can lag a real change by a minute or more. State reads have a 2.5-second deadline and are asked for once: State reads for devices with a GraphQL endpoint ID share one request for on/off, brightness, and temperature. Devices without an endpoint ID use the older state service. Amazon can omit or rate-limit state reads. Devices that are reachable still appear with state `unknown` when their state is unavailable. The server log summarizes incomplete state reads. |
| `launchctl bootstrap` failed with error 5 while installing the LaunchAgent | `bootout` returns before the old instance has gone. The installer waits for it; run it again if it timed out. |
| Everything fails after it used to work | Amazon probably changed its private API. Update this package (and alexa-remote2) and sign in again. |

## License

MIT. Alexa and Echo are trademarks of Amazon. This project isn't affiliated
with or endorsed by Amazon.


## Privacy checks and local settings

Household aliases live only in `~/.alexa-echo-mcp/config.json`. Enter them
once; package upgrades reuse that file and the existing Keychain session.
Never commit household names, device identifiers, sign-in data or HTTP tokens.
Test devices use synthetic serials (`SERIAL-A`, `SERIAL-B`, single-letter
identifiers), mock appliance IDs and placeholder names. HTTP authentication
tests use visibly fake tokens; none is a production credential.

Install Gitleaks 8.30.1 and enable the staged gate once per clone:

```bash
git config core.hooksPath .githooks
gitleaks git --log-opts=--all --config .gitleaks.toml --redact=100 --no-banner .
npm run build && npm run scan:package
```

Before a pull request is merged, `python3 .security/local-gate.py <PR number>`
runs Gitleaks, the production `npm audit`, offline Semgrep and the tests on the
exact PR head and records the result as the `local-gate` status. Push and
pull-request CI also scan full fetched history and the exact npm file list. The `prepublishOnly` gate rebuilds and scans before publication;
GitHub Release publishing uses OIDC with provenance. After a history rewrite,
discard old clones and re-clone. Merging old history can restore removed data.
