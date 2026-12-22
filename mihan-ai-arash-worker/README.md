# Arash MihanChat Worker (initial public-chat build)

This is a separate background worker. It does not replace the existing backend or Tampermonkey script.

## What this first build does

- Starts a headless Playwright browser.
- Opens the MihanChat login modal through the site's `getLogin()` function.
- Signs in using environment variables.
- Monitors new public chat messages.
- Replies only when a message mentions `arash22`.
- Calls the existing Arash connector endpoint for Gemini/Supabase processing.
- Runs daily from 08:00 to 23:00 in `Asia/Tehran`.
- Does not answer old messages present when the worker starts.
- Does not bypass CAPTCHA or other verification. If verification appears, it stops and logs that fact.

## Important limitation

This first build handles public-chat mentions only. Private-message monitoring and safe navigation across multiple private conversations are not included yet; those need a separate tested stage.

The worker has not been tested against a live MihanChat account. The exact DOM sender-ID attribute and connector response field (`reply`) must be confirmed during a controlled test.

## Deploy

1. Add this folder to the GitHub repository as a separate service directory.
2. Deploy it on Render as a Background Worker using the included Dockerfile.
3. Add these environment variables in the worker's Render settings:
   - `ARASH_USERNAME`
   - `ARASH_PASSWORD`
   - `ARASH_CONNECTOR_SECRET`
4. Ensure `ARASH_CONNECTOR_SECRET` matches the backend's configured connector secret. Prefer rotating it first because an earlier session/secret value was exposed in chat.
5. Never commit `.env`, passwords, cookies, or session-state files.

## Cost / availability

A Render Background Worker is a continuously running service. The schedule in this code controls when the browser is active, not when the worker service itself is billed. Check the current Render plan and pricing before deploying.

## Logs

Expected messages:
- `[Arash Worker] Started...`
- `[Arash Worker] Login succeeded...`
- `[Arash Worker] Monitoring public chat...`

A login response of `17` indicates that the site requires CAPTCHA/verification. This build does not attempt to bypass it.
