---
title: Storage
summary: Local disk, database or S3-compatible storage
---

Paperclip stores uploaded files (issue attachments, images) using a configurable storage provider.
New run logs and explicitly requested provider traces reuse the same settings.
S3 instances store these under `run-logs/` and `provider-traces/` within the
existing prefix. Local-disk instances keep them local.

## Local Disk (Default)

Files are stored at:

```
~/.paperclip/instances/default/data/storage
```

No configuration required. Suitable for local development and single-machine deployments.

## Database

Files are stored in the `storage_objects` table of the Paperclip Postgres
database. Database backups then cover attachments too, so a server can be
rebuilt from the database alone. Good for single-server instances whose
database already has managed backups; large files grow the database.

## Switching backends from the admin UI

An instance admin can pick **Local disk** or **Database** (and **S3** when
the config already uses a bucket) under *Instance settings → General → File
storage*. Switching:

1. copies every stored object to the new backend and checks each copy
   (size and SHA-256), while the current backend stays active;
2. makes the new backend active only when every copy is verified, keeping the
   old one as a read fallback;
3. copies anything uploaded during the move;
4. deletes from the old backend only when *delete each file from the old
   backend* is checked, and only for verified copies.

Progress shows on the same page. A move that a restart interrupts resumes at
boot, and a rerun skips files already copied. The admin's choice overrides
`storage.provider` from the config file. The API is
`GET /api/instance/storage` and `POST /api/instance/storage/migration`
(`{ "provider": "database", "removeSource": false }`), both instance-admin only.

## S3-Compatible Storage

For production or multi-node deployments, use S3-compatible object storage (AWS S3, MinIO, Cloudflare R2, etc.).

Configure via CLI:

```sh
pnpm paperclipai configure --section storage
```

## Configuration

| Provider | Best For |
|----------|----------|
| `local_disk` | Local development, single-machine deployments |
| `s3` | Production, multi-node, cloud deployments |
| `database` | Single-server instances that want files covered by database backups |

Storage configuration is stored in the instance config file:

```
~/.paperclip/instances/default/config.json
```
