import type {
  ProviderOperationOptions,
  RepositoryCheckoutRequest,
  RepositoryCleanupResult,
  RepositoryPrepareRequest,
  RepositoryProvider,
  RepositoryPublication,
  RepositoryPublishRequest,
  RepositoryRef,
  RepositorySnapshot,
  RepositoryWorkspace,
  RepositoryWorkspaceRequest,
} from '../../../plugin-sdk/capabilities.js';
import { checkAbort, executeCommand, type CommandExecutor } from '../dependencies.js';
import {
  MountedRepositoryLifecycle,
  requireLifecycle,
  type ConfiguredRepositoryLifecycle,
  type MountedLifecycleOptions,
} from './lifecycle.js';
import {
  runRepositoryCommand,
  SNAPSHOT_ONLY,
  validateBranch,
  validateRemoteUrl,
  validateSnapshot,
} from './validation.js';

export interface SpecialGitBackendProviderOptions extends MountedLifecycleOptions {
  /** Backend executable implementing `snapshot --json <repository> [--ref <ref>]`. */
  readonly backend: string;
  /** Defaults to the real process via {@link executeCommand}. */
  readonly executor?: CommandExecutor;
}

/**
 * Snapshots through a specialised git backend command that answers with a JSON
 * snapshot document. The backend command itself is injected so this stays
 * offline and deterministic under test.
 */
export class SpecialGitBackendProvider implements RepositoryProvider {
  readonly id = 'special-git-backend';
  readonly capabilities: RepositoryProvider['capabilities'];
  private readonly lifecycle?: ConfiguredRepositoryLifecycle;
  readonly withLifecycleLease?: RepositoryProvider['withLifecycleLease'];
  private readonly executor: CommandExecutor;

  constructor(private readonly options: SpecialGitBackendProviderOptions) {
    this.executor = options.executor ?? executeCommand;
    const configured = new MountedRepositoryLifecycle(options, async (operation, input, workspace, operationOptions) => {
      checkAbort(operationOptions);
      const result = await runRepositoryCommand(this.executor, { command: this.options.backend, args: [operation, '--json'],
        input: JSON.stringify({ ...input, ...(workspace ? { repository: workspace.repository, workspaceId: workspace.id } : {}) }),
        signal: operationOptions?.signal, deadlineAt: operationOptions?.deadlineAt }, 'special git backend lifecycle command failed');
      checkAbort(operationOptions);
      try { return JSON.parse(result.stdout) as unknown; } catch { throw new Error('special git backend returned invalid JSON'); }
    });
    this.lifecycle = configured.lifecycle;
    this.withLifecycleLease = configured.withLifecycleLease;
    this.capabilities = this.lifecycle?.capabilities ?? SNAPSHOT_ONLY;
  }

  async snapshot(repository: RepositoryRef, options?: ProviderOperationOptions): Promise<RepositorySnapshot> {
    checkAbort(options);
    // A backend repository may be an absolute local path or a remote URL; it is
    // passed as one argv element, so reject option injection, control bytes and
    // traversal while keeping the original path/URL contract. Lifecycle
    // identifiers themselves are validated separately.
    if (!repository.url || repository.url.startsWith('-') || repository.url.length > 4096
      || /[\0\r\n]/.test(repository.url)) {
      throw new Error('invalid backend repository identifier');
    }
    if (repository.ref?.startsWith('-')) throw new Error('invalid backend repository ref');
    if (repository.url.includes('://')) validateRemoteUrl(repository.url);
    else if (/%2e/i.test(repository.url) || repository.url.split('/').some(segment => segment === '.' || segment === '..')) {
      throw new Error('invalid backend repository identifier');
    }
    if (repository.ref !== undefined) validateBranch(repository.ref);
    const args = ['snapshot', '--json', repository.url];
    if (repository.ref) args.push('--ref', repository.ref);
    const result = await runRepositoryCommand(this.executor, { command: this.options.backend, args, signal: options?.signal,
      deadlineAt: options?.deadlineAt }, 'special git backend snapshot command failed');
    checkAbort(options);
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.stdout) as unknown;
    } catch {
      throw new Error('special git backend returned invalid JSON');
    }
    return validateSnapshot(parsed);
  }

  async prepare(request: RepositoryPrepareRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return requireLifecycle(this.lifecycle).prepare(request, options);
  }

  async checkout(request: RepositoryCheckoutRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return requireLifecycle(this.lifecycle).checkout(request, options);
  }

  async publish(request: RepositoryPublishRequest, options?: ProviderOperationOptions): Promise<RepositoryPublication> {
    return requireLifecycle(this.lifecycle).publish(request, options);
  }

  async cleanup(request: RepositoryWorkspaceRequest, options?: ProviderOperationOptions): Promise<RepositoryCleanupResult> {
    return requireLifecycle(this.lifecycle).cleanup(request, options);
  }
}
