import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

function check() {
  const settings = JSON.parse(readFileSync(0, 'utf8'));
  const bindings = settings?.result?.bindings;
  if (settings?.success !== true || !Array.isArray(bindings)) return 'could not read Worker settings';

  const admin = bindings.filter(binding => binding?.name === 'ADMIN_TELEGRAM_IDS');
  if (admin.length !== 1 || admin[0].type !== 'plain_text' ||
      typeof admin[0].text !== 'string' || !/^\d{5,20}(?:,\d{5,20})*$/.test(admin[0].text)) {
    return 'expected one nonempty, valid dashboard allowlist';
  }

  const fingerprint = createHash('sha256').update(admin[0].text).digest('hex');
  const expected = process.argv[2];
  if (expected !== undefined) {
    if (fingerprint !== expected) return 'dashboard allowlist changed during deployment';
  } else {
    process.stdout.write(fingerprint + '\n');
  }
  return null;
}

let error;
try {
  error = check();
} catch {
  error = 'could not parse Worker settings';
}
if (error) {
  console.error('Madar V2 staging admin guard: ' + error);
  process.exitCode = 1;
}
