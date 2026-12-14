import { describe, expect, it } from 'vitest';
import {
  detectEnvironmentInterference,
  parseBuildArtifactsFromFileContent,
  type EnvironmentVersionSnapshot,
} from './deployment.js';

describe('parseBuildArtifactsFromFileContent', () => {
  it('parses a JSON array of valid artifacts with sha256 and @sha256 digests', () => {
    const raw = JSON.stringify([
      {
        name: 'api-image',
        image: 'ghcr.io/acme/api:prd-27',
        digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      {
        name: 'web-image',
        image: 'ghcr.io/acme/web',
        digest: '@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      },
    ]);

    expect(parseBuildArtifactsFromFileContent(raw)).toEqual([
      {
        name: 'api-image',
        image: 'ghcr.io/acme/api:prd-27',
        digest: 'sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      },
      {
        name: 'web-image',
        image: 'ghcr.io/acme/web',
        digest: '@sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      },
    ]);
  });

  it('parses an { artifacts: [...] } envelope and trims string fields', () => {
    const raw = JSON.stringify({
      artifacts: [
        {
          name: ' worker ',
          image: ' ghcr.io/acme/worker:1.0.0 ',
          digest: ' sha256:abcdef123456 ',
        },
      ],
    });

    expect(parseBuildArtifactsFromFileContent(raw)).toEqual([
      {
        name: 'worker',
        image: 'ghcr.io/acme/worker:1.0.0',
        digest: 'sha256:abcdef123456',
      },
    ]);
  });

  it('throws descriptive errors for empty, malformed, or wrong-shape JSON', () => {
    expect(() => parseBuildArtifactsFromFileContent('')).toThrow(/must not be empty/);
    expect(() => parseBuildArtifactsFromFileContent('{not-json')).toThrow(/Invalid build artifacts JSON/);
    expect(() => parseBuildArtifactsFromFileContent('{"other":[]}')).toThrow(/artifacts/);
    expect(() => parseBuildArtifactsFromFileContent('{"artifacts":"bad"}')).toThrow(/must be an array/);
  });

  it('rejects missing fields and mutable tag-only digests', () => {
    expect(() =>
      parseBuildArtifactsFromFileContent(JSON.stringify([{ name: '', image: 'acme/api', digest: 'sha256:abcd' }])),
    ).toThrow(/non-empty "name"/);

    expect(() =>
      parseBuildArtifactsFromFileContent(JSON.stringify([{ name: 'api', image: '  ', digest: 'sha256:abcd' }])),
    ).toThrow(/non-empty "image"/);

    expect(() =>
      parseBuildArtifactsFromFileContent(JSON.stringify([{ name: 'api', image: 'ghcr.io/acme/api:latest' }])),
    ).toThrow(/mutable tag-only entries are not allowed/);

    expect(() =>
      parseBuildArtifactsFromFileContent(
        JSON.stringify([{ name: 'api', image: 'ghcr.io/acme/api:latest', digest: ':latest' }]),
      ),
    ).toThrow(/invalid or mutable digest ":latest"/);

    expect(() =>
      parseBuildArtifactsFromFileContent(
        JSON.stringify([{ name: 'api', image: 'ghcr.io/acme/api:v1.2.3', digest: 'v1.2.3' }]),
      ),
    ).toThrow(/invalid or mutable digest "v1.2.3"/);

    expect(() =>
      parseBuildArtifactsFromFileContent(
        JSON.stringify([{ name: 'api', image: 'ghcr.io/acme/api', digest: 'sha256:not-hex!' }]),
      ),
    ).toThrow(/invalid or mutable digest "sha256:not-hex!"/);
  });
});

describe('detectEnvironmentInterference', () => {
  const baseExpected: EnvironmentVersionSnapshot[] = [
    {
      project: 'acme/api',
      provider: 'argocd',
      versionRef: 'prd/27',
      digest: 'sha256:1111aaaa',
      capturedAt: '2026-12-11T08:00:00.000Z',
    },
    {
      project: 'acme/web',
      provider: 'helm',
      versionRef: 'prd/27',
      capturedAt: '2026-12-11T08:00:01.000Z',
    },
  ];

  it('returns interfered=false when snapshots match regardless of order or capturedAt', () => {
    const actual: EnvironmentVersionSnapshot[] = [
      {
        project: 'acme/web',
        provider: 'helm',
        versionRef: 'prd/27',
        capturedAt: '2026-12-11T08:05:00.000Z',
      },
      {
        project: 'acme/api',
        provider: 'argocd',
        versionRef: 'prd/27',
        digest: 'sha256:1111aaaa',
        capturedAt: '2026-12-11T08:05:00.000Z',
      },
    ];

    expect(detectEnvironmentInterference(baseExpected, actual)).toEqual({
      interfered: false,
      diffs: [],
    });
  });

  it('detects digest changes, ref changes, missing snapshots, and unexpected projects', () => {
    const actual: EnvironmentVersionSnapshot[] = [
      {
        project: 'acme/api',
        provider: 'argocd',
        versionRef: 'prd/27',
        digest: 'sha256:9999bbbb',
        capturedAt: '2026-12-11T08:05:00.000Z',
      },
      {
        project: 'acme/worker',
        provider: 'k8s',
        versionRef: 'main',
        digest: 'sha256:cccc3333',
        capturedAt: '2026-12-11T08:05:00.000Z',
      },
    ];

    expect(detectEnvironmentInterference(baseExpected, actual)).toEqual({
      interfered: true,
      diffs: [
        {
          project: 'acme/api',
          expectedDigest: 'sha256:1111aaaa',
          actualDigest: 'sha256:9999bbbb',
          expectedRef: 'prd/27',
          actualRef: 'prd/27',
        },
        {
          project: 'acme/web',
          expectedRef: 'prd/27',
          actualRef: '',
        },
        {
          project: 'acme/worker',
          actualDigest: 'sha256:cccc3333',
          expectedRef: '',
          actualRef: 'main',
        },
      ],
    });
  });
});
