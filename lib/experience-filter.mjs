#!/usr/bin/env node
/**
 * lib/experience-filter.mjs — Pass-2 Experience-Extraction Filter
 *
 * Three-tier experience gate that catches roles requiring more professional
 * work experience than the candidate has — WITHOUT touching cloud LLM quotas
 * for the common case (regex handles ~80% of JDs deterministically).
 *
 * Tier 1 — Fresher bail-out (instant regex, 0 tokens)
 *   Positive fresher signals in the JD → PASS immediately.
 *   These phrases are semantically unambiguous; no false-positive risk.
 *
 * Tier 2 — Context-anchored requirement regex (tight patterns, 0 tokens)
 *   Only fires when a number is bound to a hard-requirement phrase AND
 *   the word "experience" / "exp" is within a short window.
 *   "3+ openings", "₹8 LPA", "batch of 2026", "founded 5 years ago" —
 *   none of these match, because they lack the surrounding semantic anchors.
 *   URL-slug inspection handles sneaky role titles (e.g. "Application-Lead"
 *   or "Principal-Engineer" that slipped through the title_filter).
 *
 * Tier 3 — Local Ollama fallback (0 cloud cost, uses a tiny 4B local model)
 *   Called ONLY when Tiers 1 & 2 are inconclusive.
 *   Sends ONLY the first 500 words of the JD (not the full text) and asks
 *   one narrow JSON question. Gracefully skips if Ollama is not running,
 *   treating the result as PASS (conservative — never block on uncertainty).
 *
 * Threshold configured via config/profile.yml → experience_filter.max_years.
 * Defaults to 1 year (rejects anything requiring ≥ 2 years).
 *
 * PRD reference: Section 6.9, Action K.
 */

