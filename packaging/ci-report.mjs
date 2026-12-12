#!/usr/bin/env node
// Publishes the build report as a check run on the commit, so that the result (and, when the
// build failed, the relevant log excerpts) can be read from the pull request page.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { collectLogTails } from './lib/report.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const work = path.resolve(process.env.BO_WORK ?? path.join(REPO, '.work'));
const LIMIT = 60000; // GitHub accepts 65535 characters per field

const token = process.env.GITHUB_TOKEN;
const repository = process.env.GITHUB_REPOSITORY;
const sha = process.env.REPORT_SHA || process.env.GITHUB_SHA;
if (!token || !repository || !sha) {
  console.log('Not running in GitHub Actions (GITHUB_TOKEN, GITHUB_REPOSITORY, GITHUB_SHA); nothing to publish.');
  process.exit(0);
}

function clip(text, limit = LIMIT) {
  if (text.length <= limit) return text;
  return `[... ${text.length - limit} characters omitted ...]\n${text.slice(-limit)}`;
}
const fenced = (text) => `\`\`\`\n${text.replace(/```/g, "'''")}\n\`\`\``;

async function createCheckRun({ name, conclusion, title, summary, text }) {
  const response = await fetch(`https://api.github.com/repos/${repository}/check-runs`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json', 'user-agent': 'bookorbit-portable-build' },
    body: JSON.stringify({ name, head_sha: sha, status: 'completed', conclusion, output: { title, summary: clip(summary), ...(text ? { text: clip(text) } : {}) } }),
  });
  if (!response.ok) throw new Error(`creating check run "${name}" failed: HTTP ${response.status} ${(await response.text()).slice(0, 500)}`);
  console.log(`published check run "${name}" (${conclusion})`);
}

let report = null;
try {
  report = JSON.parse(fs.readFileSync(path.join(work, 'report.json'), 'utf8'));
} catch {
  // the build did not get far enough to write one
}
let markdown = '';
try {
  markdown = fs.readFileSync(path.join(work, 'report.md'), 'utf8');
} catch {
  markdown = 'The build stopped before it could write a report.';
}

const ok = report?.ok === true;
const verbose = process.env.BO_REPORT_VERBOSE === '1';
const version = report?.state?.upstream?.version ?? '';
const runUrl = process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_SERVER_URL}/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}` : null;
const summary = `${markdown}\n${runUrl ? `\n[Workflow run](${runUrl})\n` : ''}`;

const logs = collectLogTails(path.join(work, 'logs'), 400);
const failedStage = report?.stages?.find((stage) => !stage.ok)?.name;
// On failure, lead with the log of the stage that failed.
const logOrder = { unit: ['unit'], upstream: ['upstream'], toolchain: ['build'], app: ['app-build'], runtime: ['prowlarr', 'pgvector', 'postgres', 'poppler', 'ffmpeg', 'djvulibre', 'msvc'], verify: ['verify'], package: ['package'], smoke: ['smoke'] };
const preferred = logOrder[failedStage] ?? [];
logs.sort((a, b) => {
  const rank = (entry) => {
    const index = preferred.indexOf(entry.name.replace(/\.log$/, ''));
    return index < 0 ? 99 : index;
  };
  return rank(a) - rank(b);
});

try {
  let text = '';
  if (!ok || verbose) {
    for (const entry of logs) {
      if (entry.name === 'postgres-listing.log') continue;
      const section = `#### ${entry.name}\n${fenced(clip(entry.text, 14000))}\n\n`;
      if (text.length + section.length > LIMIT) break;
      text += section;
    }
  }
  await createCheckRun({
    name: 'Portable build report',
    conclusion: ok ? 'success' : 'failure',
    title: `BookOrbit ${version} portable for Windows: ${ok ? 'built and tested' : `FAILED${failedStage ? ` in stage ${failedStage}` : ''}`}`,
    summary,
    text,
  });

  // The smoke test keeps the application's own logs when a check fails.
  const smoke = report?.state?.smoke;
  if (smoke?.diagnostics && (!ok || verbose)) {
    let diagnostics = '';
    for (const [name, content] of Object.entries(smoke.diagnostics)) {
      const section = `#### ${name}\n${fenced(clip(String(content), 12000))}\n\n`;
      if (diagnostics.length + section.length > LIMIT) continue;
      diagnostics += section;
    }
    await createCheckRun({ name: 'Portable build: smoke test logs', conclusion: 'neutral', title: 'Logs of the application under test', summary: 'Log excerpts collected by the smoke test.', text: diagnostics });
  }
  if (verbose || !ok) {
    const full = logs.find((entry) => entry.name === 'build.log');
    if (full) await createCheckRun({ name: 'Portable build: build log', conclusion: 'neutral', title: 'Build log (tail)', summary: 'Tail of the build log.', text: fenced(clip(full.text, LIMIT - 100)) });
  }
} catch (error) {
  // Reporting must not turn a good build into a failed one.
  console.log(`::warning::Could not publish the build report: ${String(error?.message ?? error).replace(/\r?\n/g, ' ')}`);
}
