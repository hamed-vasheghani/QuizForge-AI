# Rotate the production OpenAI API key

Use this procedure for an already activated Quiz From Notes production guard
with an expired, revoked, or replacement OpenAI credential. It does not
activate AI, change the model, rate card, credit balance, request/cost ceilings,
or database policy, and does not run a paid canary.

## One-time setup and future rotations

1. Create a new key in the intended OpenAI API project at
   https://platform.openai.com/api-keys. Retain access securely. If using a
   restricted key, it needs read permission for Models (the non-generation
   verification) and the existing Responses permission for the actual app.
   Verify provider billing and limits separately.
2. In the canonical private GitHub repository open **Settings → Secrets and
   variables → Actions → Repository secrets**. Create or update
   `PRODUCTION_OPENAI_API_KEY`. Paste the actual key only into the secret value,
   never the workflow input, an issue, a commit, or chat. Existing
   `OPENAI_API_KEY` secrets used by other workflows are not modified.
3. Ensure nobody is performing concurrent production maintenance (including
   manual SSH, release promotion, backup/recovery, and activation). Choose a
   quiet period when nobody is actively generating a quiz: a guard restart can
   interrupt a request and leave its conservative cost reservation charged to
   the local budget. There is no automatic request drain or policy change. Verify the
   normal exact Lightsail firewall baseline: HTTP/HTTPS inbound, SSH only from
   the existing configured admin IPv4 CIDR. If browser-based SSH was enabled
   for troubleshooting, disable only that additional browser access; retain
   the configured admin rule. This workflow refuses a nonmatching baseline.
4. Open **Actions → Rotate production OpenAI API key → Run workflow**, choose
   `main`, and type `rotate-production-openai-key` in the confirmation field.
   Launch once. The secret is read from the dedicated repository secret.
5. Inspect the run. Success requires verified provider model metadata access,
   the expected credential and existing raw env assignments loaded by the
   recreated guard, unchanged pinned image, command, explicit environment,
   and read-only binds, the loopback
   gateway reachable, all peer containers unchanged, the service still active,
   and the exact firewall baseline restored. The workflow never prints a key,
   database secret, provider response body or host details. It may briefly
   interrupt quiz generation while recreating the guard.
6. Test a real quiz only after success if desired; that is a normal billable
   generation request. Metadata access is **not** proof of provider credit
   balance, Responses permission, or an unexpired local pricing policy. Revoke
   an old key only when satisfied that the new one works.

## Failures

- A 401/403/404 during metadata verification leaves the previous credential
  unchanged. Check project/key validity and Models read permission. Other
  provider/network verification failures also leave the old credential intact.
- Preflight refusal means an unexpected host, release, env format, image,
  read-only bind mount, or runtime contract. The currently running guard must
  already match the deployed compose image, command, explicit environment,
  binds (including any pricing hotfix), and all original env assignments.
  Diagnose rather than weakening that check. This does not use an old
  one-time AI activation workflow.
- A verified rollback restores the previous root-only env file and recreates
  the guard. This does not make the old credential valid if already revoked.
- On uncertain state, timeout, cancellation, restoration failure, or
  unexpected disconnect, **do not immediately retry or revoke either key**.
  Have the production operator inspect the exact host, private env file
  (without displaying it), guard, peer services and firewall. A hard kill,
  external concurrent change, or host failure can interrupt automatic rollback.
- On a verified failure, fix the cause and launch a **new** dispatch rather
  than clicking Re-run jobs. The workflow rejects reruns.

The host's root-only lock serializes rotation transactions; the GitHub group
also serializes release promotion and frontend correction. This is not a
universal maintenance lock: concurrent manual commands or unrelated workflows
must be avoided. The workflow preserves an existing compose configuration
(including its pricing hotfix) and does not change the other env values. Old
credentials are kept in memory only during the transaction, except for normal
atomic same-filesystem replacement; they are not archived.
