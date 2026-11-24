import { useEffect, useState, type ReactNode } from 'react';
import type { Collection, CollectionItem, GitFileState } from '@apitest/core';
import { GIT_MARK } from './GitDialog';
import { METHOD_CLASS, parentPath, storageGet, storageSet } from '../lib/util';

export type TreeAction =
  | { type: 'newRequest'; folder: string }
  | { type: 'newFolder'; parent: string }
  | { type: 'rename'; path: string; name: string }
  | { type: 'duplicate'; path: string }
  | { type: 'delete'; path: string; name: string; isFolder: boolean }
  | { type: 'move'; path: string; name: string; isFolder: boolean }
  | { type: 'moveTo'; path: string; target: string }
  | { type: 'run'; folder: string }
  | { type: 'export'; folder: string }
  /** Auth and scripts of a folder, or of the collection ('' ). */
  | { type: 'settings'; folder: string }
  | { type: 'openExample'; requestId: string; requestName: string; exampleId: string };

interface Props {
  collection: Collection;
  selectedPath: string | null;
  /** Paths of requests with unsaved changes in an open tab. */
  dirtyPaths: Set<string>;
  onSelect: (path: string) => void;
  onAction: (a: TreeAction) => void;
  /** Opens a folder's page ('' = the collection's page). */
  onOpenPage: (folderPath: string) => void;
  /** Requests someone else is editing (shared collection): request id → their name. */
  lockedBy?: Record<string, string>;
  /** Request id → the others viewing it (M12 presence). */
  viewedBy?: Record<string, string[]>;
  /** Everyone else who has the collection open (M12). */
  here?: string[];
  /** Opens the Share dialog for the collection (M11c). */
  onShare: () => void;
  /** Shared in a workspace: its name (shown on the Share button). */
  sharedIn?: string;
  /** M9: the collection's git state, when it is in a repository: path → state for changed files. */
  git?: { branch?: string; ahead: number; behind: number; changed: number; files: Record<string, GitFileState> };
  onGit?: () => void;
  /** Below the tree: the Shared list (M11c). */
  footer?: ReactNode;
}

interface Menu {
  x: number;
  y: number;
  item: CollectionItem | null;
}

const DRAG_TYPE = 'application/x-apitest-path';

/** Can `path` be dropped into folder `target` ('' = root)? */
function canDrop(path: string, isFolder: boolean, target: string): boolean {
  if (parentPath(path) === target) return false; // already there
  if (isFolder && (target === path || target.startsWith(path + '/'))) return false; // into itself
  return true;
}

