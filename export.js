#!/usr/bin/env node

/**
 * ============================================================================
 * MigrationForge — CompanyCam Full Export Script
 * ============================================================================
 * 
 * Exports ALL data from your CompanyCam account:
 *   - Projects (with address, coordinates, labels, status)
 *   - Photos (with tags, comments, descriptions, GPS, timestamps)
 *   - Documents (metadata + download URLs)
 *   - Comments (project-level and photo-level)
 *   - Tags (full tag library)
 *   - Photo images (downloaded to local folders per project)
 * 
 * Output Structure:
 *   ./exports/YYYY-MM-DD_HHmmss/
 *     ├── manifest.json           (full export metadata)
 *     ├── projects.json           (all projects with nested data)
 *     ├── tags.json               (full tag library)
 *     ├── export-log.txt          (run log with stats)
 *     └── projects/
 *         ├── {project-id}_{address-slug}/
 *         │   ├── project.json    (single project detail)
 *         │   ├── photos.json     (photo metadata for this project)
 *         │   ├── documents.json  (document metadata)
 *         │   ├── comments.json   (project-level comments)
 *         │   └── photos/
 *         │       ├── {photo-id}_original.jpg
 *         │       └── ...
 *         └── ...
 * 
 * Usage:
 *   1. Set your API token:  export COMPANYCAM_API_TOKEN="your-token-here"
 *   2. Run:                 node export.js
 * 
 * Options (env vars):
 *   COMPANYCAM_API_TOKEN    — Required. Your bearer token.
 *   EXPORT_PHOTOS=true      — Download photo files (default: true)
 *   EXPORT_COMMENTS=true    — Fetch comments (default: true)
 *   EXPORT_DOCUMENTS=true   — Fetch documents (default: true)
 *   PHOTO_SIZE=original     — Photo size: original | thumbnail (default: original)
 *   MAX_CONCURRENT=3        — Max concurrent photo downloads (default: 3)
 *   DRY_RUN=false           — If true, fetches metadata only, no image downloads
 *   PROJECT_FILTER=         — Comma-separated project IDs to export (empty = all)
 *   MODIFIED_AFTER=         — ISO date string, only export projects modified after
 * 
 * Requirements:
 *   Node.js 18+ (uses native fetch)
 * 
 * ============================================================================
 * St. Louis Foundation Repairs / LGE-360
 * Kent Schrum — kent@lge-360.com
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Readable } = require('stream');

// ── Configuration ──────────────────────────────────────────────────────────

const CONFIG = {
  apiToken: process.env.COMPANYCAM_API_TOKEN || '',
  baseUrl: 'https://api.companycam.com/v2',
  exportPhotos: (process.env.EXPORT_PHOTOS || 'true').toLowerCase() === 'true',
  exportComments: (process.env.EXPORT_COMMENTS || 'true').toLowerCase() === 'true',
  exportDocuments: (process.env.EXPORT_DOCUMENTS || 'true').toLowerCase() === 'true',
  photoSize: process.env.PHOTO_SIZE || 'original',
  maxConcurrent: parseInt(process.env.MAX_CONCURRENT || '3', 10),
  dryRun: (process.env.DRY_RUN || 'false').toLowerCase() === 'true',
  projectFilter: process.env.PROJECT_FILTER ? process.env.PROJECT_FILTER.split(',').map(s => s.trim()) : [],
  modifiedAfter: process.env.MODIFIED_AFTER || '',
  perPage: 25, // CompanyCam default/max per page
  rateLimitDelay: 250, // ms between API calls to stay safe
  retryAttempts: 3,
  retryDelay: 2000, // ms base delay for retries (exponential backoff)
};

// ── Logging ────────────────────────────────────────────────────────────────

const logLines = [];

function log(msg, level = 'INFO') {
  const ts = new Date().toISOString();
  const line = `[${ts}] [${level}] ${msg}`;
  console.log(line);
  logLines.push(line);
}

function logError(msg) { log(msg, 'ERROR'); }
function logWarn(msg) { log(msg, 'WARN'); }

// ── Stats Tracker ──────────────────────────────────────────────────────────

const stats = {
  projectsExported: 0,
  photosMetadata: 0,
  photosDownloaded: 0,
  photosFailed: 0,
  documentsExported: 0,
  commentsExported: 0,
  tagsExported: 0,
  apiCalls: 0,
  startTime: null,
  endTime: null,
};

// ── API Client ─────────────────────────────────────────────────────────────

async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function apiRequest(endpoint, params = {}) {
  const url = new URL(`${CONFIG.baseUrl}${endpoint}`);
  Object.entries(params).forEach(([k, v]) => {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, v);
    }
  });

  for (let attempt = 1; attempt <= CONFIG.retryAttempts; attempt++) {
    try {
      stats.apiCalls++;
      
      const response = await fetch(url.toString(), {
        headers: {
          'Authorization': `Bearer ${CONFIG.apiToken}`,
          'Accept': 'application/json',
        },
      });

      // Handle rate limiting
      if (response.status === 429) {
        const retryAfter = parseInt(response.headers.get('retry-after') || '5', 10);
        logWarn(`Rate limited. Waiting ${retryAfter}s before retry (attempt ${attempt}/${CONFIG.retryAttempts})`);
        await sleep(retryAfter * 1000);
        continue;
      }

      if (!response.ok) {
        const body = await response.text();
        throw new Error(`API ${response.status}: ${body}`);
      }

      await sleep(CONFIG.rateLimitDelay);
      return await response.json();

    } catch (err) {
      if (attempt === CONFIG.retryAttempts) {
        logError(`Failed after ${CONFIG.retryAttempts} attempts: ${endpoint} — ${err.message}`);
        throw err;
      }
      const backoff = CONFIG.retryDelay * Math.pow(2, attempt - 1);
      logWarn(`Request failed (attempt ${attempt}), retrying in ${backoff}ms: ${err.message}`);
      await sleep(backoff);
    }
  }
}

/**
 * Paginate through all pages of an endpoint.
 * CompanyCam uses page-based pagination with 25 items per page.
 */
