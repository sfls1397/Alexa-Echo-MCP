# Changelog

## 1.3.12

- A thermometer's temperature is now read from the same Amazon service as the device list. The older state service it used answers `Too many requests` for long stretches, which left the temperature `unknown`. Lights and plugs still use the older service.
- The server log now quotes Amazon's reason for an incomplete state read, keeping only ordinary error words and HTTP codes, so no name, token or identifier reaches the log.

## 1.3.11

- `alexa_speak`, `alexa_text_command`, `alexa_run_routine` and `alexa_control_device` now report an error when Amazon refuses the request. Amazon sends a refusal as an ordinary answer with a `message`, which was reported as success.
- A device state read that Amazon refuses (usually rate limiting) is no longer repeated 30 to 60 seconds later by the underlying library, after the answer had already been given up on. The server log counts refused reads separately from timeouts.

## 1.3.10

- `alexa_list_devices` now includes Echoes that have a built-in temperature sensor, with their reading in Fahrenheit (`temperatureF`). Before, the list kept only devices that could be switched or dimmed, so the sensors never showed. With `temperature_only` it asks Amazon about those devices alone.

## 1.3.9

- `alexa_speak` no longer refuses a message over 250 characters. It splits it at sentence or word ends into the 250-character requests Amazon takes and sends them as one ordered sequence.

## 1.3.8

- After loading the smart-home inventory, the server gives each state read a 2.5-second deadline and returns any states that arrived in time. It logs counts for timeouts, request failures and responses with no state.

## 1.3.7

- The LaunchAgent is `ProcessType` `Standard`, not `Background`. macOS throttles a `Background` job, and in a test on a busy Mac tool calls were answered several times slower that way. Run `examples/install-launchagent.sh` again after upgrading; it rewrites the installed plist and keeps a wrapper around the command.

## 1.3.6

- `examples/install-launchagent.sh` keeps a wrapper already around the server command (for example a secrets manager that injects `ALEXA_ECHO_MCP_TOKEN`) when you reinstall. Before, a reinstall dropped it. If the installed command is not one the script wrote, it now stops and leaves the file and the running server alone.

## 1.3.5

- A Keychain read failure other than "item not found" (a locked keychain, denied access) now stops `serve` and `http-token` with an error instead of being treated as a missing token. Before, it would generate a new token and overwrite the saved one, which locked out every client. Only `security` exit 44 creates a token.

## 1.3.3

- The HTTP server reads its bearer token from `ALEXA_ECHO_MCP_TOKEN` first when it is set and not blank, so a secrets manager can inject it at launch; the Keychain item stays the fallback, unchanged. `http-token` still prints only the Keychain token (generating one if missing); the Amazon session and sign-in are unchanged.

## 1.3.2

- Refresh dependencies within existing ranges: `@modelcontextprotocol/sdk` 1.32.2, `zod` 4.6.7 and `body-parser` 2.4.0 (high advisories GHSA-mrhx-c7xc-m3w5 and GHSA-27r3-jxmh-p828).
- README: global-install LaunchAgent path, `serverHost` and `check-config`.

## 1.3.0

- Add staged, full-history CI and pre-publication package privacy/secret scans.
- Use visibly fake authentication fixtures and document synthetic device IDs.
- Publish with explicit provenance; preserve local aliases and Keychain sign-in.
