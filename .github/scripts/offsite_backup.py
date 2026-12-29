#!/usr/bin/env python3
"""Independent myTIME D1 exports to encrypted object storage (AWS S3 by default, or Backblaze B2).

This runs on GitHub-hosted runners, not Cloudflare. Each D1 database is exported
through Cloudflare's D1 export API, gzip-compressed, AES-256-GCM encrypted,
uploaded under a unique timestamped key, and verified with HEAD.
"""
import base64
import gzip
import hashlib
import io
import json
import os
import sys
import time
from datetime import datetime, timezone

import boto3
import requests
from botocore.config import Config
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

ACCOUNT_ID = os.environ["CF_ACCOUNT_ID"]
API_TOKEN = os.environ["CF_API_TOKEN"]
# AWS S3 (credentials come from the GitHub OIDC role, nothing stored) or, if B2_* values are set, Backblaze B2
BUCKET = os.environ.get("OFFSITE_BUCKET") or os.environ["B2_BUCKET"]
ENDPOINT = os.environ.get("B2_ENDPOINT_URL") or None
REGION = os.environ.get("OFFSITE_REGION") or os.environ.get("B2_REGION") or "us-east-1"
KEY_ID = os.environ.get("B2_KEY_ID") or None
APPLICATION_KEY = os.environ.get("B2_APPLICATION_KEY") or None
ENCRYPTION_KEY = base64.b64decode(os.environ["MYTIME_BACKUP_ENCRYPTION_KEY"], validate=True)
if len(ENCRYPTION_KEY) != 32:
    raise SystemExit("MYTIME_BACKUP_ENCRYPTION_KEY must be base64 for exactly 32 random bytes.")

session = requests.Session()
session.headers.update({"Authorization": f"Bearer {API_TOKEN}", "Content-Type": "application/json"})
_s3_args = {"region_name": REGION, "config": Config(signature_version="s3v4", retries={"max_attempts": 5, "mode": "standard"})}
if ENDPOINT:
    _s3_args["endpoint_url"] = ENDPOINT
if KEY_ID and APPLICATION_KEY:
    _s3_args["aws_access_key_id"] = KEY_ID
    _s3_args["aws_secret_access_key"] = APPLICATION_KEY
s3 = boto3.client("s3", **_s3_args)

def export_database(database_id: str, label: str) -> dict:
    url = f"https://api.cloudflare.com/client/v4/accounts/{ACCOUNT_ID}/d1/database/{database_id}/export"
    start = session.post(url, json={"output_format": "polling"}, timeout=60)
    start.raise_for_status()
    payload = start.json()
    if not payload.get("success", False):
        raise RuntimeError(f"{label}: export start failed: {payload.get('errors')}")
    result = payload.get("result") or {}
    bookmark = result.get("at_bookmark")
    if not bookmark:
        raise RuntimeError(f"{label}: Cloudflare did not return an export bookmark.")

    signed_url = None
    for attempt in range(40):
        poll = session.post(url, json={"current_bookmark": bookmark}, timeout=60)
        poll.raise_for_status()
        data = poll.json()
        if not data.get("success", False):
            raise RuntimeError(f"{label}: export polling failed: {data.get('errors')}")
        result = data.get("result") or {}
        signed_url = result.get("signed_url")
        if signed_url:
            break
        time.sleep(min(15, 2 + attempt))
    if not signed_url:
        raise TimeoutError(f"{label}: Cloudflare export did not become ready within the polling window.")

    dump = requests.get(signed_url, timeout=300)
    dump.raise_for_status()
    raw_sql = dump.content
    if not raw_sql:
        raise RuntimeError(f"{label}: Cloudflare returned an empty export.")

    compressed = gzip.compress(raw_sql, compresslevel=9, mtime=0)
    nonce = os.urandom(12)
    aad = f"FOSS-myTIME|{label}|{bookmark}".encode()
    ciphertext = AESGCM(ENCRYPTION_KEY).encrypt(nonce, compressed, aad)
    envelope = b"FOSSMYT1" + nonce + ciphertext
    digest = hashlib.sha256(envelope).hexdigest()

    now = datetime.now(timezone.utc)
    key = f"myTIME/{label}/{now:%Y/%m/%d}/mytime-{label}-{now:%Y%m%dT%H%M%SZ}-{bookmark}.sql.gz.aesgcm"
    s3.put_object(
        Bucket=BUCKET, Key=key, Body=envelope,
        ContentType="application/octet-stream",
        Metadata={
            "app": "FOSS-myTIME",
            "database": label,
            "bookmark": str(bookmark),
            "sha256": digest,
            "encrypted": "aes-256-gcm",
            "format": "gzip-sql-export",
        },
    )
    head = s3.head_object(Bucket=BUCKET, Key=key)
    if head["ContentLength"] != len(envelope) or head.get("Metadata", {}).get("sha256") != digest:
        raise RuntimeError(f"{label}: offsite upload verification failed.")

    return {
        "database": label, "objectKey": key, "bookmark": str(bookmark),
        "bytes": len(envelope), "sha256": digest, "verified": True,
        "createdAt": now.isoformat(),
    }

def main():
    databases = [
        ("primary", os.environ["D1_PRIMARY_DATABASE_ID"]),
        ("backup", os.environ["D1_BACKUP_DATABASE_ID"]),
    ]
    results = [export_database(database_id, label) for label, database_id in databases]
    manifest = {
        "app": "FOSS myTIME",
        "format": "myTIME-offsite-manifest-v1",
        "createdAt": datetime.now(timezone.utc).isoformat(),
        "encryption": "AES-256-GCM with gzip-compressed SQL exports",
        "backups": results,
    }
    body = json.dumps(manifest, indent=2).encode()
    stamp = datetime.now(timezone.utc)
    manifest_key = f"myTIME/manifests/{stamp:%Y/%m/%d}/manifest-{stamp:%Y%m%dT%H%M%SZ}.json"
    s3.put_object(Bucket=BUCKET, Key=manifest_key, Body=body, ContentType="application/json")
    check = s3.head_object(Bucket=BUCKET, Key=manifest_key)
    if check["ContentLength"] != len(body):
        raise RuntimeError("Manifest upload verification failed.")
    print(json.dumps({"ok": True, "manifest": manifest_key, "backups": results}, indent=2))

if __name__ == "__main__":
    try:
        main()
    except Exception as exc:
        print(f"myTIME offsite backup FAILED: {type(exc).__name__}: {exc}", file=sys.stderr)
        raise
