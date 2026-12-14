// Supabase egress meter (2026-12-14). Loaded into every Node step of the workflows with
//   NODE_OPTIONS="--import ./tools/egress_meter.mjs"
// It wraps fetch() and counts the response bytes of every call to SUPABASE_URL — the
// figure the free plan meters (the project was restricted 22.11-2.12 for exceeding it).
// On exit it prints one line and appends it to .github/audit/egress.csv:
//   date,workflow,script,requests,mb
// so each nightly report shows which step reads how much. Never changes a response.
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename } from 'node:path';

const SB = (process.env.SUPABASE_URL || '').replace(/\/$/, '');
if (SB && typeof globalThis.fetch === 'function') {
  const orig = globalThis.fetch;
  let req = 0, bytes = 0;
  globalThis.fetch = async function (input, init) {
    const res = await orig(input, init);
    const url = typeof input === 'string' ? input : (input && input.url) || '';
    if (!url.startsWith(SB)) return res;
    req++;
    // count the body as the caller reads it, without consuming it ourselves
    const len = +res.headers.get('content-length');
    if (len > 0) { bytes += len; return res; }
    if (!res.body) return res;
    const [a, b] = res.body.tee();
    (async () => { const r = b.getReader(); for (;;) { const { done, value } = await r.read(); if (done) break; bytes += value.byteLength; } })().catch(() => {});
    return new Response(a, { status: res.status, statusText: res.statusText, headers: res.headers });
  };
  process.on('exit', () => {
    if (!req) return;
    const script = basename(process.argv[1] || 'node') + (process.env.TABLE ? ':' + process.env.TABLE : '');
    const mb = (bytes / 1048576).toFixed(1);
    const line = [new Date().toISOString().slice(0, 10), process.env.GITHUB_WORKFLOW || 'local', script, req, mb].join(',');
    console.error(`EGRESS ${script}: ${mb} MB in ${req} Supabase requests`);
    try {
      if (!existsSync('.github/audit')) mkdirSync('.github/audit', { recursive: true });
      const f = '.github/audit/egress.csv';
      if (!existsSync(f)) appendFileSync(f, 'date,workflow,script,requests,mb\n');
      appendFileSync(f, line + '\n');
    } catch { /* metering must never fail a step */ }
  });
}
