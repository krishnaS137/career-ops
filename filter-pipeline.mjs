#!/usr/bin/env node
/**
 * filter-pipeline.mjs — Pass-2 experience pre-filter for data/pipeline.md
 *
 * Scans every pending job in data/pipeline.md, extracts its JD text via the
 * same Playwright scraper used by batch-evaluate-gemini.mjs, runs the
 * 3-tier experience filter, and:
 *
 *   PASS  → leaves the line as `- [ ]` (will proceed to Gemini evaluation)
 *   EXCLUDE → rewrites the line to `- [x]` with an inline note, and appends
 *             an entry to data/experience-excluded.md
 *
 * This is a ONE-TIME pre-filter to clean up the existing backlog.
 * After it runs, batch-evaluate-gemini.mjs handles new jobs inline.
 *
 * Usage:
 *   node filter-pipeline.mjs                  # process all pending jobs
 *   node filter-pipeline.mjs --dry-run        # preview only, no file writes
 *   node filter-pipeline.mjs --limit 20       # process first 20 pending jobs
 *   node filter-pipeline.mjs --concurrency 3  # parallel scraping (default 3)
 *   node filter-pipeline.mjs --verbose        # print full extraction reasoning
 *   node filter-pipeline.mjs --help
 *
 * PRD reference: Section 6.9, Action K.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { chromium } from 'playwright';
import { getCareerOpsRoot } from './path-resolver.mjs';
import { extractExperience, shouldExclude, recordExperienceExcluded } from './lib/experience-filter.mjs';
import { rejectPrivateOrInvalid } from './liveness-browser.mjs';
import { fetchJdViaKnownApi } from './browser-extract.mjs';
import { isMainModule } from './lib/is-main-module.mjs';

try {
  const { config } = await import('dotenv');
  config();
} catch { /* dotenv optional */ }

const ROOT = dirname(fileURLToPath(import.meta.url));
const DATA_ROOT = getCareerOpsRoot();
const PIPELINE_PATH = join(DATA_ROOT, 'data', 'pipeline.md');

// ---------------------------------------------------------------------------
// CLI flags
// ---------------------------------------------------------------------------
const args = process.argv.slice(2);

if (args.includes('--help') || args.includes('-h')) {
  console.log(`
filter-pipeline.mjs — Experience pre-filter for data/pipeline.md

Flags:
  --dry-run           Preview verdicts without modifying any files
  --limit=N           Process at most N pending jobs (default: all)
  --concurrency=N     Parallel scraping workers (default: 3)
  --verbose           Print extraction reasoning for every job
  --help              Show this message
`);
  process.exit(0);
}

const DRY_RUN     = args.includes('--dry-run');
const VERBOSE     = args.includes('--verbose');
const limitArg    = args.find(a => a.startsWith('--limit='));
const LIMIT       = limitArg ? parseInt(limitArg.split('=')[1], 10) : 0;
const concArg     = args.find(a => a.startsWith('--concurrency='));
const CONCURRENCY = concArg ? Math.max(1, parseInt(concArg.split('=')[1], 10)) : 3;

