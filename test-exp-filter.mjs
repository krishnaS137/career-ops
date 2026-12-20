/**
 * Quick functional test for experience-filter.mjs
 * Run from: c:\D drive\Projects\career-ops
 *   node test-exp-filter.mjs
 */
import { extractExperience, shouldExclude } from './lib/experience-filter.mjs';

const MAX_YEARS = 1; // matching profile.yml default

const cases = [
  // --- Tier 1: Fresher signals — should all PASS ---
  { label: 'Fresher keyword', jd: 'We are hiring freshers for our 2026 batch.', url: '', expect: 'pass' },
  { label: 'Entry-level keyword', jd: 'Looking for entry-level developers. No prior experience needed.', url: '', expect: 'pass' },
  { label: '0-1 year phrasing', jd: 'Candidates with 0-1 years of experience are welcome.', url: '', expect: 'pass' },
  { label: '2026 batch graduate', jd: 'This role is open for 2026 passout graduates.', url: '', expect: 'pass' },
  { label: 'No experience required', jd: 'No prior work experience required. Training provided.', url: '', expect: 'pass' },

  // --- Tier 2: Requirement regex — should EXCLUDE ---
  { label: 'minimum 3 years', jd: 'Requires minimum 3 years of experience in Python and React.', url: '', expect: 'exclude' },
  { label: 'at least 2 years', jd: 'The candidate must have at least 2 years of relevant experience.', url: '', expect: 'exclude' },
  { label: '5+ years of hands-on exp', jd: 'We are seeking a developer with 5+ years of hands-on experience in Java.', url: '', expect: 'exclude' },
  { label: 'Experience: 3+ Years label', jd: 'Work Experience: 3+ years\nLocation: Bengaluru', url: '', expect: 'exclude' },
  { label: '2-4 years range', jd: 'Experience: 2 to 4 years of professional development experience required.', url: '', expect: 'exclude' },
  { label: 'post-graduation 2 years', jd: 'Must have 2+ years of post-graduation experience in software development.', url: '', expect: 'exclude' },

  // --- Tier 2: URL slug — should EXCLUDE ---
  { label: 'URL senior slug', jd: 'Generic description.', url: 'https://co.wd103.com/job/Bengaluru/Senior-Developer_1234', expect: 'exclude' },
  { label: 'Accenture Application-Lead URL', jd: 'Generic description.', url: 'https://accenture.wd103.myworkdayjobs.com/accenturecareers/job/Mumbai/Application-Lead_ATCI-123', expect: 'exclude' },

  // --- Should NOT false-positive on unrelated numbers ---
  { label: '3 openings (not experience)', jd: 'We have 3 openings for software engineers. Great benefits. Apply now.', url: '', expect: 'pass' },
  { label: '8 LPA salary', jd: 'CTC: 8 LPA. Location: Pune. Required skills: React, Node. Fresher OK.', url: '', expect: 'pass' },
  { label: 'Founded 5 years ago', jd: 'Founded 5 years ago, we are a product startup. Join us as a developer.', url: '', expect: 'pass' },
  { label: '5 team members', jd: 'You will work in a team of 5 engineers. No work experience required.', url: '', expect: 'pass' },
  { label: '10 cities office', jd: 'We operate in 10 cities. Software engineer role open in Pune and Bangalore.', url: '', expect: 'pass' },
];

let passed = 0;
let failed = 0;

console.log('\n🧪 experience-filter.mjs — unit tests\n');

for (const tc of cases) {
  const result = await extractExperience(tc.jd, tc.url);
  const excluded = shouldExclude(result, MAX_YEARS);
  const verdict  = excluded ? 'exclude' : 'pass';
  const ok = verdict === tc.expect;

  const icon = ok ? '✅' : '❌';
  if (!ok) {
    console.log(`${icon} FAIL — ${tc.label}`);
    console.log(`     Expected: ${tc.expect}  |  Got: ${verdict}  |  minYears=${result.minYears}, source=${result.source}`);
    console.log(`     reason: ${result.reason}`);
    failed++;
  } else {
    console.log(`${icon} ${tc.label}  (${result.source}, minYears=${result.minYears})`);
    passed++;
  }
}

console.log(`\n📊 Results: ${passed}/${cases.length} passed  |  ${failed} failed\n`);
if (failed > 0) process.exit(1);