async function fetchAllPages(endpoint, params = {}) {
  const allResults = [];
  let page = 1;

  while (true) {
    const results = await apiRequest(endpoint, { ...params, page, per_page: CONFIG.perPage });
    
    if (!Array.isArray(results)) {
      // Single object response, not paginated
      return results;
    }

    allResults.push(...results);
    log(`  Fetched page ${page}: ${results.length} items (${allResults.length} total)`);

    if (results.length < CONFIG.perPage) {
      break; // Last page
    }
    page++;
  }

  return allResults;
}

// ── Data Fetchers ──────────────────────────────────────────────────────────

async function fetchAllProjects() {
  log('Fetching all projects...');
  const params = {};
  
  if (CONFIG.modifiedAfter) {
    params.modified_after = CONFIG.modifiedAfter;
    log(`  Filtering: modified after ${CONFIG.modifiedAfter}`);
  }

  let projects = await fetchAllPages('/projects', params);

  if (CONFIG.projectFilter.length > 0) {
    projects = projects.filter(p => CONFIG.projectFilter.includes(p.id));
    log(`  Filtered to ${projects.length} specific project(s)`);
  }

  log(`Total projects found: ${projects.length}`);
  return projects;
}

async function fetchProjectPhotos(projectId) {
  return await fetchAllPages(`/projects/${projectId}/photos`);
}

async function fetchPhotoTags(photoId) {
  return await fetchAllPages(`/photos/${photoId}/tags`);
}

async function fetchPhotoComments(photoId) {
  return await fetchAllPages(`/photos/${photoId}/comments`);
}

async function fetchProjectComments(projectId) {
  return await fetchAllPages(`/projects/${projectId}/comments`);
}

async function fetchProjectDocuments(projectId) {
  return await fetchAllPages(`/projects/${projectId}/documents`);
}

async function fetchProjectLabels(projectId) {
  return await fetchAllPages(`/projects/${projectId}/labels`);
}

async function fetchAllTags() {
  log('Fetching complete tag library...');
  const tags = await fetchAllPages('/tags');
  log(`Tags found: ${tags.length}`);
  stats.tagsExported = tags.length;
  return tags;
}

// ── Photo Downloader ───────────────────────────────────────────────────────

