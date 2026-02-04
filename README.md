# MigrationForge — CompanyCam Export

Full data export from your CompanyCam account. Pulls every project, photo, tag, label, document, and comment into a structured local backup with downloaded images.

## What It Exports

| Data | Details |
|------|---------|
| **Projects** | Name, address, coordinates, labels, status, creation date |
| **Photos** | Full metadata, GPS coordinates, timestamps, tags, descriptions, comments |
| **Photo Files** | Original or thumbnail images downloaded per-project |
| **Documents** | Document metadata and download URLs |
| **Comments** | Project-level and photo-level comments |
| **Tags** | Complete tag library |

## Requirements

- **Node.js 18+** (uses native `fetch`)
- **CompanyCam Pro/Premium/Elite plan** (API access required)
- **API Access Token** from CompanyCam

## Getting Your API Token

1. Log into CompanyCam web: https://app.companycam.com
2. Click your **User Icon** → **Company Settings**
3. Go to **Access Tokens**
4. Generate a new token
5. Copy and save it

## Quick Start

```bash
# Set your token
export COMPANYCAM_API_TOKEN="your-token-here"

# Run the export
node export.js
```

Your data lands in `./exports/YYYYMMDD_HHmmss/`.

## Output Structure

```
exports/20260203_143022/
├── manifest.json           # Export metadata + stats
├── projects.json           # All projects (master list)
├── tags.json               # Full tag library
├── export-log.txt          # Timestamped run log
└── projects/
    ├── abc123_123-main-st-63089/
    │   ├── project.json    # This project's full data
    │   ├── photos.json     # Photo metadata (tags, GPS, timestamps)
    │   ├── documents.json  # Document metadata
    │   ├── comments.json   # Project-level comments
    │   └── photos/
    │       ├── photo123_original.jpg
    │       ├── photo456_original.jpg
    │       └── ...
    └── def456_456-oak-ave-63125/
        └── ...
```

## Configuration (Environment Variables)

| Variable | Default | Description |
|----------|---------|-------------|
| `COMPANYCAM_API_TOKEN` | *(required)* | Your bearer token |
| `EXPORT_PHOTOS` | `true` | Download photo image files |
| `EXPORT_COMMENTS` | `true` | Fetch comments |
| `EXPORT_DOCUMENTS` | `true` | Fetch documents |
| `PHOTO_SIZE` | `original` | `original` or `thumbnail` |
| `MAX_CONCURRENT` | `3` | Parallel photo downloads |
| `DRY_RUN` | `false` | Metadata only, skip image downloads |
| `PROJECT_FILTER` | *(empty)* | Comma-separated project IDs (empty = all) |
| `MODIFIED_AFTER` | *(empty)* | ISO date — only projects modified after this |

## Usage Examples

```bash
# Full export — everything
node export.js

# Metadata only (fast scan, no image downloads)
DRY_RUN=true node export.js

# Thumbnails only (faster, less disk)
PHOTO_SIZE=thumbnail node export.js

# Export specific projects
PROJECT_FILTER="proj_abc123,proj_def456" node export.js

# Only projects modified in the last 30 days
MODIFIED_AFTER="2026-01-04T00:00:00Z" node export.js

# Skip comments and documents
EXPORT_COMMENTS=false EXPORT_DOCUMENTS=false node export.js

# Crank up downloads (good connection)
MAX_CONCURRENT=10 node export.js
```

## Resume Support

If the script gets interrupted, re-run it into the **same** export directory. Photos that already exist on disk are automatically skipped. The script creates a new timestamped directory each run, so to resume you'd need to copy the partially completed folder.

## Rate Limiting

The script respects CompanyCam's API rate limits with built-in delays between calls, exponential backoff on 429 responses, and automatic retry (3 attempts per request). Default pacing is conservative at ~4 requests/second.

## What This Is For

This is the data liberation layer for your CompanyCam account. Use it to:

- **Back up** your entire photo documentation history
- **Migrate** to a different platform
- **Feed into HomeForge** — every exported project with its photos, tags, and GPS data becomes a potential property record
- **Content generation** — tagged photos + metadata = ready-made blog/case study material
- **Compliance/archival** — timestamped, GPS-tagged, labeled records of every job

## Part of the Forge Ecosystem

Built for St. Louis Foundation Repairs / LGE-360 as part of the MigrationForge toolset.

---

*LGE-360 • kent@lge-360.com • (314) 742-8987*
