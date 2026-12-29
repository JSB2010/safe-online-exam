import { readFileSync, writeFileSync } from "node:fs";

const LEVELS = ["info", "low", "moderate", "high", "critical"];
const HIGH = new Set(["HIGH", "CRITICAL"]);
const TRIVY_LEVELS = new Set(["UNKNOWN", "LOW", "MEDIUM", "HIGH", "CRITICAL"]);

function object(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireField(condition, message) {
  if (!condition) throw new Error(message);
}

// Reports can contain registry-controlled strings. Render text, not markup,
// workflow commands, raw secret matches, or user mentions.
function cell(value) {
  return String(value ?? "—")
    .replace(/[\r\n\t\x00-\x1f\x7f]/gu, " ")
    .replace(/[&<>|@[`\]_*~\\]/gu, (character) => `&#${character.charCodeAt(0)};`);
}

function array(value, label) {
  if (value === undefined) return [];
  requireField(Array.isArray(value), `Invalid ${label} list.`);
  return value;
}

function table(header, rows) {
  if (!rows.length) return [];
  return [
    `| ${header.join(" | ")} |`,
    `| ${header.map(() => "---").join(" | ")} |`,
    ...rows.map((row) => `| ${row.map(cell).join(" | ")} |`),
    ""
  ];
}

function npmReport(report, exitStatus) {
  requireField(
    object(report) && report.auditReportVersion === 2 && !("error" in report) && object(report.vulnerabilities),
    "npm audit did not return a valid v2 advisory report."
  );
  const counts = report.metadata?.vulnerabilities;
  requireField(
    object(counts) && [...LEVELS, "total"].every((key) => Number.isSafeInteger(counts[key]) && counts[key] >= 0),
    "npm audit vulnerability totals are missing or invalid."
  );
  const observed = Object.fromEntries(LEVELS.map((level) => [level, 0]));
  const rows = [];
  for (const [name, advisory] of Object.entries(report.vulnerabilities)) {
    requireField(
      object(advisory) &&
        LEVELS.includes(advisory.severity) &&
        typeof advisory.range === "string" &&
        Array.isArray(advisory.via) &&
        (typeof advisory.fixAvailable === "boolean" || object(advisory.fixAvailable)),
      "npm audit contains an invalid vulnerability record."
    );
    observed[advisory.severity]++;
    const fix = advisory.fixAvailable;
    if (object(fix)) {
      requireField(typeof fix.name === "string" && typeof fix.version === "string", "Invalid npm audit fix record.");
    }
    const references = advisory.via.map((entry) => {
      if (typeof entry === "string") return entry;
      requireField(object(entry), "Invalid npm advisory reference.");
      const id = String(entry.url ?? "").match(/GHSA-[a-z0-9-]+|CVE-\d{4}-\d+/iu)?.[0];
      return id ?? (Number.isSafeInteger(entry.source) ? `npm advisory ${entry.source}` : "advisory");
    });
    rows.push([
      name,
      advisory.severity.toUpperCase(),
      advisory.range,
      fix === false
        ? "No fix listed"
        : fix === true
          ? "Fix available"
          : `${fix.name}@${fix.version}${fix.isSemVerMajor ? " (major)" : ""}`,
      references.join(", ") || "—"
    ]);
  }
  requireField(
    counts.total === rows.length && LEVELS.every((level) => counts[level] === observed[level]),
    "npm audit totals do not match its vulnerability records."
  );
  const actionable = counts.high + counts.critical;
  requireField(
    exitStatus === (actionable ? 1 : 0),
    "npm audit exit status does not match its high/critical findings; audit execution may have failed."
  );
  return {
    status: actionable ? "findings" : "clean",
    lines: [
      "## Production npm advisories",
      "",
      `Audit completed: **${counts.high} high, ${counts.critical} critical** affected packages; ${counts.moderate} moderate, ${counts.low} low, ${counts.info} informational.`,
      "",
      actionable
        ? "High/critical findings require remediation; lower severities are informational here."
        : "No high/critical npm advisories; lower severities are informational here.",
      "",
      ...table(["Package", "Severity", "Affected range", "Suggested fix", "Advisory / dependency"], rows)
    ]
  };
}

function imageReport(report, expectedImage) {
  requireField(
    object(report) &&
      report.SchemaVersion === 2 &&
      report.ArtifactType === "container_image" &&
      report.ArtifactName === expectedImage &&
      object(report.Metadata) &&
      typeof report.Metadata.ImageID === "string" &&
      /^sha256:[0-9a-f]{64}$/u.test(report.Metadata.ImageID),
    "Trivy did not return a valid report for the expected container image."
  );
  const vulnerabilities = [];
  let secretCount = 0;
  for (const result of array(report.Results, "Trivy result")) {
    requireField(object(result) && typeof result.Target === "string", "Invalid Trivy scan target.");
    for (const finding of array(result.Vulnerabilities, "Trivy vulnerability")) {
      requireField(
        object(finding) &&
          typeof finding.VulnerabilityID === "string" &&
          typeof finding.PkgName === "string" &&
          typeof finding.InstalledVersion === "string" &&
          TRIVY_LEVELS.has(finding.Severity) &&
          (finding.FixedVersion === undefined || typeof finding.FixedVersion === "string"),
        "Invalid Trivy vulnerability record."
      );
      if (!HIGH.has(finding.Severity)) continue;
      vulnerabilities.push([
        result.Target,
        finding.PkgName,
        finding.VulnerabilityID,
        finding.Severity,
        finding.InstalledVersion,
        finding.FixedVersion?.trim() || "No fix listed"
      ]);
    }
    // Preserve any high/critical secret findings from the existing default
    // Trivy scanners, without disclosing matches or source lines in a report.
    for (const finding of array(result.Secrets, "Trivy secret")) {
      requireField(object(finding) && TRIVY_LEVELS.has(finding.Severity), "Invalid Trivy secret record.");
      if (HIGH.has(finding.Severity)) secretCount++;
    }
    // Fail closed rather than silently dropping unexpected scanner categories.
    for (const key of ["Misconfigurations", "Licenses", "CryptoFindings", "ExperimentalModifiedFindings"]) {
      requireField(array(result[key], `Trivy ${key}`).length === 0, `Unexpected Trivy ${key}; inspect scan output.`);
    }
  }
  const high = vulnerabilities.filter((row) => row[3] === "HIGH").length;
  const critical = vulnerabilities.length - high;
  const fixable = vulnerabilities.filter((row) => row[5] !== "No fix listed").length;
  return {
    status: vulnerabilities.length || secretCount ? "findings" : "clean",
    lines: [
      "## Published-image scan findings",
      "",
      `Image: ${cell(expectedImage)}`,
      `Image ID: ${cell(report.Metadata.ImageID)}`,
      "",
      `Scan completed: **${high} high, ${critical} critical** vulnerability records; ${fixable} with a fix listed, ${vulnerabilities.length - fixable} without a fix listed.`,
      "",
      `High/critical secret findings: ${secretCount}. Secret matches and source snippets are never copied into reports.`,
      "",
      ...table(["Target", "Package", "Advisory", "Severity", "Installed", "Fixed version"], vulnerabilities)
    ]
  };
}

const [mode, input, output, context] = process.argv.slice(2);
try {
  const report = JSON.parse(readFileSync(input, "utf8"));
  const result =
    mode === "npm" ? npmReport(report, Number(context)) : mode === "image" ? imageReport(report, context) : null;
  requireField(result !== null, "Unknown supply-chain report mode.");
  writeFileSync(output, `${result.lines.join("\n")}\n`);
  process.stdout.write(`${result.status}\n`);
} catch {
  // Do not echo malformed/partial scanner output, which could contain secrets.
  process.stderr.write("Supply-chain findings report is missing, invalid, or inconsistent with scanner execution.\n");
  process.exitCode = 1;
}
