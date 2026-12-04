// Writes a Markdown summary of a build (also shown on the workflow run page).
import fs from 'node:fs';
import path from 'node:path';

import { formatBytes } from './util.mjs';

function tail(file, maxLines) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
    return lines.slice(-maxLines).join('\n');
  } catch {
    return '';
  }
}

export function renderReport(ctx, report) {
  const state = report.state ?? {};
  const out = [];
  out.push(`## Portable build: ${report.ok ? 'OK' : 'FAILED'}`, '');
  if (state.upstream) out.push(`BookOrbit **${state.upstream.version}** (\`${state.upstream.commit.slice(0, 12)}\`), package revision \`${state.revision}\`, built on ${report.platform}.`, '');

  out.push('| Stage | Result | Time |', '| --- | --- | --- |');
  for (const stage of report.stages) out.push(`| ${stage.name} | ${stage.ok ? 'ok' : '**failed**'} | ${stage.seconds} s |`);
  out.push('');

  if (state.package) {
    out.push(`**Archive:** \`${state.package.zipName}\`, ${formatBytes(state.package.size)}`, '', `SHA-256: \`${state.package.sha256}\``, '');
  }
  if (state.bundle) out.push(`**Folder:** ${state.bundle.files} files, ${formatBytes(state.bundle.bytes)}; longest path ${state.verification?.longestPathLength ?? '?'} characters.`, '');

  if (state.runtime?.components?.length) {
    out.push('### Components', '', '| Component | Version | Checksum pinned |', '| --- | --- | --- |');
    for (const component of state.runtime.components) {
      const pinned = component.sha256 ? (component.pinned === false ? `no: \`${component.sha256}\`` : 'yes') : 'n/a';
      out.push(`| ${component.name} | ${component.version} | ${pinned} |`);
    }
    out.push('');
    if (state.runtime.optionalFailures?.length) out.push(`Not included: ${state.runtime.optionalFailures.join('; ')}`, '');
  }

  if (state.verification) {
    out.push('### Self-containment check', '');
    out.push(`${state.verification.peFiles} program files, ${state.verification.importCount} DLL imports checked: ${state.verification.ok ? 'all resolved inside the folder or by Windows itself' : 'PROBLEMS'}.`, '');
    for (const note of state.verification.notes ?? []) out.push(`- ${note}`);
    if (state.verification.notes?.length) out.push('');
    const versions = Object.entries(state.verification.versions ?? {});
    if (versions.length) {
      out.push('<details><summary>Program versions</summary>', '');
      for (const [name, version] of versions) out.push(`- ${name}: \`${version}\``);
      out.push('', '</details>', '');
    }
  }

  if (state.smoke) {
    const checks = state.smoke.checks ?? [];
    const failed = checks.filter((check) => !check.ok);
    // Checks that could not be carried out on the build machine; they say nothing about the package.
    const skipped = checks.filter((check) => check.skipped);
    out.push('### Smoke test', '');
    out.push(
      `${checks.length - failed.length - skipped.length} of ${checks.length - skipped.length} checks passed${skipped.length ? `, ${skipped.length} could not be carried out on this machine` : ''}${state.smoke.seconds ? ` (${state.smoke.seconds} s)` : ''}.`,
      '',
    );
    if (state.smoke.environment) out.push(`Environment: ${state.smoke.environment}`, '');
    out.push('| Check | Result | Details |', '| --- | --- | --- |');
    for (const check of checks) {
      const result = check.skipped ? 'not run' : check.ok ? 'ok' : '**FAILED**';
      out.push(`| ${check.name} | ${result} | ${String(check.detail ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').slice(0, 300)} |`);
    }
    out.push('');
    if (state.smoke.error) out.push('```', String(state.smoke.error).slice(0, 12000), '```', '');
  }

  const failedStage = report.stages.find((stage) => !stage.ok);
  if (failedStage) {
    out.push(`### Failure in stage \`${failedStage.name}\``, '', '```', String(failedStage.error ?? '').slice(0, 6000), '```', '');
  }
  return out.join('\n');
}

export async function writeReport(ctx, report) {
  const markdown = renderReport(ctx, report);
  fs.writeFileSync(path.join(ctx.paths.work, 'report.md'), markdown);
  if (process.env.GITHUB_STEP_SUMMARY) {
    try {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    } catch {
      // the summary is a convenience
    }
  }
  return markdown;
}

/** Log tails for diagnosing a failed build, newest stage first. */
export function collectLogTails(logsDir, maxLinesPerLog = 150) {
  const sections = [];
  let names = [];
  try {
    names = fs.readdirSync(logsDir).filter((name) => name.endsWith('.log'));
  } catch {
    return sections;
  }
  names.sort((a, b) => fs.statSync(path.join(logsDir, b)).mtimeMs - fs.statSync(path.join(logsDir, a)).mtimeMs);
  for (const name of names) {
    const text = tail(path.join(logsDir, name), maxLinesPerLog);
    if (text.trim()) sections.push({ name, text });
  }
  return sections;
}
