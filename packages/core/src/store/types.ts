import type { Collection, CollectionMeta, EnvironmentInput, Environment, FolderItem, LocalState, RequestDef, RequestItem, SavedExample } from '../types.js';
import type { LocalStatePatch } from '../local-state.js';

/**
 * Something that changed in the workspace. FileStore emits these when files
 * change on disk (another editor, git checkout, a teammate's sync later); the
 * UI reacts to them the same way whatever caused the change.
 */
export type StoreEvent =
  | { type: 'collection.updated' }
  | { type: 'request.updated'; path: string; id?: string }
  | { type: 'request.deleted'; path: string; id?: string }
  | { type: 'folder.updated'; path: string; id?: string }
  | { type: 'folder.deleted'; path: string; id?: string }
  | { type: 'env.updated'; path: string; id?: string }
  | { type: 'env.deleted'; path: string; id?: string }
  | { type: 'example.updated'; path: string }
  | { type: 'example.deleted'; path: string }
  | { type: 'local.updated' };

export type StoreEventType = StoreEvent['type'];

/**
 * The only way the UI and runner change a workspace. The MVP has one
 * implementation (FileStore, YAML on disk); a RemoteStore can sit behind the
 * same interface later.
 */
export interface WorkspaceStore {
  open(root: string): Promise<Collection>;
  saveRequest(item: RequestItem): Promise<void>;
  // The next four go beyond the MVP spec's interface: the app needs them, and a
  // RemoteStore will too, so they live here rather than in app code.
  /** Creates a request with a fresh id in a folder ('' for the root), under a free file name. */
  createRequest(folderPath: string, def: RequestDef): Promise<RequestItem>;
  /** Copies a request next to the original, with a new id. */
  duplicateRequest(id: string): Promise<RequestItem>;
  /** Creates a folder with a fresh id. */
  createFolder(parentPath: string, name: string): Promise<FolderItem>;
  /** Renames a request or folder: its display name and its file or directory. The id is kept. Returns the new path. */
  renameItem(id: string, newName: string): Promise<string>;
  /** Moves a request or folder into another folder ('' for the root). Its id never changes. */
  moveItem(id: string, newParentPath: string): Promise<void>;
  deleteItem(id: string): Promise<void>;
  saveFolder(folder: FolderItem): Promise<void>;
  saveEnvironment(env: EnvironmentInput): Promise<Environment>;
  deleteEnvironment(id: string): Promise<void>;
  saveCollectionMeta(meta: CollectionMeta): Promise<void>;
  /** `opts.raw` is the body as received; binary bodies are written from it byte for byte. Returns the example id. */
  saveExample(requestId: string, ex: SavedExample, opts?: { raw?: Uint8Array }): Promise<string>;
  getExample(requestId: string, exampleId: string): Promise<SavedExample>;
  deleteExample(requestId: string, exampleId: string): Promise<void>;
  getLocalState(): Promise<LocalState>;
  setLocalState(patch: LocalStatePatch): Promise<LocalState>;
  /** Subscribe to one event type, or '*' for all. Returns an unsubscribe function. */
  on(event: StoreEventType | '*', cb: (e: StoreEvent) => void): () => void;
}