function getPhotoUrl(photo) {
  if (!photo.uris || !Array.isArray(photo.uris)) return null;
  
  // Prefer requested size, fall back to whatever is available
  const preferred = photo.uris.find(u => u.type === CONFIG.photoSize);
  if (preferred) return preferred.uri || preferred.url;
  
  // Fall back to original > thumbnail > first available
  const original = photo.uris.find(u => u.type === 'original');
  if (original) return original.uri || original.url;
  
  const thumb = photo.uris.find(u => u.type === 'thumbnail');
  if (thumb) return thumb.uri || thumb.url;
  
  if (photo.uris.length > 0) return photo.uris[0].uri || photo.uris[0].url;
  
  return null;
}

function getFileExtension(url) {
  try {
    const pathname = new URL(url).pathname;
    const ext = path.extname(pathname).toLowerCase();
    return ext || '.jpg'; // Default to jpg
  } catch {
    return '.jpg';
  }
}

async function downloadPhoto(photoUrl, destPath) {
  for (let attempt = 1; attempt <= CONFIG.retryAttempts; attempt++) {
    try {
      const response = await fetch(photoUrl);
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const dir = path.dirname(destPath);
      fs.mkdirSync(dir, { recursive: true });

      const fileStream = fs.createWriteStream(destPath);
      await pipeline(Readable.fromWeb(response.body), fileStream);
      
      return true;
    } catch (err) {
      if (attempt === CONFIG.retryAttempts) {
        logError(`Failed to download photo: ${photoUrl} — ${err.message}`);
        return false;
      }
      await sleep(CONFIG.retryDelay * attempt);
    }
  }
  return false;
}

/**
 * Download photos with concurrency control
 */
async function downloadPhotosWithConcurrency(downloadQueue) {
  const results = { success: 0, failed: 0 };
  
  // Process in batches
  for (let i = 0; i < downloadQueue.length; i += CONFIG.maxConcurrent) {
    const batch = downloadQueue.slice(i, i + CONFIG.maxConcurrent);
    const batchResults = await Promise.all(
      batch.map(async ({ url, destPath, photoId }) => {
        const ok = await downloadPhoto(url, destPath);
        if (ok) {
          results.success++;
        } else {
          results.failed++;
          logWarn(`Failed download: photo ${photoId}`);
        }
        return ok;
      })
    );
    
    // Progress update every batch
    const total = results.success + results.failed;
    if (total % 10 === 0 || total === downloadQueue.length) {
      log(`  Photo download progress: ${total}/${downloadQueue.length} (${results.failed} failed)`);
    }
  }

  return results;
}

// ── File Helpers ───────────────────────────────────────────────────────────

