import { extractExperience, shouldExclude } from './lib/experience-filter.mjs';
import { fetchJdViaKnownApi } from './browser-extract.mjs';

// --- Test 1: Accenture year(s) regex fix ---
const accenture5yr  = 'Minimum 5 year(s) of experience is required in Software Development';
const accenture12yr = 'Minimum 12 year(s) of experience is required in Project Management';

const r1 = await extractExperience(accenture5yr,  '');
const r2 = await extractExperience(accenture12yr, '');

console.log('--- Regex fix: year(s) ---');
console.log(`Accenture 5yr  -> minYears=${r1.minYears} source=${r1.source} EXCLUDE=${shouldExclude(r1)} (expected: true)`);
console.log(`Accenture 12yr -> minYears=${r2.minYears} source=${r2.source} EXCLUDE=${shouldExclude(r2)} (expected: true)`);

const regexOk = shouldExclude(r1) && shouldExclude(r2);
console.log(regexOk ? '\n✅ Regex fix: PASS' : '\n❌ Regex fix: FAIL');

// --- Test 2: Invesco Workday via ATS API ---
console.log('\n--- API-first fetch: Invesco Workday ---');
try {
  const jd = await fetchJdViaKnownApi(
    'https://invesco.wd1.myworkdayjobs.com/ivz/job/Hyderabad-Telangana/Adv-Software-Engineer-II--Enterprise-Practices_R-14538',
    20000,
    15000
  );
  if (jd && jd.text && jd.text.length >= 100) {
    console.log(`✅ API fetch: PASS — got ${jd.text.length} chars, title="${jd.title}"`);
  } else {
    console.log('❌ API fetch: FAIL — returned null or too short');
  }
} catch (e) {
  console.log(`❌ API fetch: ERROR — ${e.message}`);
}
