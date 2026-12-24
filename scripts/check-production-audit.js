'use strict';

const fs = require('fs');

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function parseAllowlist(content, today = new Date().toISOString().slice(0, 10)) {
  const entries = [];

  for (const [index, rawLine] of content.split(/\r?\n/).entries()) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const fields = line.split('|').map((field) => field.trim());
    if (fields.length !== 3 || !fields[0] || !fields[1]) {
      throw new Error(`.auditignore:${index + 1} must contain an ID, package, reason, and expiry.`);
    }

    const expiry = fields[2].match(/^(.+?)\s+expires:\s*(\d{4}-\d{2}-\d{2})$/i);
    if (!expiry || !isValidDate(expiry[2])) {
      throw new Error(`.auditignore:${index + 1} must include a valid expires: YYYY-MM-DD date.`);
    }
    if (expiry[2] < today) {
      throw new Error(`.auditignore:${index + 1} exception for ${fields[1]} expired on ${expiry[2]}.`);
    }

    entries.push({
      id: fields[0],
      packageName: fields[1],
      expires: expiry[2],
    });
  }

  return entries;
}

function advisoryIds(vulnerability) {
  const ids = new Set();
  const packageNames = new Set();

  for (const item of vulnerability.via || []) {
    if (typeof item === 'string') {
      if (/^(?:GHSA-|CVE-|\d+$)/i.test(item)) ids.add(item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    if (item.source !== undefined && item.source !== null) ids.add(String(item.source));
    if (item.url) {
      const match = String(item.url).match(/\/(GHSA-[^/?#]+)(?:[/?#]|$)/i);
      if (match) ids.add(match[1]);
    }
    for (const cve of item.cves || []) ids.add(String(cve));
    if (item.name) packageNames.add(String(item.name));
    if (item.dependency) packageNames.add(String(item.dependency));
  }

  return { ids, packageNames };
}

function highRiskFindings(report) {
  const vulnerabilities = report.vulnerabilities;
  if (!vulnerabilities || typeof vulnerabilities !== 'object') {
    const counts = report.metadata && report.metadata.vulnerabilities;
    if (counts && (counts.high > 0 || counts.critical > 0)) {
      throw new Error('npm audit reports high/critical issues but contains no vulnerability details.');
    }
    return [];
  }

  return Object.entries(vulnerabilities).flatMap(([name, vulnerability]) => {
    if (!['high', 'critical'].includes(vulnerability.severity)) return [];

    const advisories = (vulnerability.via || [])
      .filter((item) => item && typeof item === 'object')
      .map((item) => {
        const { ids, packageNames } = advisoryIds({ via: [item] });
        packageNames.add(name);
        return {
          name,
          severity: vulnerability.severity,
          ids: [...ids],
          packageNames: [...packageNames],
        };
      });

    if (advisories.some((advisory) => advisory.ids.length === 0)) {
      throw new Error(`npm audit did not provide an advisory ID for high/critical package ${name}.`);
    }
    return advisories;
  });
}

function unacceptedFindings(report, allowlist) {
  return highRiskFindings(report).filter((finding) => !allowlist.some(
    (entry) => finding.ids.includes(entry.id) && finding.packageNames.includes(entry.packageName)
  ));
}

function newFindings(report, baselineReport, allowlist) {
  const baseline = highRiskFindings(baselineReport);
  return unacceptedFindings(report, allowlist).filter((finding) => !baseline.some(
    (existing) => existing.packageNames.some((name) => finding.packageNames.includes(name)) &&
      finding.ids.some((id) => existing.ids.includes(id))
  ));
}

function main() {
  const [reportPath, npmExitCodeText, baselineReportPath] = process.argv.slice(2);
  if (!reportPath) {
    throw new Error(
      'Usage: node scripts/check-production-audit.js <audit-json> [npm-exit-code] [baseline-audit-json]'
    );
  }

  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  if (report.error || (report.metadata && report.metadata.error)) {
    throw new Error(`npm audit failed: ${JSON.stringify(report.error || report.metadata.error)}`);
  }

  const baselineReport = baselineReportPath
    ? JSON.parse(fs.readFileSync(baselineReportPath, 'utf8'))
    : null;
  if (baselineReport && (baselineReport.error ||
      (baselineReport.metadata && baselineReport.metadata.error))) {
    throw new Error(
      `Baseline npm audit failed: ${JSON.stringify(baselineReport.error || baselineReport.metadata.error)}`
    );
  }

  const allowlist = parseAllowlist(fs.readFileSync('.auditignore', 'utf8'));
  const findings = baselineReport
    ? newFindings(report, baselineReport, allowlist)
    : unacceptedFindings(report, allowlist);
  if (findings.length) {
    for (const finding of findings) {
      console.error(
        `Unaccepted ${finding.severity} production advisory for ${finding.name}` +
        `${finding.ids.length ? ` (${finding.ids.join(', ')})` : ''}.`
      );
    }
    process.exitCode = 1;
    return;
  }

  if (Number(npmExitCodeText || 0) !== 0 && !Object.values(report.vulnerabilities || {}).some(
    (vulnerability) => ['high', 'critical'].includes(vulnerability.severity)
  )) {
    throw new Error(`npm audit exited with status ${npmExitCodeText} without a high/critical finding.`);
  }

  if (baselineReport) {
    console.log(
      `Production dependency audit passed; no new unaccepted high/critical findings ` +
      `(${highRiskFindings(report).length} high/critical advisory records remain).`
    );
  } else {
    console.log('Production dependency audit passed; all high/critical findings are accepted or absent.');
  }
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = {
  advisoryIds,
  highRiskFindings,
  newFindings,
  parseAllowlist,
  unacceptedFindings,
};
