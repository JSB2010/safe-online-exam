import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const ROOT = process.cwd();
const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;
const temporaryDirectories: string[] = [];

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function writeExecutable(path: string, body: string): void {
  writeFileSync(path, body, { mode: 0o755 });
}

function supplyChainFixture(
  outdated: Record<string, unknown> = {},
  imageDigest = DIGEST_A,
  npmEligible: Record<string, string> = {}
): string {
  const directory = temporaryDirectory("safe-online-exam-supply-chain-");
  mkdirSync(join(directory, ".github", "workflows"), { recursive: true });
  mkdirSync(join(directory, "scripts"));
  writeFileSync(
    join(directory, "Dockerfile"),
    [`# syntax=docker/dockerfile:1@${DIGEST_A}`, `FROM node:24-bookworm-slim@${DIGEST_A} AS base`, ""].join("\n")
  );
  writeFileSync(
    join(directory, "cloudbuild-test.yaml"),
    `steps:\n  - name: "gcr.io/cloud-builders/docker@${DIGEST_A}"\n`
  );
  writeFileSync(
    join(directory, "package.json"),
    '{"packageManager":"npm@11.21.0+sha512.668bfc2a16a63677a22dd10bb63e5800bb4d9895b82f87c22d3ce37e9cd71b6c3a3121dc7f453181d94ae6e9680ae92c593fbb986514ef08bbf5c3ba46a8af3e"}\n'
  );
  writeFileSync(join(directory, ".github", "workflows", "publish-release-image.yml"), "with:\n  version: v0.73.0\n");
  writeFileSync(join(directory, "scripts", "verify-github-release-attestation.sh"), 'GH_CLI_VERSION="2.102.0"\n');
  writeFileSync(
    join(directory, "fixtures.json"),
    JSON.stringify({
      images: {
        "docker/dockerfile:1": imageDigest,
        "node:24-bookworm-slim": imageDigest,
        "gcr.io/cloud-builders/docker:latest": imageDigest
      },
      tools: { npm: "11.21.0", trivy: "v0.73.0", githubCli: "v2.102.0" },
      npmEligible,
      outdated
    })
  );
  return directory;
}

interface MaintenanceIssueCall {
  args: string[];
  body: string;
}

