import { describe, it, expect } from '@jest/globals';
import fs from 'fs';
import path from 'path';

const root = path.resolve(__dirname, '..');
const workflowsDir = path.join(root, '.github/workflows');
const workflow = fs.readFileSync(path.join(workflowsDir, 'build.yml'), 'utf8');
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const allWorkflows = fs
  .readdirSync(workflowsDir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map(
    (f) => [f, fs.readFileSync(path.join(workflowsDir, f), 'utf8')] as const,
  );

/** Splits the `jobs:` section into job blocks keyed by job id (2-space keys). */
function parseJobs(text: string): Record<string, string> {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === 'jobs:');
  const jobs: Record<string, string> = {};
  let current: string | null = null;
  for (const line of lines.slice(start + 1)) {
    const m = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (m) {
      current = m[1] as string;
      jobs[current] = '';
    } else if (current !== null) {
      jobs[current] += line + '\n';
    }
  }
  return jobs;
}

/** Splits a job block into its steps, each starting with its `name:` value. */
const steps = (block: string): string[] =>
  block.split(/^ {6}- name:/m).slice(1);

const jobs = parseJobs(workflow);
const build = jobs['build'] ?? '';
const publish = jobs['publish'] ?? '';

describe('build.yml image publishing (VULN-1365, RTE-104)', () => {
  it('has a build job and a publish job', () => {
    expect(Object.keys(jobs)).toEqual(
      expect.arrayContaining(['build', 'publish']),
    );
  });

  describe('no workflow in this repo can write to a registry', () => {
    it.each(allWorkflows)(
      '%s has no packages: write, registry login, or cosign signing',
      (_file, text) => {
        expect(text).not.toMatch(/packages:\s*write/);
        expect(text).not.toMatch(/docker\/login-action/);
        expect(text).not.toMatch(/cosign sign/);
        expect(text).not.toMatch(/push:\s*true/);
      },
    );
  });

  describe('pnpm is installed through Corepack (PM-49318)', () => {
    it.each(allWorkflows)(
      '%s does not install pnpm outside Corepack',
      (_file, text) => {
        expect(text).not.toMatch(/pnpm\/action-setup/);
        expect(text).not.toMatch(/npm\s+(i|install)\s+(-g|--global)\s+pnpm/);
      },
    );

    it.each(allWorkflows)(
      '%s runs every pnpm install with --frozen-lockfile',
      (_file, text) => {
        for (const line of text.match(/pnpm\s+install\b.*/g) ?? []) {
          expect(line).toMatch(/--frozen-lockfile/);
        }
      },
    );

    const testWorkflow = fs.readFileSync(
      path.join(workflowsDir, 'test.yml'),
      'utf8',
    );
    it.each([
      ['build.yml', build],
      ['test.yml', parseJobs(testWorkflow)['testing'] ?? ''],
    ])(
      '%s enables Corepack after setup-node and Aikido, before pnpm install, with no cache',
      (_file, block) => {
        const jobSteps = steps(block);
        const index = (pattern: RegExp): number =>
          jobSteps.findIndex((s) => pattern.test(s));
        const setupNode = index(/actions\/setup-node/);
        const aikido = index(/setup-aikido-endpoint-protection/);
        const corepack = index(
          /corepack enable && corepack prepare --activate/,
        );
        const install = index(/pnpm install --frozen-lockfile/);
        expect(setupNode).toBeGreaterThanOrEqual(0);
        expect(corepack).toBeGreaterThan(setupNode);
        expect(corepack).toBeGreaterThan(aikido);
        expect(install).toBeGreaterThan(corepack);
        expect(block).toMatch(/package-manager-cache:\s*false/);
        expect(block).not.toMatch(/actions\/cache/);
      },
    );
  });

  describe('build job', () => {
    it('runs on every trigger (no job-level if:)', () => {
      expect(build).not.toMatch(/^ {4}if:/m);
    });

    it('validates the Docker build without pushing', () => {
      expect(build).toMatch(/docker\/build-push-action/);
      expect(build).toMatch(/push:\s*false/);
    });

    it('keeps id-token: write only for the Aikido Endpoint Protection login', () => {
      expect(build).toMatch(/id-token:\s*write/);
      expect(build).toMatch(/setup-aikido-endpoint-protection/);
    });

    it('keeps the mcp-server-<version> artifact the release handler downloads', () => {
      expect(build).toMatch(
        /name:\s*mcp-server-\$\{\{\s*steps\.retrieve-package-version\.outputs\.package_version\s*\}\}/,
      );
    });
  });

  describe('publish job', () => {
    const publishSteps = steps(publish);
    const stepIndex = (pattern: RegExp): number =>
      publishSteps.findIndex((s) => pattern.test(s));

    it('runs only for a push to refs/heads/main', () => {
      expect(publish).toMatch(
        /^ {4}if:.*github\.event_name == 'push'.*github\.ref == 'refs\/heads\/main'/m,
      );
    });

    it('is bound to the main-only mcp-server-publish environment', () => {
      expect(publish).toMatch(/^ {4}environment:\s*mcp-server-publish\s*$/m);
    });

    it('runs no npm or pnpm install or build on the runner', () => {
      expect(publish).not.toMatch(/p?npm\s+(ci|install|i|run\s+build)\b/);
    });

    it('builds the image from the Dockerfile as an OCI archive', () => {
      const buildStep = publishSteps[stepIndex(/docker\/build-push-action/)];
      expect(buildStep).toBeDefined();
      expect(buildStep).toMatch(/file:\s*Dockerfile/);
      expect(buildStep).toMatch(/outputs:\s*type=oci,dest=mcp-server\.tar/);
    });

    it('uploads the archive under the name deploy downloads', () => {
      const uploadStep = publishSteps[stepIndex(/actions\/upload-artifact/)];
      expect(uploadStep).toBeDefined();
      expect(uploadStep).toMatch(/name:\s*mcp-server-image\s*$/m);
      expect(uploadStep).toMatch(/path:\s*mcp-server\.tar\s*$/m);
    });

    it('triggers publish-mcp-server-dev-image after the upload', () => {
      const upload = stepIndex(/actions\/upload-artifact/);
      const trigger = stepIndex(/bitwarden\/gh-actions\/trigger-actions@main/);
      expect(trigger).toBeGreaterThan(upload);
      expect(publishSteps[trigger]).toMatch(
        /task:\s*publish-mcp-server-dev-image\s*$/m,
      );
    });
  });

  describe('README cosign verify docs', () => {
    it('documents the identity that signs released versions', () => {
      expect(readme).toMatch(
        /--certificate-identity\s+https:\/\/github\.com\/bitwarden\/deploy\/\.github\/workflows\/release-mcp-server\.yml@refs\/heads\/main/,
      );
    });

    it('documents the identity that signs :dev', () => {
      expect(readme).toMatch(
        /--certificate-identity\s+https:\/\/github\.com\/bitwarden\/deploy\/\.github\/workflows\/publish-mcp-server-dev-image\.yml@refs\/heads\/main/,
      );
    });

    it('documents the issuer', () => {
      expect(readme).toMatch(
        /--certificate-oidc-issuer\s+https:\/\/token\.actions\.githubusercontent\.com/,
      );
    });

    it("does not list this repo's build.yml as a signing identity", () => {
      expect(readme).not.toMatch(
        /bitwarden\/mcp-server\/\.github\/workflows\/build\.yml@refs\/heads\/main/,
      );
    });
  });
});
