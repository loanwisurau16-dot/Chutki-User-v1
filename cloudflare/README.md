# Deployed Worker source snapshot

`worker.js` is a read-only source snapshot retrieved from the currently deployed Cloudflare Worker named `chutki-api` on 2026-12-02.

## Deployment safety

- This file is a version-control baseline, not a deployment approval.
- The configured D1 binding points at the existing production database `chutki-production`.
- Do not run `wrangler deploy` from this branch until the changes have been reviewed, built, tested against a non-production D1 database, and explicitly approved.
- Never run `wrangler d1 migrations apply` against production as part of local testing.
- `JWT_SECRET` and `RESEND_API_KEY` are Cloudflare secret bindings. Their values are not stored in this repository.
- Do not create a new production database or overwrite the existing D1 database.

## Local commands

Install Wrangler and authenticate using your own Cloudflare account. Set secrets interactively; do not place secret values in source control:

```sh
npx wrangler secret put JWT_SECRET
npx wrangler secret put RESEND_API_KEY
```

For safe development, first configure a separate staging D1 database and a separate Worker name. Do not use the production D1 ID shown in `wrangler.toml` for local or staging tests.