// ---------------------------------------------------------------------------
// JD scraper — mirrors batch-evaluate-gemini.mjs scrapeUrl
// ---------------------------------------------------------------------------
async function scrapeUrl(browser, url) {
  const rejected = rejectPrivateOrInvalid(url);
  if (rejected) throw new Error(`Blocked URL: ${rejected.reason}`);

  // --- API-first path (Workday / Greenhouse / Lever / Ashby) ---
  try {
    const apiResult = await fetchJdViaKnownApi(url, 20_000, 15_000);
    if (apiResult && apiResult.text && apiResult.text.trim().length >= 100) {
      const header = apiResult.title ? `${apiResult.title}\n\n` : '';
      return header + apiResult.text.trim();
    }
  } catch { /* not a known ATS — fall through to browser */ }

  // --- Playwright browser fallback ---
  const page = await browser.newPage();
  try {
    await page.route('**/*', (route) => {
      const u = route.request().url();
      if (rejectPrivateOrInvalid(u)) return route.abort('accessdenied');
      return route.continue();
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    if (rejectPrivateOrInvalid(page.url())) throw new Error('Redirect to blocked URL');
    await page.waitForTimeout(1500);
    const text = await page.evaluate(() => {
      document.querySelectorAll('script,style,noscript,iframe,svg,img').forEach(el => el.remove());
      return document.body.innerText;
    });
    return text.trim();
  } finally {
    await page.close();
  }
}

// ---------------------------------------------------------------------------
// Process a single pipeline line
// ---------------------------------------------------------------------------
async function processLine(browser, line, idx, total) {
  const match = line.match(/^-\s*\[\s*\]\s+(https?:\/\/\S+)(?:\s*\|\s*([^|]+)(?:\s*\|\s*([^|]+))?)?/);
  if (!match) return { line, action: 'skip', reason: 'Not a pending pipeline entry' };

  const url       = match[1];
  const company   = match[2] ? match[2].trim() : 'Unknown';
  const titleHint = match[3] ? match[3].trim().split('|')[0].trim() : 'Unknown';

  const prefix = `[${idx}/${total}] ${company} — ${titleHint}`;

  // Quick URL-slug check before spending a browser request
  const slugCheck = await extractExperience('', url);
  if (shouldExclude(slugCheck)) {
    if (VERBOSE) console.log(`  ↳ ${slugCheck.reason}`);
    return {
      line, url, company, role: titleHint,
      action: 'exclude',
      minYears: slugCheck.minYears,
      reason: slugCheck.reason,
      source: slugCheck.source,
    };
  }

  // Scrape the JD
  let jdText;
  try {
    jdText = await scrapeUrl(browser, url);
  } catch (e) {
    if (VERBOSE) console.log(`  ↳ Scrape failed: ${e.message} — skipping (not excluding)`);
    return { line, action: 'pass', reason: `Scrape failed: ${e.message}` };
  }

  if (!jdText || jdText.length < 100) {
    return { line, action: 'pass', reason: 'JD text too short — not excluding on uncertainty' };
  }

  const extracted = await extractExperience(jdText, url);

  if (VERBOSE) {
    console.log(`  ↳ source=${extracted.source}  minYears=${extracted.minYears}  reason=${extracted.reason}`);
  }

  if (shouldExclude(extracted)) {
    return {
      line, url, company, role: titleHint,
      action: 'exclude',
      minYears: extracted.minYears,
      reason: extracted.reason,
      source: extracted.source,
    };
  }

  return { line, action: 'pass', reason: extracted.reason };
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  if (!existsSync(PIPELINE_PATH)) {
    console.error(`❌ No pipeline.md found at ${PIPELINE_PATH}`);
    process.exit(1);
  }

  const lines = readFileSync(PIPELINE_PATH, 'utf-8').split('\n');
  const pendingIndices = lines
    .map((l, i) => (l.trim().startsWith('- [ ]') ? i : -1))
    .filter(i => i !== -1);

  let toProcess = LIMIT > 0 ? pendingIndices.slice(0, LIMIT) : pendingIndices;
  const total = toProcess.length;

  console.log(`\n🔍 filter-pipeline.mjs — Experience Pre-Filter${DRY_RUN ? ' (DRY RUN)' : ''}`);
  console.log(`   Pending jobs: ${total}  |  Concurrency: ${CONCURRENCY}`);
  console.log(`   Config: max_years via profile.yml (default 1)\n`);

  if (total === 0) {
    console.log('No pending jobs to process.');
    return;
  }

  const browser = await chromium.launch({ headless: true });
  const updatedLines = [...lines];
  const results = { pass: 0, exclude: 0, skip: 0, error: 0 };
  const excludedJobs = [];

  // Process with concurrency limit
  let index = 0;
  let active = 0;
  const lineResults = new Array(toProcess.length).fill(null);

  await new Promise((resolve) => {
    function next() {
      if (index >= toProcess.length && active === 0) { resolve(); return; }
      while (active < CONCURRENCY && index < toProcess.length) {
        active++;
        const current = index++;
        const lineIdx  = toProcess[current];
        const label    = `[${current + 1}/${total}]`;

        console.log(`${label} Processing: ${lines[lineIdx].slice(6, 90)}...`);

        processLine(browser, lines[lineIdx], current + 1, total)
          .then(res => { lineResults[current] = { lineIdx, res }; })
          .catch(e  => { lineResults[current] = { lineIdx, res: { line: lines[lineIdx], action: 'error', reason: e.message } }; })
          .finally(() => { active--; next(); });
      }
    }
    next();
  });

  await browser.close();

  // Apply results
  for (const entry of lineResults) {
    if (!entry) continue;
    const { lineIdx, res } = entry;

    if (res.action === 'exclude') {
      results.exclude++;
      const excludeNote = ` | [EXCLUDED: Requires ${res.minYears}+ YoE — ${res.source}]`;
      const newLine = lines[lineIdx].replace(/^- \[\s*\]/, '- [x]') + excludeNote;
      updatedLines[lineIdx] = newLine;
      excludedJobs.push({ url: res.url, company: res.company, role: res.role, minYears: res.minYears, reason: res.reason, source: res.source });
      console.log(`  ⏭️  EXCLUDED: ${res.company} — ${res.role} (${res.minYears}+ YoE, ${res.source})`);
    } else if (res.action === 'pass') {
      results.pass++;
      if (VERBOSE) console.log(`  ✅ PASS: ${res.reason}`);
    } else if (res.action === 'skip') {
      results.skip++;
    } else {
      results.error++;
      console.log(`  ❌ ERROR: ${res.reason}`);
    }
  }

  // Write files
  if (!DRY_RUN) {
    writeFileSync(PIPELINE_PATH, updatedLines.join('\n'), 'utf-8');
    for (const job of excludedJobs) {
      recordExperienceExcluded(job);
    }
    console.log(`\n✅ pipeline.md updated — ${results.exclude} jobs excluded, ${results.pass} passed.`);
    if (excludedJobs.length > 0) {
      console.log(`📋 Excluded jobs logged to data/experience-excluded.md`);
    }
  } else {
    console.log(`\n🔍 DRY RUN complete — no files written.`);
    console.log(`   Would exclude: ${results.exclude}  |  Would pass: ${results.pass}`);
  }

  console.log(`\n📊 Summary:`);
  console.log(`   PASS:    ${results.pass}`);
  console.log(`   EXCLUDE: ${results.exclude}`);
  console.log(`   SKIP:    ${results.skip} (non-pipeline lines)`);
  console.log(`   ERROR:   ${results.error} (scrape failures — left as pending)`);
}

if (isMainModule(import.meta.url)) {
  main().catch(err => {
    console.error(`\n❌ Fatal: ${err.message}`);
    process.exit(1);
  });
}