function maintainSupplyChainIssue(
  monitorStatus: string,
  auditResult: string,
  imageScanResult: string,
  findingsStatus: string,
  options: {
    reportAvailable?: boolean;
    imageReportAvailable?: boolean;
    dependencyDownloadOutcome?: string;
    imageDownloadOutcome?: string;
    advisoryStatus?: string;
    issueNumber?: string;
    ghFailure?: boolean;
  } = {}
) {
  const directory = temporaryDirectory("safe-online-exam-maintenance-issue-");
  const fakeBin = join(directory, "bin");
  const log = join(directory, "gh.log");
  mkdirSync(fakeBin);
  if (options.reportAvailable !== false) {
    writeFileSync(join(directory, "supply-chain-report.md"), "# Weekly supply-chain maintenance\n\nPin report.\n");
  }
  if (options.imageReportAvailable !== false) {
    writeFileSync(join(directory, "image-findings.md"), "## Published-image scan findings\n\nScan report.\n");
  }
  writeExecutable(
    join(fakeBin, "gh"),
    `#!/usr/bin/env node
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
if (args[0] !== "issue" || !["list", "edit", "create", "comment", "close"].includes(args[1])) process.exit(99);
const bodyIndex = args.indexOf("--body-file");
const body = bodyIndex < 0 ? "" : readFileSync(args[bodyIndex + 1], "utf8");
appendFileSync(process.env.GH_TEST_LOG, JSON.stringify({ args, body }) + "\\n");
if (args[1] === "list") process.stdout.write(process.env.GH_TEST_ISSUE_NUMBER + "\\n");
if (process.env.GH_TEST_FAILURE === "1" && args[1] !== "list") process.exit(1);
`
  );
  const workflow = readFileSync(join(ROOT, ".github/workflows/supply-chain-maintenance.yml"), "utf8");
  const issueJob = workflow.slice(workflow.indexOf("  maintenance-issue:"));
  const runBlock = issueJob.match(/ {8}run: \|\n([\s\S]+)$/u)?.[1];
  if (!runBlock) throw new Error("Maintenance issue command is missing.");
  const script = runBlock.replace(/^ {10}/gmu, "");
  const result = spawnSync("bash", ["-c", script], {
    cwd: directory,
    encoding: "utf8",
    env: {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      GH_TOKEN: "test-only-token",
      GH_TEST_LOG: log,
      GH_TEST_ISSUE_NUMBER: options.issueNumber ?? "123",
      GH_TEST_FAILURE: options.ghFailure ? "1" : "0",
      GITHUB_STEP_SUMMARY: join(directory, "summary.md"),
      MONITOR_STATUS: monitorStatus,
      AUDIT_RESULT: auditResult,
      IMAGE_SCAN_RESULT: imageScanResult,
      IMAGE_FINDINGS_STATUS: findingsStatus,
      ADVISORY_STATUS: options.advisoryStatus ?? "clean",
      DEPENDENCY_DOWNLOAD_OUTCOME: options.dependencyDownloadOutcome ?? "success",
      IMAGE_DOWNLOAD_OUTCOME: options.imageDownloadOutcome ?? "success",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_REPOSITORY: "JSB2010/safe-online-exam",
      GITHUB_RUN_ID: "42"
    }
  });
  const calls = readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as MaintenanceIssueCall);
  return { result, calls, summary: readFileSync(join(directory, "summary.md"), "utf8") };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("weekly supply-chain maintenance", () => {
  it("authenticates release lookups and preserves evidence for rate-limit and other HTTP failures", () => {
    for (const status of [200, 403, 429]) {
      const output = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { latestGithubReleaseTag } from "./scripts/github-release.mjs";
          let requested;
          globalThis.fetch = async (url, options) => {
            requested = { url, authorization: options.headers.authorization, redirect: options.redirect, subprocessTokenPresent: Boolean(process.env.GITHUB_RELEASE_TOKEN) };
            return new Response(JSON.stringify({ tag_name: "v0.76.2", message: "private response detail" }), {
              status: ${status},
              headers: { "x-ratelimit-remaining": "12", "x-github-request-id": "request-123", "retry-after": "60" }
            });
          };
          let result;
          try { result = await latestGithubReleaseTag("aquasecurity/trivy"); }
          catch (error) { result = error.message; }
          console.log(JSON.stringify({ requested, result }));
          `
        ],
        { cwd: ROOT, encoding: "utf8", env: { ...process.env, GITHUB_RELEASE_TOKEN: "test-only-token", GH_TOKEN: "" } }
      );
      const { requested, result } = JSON.parse(output);
      expect(requested).toEqual({
        url: "https://api.github.com/repos/aquasecurity/trivy/releases/latest",
        authorization: "Bearer test-only-token",
        redirect: "error",
        subprocessTokenPresent: false
      });
      if (status === 200) expect(result).toBe("v0.76.2");
      else {
        expect(result).toContain(`HTTP ${status}`);
        expect(result).toContain("x-ratelimit-remaining=12");
        expect(result).toContain("x-github-request-id=request-123");
        expect(result).toContain("retry-after=60");
        expect(result).not.toContain("test-only-token");
        expect(result).not.toContain("private response detail");
      }
    }
    const workflow = readFileSync(join(ROOT, ".github/workflows/supply-chain-maintenance.yml"), "utf8");
    expect(workflow).toContain("GITHUB_RELEASE_TOKEN: ${{ github.token }}");
    const unsetToken = workflow.indexOf("unset GITHUB_RELEASE_TOKEN");
    expect(unsetToken).toBeGreaterThanOrEqual(0);
    expect(unsetToken).toBeLessThan(workflow.indexOf("npm run verify:dependency-policy"));
    expect(workflow).toContain('GITHUB_RELEASE_TOKEN="$release_token" node scripts/check-supply-chain-pins.mjs');
    expect(workflow).toContain("permissions:\n  contents: read");
  });

  it("reports clean pins and treats major migrations as informational", () => {
    const directory = supplyChainFixture({ typescript: { current: "5.9.3", latest: "6.0.0" } });
    const report = join(directory, "report.md");

    execFileSync(
      process.execPath,
      [
        "scripts/check-supply-chain-pins.mjs",
        "--root",
        directory,
        "--report",
        report,
        "--fixtures",
        join(directory, "fixtures.json")
      ],
      { cwd: ROOT }
    );

    const contents = readFileSync(report, "utf8");
    expect(contents).toContain("No actionable dependency or immutable-pin drift was detected.");
    expect(contents).toContain("Major migrations (informational)");
  });

  it("returns a distinct drift status for stale pins and same-major npm updates", () => {
    const directory = supplyChainFixture(
      {
        vite: { current: "8.0.0", wanted: "8.0.0", latest: "8.1.0" },
        typescript: { current: "5.9.3", wanted: "5.9.3", latest: "6.0.0" }
      },
      DIGEST_B
    );
    const report = join(directory, "report.md");
    const result = spawnSync(
      process.execPath,
      [
        "scripts/check-supply-chain-pins.mjs",
        "--root",
        directory,
        "--report",
        report,
        "--fixtures",
        join(directory, "fixtures.json")
      ],
      { cwd: ROOT, encoding: "utf8" }
    );

    expect(result.status).toBe(2);
    expect(readFileSync(report, "utf8")).toContain("Actionable drift");
    expect(readFileSync(report, "utf8")).toContain("npm vite");
    expect(readFileSync(report, "utf8")).toContain("Major migrations (informational)");
  });

  it("uses the wanted version when npm outdated runs before dependencies are installed", () => {
    const directory = supplyChainFixture({ vite: { wanted: "8.0.0", latest: "8.1.0" } });
    const report = join(directory, "report.md");
    const result = spawnSync(
      process.execPath,
      [
        "scripts/check-supply-chain-pins.mjs",
        "--root",
        directory,
        "--report",
        report,
        "--fixtures",
        join(directory, "fixtures.json")
      ],
      { cwd: ROOT, encoding: "utf8" }
    );

    expect(result.status).toBe(2);
    expect(readFileSync(report, "utf8")).toContain("npm vite");
  });

  it("reports newly published npm updates without treating them as actionable drift", () => {
    const directory = supplyChainFixture({ vite: { current: "8.0.0", wanted: "8.0.0", latest: "8.1.0" } }, DIGEST_A, {
      vite: "8.0.0"
    });
    const report = join(directory, "report.md");

    execFileSync(
      process.execPath,
      [
        "scripts/check-supply-chain-pins.mjs",
        "--root",
        directory,
        "--report",
        report,
        "--fixtures",
        join(directory, "fixtures.json")
      ],
      { cwd: ROOT }
    );

    const contents = readFileSync(report, "utf8");
    expect(contents).toContain("Cooldown-deferred npm updates (informational)");
    expect(contents).not.toContain("## Actionable drift");
  });

  it("renders a monitor error instead of crashing on incomplete npm outdated data", () => {
    const directory = supplyChainFixture({ vite: { latest: "8.1.0" } });
    const report = join(directory, "report.md");
    const result = spawnSync(
      process.execPath,
      [
        "scripts/check-supply-chain-pins.mjs",
        "--root",
        directory,
        "--report",
        report,
        "--fixtures",
        join(directory, "fixtures.json")
      ],
      { cwd: ROOT, encoding: "utf8" }
    );

    expect(result.status).toBe(1);
    expect(readFileSync(report, "utf8")).toContain("incomplete or invalid version data for vite");
  });

  it("verifies the immutable GitHub release attestation with a checksum-pinned CLI", () => {
    const directory = temporaryDirectory("safe-online-exam-gh-attestation-");
    const fakeBin = join(directory, "bin");
    const log = join(directory, "gh.log");
    mkdirSync(fakeBin);
    writeExecutable(
      join(fakeBin, "curl"),
      '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do if [[ "$1" == "--output" ]]; then : >"$2"; exit 0; fi; shift; done\nexit 1\n'
    );
    writeExecutable(join(fakeBin, "sha256sum"), "#!/usr/bin/env bash\ncat >/dev/null\nexit 0\n");
    writeExecutable(
      join(fakeBin, "tar"),
      `#!/usr/bin/env bash
set -eu
destination=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-C" ]]; then destination="$2"; break; fi
  shift
done
mkdir -p "$destination/gh_2.108.0_linux_amd64/bin"
printf '%s\n' \
  '#!/usr/bin/env bash' \
  'printf "%s\\n" "$*" >>"$GH_TEST_LOG"' \
  'if [[ "\${1:-}" == "api" ]]; then printf "%b\\n" "$GH_TEST_RELEASE_STATE"; fi' \
  >"$destination/gh_2.108.0_linux_amd64/bin/gh"
chmod +x "$destination/gh_2.108.0_linux_amd64/bin/gh"
`
    );

    const image = `ghcr.io/jsb2010/safe-online-exam@sha256:${"c".repeat(64)}`;
    const sourceDigest = "d".repeat(40);
    execFileSync(
      "bash",
      [
        "scripts/verify-github-release-attestation.sh",
        image,
        "JSB2010/safe-online-exam",
        "JSB2010/safe-online-exam/.github/workflows/publish-release-image.yml",
        sourceDigest,
        "v1.2.3"
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          GH_TOKEN: "test-only-token",
          GH_TEST_LOG: log,
          GH_TEST_RELEASE_STATE: "v1.2.3\tfalse\tfalse\ttrue\t2026-08-06T12:00:00Z"
        }
      }
    );

    const invocation = readFileSync(log, "utf8");
    expect(invocation).toContain("api --method GET repos/JSB2010/safe-online-exam/releases/tags/v1.2.3");
    expect(invocation).toContain(`attestation verify oci://${image}`);
    expect(invocation).toContain(
      "--signer-workflow JSB2010/safe-online-exam/.github/workflows/publish-release-image.yml"
    );
    expect(invocation).toContain(`--source-digest ${sourceDigest}`);
    expect(invocation).toContain("--source-ref refs/tags/v1.2.3");

    const draftResult = spawnSync(
      "bash",
      [
        "scripts/verify-github-release-attestation.sh",
        image,
        "JSB2010/safe-online-exam",
        "JSB2010/safe-online-exam/.github/workflows/publish-release-image.yml",
        sourceDigest,
        "v1.2.3"
      ],
      {
        cwd: ROOT,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
          GH_TOKEN: "test-only-token",
          GH_TEST_LOG: log,
          GH_TEST_RELEASE_STATE: "v1.2.3\ttrue\tfalse\tfalse\t"
        }
      }
    );
    expect(draftResult.status).toBe(1);
    expect(draftResult.stderr).toContain("must be published, stable, and immutable");
  });

  it("stages OAuth encryption enforcement through compatibility mode for existing Cloud Run services", () => {
    const directory = temporaryDirectory("safe-online-exam-oauth-rollout-");
    const fakeBin = join(directory, "bin");
    mkdirSync(fakeBin);
    writeExecutable(
      join(fakeBin, "gcloud"),
      `#!/usr/bin/env bash
if [[ "$*" == *"services list"* ]]; then
  printf '%s\n' "$GCLOUD_EXISTING_SERVICE"
  exit 0
fi
if [[ "$*" == *"services describe"* ]]; then
  printf '%s\t%s\n' "$GCLOUD_SERVING_REVISION" "$GCLOUD_SERVING_PERCENT"
  exit 0
fi
if [[ "$*" == *"revisions describe"* ]]; then
  printf 'OAUTH_TOKEN_ENCRYPTION_MODE\t%s\n' "$GCLOUD_CURRENT_MODE"
  exit 0
fi
exit 99
`
    );

    const args = [
      "scripts/validate-oauth-encryption-rollout.sh",
      "sample-project",
      "canvas-seb-prod",
      "us-central1",
      "enforce"
    ];
    const baseEnvironment = {
      ...process.env,
      PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
      GCLOUD_EXISTING_SERVICE: "canvas-seb-prod",
      GCLOUD_SERVING_PERCENT: "100"
    };
    const unstaged = spawnSync("bash", args, {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...baseEnvironment,
        GCLOUD_SERVING_REVISION: "revision-old",
        GCLOUD_CURRENT_MODE: ""
      }
    });
    expect(unstaged.status).toBe(1);
    expect(unstaged.stderr).toContain("has not completed a compat-mode deployment");

    const staged = spawnSync("bash", args, {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...baseEnvironment,
        GCLOUD_SERVING_REVISION: "revision-compat",
        GCLOUD_CURRENT_MODE: "compat"
      }
    });
    expect(staged.status).toBe(0);
    expect(staged.stderr).toContain("enforce deployment is rollback-staged");

    const fresh = spawnSync("bash", args, {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        ...baseEnvironment,
        GCLOUD_EXISTING_SERVICE: "",
        GCLOUD_SERVING_REVISION: "",
        GCLOUD_CURRENT_MODE: ""
      }
    });
    expect(fresh.status).toBe(0);
    expect(fresh.stderr).toContain("fresh installation may start in enforce mode");
  });

  it("rejects enforce for a first Compose upgrade before backup or mutation", () => {
    const directory = temporaryDirectory("safe-online-exam-compose-rollout-");
    const fakeBin = join(directory, "bin");
    const environmentFile = join(directory, ".env.secrets");
    mkdirSync(fakeBin);
    writeExecutable(join(fakeBin, "curl"), "#!/usr/bin/env bash\nexit 99\n");
    writeExecutable(
      join(fakeBin, "docker"),
      `#!/usr/bin/env bash
if [[ "$1" == "ps" ]]; then
  printf '%s\n' 'old-app-container'
  exit 0
fi
if [[ "$1" == "inspect" && "$*" == *com.docker.compose.project* ]]; then
  printf '%s\n' 'legacy-compose-project'
  exit 0
fi
if [[ "$1" == "inspect" ]]; then
  printf '%s\n' 'NODE_ENV=production' 'TOOL_URL=https://legacy.school.edu'
  exit 0
fi
exit 99
`
    );
    writeFileSync(
      environmentFile,
      [
        `APP_IMAGE=ghcr.io/jsb2010/safe-online-exam@${DIGEST_A}`,
        "TOOL_URL=https://legacy.school.edu",
        "OAUTH_TOKEN_ENCRYPTION_MODE=enforce"
      ].join("\n")
    );

    const result = spawnSync("bash", ["scripts/upgrade-compose.sh", environmentFile], {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}` }
    });

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("set OAUTH_TOKEN_ENCRYPTION_MODE=compat for the first upgrade");
  });

  it("creates a validated KMS Binary Authorization attestation for the exact digest", () => {
    const directory = temporaryDirectory("safe-online-exam-binauthz-");
    const fakeBin = join(directory, "bin");
    const log = join(directory, "gcloud.log");
    mkdirSync(fakeBin);
    writeExecutable(
      join(fakeBin, "gcloud"),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$*" >>"$GCLOUD_TEST_LOG"\nif [[ "$*" == *"attestations list"* ]]; then exit 0; fi\n'
    );
    const image = `ghcr.io/jsb2010/safe-online-exam@sha256:${"e".repeat(64)}`;

    execFileSync(
      "bash",
      [
        "scripts/create-binary-authorization-attestation.sh",
        "sample-project",
        image,
        "safe-online-exam-release",
        "sample-project",
        "global",
        "safe-online-exam",
        "release-attestor",
        "1"
      ],
      {
        cwd: ROOT,
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, GCLOUD_TEST_LOG: log }
      }
    );

    const invocation = readFileSync(log, "utf8");
    expect(invocation).toContain("beta container binauthz attestations sign-and-create");
    expect(invocation).toContain(`--artifact-url=${image}`);
    expect(invocation).toContain("--keyversion-key=release-attestor");
    expect(invocation).toContain("--validate");
  });

  it("reuses an existing Binary Authorization attestation for the exact image and attestor", () => {
    const directory = temporaryDirectory("safe-online-exam-existing-binauthz-");
    const fakeBin = join(directory, "bin");
    const log = join(directory, "gcloud.log");
    mkdirSync(fakeBin);
    writeExecutable(
      join(fakeBin, "gcloud"),
      `#!/usr/bin/env bash
printf '%s\n' "$*" >>"$GCLOUD_TEST_LOG"
if [[ "$*" == *"attestations list"* ]]; then
  printf '%s\n' 'projects/sample-project/occurrences/existing'
  exit 0
fi
exit 99
`
    );
    const image = `ghcr.io/jsb2010/safe-online-exam@sha256:${"f".repeat(64)}`;

    execFileSync(
      "bash",
      [
        "scripts/create-binary-authorization-attestation.sh",
        "sample-project",
        image,
        "safe-online-exam-release",
        "sample-project",
        "global",
        "safe-online-exam",
        "release-attestor",
        "1"
      ],
      {
        cwd: ROOT,
        env: { ...process.env, PATH: `${fakeBin}:${process.env.PATH ?? ""}`, GCLOUD_TEST_LOG: log }
      }
    );

    const invocations = readFileSync(log, "utf8");
    expect(invocations).toContain("beta container binauthz attestations list");
    expect(invocations).not.toContain("sign-and-create");
  });

  it("bounds external monitor calls and fails the scheduled workflow closed", () => {
    const monitor = readFileSync(join(ROOT, "scripts/check-supply-chain-pins.mjs"), "utf8");
    const workflow = readFileSync(join(ROOT, ".github/workflows/supply-chain-maintenance.yml"), "utf8");

    const githubRelease = readFileSync(join(ROOT, "scripts/github-release.mjs"), "utf8");
    expect(monitor.match(/AbortSignal\.timeout\(EXTERNAL_CHECK_TIMEOUT_MS\)/gu)).toHaveLength(2);
    expect(githubRelease).toContain("const REQUEST_TIMEOUT_MS = 30_000");
    expect(githubRelease).toContain("signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)");
    expect(monitor.match(/timeout: EXTERNAL_CHECK_TIMEOUT_MS/gu)).toHaveLength(2);
    expect(monitor.match(/if \(result\.error\)/gu)).toHaveLength(2);
    expect(workflow).toContain('elif [[ "$pin_status" -ne 0 ]]; then');
    expect(workflow).not.toContain('[[ "$pin_status" -eq 1 ||');
  });

  it("requires an explicit apply flag before changing Binary Authorization resources", () => {
    const result = spawnSync("bash", ["scripts/configure-binary-authorization.sh", "enforce", "sample-project"], {
      cwd: ROOT,
      encoding: "utf8"
    });
    const policy = readFileSync(join(ROOT, "deploy", "binary-authorization-policy.yaml"), "utf8");

    expect(result.status).toBe(64);
    expect(result.stderr).toContain("rerun with --apply");
    expect(policy).toContain("evaluationMode: REQUIRE_ATTESTATION");
    expect(policy).toContain("enforcementMode: ENFORCED_BLOCK_AND_AUDIT_LOG");
  });
});

describe("supply-chain findings parser", () => {
  const image = "ghcr.io/jsb2010/safe-online-exam:latest";
  const imageReport = (results?: unknown) => ({
    SchemaVersion: 2,
    ArtifactName: image,
    ArtifactType: "container_image",
    Metadata: { ImageID: DIGEST_A },
    ...(results === undefined ? {} : { Results: results })
  });
  const finding = (id: string, severity: string, fix?: string) => ({
    VulnerabilityID: id,
    PkgName: "sample-package",
    Severity: severity,
    InstalledVersion: "1.0.0",
    ...(fix === undefined ? {} : { FixedVersion: fix })
  });
  const npmReport = (severity?: "low" | "high" | "critical") => ({
    auditReportVersion: 2,
    vulnerabilities: severity
      ? {
          "sample-package": {
            severity,
            range: "<2.0.0",
            via: [{ source: 42, url: "https://github.com/advisories/GHSA-abcd-efgh-ijkl" }],
            fixAvailable: { name: "sample-package", version: "2.0.0", isSemVerMajor: true }
          }
        }
      : {},
    metadata: {
      vulnerabilities: {
        info: 0,
        low: severity === "low" ? 1 : 0,
        moderate: 0,
        high: severity === "high" ? 1 : 0,
        critical: severity === "critical" ? 1 : 0,
        total: severity ? 1 : 0
      }
    }
  });
  function parseReport(mode: string, input: unknown, context: string, raw = false) {
    const directory = temporaryDirectory("safe-online-exam-findings-");
    const json = join(directory, "report.json");
    const report = join(directory, "report.md");
    if (input !== undefined) writeFileSync(json, raw ? String(input) : JSON.stringify(input));
    const result = spawnSync(
      process.execPath,
      ["scripts/report-supply-chain-findings.mjs", mode, json, report, context],
      { cwd: ROOT, encoding: "utf8" }
    );
    let body = "";
    if (result.status === 0) body = readFileSync(report, "utf8");
    return { result, body };
  }

  it("reports a real clean image even when Trivy omits its empty Results field", () => {
    const { result, body } = parseReport("image", imageReport(), image);
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("clean");
    expect(body).toContain("0 high, 0 critical");
  });

  it("reports all high/critical findings, distinguishes fixes, and never copies secret matches", () => {
    const { result, body } = parseReport(
      "image",
      imageReport([
        {
          Target: "test|target <@example>",
          Vulnerabilities: [finding("CVE-2026-0001", "HIGH", "1.0.1"), finding("CVE-2026-0002", "CRITICAL")],
          Secrets: [{ Severity: "HIGH", Match: "secret-value-never-copy", Code: { Lines: ["sensitive-source"] } }]
        }
      ]),
      image
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("findings");
    expect(body).toContain("1 high, 1 critical");
    expect(body).toContain("1 with a fix listed, 1 without a fix listed");
    expect(body).toContain("CVE-2026-0001");
    expect(body).toContain("1.0.1");
    expect(body).toContain("No fix listed");
    expect(body).toContain("High/critical secret findings: 1");
    expect(body).not.toContain("secret-value-never-copy");
    expect(body).not.toContain("sensitive-source");
    expect(body).not.toContain("<@example>");
  });

  it.each([
    undefined,
    {},
    imageReport(null),
    imageReport([{ Target: "test", Vulnerabilities: {} }]),
    imageReport([{ Target: "test", Vulnerabilities: [{ PkgName: "missing-id" }] }]),
    { ...imageReport(), Metadata: undefined },
    { ...imageReport(), ArtifactName: "unrelated-image" },
    imageReport([{ Target: "other", Misconfigurations: [{ Severity: "CRITICAL" }] }])
  ])("fails closed on a missing, invalid or unrelated Trivy report", (report) => {
    expect(parseReport("image", report, image).result.status).toBe(1);
  });

  it("treats a completed npm audit with high or critical findings as a successful report", () => {
    for (const severity of ["high", "critical"] as const) {
      const { result, body } = parseReport("npm", npmReport(severity), "1");
      expect(result.status).toBe(0);
      expect(result.stdout.trim()).toBe("findings");
      expect(body).toContain("sample-package");
      expect(body).toContain("2.0.0 (major)");
      expect(body).toContain("GHSA-abcd-efgh-ijkl");
    }
  });

  it("reports lower-severity npm findings as informational without changing the high threshold", () => {
    const { result, body } = parseReport("npm", npmReport("low"), "0");
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("clean");
    expect(body).toContain("1 low");
    expect(body).toContain("sample-package");
  });

  it.each([
    [undefined, "1"],
    [{ error: { code: "E503" } }, "1"],
    [npmReport(), "1"],
    [npmReport("high"), "0"],
    [npmReport("high"), "2"],
    [{ ...npmReport("high"), vulnerabilities: {} }, "1"]
  ])("fails closed for npm transport, malformed, or inconsistent reports", (report, status) => {
    expect(parseReport("npm", report, status as string).result.status).toBe(1);
  });

  it("keeps an unfixed-only high finding actionable even though scanning succeeded", () => {
    const { result, body } = parseReport(
      "image",
      imageReport([
        {
          Target: "test",
          Vulnerabilities: [finding("CVE-2026-0002", "HIGH")]
        }
      ]),
      image
    );
    expect(result.status).toBe(0);
    expect(result.stdout.trim()).toBe("findings");
    expect(body).toContain("0 with a fix listed, 1 without a fix listed");
    expect(body).toContain("CVE-2026-0002");
    expect(
      maintainSupplyChainIssue("clean", "success", "success", result.stdout.trim()).calls.some(
        (call) => call.args[1] === "close"
      )
    ).toBe(false);
  });

  it("does not mistake invalid JSON for an empty report", () => {
    expect(parseReport("image", "{not-json", image, true).result.status).toBe(1);
    expect(parseReport("npm", "", "1", true).result.status).toBe(1);
  });
});

describe("weekly npm monitor execution", () => {
  function runMonitor(
    options: {
      npmExit?: number;
      high?: boolean;
      auditError?: boolean;
      policyExit?: number;
      signatureExit?: number;
      pinExit?: number;
      pinReportMissing?: boolean;
    } = {}
  ) {
    const directory = temporaryDirectory("safe-online-exam-npm-monitor-");
    const fakeBin = join(directory, "bin");
    mkdirSync(fakeBin);
    mkdirSync(join(directory, "scripts"));
    writeFileSync(
      join(directory, "scripts", "report-supply-chain-findings.mjs"),
      readFileSync(join(ROOT, "scripts/report-supply-chain-findings.mjs"), "utf8")
    );
    writeFileSync(
      join(directory, "audit.json"),
      JSON.stringify(
        options.auditError
          ? { error: { code: "E503" } }
          : {
              auditReportVersion: 2,
              vulnerabilities: options.high
                ? { sample: { severity: "high", range: "*", via: ["other"], fixAvailable: false } }
                : {},
              metadata: {
                vulnerabilities: {
                  info: 0,
                  low: 0,
                  moderate: 0,
                  high: options.high ? 1 : 0,
                  critical: 0,
                  total: options.high ? 1 : 0
                }
              }
            }
      )
    );
    writeExecutable(
      join(fakeBin, "npm"),
      `#!/usr/bin/env bash
set -eu
[[ -z "\${GITHUB_RELEASE_TOKEN:-}" ]] || exit 99
case "$1 $2" in
  "run verify:dependency-policy") exit "${options.policyExit ?? 0}";;
  "ci --ignore-scripts") exit 0;;
  "audit signatures") exit "${options.signatureExit ?? 0}";;
  "audit --omit=dev") cat audit.json; exit "${options.npmExit ?? 0}";;
