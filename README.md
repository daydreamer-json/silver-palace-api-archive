<h1 align="center">silver-palace-api-archive</h1>

This repository monitors and records changes to Silver Palace (Global) launcher API responses.

Updates are archived via GitHub Actions.
API outputs are stored in the [`output`](https://github.com/daydreamer-json/silver-palace-api-archive/tree/archive/output) directory in [`archive`](https://github.com/daydreamer-json/silver-palace-api-archive/tree/archive) branch.

This `main` branch only manages the scripts used for archiving.

## Contents of the Archive

The following APIs are currently being monitored.

- Launcher API
  - `POST /api/v2/localization/getCurrentVersion`
  - `POST /api/v2/launch/checkUpdate`
  - `POST /api/v2/template/getCurrentVersionV2`
  - `POST /api/v2/launch/getGameDataV7`
  - `POST /api/v2/launch/getLaunchChangelog`
  - `POST /api/v2/launch/getMainPackageManifestV7`
- Game API
  - `GET /1.0/Release/query_client_url`
  - `GET /1.0/Release/queryversionres` (hotupdate, unauthenticated probe)
  - `GET /1.0/Release/queryversionres` (hotupdate, authenticated full manifest; requires `config/config_auth.yaml`, see below)
  - `GET /1.0/Release` on notice hosts (all locales, unfiltered by show position)
- Raw
  - Game package manifests
  - Game package diff manifests

- `latest.json` holds the current `{ req, rsp, updatedAt }`.
- `history/index.json` holds only `{ id, updatedAt, file, hash }` metadata.
- `history/<id>.json` holds each changed snapshot. Fetch on demand from frontend.
- `raw/` holds byte-identical downloads.

## Usage (for developer/contributor)

```sh
bun install
bun src/main.ts archive --output-dir output
```

```sh
bun run typecheck
bun run lint
bun run fmt
bun run fmt:output
```

### Authenticated hotupdate archive (optional)

With login tokens in `config/config_auth.yaml` (gitignored; see
`config/config_auth.example.yaml`), the archiver also renews the tokens via
`fetchCurrentToken` and archives the authenticated `queryversionres` full
manifest per region/platform. Tokens are bound to the issuing
device/platform (and CN uses a separate account service), so
`account.hotupdateTargets` can restrict probing to the combinations the
configured tokens actually work for; unconfigured combinations are not
requested at all. Token values in saved requests and the account
id in `Ext` are always replaced with `<REDACTED>`. In CI, pass the YAML
content as the `CONFIG_AUTH_YAML` secret. Without the file the authenticated
archive is skipped. Tokens are rotated by password login (`safeLogin`, not
used by the archiver), so re-seed the file after logging in elsewhere.

## Cloning the Repository

When cloning for development, limit to a single branch to reduce download time:

```sh
git clone -b main --single-branch https://github.com/daydreamer-json/silver-palace-api-archive.git
```

To download the archived artifacts themselves:

```sh
git clone -b archive --single-branch --depth 1 https://github.com/daydreamer-json/silver-palace-api-archive.git
```

## Disclaimer

This project is not affiliated with Elementa Games and was created solely for **private use, educational, and research purposes.**

The author assumes no responsibility for any consequences arising from the use of this project. **USE AT YOUR OWN RISK.**
