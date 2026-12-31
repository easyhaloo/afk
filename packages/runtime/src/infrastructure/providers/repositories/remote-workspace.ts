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
import { resolveOperationCredential, validateOperationCredential, type OperationSecret } from '../operation-secret.js';
import { checkAbort, requestHttp, type FetchTransport } from '../dependencies.js';
import {
  MountedRepositoryLifecycle,
  requireLifecycle,
  type ConfiguredRepositoryLifecycle,
  type MountedLifecycleOptions,
} from './lifecycle.js';
import { assertCurrentWorkspace, SNAPSHOT_ONLY, validateSnapshot } from './validation.js';

export interface RemoteWorkspaceProviderOptions extends MountedLifecycleOptions {
  /** Base URL of the workspace API, e.g. `https://workspace.example/api`. */
  readonly baseUrl: string;
  /** Optional transport; defaults to global fetch at operation time. */
  readonly transport?: FetchTransport;
  /** Optional bearer token sent as an Authorization header. */
  readonly token?: OperationSecret;
}

/**
 * Snapshots a remote workspace through its HTTP API. `repository.url` carries
 * the workspace identifier. The JSON response is validated before it is trusted.
 */
export class RemoteWorkspaceProvider implements RepositoryProvider {
  readonly id = 'remote-workspace';
  readonly capabilities: RepositoryProvider['capabilities'];
  private readonly lifecycle?: ConfiguredRepositoryLifecycle;
  private readonly lifetime = new AbortController();
  readonly withLifecycleLease?: RepositoryProvider['withLifecycleLease'];

  constructor(private readonly options: RemoteWorkspaceProviderOptions) {
    const configured = new MountedRepositoryLifecycle(options, (operation, input, workspace, operationOptions) => {
      const repository = workspace?.repository ?? (input as RepositoryPrepareRequest).repository;
      const route = workspace ? `sessions/${encodeURIComponent(workspace.id)}/${operation}` : operation;
      return this.request(repository.url, route, operation === 'snapshot' ? undefined : input, operationOptions);
    });
    this.lifecycle = configured.lifecycle;
    this.withLifecycleLease = configured.withLifecycleLease;
    this.capabilities = this.lifecycle?.capabilities ?? SNAPSHOT_ONLY;
  }

  async snapshot(repository: RepositoryRef, options?: ProviderOperationOptions): Promise<RepositorySnapshot> {
    assertCurrentWorkspace(repository);
    return validateSnapshot(await this.request(repository.url, 'snapshot', undefined, options));
  }

  async prepare(request: RepositoryPrepareRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return this.operate(() => requireLifecycle(this.lifecycle).prepare(request, options), options);
  }

  async checkout(request: RepositoryCheckoutRequest, options?: ProviderOperationOptions): Promise<RepositoryWorkspace> {
    return this.operate(() => requireLifecycle(this.lifecycle).checkout(request, options), options);
  }

  async publish(request: RepositoryPublishRequest, options?: ProviderOperationOptions): Promise<RepositoryPublication> {
    return this.operate(() => requireLifecycle(this.lifecycle).publish(request, options), options);
  }

  async cleanup(request: RepositoryWorkspaceRequest, options?: ProviderOperationOptions): Promise<RepositoryCleanupResult> {
    return this.operate(() => requireLifecycle(this.lifecycle).cleanup(request, options), options);
  }

  dispose(): void { this.lifetime.abort(); }

  private async operate<Result>(operation: () => Promise<Result>, options?: ProviderOperationOptions): Promise<Result> {
    try { return await operation(); }
    catch (error) {
      if (this.options.token !== undefined && options?.signal?.aborted) throw new Error('Workspace request cancelled or interrupted');
      throw error;
    }
  }

  private async request(repository: string, route: string, input: unknown, options?: ProviderOperationOptions): Promise<unknown> {
    if (this.lifetime.signal.aborted || (this.options.token !== undefined && options?.signal?.aborted)) throw new Error('Operation credential unavailable');
    checkAbort(options);
    // `repository` is an encoded URL path segment, not a lifecycle identifier:
    // names such as "team/repo with space" are part of the snapshot contract.
    // Still refuse traversal, encoded dot segments and credential/URL forms.
    if (typeof repository !== 'string' || repository.length === 0 || repository.length > 512
      || /[\0\r\n]/.test(repository) || repository.includes('://') || /%2e/i.test(repository)
      || repository.split('/').some(segment => segment === '.' || segment === '..')) {
      throw new Error('invalid workspace repository identifier');
    }
    let base: URL;
    try { base = new URL(this.options.baseUrl); } catch { throw new Error('invalid workspace API base URL'); }
    if (!['https:', 'http:'].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
      throw new Error('invalid workspace API base URL');
    }
    if (this.options.token !== undefined && base.protocol !== 'https:') throw new Error('workspace bearer token requires HTTPS');
    const workspace = encodeURIComponent(repository);
    const url = `${this.options.baseUrl.replace(/\/+$/, '')}/workspaces/${workspace}/${route}`;
    const controller = new AbortController();
    const abort = () => controller.abort(new Error('Workspace request interrupted'));
    options?.signal?.addEventListener('abort', abort, { once: true });
    if (options?.signal?.aborted) abort();
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
    let deadlineAt = Math.min(Date.now() + 15_000, options?.deadlineAt ?? Infinity);
    try {
      const credential = this.options.token === undefined ? undefined : await resolveOperationCredential(this.options.token, { signal, deadlineAt });
      if (credential?.expiresAt !== undefined) deadlineAt = Math.min(deadlineAt, Date.parse(credential.expiresAt));
      checkAbort({ signal, deadlineAt });
      const response = await requestHttp(
        this.options.transport,
        url,
        {
          method: input === undefined ? 'GET' : 'POST',
          headers: { ...(credential ? { authorization: `Bearer ${credential.secret}` } : {}), ...(input === undefined ? {} : { 'content-type': 'application/json' }) },
          ...(input === undefined ? {} : { body: JSON.stringify(input) }),
        },
        { signal, deadlineAt },
      );
      const result = await this.parseJson(response);
      checkAbort({ signal, deadlineAt });
      if (credential) validateOperationCredential(credential);
      return result;
    } catch (error) {
      if (signal.aborted || deadlineAt <= Date.now()) throw new Error('Workspace request interrupted');
      throw error;
    } finally {
      options?.signal?.removeEventListener('abort', abort);
    }
  }

  private async parseJson(response: Response): Promise<unknown> {
    const text = await response.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error('workspace API returned invalid JSON');
    }
  }
}