esac
exit 99
`
    );
    writeExecutable(
      join(fakeBin, "node"),
      `#!/usr/bin/env bash
set -eu
if [[ "$1" == "scripts/check-supply-chain-pins.mjs" ]]; then
  [[ "\${GITHUB_RELEASE_TOKEN:-}" == "test-only-token" ]] || exit 99
  ${options.pinReportMissing ? ":" : "printf 'Pin report.\\n' >supply-chain-report.md"}
  exit "${options.pinExit ?? 0}"
fi
[[ -z "\${GITHUB_RELEASE_TOKEN:-}" ]] || exit 99
exec ${JSON.stringify(process.execPath)} "$@"
`
    );
    const workflow = readFileSync(join(ROOT, ".github/workflows/supply-chain-maintenance.yml"), "utf8");
    const block = workflow.slice(
      workflow.indexOf("      - name: Run dependency, signature, advisory, and pin checks"),
      workflow.indexOf("      - name: Upload the maintenance report")
    );
    const script = block.match(/ {8}run: \|\n([\s\S]+)$/u)?.[1]?.replace(/^ {10}/gmu, "");
    if (!script) throw new Error("Missing npm monitor run block.");
    const result = spawnSync("bash", ["-c", script], {
      cwd: directory,
      encoding: "utf8",
      env: {
        ...process.env,
        GITHUB_RELEASE_TOKEN: "test-only-token",
        PATH: `${fakeBin}:${process.env.PATH ?? ""}`,
        GITHUB_OUTPUT: join(directory, "output")
      }
    });
    return {
      result,
      output: readFileSync(join(directory, "output"), "utf8"),
      report: readFileSync(join(directory, "supply-chain-report.md"), "utf8")
    };
  }

  it("treats npm high advisory findings as completed, independently of pin drift", () => {
    const { result, output, report } = runMonitor({ npmExit: 1, high: true, pinExit: 2 });
    expect(result.status).toBe(0);
    expect(output).toContain("status=drift");
    expect(output).toContain("advisory-status=findings");
    expect(report).toContain("sample");
  });

  it.each([
    { npmExit: 1, auditError: true },
    { npmExit: 1 },
    { signatureExit: 1 },
    { policyExit: 1 },
    { pinExit: 1 },
    { pinReportMissing: true }
  ])("preserves an error when integrity, reporting, or command execution fails", (options) => {
    const { result, output } = runMonitor(options);
    expect(result.status).toBe(0);
    expect(output).toContain("status=error");
    // The following workflow step deliberately exits 1 for this status.
    expect(readFileSync(join(ROOT, ".github/workflows/supply-chain-maintenance.yml"), "utf8")).toContain(
      "if: steps.monitor.outputs.status == 'error'"
    );
  });
});

describe("supply-chain maintenance issue lifecycle", () => {
  it("closes an existing issue only after clean pins and complete clean npm and image scans", () => {
    const { result, calls, summary } = maintainSupplyChainIssue("clean", "success", "success", "clean");

    expect(result.status).toBe(0);
    expect(calls.filter((call) => call.args[1] === "close")).toHaveLength(1);
    expect(calls.some((call) => call.args[1] === "edit" || call.args[1] === "create")).toBe(false);
    expect(summary).toContain("Scan report.");
  });

  it.each([
    ["clean", "findings", "clean"],
    ["clean", "clean", "findings"],
    ["drift", "clean", "clean"],
    ["drift", "findings", "findings"]
  ])("successfully reports drift/findings without closing the issue", (monitor, advisory, findings) => {
    const { result, calls, summary } = maintainSupplyChainIssue(monitor, "success", "success", findings, {
      advisoryStatus: advisory
    });
    expect(result.status).toBe(0);
    expect(calls.some((call) => call.args[1] === "close")).toBe(false);
    const update = calls.find((call) => call.args[1] === "edit");
    expect(update?.args).toContain("123");
    expect(update?.body).toContain("Pin report.");
    expect(update?.body).toContain("Scan report.");
    expect(update?.body).toContain("## Workflow results");
    expect(update?.body).toContain("A successful monitoring run");
    expect(update?.body).toContain("https://github.com/JSB2010/safe-online-exam/actions/runs/42");
    expect(summary).toContain("Release security gates remain unchanged.");
  });

  it.each([
    ["clean", "success", "failure", "", "clean"],
    ["clean", "success", "success", "", "clean"],
    ["clean", "success", "cancelled", "", "clean"],
    ["clean", "success", "skipped", "", "clean"],
    ["clean", "failure", "success", "clean", "clean"],
    ["", "failure", "success", "clean", "clean"],
    ["error", "failure", "success", "clean", "error"],
    ["clean", "success", "success", "clean", ""]
  ])(
    "keeps the issue open and fails on unsuccessful or incomplete execution",
    (monitor, audit, image, findings, advisory) => {
      const { result, calls } = maintainSupplyChainIssue(monitor, audit, image, findings, { advisoryStatus: advisory });
      expect(result.status).toBe(1);
      expect(calls.some((call) => call.args[1] === "close")).toBe(false);
      expect(calls.find((call) => call.args[1] === "edit")?.body).toContain("## Workflow results");
    }
  );

  it.each([{ reportAvailable: false }, { imageReportAvailable: false }])(
    "fails when a report cannot be downloaded despite successful jobs",
    (options) => {
      const { result, calls } = maintainSupplyChainIssue("clean", "success", "success", "clean", options);
      expect(result.status).toBe(1);
      expect(calls.some((call) => call.args[1] === "close")).toBe(false);
      expect(calls.find((call) => call.args[1] === "edit")?.body).toContain("report is unavailable");
    }
  );

  it.each([
    [{ dependencyDownloadOutcome: "failure" }, "Pin report."],
    [{ imageDownloadOutcome: "failure" }, "Scan report."],
    [{ dependencyDownloadOutcome: "skipped" }, "Pin report."],
    [{ imageDownloadOutcome: "" }, "Scan report."]
  ] as const)(
    "fails closed when download integrity fails even if extraction left a nonempty file",
    (options, untrustedReport) => {
      const { result, calls, summary } = maintainSupplyChainIssue("clean", "success", "success", "clean", options);
      expect(result.status).toBe(1);
      expect(calls.some((call) => call.args[1] === "close")).toBe(false);
      const update = calls.find((call) => call.args[1] === "edit");
      expect(update?.body).toContain("report is unavailable");
      expect(update?.body).not.toContain(untrustedReport);
      expect(summary).not.toContain(untrustedReport);
    }
  );

  it("creates an issue for findings and fails if GitHub cannot record it", () => {
    const options = { issueNumber: "" };
    const { result, calls } = maintainSupplyChainIssue("clean", "success", "success", "findings", options);
    expect(result.status).toBe(0);
    expect(calls.find((call) => call.args[1] === "create")?.body).toContain(
      "Published-image HIGH/CRITICAL findings: `findings`"
    );
    expect(
      maintainSupplyChainIssue("clean", "success", "success", "findings", {
        ...options,
        ghFailure: true
      }).result.status
    ).toBe(1);
  });

  it("uses validated scan results, preserves the scanners, and leaves release gates blocking", () => {
    const workflow = readFileSync(join(ROOT, ".github/workflows/supply-chain-maintenance.yml"), "utf8");
    const issueJob = workflow.slice(workflow.indexOf("  maintenance-issue:"));
    const imageJob = workflow.slice(workflow.indexOf("  image-scan:"), workflow.indexOf("  maintenance-issue:"));
    const release = readFileSync(join(ROOT, ".github/workflows/publish-release-image.yml"), "utf8");
    const fixableGate = release.slice(
      release.indexOf("      - name: Reject fixable high or critical findings"),
      release.indexOf("      - name: Smoke the exact staged image")
    );

    expect(issueJob).toContain("needs: [audit, image-scan]");
    expect(issueJob).toContain("if: always()");
    expect(issueJob).toContain("IMAGE_SCAN_RESULT: ${{ needs.image-scan.result }}");
    expect(issueJob).toContain("IMAGE_FINDINGS_STATUS: ${{ needs.image-scan.outputs.findings-status }}");
    expect(issueJob).toContain("DEPENDENCY_DOWNLOAD_OUTCOME: ${{ steps.dependency-report.outcome }}");
    expect(issueJob).toContain("IMAGE_DOWNLOAD_OUTCOME: ${{ steps.image-report.outcome }}");
    expect(issueJob.match(/digest-mismatch: error/gu)).toHaveLength(2);
    expect(imageJob).toContain("findings-status: ${{ steps.findings.outputs.status }}");
    expect(imageJob).toContain("format: json");
    expect(imageJob).toContain('exit-code: "0"');
    expect(imageJob).toContain("ignore-unfixed: false");
    expect(imageJob).toContain("severity: HIGH,CRITICAL");
    expect(imageJob).not.toContain("continue-on-error");
    expect(imageJob).toContain("path: image-findings.md");
    expect(imageJob).not.toContain("path: image-scan.json");
    expect(fixableGate).toContain('exit-code: "1"');
    expect(fixableGate).toContain("ignore-unfixed: true");
    expect(fixableGate).not.toContain("continue-on-error");
  });
});