export function Sidebar({ collection, selectedPath, dirtyPaths, onSelect, onAction, onOpenPage, lockedBy, viewedBy, here, onShare, sharedIn, git, onGit, footer }: Props) {
  const storeKey = `collapsed:${collection.root}`;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(JSON.parse(storageGet(storeKey) ?? '[]')));
  const [menu, setMenu] = useState<Menu | null>(null);
  const [dragging, setDragging] = useState<{ path: string; isFolder: boolean } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  useEffect(() => storageSet(storeKey, JSON.stringify([...collapsed])), [collapsed, storeKey]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
    };
  }, [menu]);

  const toggle = (path: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(path)) n.delete(path);
      else n.add(path);
      return n;
    });

  const openMenu = (e: React.MouseEvent, item: CollectionItem | null) => {
    e.preventDefault();
    e.stopPropagation();
    // Keep the menu on screen near the bottom and right edges.
    setMenu({ x: Math.min(e.clientX, window.innerWidth - 200), y: Math.min(e.clientY, window.innerHeight - 230), item });
  };

  // ----- drag and drop -----

  const dragProps = (it: CollectionItem) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, it.path);
      e.dataTransfer.effectAllowed = 'move';
      setDragging({ path: it.path, isFolder: it.kind === 'folder' });
    },
    onDragEnd: () => {
      setDragging(null);
      setDropTarget(null);
    },
  });

  const dropProps = (target: string) => ({
    onDragOver: (e: React.DragEvent) => {
      if (!dragging || !canDrop(dragging.path, dragging.isFolder, target)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'move';
      setDropTarget(target);
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) setDropTarget((t) => (t === target ? null : t));
    },
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const path = e.dataTransfer.getData(DRAG_TYPE);
      setDropTarget(null);
      setDragging(null);
      if (path && dragging && canDrop(path, dragging.isFolder, target)) onAction({ type: 'moveTo', path, target });
    },
  });

  const render = (items: CollectionItem[], depth: number) =>
    items.map((it) => {
      const pad = { paddingLeft: 8 + depth * 14 };
      if (it.kind === 'folder') {
        const open = !collapsed.has(it.path);
        return (
          <li key={it.id} {...dropProps(it.path)} className={dropTarget === it.path ? 'drop-target' : ''}>
            <div
              className={`tree-row folder ${selectedPath === it.path ? 'selected' : ''}`}
              style={pad}
              onClick={() => {
                // The row opens the folder's page (and shows what is inside); the chevron only folds.
                if (!open) toggle(it.path);
                onOpenPage(it.path);
              }}
              onContextMenu={(e) => openMenu(e, it)}
              title={it.path}
              {...dragProps(it)}
            >
              <span
                className="chevron"
                role="button"
                aria-label={open ? 'Collapse' : 'Expand'}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(it.path);
                }}
              >
                {open ? '▾' : '▸'}
              </span>
              <span className="tree-name">{it.name}</span>
              {dirtyPaths.has(it.path) && <span className="dirty-dot" title="Unsaved changes" />}
              <button className="icon-btn row-menu" onClick={(e) => openMenu(e, it)} title="More">
                ⋯
              </button>
            </div>
            {open && <ul>{render(it.items, depth + 1)}</ul>}
          </li>
        );
      }
      const r = it.request;
      return (
        <li key={r.id ?? it.path}>
          <div
            className={`tree-row request ${selectedPath === it.path ? 'selected' : ''}`}
            style={pad}
            onClick={() => onSelect(it.path)}
            onContextMenu={(e) => openMenu(e, it)}
            title={it.path}
            {...dragProps(it)}
          >
            <span className={`method-tag ${METHOD_CLASS[r.method]}`}>{r.method === 'DELETE' ? 'DEL' : r.method}</span>
            <span className="tree-name">{r.name}</span>
            {r.id && lockedBy?.[r.id] && (
              <span className="lock-tag" title={`${lockedBy[r.id]} is editing this request`}>
                🔒 {lockedBy[r.id]}
              </span>
            )}
            {git?.files[it.path] && (
              <span className={`git-mark git-${git.files[it.path]}`} title={`git: ${GIT_MARK[git.files[it.path]].label}`}>
                {GIT_MARK[git.files[it.path]].letter}
              </span>
            )}
            {r.id && viewedBy?.[r.id] && <Faces names={viewedBy[r.id]} verb="viewing this request" />}
            {dirtyPaths.has(it.path) && <span className="dirty-dot" title="Unsaved changes" />}
            {it.examples?.length ? (
              <button
                className="icon-btn ex-toggle"
                title={`${it.examples.length} saved example${it.examples.length === 1 ? '' : 's'}`}
                onClick={(e) => {
                  e.stopPropagation();
                  toggle(`ex:${r.id}`);
                }}
              >
                {collapsed.has(`ex:${r.id}`) ? '▸' : '▾'} {it.examples.length}
              </button>
            ) : null}
            <button className="icon-btn row-menu" onClick={(e) => openMenu(e, it)} title="More">
              ⋯
            </button>
          </div>
          {it.examples?.length && !collapsed.has(`ex:${r.id}`) ? (
            <ul className="examples">
              {it.examples.map((ex) => (
                <li key={ex.id}>
                  <div
                    className="tree-row example"
                    style={{ paddingLeft: 8 + (depth + 1) * 14 }}
                    title={`Saved example${ex.savedAt ? ` · ${new Date(ex.savedAt).toLocaleString()}` : ''}`}
                    onClick={() => onAction({ type: 'openExample', requestId: r.id!, requestName: r.name, exampleId: ex.id })}
                  >
                    <span className={`ex-status ${ex.status && ex.status < 300 ? 'status-ok' : ex.status && ex.status < 400 ? 'status-redirect' : 'status-err'}`}>
                      {ex.status ?? '?'}
                    </span>
                    <span className="tree-name">{ex.name}</span>
                  </div>
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      );
    });

  const menuItems = (item: CollectionItem | null): [string, () => void][] => {
    if (!item) {
      return [
        ['New request', () => onAction({ type: 'newRequest', folder: '' })],
        ['New folder', () => onAction({ type: 'newFolder', parent: '' })],
        ['Share…', onShare],
        ['Run collection', () => onAction({ type: 'run', folder: '' })],
        ['Export collection…', () => onAction({ type: 'export', folder: '' })],
        ['Collection variables, auth and scripts…', () => onAction({ type: 'settings', folder: '' })],
      ];
    }
    if (item.kind === 'folder') {
      return [
        ['New request', () => onAction({ type: 'newRequest', folder: item.path })],
        ['New folder', () => onAction({ type: 'newFolder', parent: item.path })],
        ['Run folder', () => onAction({ type: 'run', folder: item.path })],
        ['Rename…', () => onAction({ type: 'rename', path: item.path, name: item.name })],
        ['Move to…', () => onAction({ type: 'move', path: item.path, name: item.name, isFolder: true })],
        ['Export folder…', () => onAction({ type: 'export', folder: item.path })],
        ['Variables, auth and scripts…', () => onAction({ type: 'settings', folder: item.path })],
        ['Delete', () => onAction({ type: 'delete', path: item.path, name: item.name, isFolder: true })],
      ];
    }
    return [
      ['Open', () => onSelect(item.path)],
      ['Rename…', () => onAction({ type: 'rename', path: item.path, name: item.request.name })],
      ['Duplicate', () => onAction({ type: 'duplicate', path: item.path })],
      ['Move to…', () => onAction({ type: 'move', path: item.path, name: item.request.name, isFolder: false })],
      ['Delete', () => onAction({ type: 'delete', path: item.path, name: item.request.name, isFolder: false })],
    ];
  };

  return (
    <aside className="sidebar" onContextMenu={(e) => openMenu(e, null)}>
      <div className="sidebar-header">
        <button
          className={`collection-name ${selectedPath === '' ? 'selected' : ''}`}
          title={collection.root}
          data-hint="Open the collection's variables, auth and scripts"
          onClick={() => onOpenPage('')}
        >
          {collection.name}
          {dirtyPaths.has('') && <span className="dirty-dot" title="Unsaved changes" />}
        </button>
        {here && here.length > 0 && <Faces names={here} verb="in this collection" />}
        <button className={`share-btn ${sharedIn ? 'shared' : ''}`} onClick={onShare} title={sharedIn ? `Shared in ${sharedIn}: invite people` : 'Share this collection with your team'}>
          {sharedIn ? '☁ Share' : 'Share'}
        </button>
        <button className="icon-btn" title="New request (Ctrl+N)" onClick={() => onAction({ type: 'newRequest', folder: '' })}>
          +
        </button>
        <button className="icon-btn" title="More" onClick={(e) => openMenu(e, null)}>
          ⋯
        </button>
      </div>
      {git && (
        <button className="git-line" onClick={onGit} title="Git: changed files and the commit check">
          <span>⎇ {git.branch ?? 'detached'}</span>
          {git.ahead > 0 && <span title="Commits to push">↑{git.ahead}</span>}
          {git.behind > 0 && <span title="Commits to pull">↓{git.behind}</span>}
          <span className="grow" />
          <span className={git.changed ? 'git-changed' : 'muted'}>{git.changed ? `${git.changed} changed` : 'no changes'}</span>
        </button>
      )}
      {collection.errors.length > 0 && (
        <div className="load-errors">
          {collection.errors.map((e) => (
            <div key={e.path} title={e.message}>
              ⚠ {e.path}: {e.message}
            </div>
          ))}
        </div>
      )}
      <ul className={`tree ${dropTarget === '' ? 'drop-target' : ''}`} {...dropProps('')}>
        {render(collection.items, 0)}
      </ul>
      {collection.items.length === 0 && <p className="muted pad">No requests yet. Click + to add one.</p>}
      {dragging && parentPath(dragging.path) !== '' && (
        <div className={`root-drop ${dropTarget === '' ? 'drop-target' : ''}`} {...dropProps('')}>
          Drop here to move to the collection root
        </div>
      )}
      {footer}
      {menu && (
        <div className="context-menu" style={{ left: menu.x, top: menu.y }} onClick={(e) => e.stopPropagation()}>
          {menuItems(menu.item).map(([label, fn]) => (
            <button
              key={label}
              onClick={() => {
                setMenu(null);
                fn();
              }}
            >
              {label}
            </button>
          ))}
        </div>
      )}
    </aside>
  );
}

/** Initials of people (M12 presence), with their names on hover. */
export function Faces({ names, verb }: { names: string[]; verb: string }) {
  const shown = names.slice(0, 3);
  const label = `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} ${verb}`;
  return (
    <span className="faces" title={label} aria-label={label}>
      {shown.map((n) => (
        <span key={n} className="face">
          {n.trim().slice(0, 1).toUpperCase()}
        </span>
      ))}
      {names.length > shown.length && <span className="face more">+{names.length - shown.length}</span>}
    </span>
  );
}
