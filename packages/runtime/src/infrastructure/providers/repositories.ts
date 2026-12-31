export {
  isNativeRepositoryWorkspaceLease,
  RepositoryPreparationCleanupError,
  type LocalRepositoryConfig,
} from './repositories/validation.js';
export { type RepositoryLifecycleConfig } from './repositories/lifecycle.js';
export {
  MultiRepositoryProvider,
  type MultiRepositoryProviderOptions,
} from './repositories/multi-repository.js';
export {
  RemoteWorkspaceProvider,
  type RemoteWorkspaceProviderOptions,
} from './repositories/remote-workspace.js';
export {
  SpecialGitBackendProvider,
  type SpecialGitBackendProviderOptions,
} from './repositories/special-git-backend.js';
