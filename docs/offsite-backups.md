# FOSS myTIME independent offsite backups

This backup runs on GitHub-hosted runners, not on Cloudflare. It exports both
myTIME D1 databases using the Cloudflare D1 export API, compresses and encrypts
the SQL dumps with AES-256-GCM, uploads unique timestamped objects to a private
Backblaze B2 bucket, and verifies each upload with an S3 HEAD request.

## Required GitHub Actions repository secrets

| Secret | Value |
|---|---|
| `CF_ACCOUNT_ID` | Cloudflare account ID |
| `CF_API_TOKEN` | Cloudflare API token with D1 Read and D1 Edit permissions, scoped to this account |
| `D1_PRIMARY_DATABASE_ID` | Primary D1 ID |
| `D1_BACKUP_DATABASE_ID` | Secondary D1 ID |
| `B2_ENDPOINT_URL` | B2 S3 endpoint, e.g. `https://s3.us-west-004.backblazeb2.com` |
| `B2_REGION` | B2 bucket region, e.g. `us-west-004` |
| `B2_BUCKET` | Private B2 bucket name |
| `B2_KEY_ID` | B2 application key ID, restricted to this bucket with list/read/write permissions |
| `B2_APPLICATION_KEY` | Matching B2 application key |
| `MYTIME_BACKUP_ENCRYPTION_KEY` | Base64-encoded 32-byte random key (generate with `openssl rand -base64 32`) |

Do not commit these values or place them in frontend code. The encryption key
is separate from the B2 application key. Losing it means encrypted snapshots
cannot be decrypted, so store it in a password manager and a separate secure
recovery location.

## Schedule and behavior

The workflow runs every six hours and can also be started manually from the
repository Actions tab. Each run exports both D1 databases separately. It
creates new timestamped objects and never overwrites prior backups. A run fails
if either database export, upload, or verification fails.

GitHub-hosted Actions can be delayed and scheduled runs are not guaranteed to
start at the exact minute. This is an independent offsite backup, not live
database failover. During a Cloudflare outage, already-uploaded B2 backups
remain available; a new export cannot be taken until Cloudflare's D1 export API
is reachable again.

## Recovery

Download the desired `.sql.gz.aesgcm` object from the private bucket. The file
envelope is: 8-byte magic `FOSSMYT1`, 12-byte AES-GCM nonce, then ciphertext
(including the authentication tag). AES-GCM associated data is
`FOSS-myTIME|<database-label>|<D1-export-bookmark>`. Decrypt with the
32-byte key represented by `MYTIME_BACKUP_ENCRYPTION_KEY`, then gzip-decompress
to recover the SQL export. Restore into a separate D1 database first and
validate before replacing production data.

## Current known database IDs

- Primary: `73dde185-64af-40c6-89cd-555125825665`
- Secondary: `2cecddc4-1833-487b-a05e-2d9b428d578f`
