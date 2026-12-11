// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';

const repository = fileURLToPath(new URL('../../', import.meta.url));
const exactVersion = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const versions = z.record(z.string(), z.string()).default({});
const manifestSchema = z.object({
  dependencies: versions,
  devDependencies: versions,
  optionalDependencies: versions,
});

function trackedManifests(): string[] {
  const result = spawnSync('git', ['ls-files', '--', 'package.json', '**/package.json'], {
    cwd: repository,
    encoding: 'utf8',
  });
  if (result.error) throw result.error;
  return result.stdout.split('\n').filter(Boolean);
}

describe('dependency versions', () => {
  it('pins every direct dependency to an exact version', () => {
    const manifests = trackedManifests();
    expect(manifests).toContain('package.json');

    const ranged = manifests.flatMap((path) => {
      const manifest = manifestSchema.parse(
        JSON.parse(readFileSync(join(repository, path), 'utf8')),
      );
      return Object.values(manifest).flatMap((section) =>
        Object.entries(section)
          .filter(([, version]) => !exactVersion.test(version))
          .map(([name, version]) => `${path}: ${name}@${version}`),
      );
    });

    expect(ranged).toEqual([]);
  });
});