function slugify(text) {
  return (text || 'untitled')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .substring(0, 60);
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

// ── Main Export Logic ──────────────────────────────────────────────────────

async function exportProject(project, exportDir) {
  const projectSlug = slugify(project.name || project.address?.full_address || project.id);
  const projectDir = path.join(exportDir, 'projects', `${project.id}_${projectSlug}`);
  fs.mkdirSync(projectDir, { recursive: true });

  const projectData = { ...project };

  // ── Fetch Labels ──
  try {
    const labels = await fetchProjectLabels(project.id);
    projectData.labels_detail = labels;
  } catch (err) {
    logWarn(`Could not fetch labels for project ${project.id}: ${err.message}`);
  }

  // ── Fetch Photos + Tags ──
  log(`  Fetching photos for project: ${project.name || project.id}`);
  let photos = [];
  try {
    photos = await fetchProjectPhotos(project.id);
    log(`    ${photos.length} photos found`);
    stats.photosMetadata += photos.length;
  } catch (err) {
    logError(`  Failed to fetch photos for project ${project.id}: ${err.message}`);
  }

  // Enrich each photo with tags
  for (const photo of photos) {
    try {
      const tags = await fetchPhotoTags(photo.id);
      photo.tags_detail = tags;
    } catch (err) {
      logWarn(`  Could not fetch tags for photo ${photo.id}: ${err.message}`);
    }

    // Fetch photo-level comments
    if (CONFIG.exportComments) {
      try {
        const comments = await fetchPhotoComments(photo.id);
        photo.comments = comments;
        stats.commentsExported += comments.length;
      } catch (err) {
        // Photo comments might not exist — that's fine
      }
    }
  }

  // ── Fetch Project Comments ──
  let projectComments = [];
  if (CONFIG.exportComments) {
    try {
      projectComments = await fetchProjectComments(project.id);
      stats.commentsExported += projectComments.length;
    } catch (err) {
      logWarn(`  Could not fetch comments for project ${project.id}: ${err.message}`);
    }
  }

  // ── Fetch Documents ──
  let documents = [];
  if (CONFIG.exportDocuments) {
    try {
      documents = await fetchProjectDocuments(project.id);
      stats.documentsExported += documents.length;
    } catch (err) {
      logWarn(`  Could not fetch documents for project ${project.id}: ${err.message}`);
    }
  }

  // ── Download Photos ──
  const downloadQueue = [];
  if (CONFIG.exportPhotos && !CONFIG.dryRun) {
    const photosDir = path.join(projectDir, 'photos');
    fs.mkdirSync(photosDir, { recursive: true });

    for (const photo of photos) {
      const photoUrl = getPhotoUrl(photo);
      if (!photoUrl) {
        logWarn(`  No downloadable URL for photo ${photo.id}`);
        continue;
      }

      const ext = getFileExtension(photoUrl);
      const filename = `${photo.id}_${CONFIG.photoSize}${ext}`;
      const destPath = path.join(photosDir, filename);

      // Track local path in metadata
      photo._local_file = `photos/${filename}`;

      // Skip if already downloaded (resume support)
      if (fs.existsSync(destPath)) {
        stats.photosDownloaded++;
        continue;
      }

      downloadQueue.push({ url: photoUrl, destPath, photoId: photo.id });
    }

    if (downloadQueue.length > 0) {
      log(`  Downloading ${downloadQueue.length} photos...`);
      const dlResults = await downloadPhotosWithConcurrency(downloadQueue);
      stats.photosDownloaded += dlResults.success;
      stats.photosFailed += dlResults.failed;
    }
  }

  // ── Write project files ──
  writeJson(path.join(projectDir, 'project.json'), projectData);
  writeJson(path.join(projectDir, 'photos.json'), photos);
  
  if (projectComments.length > 0) {
    writeJson(path.join(projectDir, 'comments.json'), projectComments);
  }
  
  if (documents.length > 0) {
    writeJson(path.join(projectDir, 'documents.json'), documents);
  }

  stats.projectsExported++;

  return {
    id: project.id,
    name: project.name,
    address: project.address,
    photoCount: photos.length,
    documentCount: documents.length,
    commentCount: projectComments.length,
    labels: projectData.labels_detail,
    slug: projectSlug,
  };
}

async function main() {
  // ── Validate ──
  if (!CONFIG.apiToken) {
    console.error('\n❌ COMPANYCAM_API_TOKEN is required.');
    console.error('   Get your token: CompanyCam → Company Settings → Access Tokens');
    console.error('   Then run: export COMPANYCAM_API_TOKEN="your-token"');
    console.error('   Or create a .env file and source it.\n');
    process.exit(1);
  }

  stats.startTime = new Date();
  
  log('═══════════════════════════════════════════════════════════════');
  log('  MigrationForge — CompanyCam Full Export');
  log('  St. Louis Foundation Repairs / LGE-360');
  log('═══════════════════════════════════════════════════════════════');
  log(`Mode: ${CONFIG.dryRun ? 'DRY RUN (metadata only)' : 'FULL EXPORT'}`);
  log(`Photo download: ${CONFIG.exportPhotos ? `YES (${CONFIG.photoSize})` : 'NO'}`);
  log(`Comments: ${CONFIG.exportComments ? 'YES' : 'NO'}`);
  log(`Documents: ${CONFIG.exportDocuments ? 'YES' : 'NO'}`);
  log(`Concurrency: ${CONFIG.maxConcurrent} simultaneous downloads`);
  if (CONFIG.projectFilter.length > 0) {
    log(`Project filter: ${CONFIG.projectFilter.join(', ')}`);
  }
  log('');

  // ── Verify API access ──
  log('Verifying API access...');
  try {
    const company = await apiRequest('/company');
    log(`✅ Connected to: ${company.name || 'CompanyCam Account'}`);
    log('');
  } catch (err) {
    logError(`Cannot connect to CompanyCam API: ${err.message}`);
    logError('Check your COMPANYCAM_API_TOKEN and ensure your plan supports API access.');
    process.exit(1);
  }

  // ── Create export directory ──
  const timestamp = new Date().toISOString().replace(/[:.]/g, '').replace('T', '_').substring(0, 15);
  const exportDir = path.join(process.cwd(), 'exports', timestamp);
  fs.mkdirSync(exportDir, { recursive: true });
  log(`Export directory: ${exportDir}`);
  log('');

  // ── Fetch tags ──
  let tags = [];
  try {
    tags = await fetchAllTags();
    writeJson(path.join(exportDir, 'tags.json'), tags);
  } catch (err) {
    logError(`Failed to fetch tags: ${err.message}`);
  }

  // ── Fetch & export projects ──
  let projects;
  try {
    projects = await fetchAllProjects();
  } catch (err) {
    logError(`Failed to fetch projects: ${err.message}`);
    process.exit(1);
  }

  log('');
  log('Starting project export...');
  log('─────────────────────────────────────────');

  const projectSummaries = [];

  for (let i = 0; i < projects.length; i++) {
    const project = projects[i];
    const addr = project.name || project.address?.full_address || project.id;
    log(`\n[${i + 1}/${projects.length}] Exporting: ${addr}`);

    try {
      const summary = await exportProject(project, exportDir);
      projectSummaries.push(summary);
    } catch (err) {
      logError(`Failed to export project ${project.id}: ${err.message}`);
      projectSummaries.push({
        id: project.id,
        name: addr,
        error: err.message,
      });
    }
  }

  // ── Write master files ──
  log('\n─────────────────────────────────────────');
  log('Writing master files...');

  // Full projects array with all nested data
  writeJson(path.join(exportDir, 'projects.json'), projects);

  // Export manifest
  stats.endTime = new Date();
  const durationMs = stats.endTime - stats.startTime;
  const durationMin = (durationMs / 60000).toFixed(1);

  const manifest = {
    exportTool: 'MigrationForge — CompanyCam Export',
    version: '1.0.0',
    exportDate: stats.startTime.toISOString(),
    completedDate: stats.endTime.toISOString(),
    durationMinutes: parseFloat(durationMin),
    config: {
      dryRun: CONFIG.dryRun,
      photoSize: CONFIG.photoSize,
      exportPhotos: CONFIG.exportPhotos,
      exportComments: CONFIG.exportComments,
      exportDocuments: CONFIG.exportDocuments,
      projectFilter: CONFIG.projectFilter,
      modifiedAfter: CONFIG.modifiedAfter || null,
    },
    stats: {
      projectsExported: stats.projectsExported,
      photosMetadata: stats.photosMetadata,
      photosDownloaded: stats.photosDownloaded,
      photosFailed: stats.photosFailed,
      documentsExported: stats.documentsExported,
      commentsExported: stats.commentsExported,
      tagsExported: stats.tagsExported,
      totalApiCalls: stats.apiCalls,
    },
    projects: projectSummaries,
  };

  writeJson(path.join(exportDir, 'manifest.json'), manifest);

  // Write log file
  fs.writeFileSync(path.join(exportDir, 'export-log.txt'), logLines.join('\n'), 'utf8');

  // ── Summary ──
  log('\n═══════════════════════════════════════════════════════════════');
  log('  EXPORT COMPLETE');
  log('═══════════════════════════════════════════════════════════════');
  log(`  Projects:       ${stats.projectsExported}`);
  log(`  Photos (meta):  ${stats.photosMetadata}`);
  log(`  Photos (files): ${stats.photosDownloaded} downloaded, ${stats.photosFailed} failed`);
  log(`  Documents:      ${stats.documentsExported}`);
  log(`  Comments:       ${stats.commentsExported}`);
  log(`  Tags:           ${stats.tagsExported}`);
  log(`  API calls:      ${stats.apiCalls}`);
  log(`  Duration:       ${durationMin} minutes`);
  log(`  Output:         ${exportDir}`);
  log('═══════════════════════════════════════════════════════════════');
}

// ── Run ────────────────────────────────────────────────────────────────────

main().catch(err => {
  logError(`Fatal error: ${err.message}`);
  console.error(err);
  process.exit(1);
});