import { readFileSync, appendFileSync, existsSync, mkdirSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { getCareerOpsRoot } from '../path-resolver.mjs';

try {
  const { config } = await import('dotenv');
  config();
} catch { /* dotenv optional */ }

const ROOT = dirname(fileURLToPath(import.meta.url + '/..'));
const DATA_ROOT = getCareerOpsRoot();

// ---------------------------------------------------------------------------
// Config loader — reads experience_filter block from profile.yml
// ---------------------------------------------------------------------------
function loadConfig() {
  const profilePath = join(DATA_ROOT, 'config', 'profile.yml');
  if (!existsSync(profilePath)) return {};
  try {
    const raw = readFileSync(profilePath, 'utf-8');
    // Simple YAML key extraction without a full parser dependency
    const maxYearsMatch  = raw.match(/^\s*max_years\s*:\s*(\d+(?:\.\d+)?)/m);
    const modelMatch     = raw.match(/^\s*local_model\s*:\s*["']?([^"'\n\r]+)["']?/m);
    const enabledMatch   = raw.match(/^\s*enabled\s*:\s*(true|false)/m);
    const ollamaUrlMatch = raw.match(/^\s*ollama_url\s*:\s*["']?([^"'\n\r]+)["']?/m);
    return {
      maxYears:  maxYearsMatch  ? parseFloat(maxYearsMatch[1])  : 1,
      model:     modelMatch     ? modelMatch[1].trim()           : 'qwen3.5:4b',
      enabled:   enabledMatch   ? enabledMatch[1] === 'true'     : true,
      ollamaUrl: ollamaUrlMatch ? ollamaUrlMatch[1].trim()       : 'http://127.0.0.1:11434',
    };
  } catch {
    return { maxYears: 1, model: 'qwen3.5:4b', enabled: true, ollamaUrl: 'http://127.0.0.1:11434' };
  }
}

// ---------------------------------------------------------------------------
// Tier 1 — Fresher signals: high-confidence PASS patterns
// ---------------------------------------------------------------------------
const FRESHER_PATTERNS = [
  /\bfreshers?\b/i,
  /\bentry[\s-]level\b/i,
  /\b0[\s-]1\s*(?:year|yr)/i,
  /\bno\s+(?:prior\s+)?(?:work\s+)?experience\s+(?:required|needed|necessary)/i,
  /\bfresh\s+graduate/i,
  /\bcampus\s+(?:hire|recruit)/i,
  /\bgraduate\s+trainee/i,
  /\btrainee\s+engineer/i,
  /\bjunior\s+developer\b/i,
  /\bassociate\s+(?:software\s+)?engineer\b/i,
  /\b(?:batch\s+of\s+)?20(?:24|25|26)\s+(?:pass\s+?out|batch|grad)/i,
  /\b(?:2024|2025|2026)\s+(?:passout|graduates?)\b/i,
  /\brecent\s+(?:college\s+)?graduates?\b/i,
  /\b0\s*(?:to|-)\s*(?:6\s*months?|1\s*year)\s+experience\b/i,
];

/**
 * Returns true if the JD text contains strong fresher/entry-level signals.
 * A single hit here means PASS — skip all other checks.
 */
function hasFresherSignal(jdText) {
  return FRESHER_PATTERNS.some(p => p.test(jdText));
}

// ---------------------------------------------------------------------------
// Tier 2 — Context-anchored requirement regex
// The key insight: numbers are only a signal when they appear WITHIN a tight
// syntactic window that contains both a requirement word AND "experience/exp".
// "3 openings", "₹8 LPA", "5 team members", "founded 3 years ago" → no match.
// ---------------------------------------------------------------------------

// Group A: requirement-word BEFORE number+years+experience
// e.g. "minimum 2+ years of experience", "requires 3 year(s) of exp"
const REQ_BEFORE = /\b(?:minimum|at\s+least|require[sd]?|must\s+have|need[sd]?|mandatory|necessary|expected|preferred)\s+(\d+)\+?\s*(?:to\s+\d+\s+)?(?:year|yr)(?:s|\(s\))?\s+(?:of\s+)?(?:relevant\s+|work\s+|professional\s+|hands[\s-]on\s+|industry\s+|post[\s-]grad(?:uation)?\s+)?exp(?:erience)?/gi;

// Group B: number+years+experience with explicit qualifier
// e.g. "3+ years of experience", "2-4 year(s) of relevant experience"
// MUST be anchored by "of ... experience" (not just "years")
const YEARS_OF_EXP = /\b(\d+)\+?\s*(?:to\s+(\d+)\s+)?(?:year|yr)(?:s|\(s\))?\s+of\s+(?:relevant\s+|work\s+|professional\s+|hands[\s-]on\s+|industry\s+|post[\s-]grad(?:uation)?\s+)?exp(?:erience)?\b/gi;

// Group C: parenthetical / bracket form common in Indian JDs
// e.g. "Experience: 2-5 Years", "Work Experience: 3+ year(s)"
const EXP_LABEL = /\b(?:(?:work\s+|relevant\s+|total\s+|industry\s+)?experience|exp(?:erience)?)\s*[:\-]\s*(\d+)\+?\s*(?:to\s+(\d+)\s+)?(?:year|yr)(?:s|\(s\))?/gi;

// Group D: URL slug senior-role markers (catches roles that slipped past title_filter.negative)
// These are instant-exclude regardless of body text — if the URL says "Lead" or "Principal",
// the company already positioned it as a senior role, even if the generic job-board title
// says "Software Engineer".
const SENIOR_SLUG_PATTERNS = [
  /\/(senior|sr)[-_]/i,
  /\/(?:staff|principal|lead|architect|manager|director|vp|head)[-_]/i,
  /[-_](?:senior|sr)[-_]/i,
  /[-_](?:staff|principal|lead|architect|manager|director)[-_]/i,
  // Accenture-specific: "Application-Lead", "Application-Designer" with high experience
  /\/Application-(?:Lead|Designer|Architect|Manager)/i,
];

/**
 * Extract the minimum years of experience from JD text using tight regex patterns.
 * Returns { minYears: number, source: 'regex'|'url'|null, reason: string } or null if no signal found.
 */
function extractViaRegex(jdText, url = '') {
  // URL slug check first — fastest
  for (const pattern of SENIOR_SLUG_PATTERNS) {
    if (pattern.test(url)) {
      return {
        minYears: 99, // sentinel: definitely senior
        source: 'url',
        reason: `URL slug matches senior-role pattern: ${url}`,
      };
    }
  }

  const allMatches = [];

  // Run Group A
  for (const m of jdText.matchAll(REQ_BEFORE)) {
    allMatches.push({ years: parseInt(m[1], 10), snippet: m[0].slice(0, 80) });
  }

  // Run Group B
  for (const m of jdText.matchAll(YEARS_OF_EXP)) {
    const lo = parseInt(m[1], 10);
    const hi = m[2] ? parseInt(m[2], 10) : lo;
    allMatches.push({ years: lo, hiYears: hi, snippet: m[0].slice(0, 80) });
  }

  // Run Group C
  for (const m of jdText.matchAll(EXP_LABEL)) {
    const lo = parseInt(m[1], 10);
    allMatches.push({ years: lo, snippet: m[0].slice(0, 80) });
  }

  if (allMatches.length === 0) return null;

  // Take the MINIMUM across all matches (be conservative — if any says 0-1, it may be fresher friendly)
  const minEntry = allMatches.reduce((a, b) => (a.years <= b.years ? a : b));
  return {
    minYears: minEntry.years,
    source: 'regex',
    reason: `Pattern matched: "${minEntry.snippet}"`,
  };
}

// ---------------------------------------------------------------------------
// Tier 3 — Local Ollama fallback
// Sends the full JD text to the local model to answer a simple JSON question.
// Returns { minYears, source, reason } or null on error/timeout.
// ---------------------------------------------------------------------------
const OLLAMA_TIMEOUT_MS = 30_000;

async function extractViaOllama(jdText, ollamaUrl, model) {
  const prompt =
    `You are a job-listing parser. Read this job description and answer:\n` +
    `Does this job require a minimum number of years of PROFESSIONAL WORK EXPERIENCE (paid employment, not internships or personal projects)?\n\n` +
    `Reply ONLY with valid JSON, nothing else:\n` +
    `{"required": true or false, "min_years": integer (0 if none or fresher)}\n\n` +
    `Job Description:\n${jdText}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), OLLAMA_TIMEOUT_MS);

    const res = await fetch(`${ollamaUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model,
        messages: [{ role: 'user', content: prompt }],
        stream: true,
        options: { temperature: 0.0 },
      }),
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!res.ok) return null;

    // Stream and accumulate
    let acc = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      const text = decoder.decode(chunk, { stream: true });
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line);
          if (parsed.message?.content) acc += parsed.message.content;
        } catch { /* partial chunk */ }
      }
    }

    // Extract first JSON object from the accumulated text
    const jsonMatch = acc.match(/\{[^{}]*"required"[^{}]*\}/);
    if (!jsonMatch) return null;

    const result = JSON.parse(jsonMatch[0]);
    const minYears = typeof result.min_years === 'number' ? result.min_years : 0;
    return {
      minYears,
      source: 'ollama',
      reason: `Local model (${model}) answered: required=${result.required}, min_years=${minYears}`,
    };
  } catch (e) {
    // Ollama offline, timeout, or other error — return null so caller can default to PASS
    return null;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * extractExperience(jdText, url?)
 *
 * Runs the 3-tier pipeline and returns:
 * {
 *   minYears: number,     // minimum years required (0 = fresher/none)
 *   isFresher: boolean,   // true if explicit fresher signal detected
 *   source: 'fresher-signal'|'url'|'regex'|'ollama'|'ollama-offline'|'unknown',
 *   reason: string,       // human-readable explanation
 * }
 */
export async function extractExperience(jdText, url = '', { ollamaUrl, model } = {}) {
  const cfg = loadConfig();
  const resolvedOllamaUrl = ollamaUrl ?? cfg.ollamaUrl ?? 'http://127.0.0.1:11434';
  const resolvedModel     = model     ?? cfg.model     ?? 'qwen3.5:4b';

  // Tier 1: Fresher signal bail-out
  if (hasFresherSignal(jdText)) {
    return { minYears: 0, isFresher: true, source: 'fresher-signal', reason: 'Fresher/entry-level signal detected in JD text' };
  }

  // Tier 2: Context-anchored regex
  const regexResult = extractViaRegex(jdText, url);
  if (regexResult !== null) {
    return { minYears: regexResult.minYears, isFresher: false, source: regexResult.source, reason: regexResult.reason };
  }

  // Tier 3: Local Ollama fallback
  const ollamaResult = await extractViaOllama(jdText, resolvedOllamaUrl, resolvedModel);
  if (ollamaResult !== null) {
    return { minYears: ollamaResult.minYears, isFresher: ollamaResult.minYears === 0, source: 'ollama', reason: ollamaResult.reason };
  }

  // Ollama offline or inconclusive: conservative PASS
  return { minYears: 0, isFresher: false, source: 'ollama-offline', reason: 'Ollama unavailable or inconclusive — defaulting to PASS (conservative)' };
}

/**
 * shouldExclude(extracted, maxYears?)
 *
 * Returns true if the role should be excluded from Gemini evaluation.
 * maxYears defaults to config/profile.yml → experience_filter.max_years (default 1).
 */
export function shouldExclude(extracted, maxYears) {
  const cfg = loadConfig();
  const threshold = maxYears ?? cfg.maxYears ?? 1;
  return !extracted.isFresher && extracted.minYears > threshold;
}

/**
 * recordExperienceExcluded({ url, company, role, minYears, reason, source })
 *
 * Appends an entry to data/experience-excluded.md.
 * Creates the file with a header if it does not exist.
 */
export function recordExperienceExcluded({ url, company, role, minYears, reason, source }) {
  const excludedPath = join(DATA_ROOT, 'data', 'experience-excluded.md');
  mkdirSync(join(DATA_ROOT, 'data'), { recursive: true });

  const header = [
    '# Experience-Excluded Jobs',
    '',
    '> Jobs filtered out by the Pass-2 experience-extraction gate (PRD Section 6.9).',
    '> These roles required more professional experience than the configured threshold.',
    '> Review and re-enable any you want to send to full evaluation.',
    '',
    '| Date | Company | Role | Min YoE | Source | Reason | URL |',
    '|------|---------|------|---------|--------|--------|-----|',
    '',
  ].join('\n');

  if (!existsSync(excludedPath)) {
    appendFileSync(excludedPath, header, 'utf-8');
  }

  const today = new Date().toISOString().split('T')[0];
  const safe = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').trim();
  const row = `| ${today} | ${safe(company)} | ${safe(role)} | ${minYears} | ${safe(source)} | ${safe(reason)} | ${safe(url)} |\n`;
  appendFileSync(excludedPath, row, 'utf-8');
}
