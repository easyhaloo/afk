// Single source of truth for the coverage scope shared by the report script,
// the Vitest coverage config, and the CI shard assertions.
export const packages = ['core', 'application', 'workflow-graph', 'delivery', 'learning', 'runtime'];

export const sourceRoots = {
  ...Object.fromEntries(packages.map(name => [name, `packages/${name}/src`])),
  cli: 'apps/cli/src',
};

export const metrics = ['lines', 'statements', 'functions', 'branches'];
