import './style.css';

import {
  AddPlaylistFile,
  AddPlaylistURL,
  CancelImport,
  ChannelGuide,
  ChannelIDs,
  CheckForUpdate,
  ChoosePlayer,
  CopyStreamURL,
  DeletePlaylist,
  GetSettings,
  GetTheme,
  InstallUpdate,
  ListGroups,
  ListPlaylists,
  OpenLogFolder,
  Play,
  RefreshGuide,
  RefreshPlaylist,
  RenamePlaylist,
  ReorderPlaylists,
  ResetPlayer,
  SetFavorite,
  SetLogLevel,
  SetPlaylistDisabled,
  GetPlaylistURLs,
  SetPlaylistGuide,
  SetPlaylistTitleTimeOffset,
  SetAudioLanguages,
  SetPlaylistURL,
  SetTheme,
  SetUserAgent,
} from '../wailsjs/go/main/App';
import { main } from '../wailsjs/go/models';
import { EventsOn } from '../wailsjs/runtime/runtime';
import { ChannelList } from './channel-list';
import { confirmDialog, showDialog } from './dialogs';
import {
  $,
  append,
  type Child,
  channelLogo,
  debounce,
  errorMessage,
  formatCount,
  groupLabel,
  h,
  plural,
  setSelected,
  timeAgo,
} from './dom';
import { installErrorHandlers, log, type Level } from './log';
import { showMenu } from './menu';

installErrorHandlers();

type Selection = { kind: 'all' } | { kind: 'favorites' } | { kind: 'group'; name: string };

const state = {
  playlists: [] as main.Playlist[],
  playlistId: null as number | null,
  groups: [] as main.Group[],
  selection: { kind: 'all' } as Selection,
  search: '',
  importing: false,
  showDisabled: false,
};

const LAST_PLAYLIST_KEY = 'lastPlaylistId';
const THEME_KEY = 'theme';

const ui = {
  playlists: $<HTMLUListElement>('#playlists'),
  groups: $<HTMLUListElement>('#groups'),
  search: $<HTMLInputElement>('#search'),
  title: $('#channels-title'),
  count: $('#channels-count'),
  empty: $('#empty'),
  status: $('#status'),
  cancel: $<HTMLButtonElement>('#cancel-import'),
  updateAvailable: $<HTMLButtonElement>('#update-available'),
  toasts: $('#toasts'),
  add: $<HTMLButtonElement>('#add-playlist'),
  showDisabled: $<HTMLButtonElement>('#show-disabled'),
  details: $('#channel-details'),
};

// ---------- theme ----------

const themes = ['native', 'light', 'dark'] as const;
type Theme = (typeof themes)[number];
let theme: Theme = 'native';

/** Applies a theme to the page; Go applies it to the window. */
const applyTheme = (value: string | null): void => {
  theme = themes.find((t) => t === value) ?? 'native';
  if (theme === 'native') delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
};

/** Remembers the theme for the first paint of the next start. */
const rememberTheme = (): void => {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage is a convenience only.
  }
};

const loadTheme = async (): Promise<void> => {
  try {
    applyTheme(await GetTheme());
  } catch {
    // The database failed to open; start() reports it.
    return;
  }
  rememberTheme();
};

// The saved theme comes from Go a moment later. Applying the last one seen
// now avoids painting the system theme first.
try {
  applyTheme(localStorage.getItem(THEME_KEY));
} catch {
  // ignore
}

// ---------- feedback ----------

const toast = (message: string, kind: 'error' | 'info' = 'error'): void => {
  const el = h('div', { class: `toast ${kind}`, role: kind === 'error' ? 'alert' : 'status' }, message);
  el.addEventListener('click', () => el.remove());
  ui.toasts.append(el);
  setTimeout(() => el.remove(), kind === 'error' ? 9000 : 4000);
};

const fail = (error: unknown): void => toast(errorMessage(error));

/** Wraps an async handler so that a rejection is shown as a toast. */
const guard =
  <A extends unknown[]>(fn: (...args: A) => Promise<void>) =>
  async (...args: A): Promise<void> => {
    try {
      await fn(...args);
    } catch (error) {
      fail(error);
    }
  };

const setStatus = (text: string): void => {
  ui.status.textContent = text;
};

// ---------- channel list ----------

const play = guard(async (channel: main.Channel) => {
  const player = await Play(channel.id);
  setStatus(`Opened “${channel.name}” in ${player}`);
});

const toggleFavorite = guard(async (channel: main.Channel) => {
  await SetFavorite(channel.id, !channel.favorite);
  if (state.selection.kind === 'favorites') {
    await loadChannels({ keepScroll: true });
  } else {
    list.update(main.Channel.createFrom({ ...channel, favorite: !channel.favorite }));
  }
});

// The URL itself is copied by Go and never shown here: it often contains
// the provider credentials.
const copyURL = guard(async (channel: main.Channel) => {
  await CopyStreamURL(channel.id);
  setStatus(`Copied the stream URL of “${channel.name}”`);
});

const modKey = /Mac/.test(navigator.userAgent) ? '⌘' : 'Ctrl+';

const list = new ChannelList($('#channels'), {
  onPlay: play,
  onToggleFavorite: toggleFavorite,
  onCopyURL: copyURL,
  onContextMenu: (channel, x, y) =>
    showMenu(x, y, [
      { label: 'Play', shortcut: 'Enter', action: () => void play(channel) },
      { label: 'Copy stream URL', shortcut: `${modKey}C`, action: () => void copyURL(channel) },
      {
        label: channel.favorite ? 'Remove from favorites' : 'Add to favorites',
        shortcut: 'F',
        action: () => void toggleFavorite(channel),
      },
    ]),
  onSelect: (channel) => showDetails(channel),
  onError: fail,
});

// ---------- selected channel details ----------

const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
const time = (unixSeconds: number): string => clock.format(unixSeconds * 1000);

let detailsChannel: main.Channel | undefined;

/** Shows the selected channel with what is on now and next. */
const showDetails = (channel: main.Channel | undefined): void => {
  detailsChannel = channel;
  ui.details.hidden = !channel;
  if (!channel) return;
  renderDetails(channel, null);
  void loadDetails(channel);
};

// Debounced: holding an arrow key selects many channels in a row.
const loadDetails = debounce(async (channel: main.Channel): Promise<void> => {
  try {
    const programmes = await ChannelGuide(channel.id);
    if (channel === detailsChannel) renderDetails(channel, programmes);
  } catch (error) {
    if (channel === detailsChannel) renderDetails(channel, []);
    fail(error);
  }
}, 150);

const renderDetails = (channel: main.Channel, programmes: main.Programme[] | null): void => {
  const now = Date.now() / 1000;
  const [first, ...rest] = programmes ?? [];
  const current = first && first.start <= now ? first : undefined;
  const next = current ? rest : (programmes ?? []);
  const playlist = state.playlists.find((p) => p.id === state.playlistId);
  let info: Child[];
  if (programmes === null) {
    info = [h('div', { class: 'muted' }, channel.now?.title ?? '…')];
  } else if (programmes.length === 0) {
    info = [
      h(
        'div',
        { class: 'muted' },
        playlist?.guideSource
          ? 'No program information for this channel.'
          : 'No program guide. Add an EPG URL with ✎ on the playlist.',
      ),
    ];
  } else {
    info = [
      current &&
        h(
          'div',
          { class: 'details-now' },
          h('span', { class: 'programme-time' }, `${time(current.start)}–${time(current.stop)}`),
          h('span', { class: 'programme-title', title: current.title }, current.title),
          h('progress', {
            max: current.stop - current.start,
            value: now - current.start,
            title: `${Math.max(1, Math.round((current.stop - now) / 60))} min left`,
          }),
        ),
      current?.description && h('p', { class: 'details-description', title: current.description }, current.description),
      next.length > 0 &&
        h(
          'div',
          { class: 'details-next' },
          ...next.map((p) => h('span', { title: p.title }, `${time(p.start)} ${p.title}`)),
        ),
    ];
  }
  ui.details.replaceChildren();
  append(
    ui.details,
    channelLogo(channel, 'details-logo'),
    h('div', { class: 'details-title', title: channel.name }, channel.name),
    ...info,
  );
};

// Programmes end: refresh what is shown every minute.
setInterval(() => {
  if (document.hidden) return;
  list.reloadIfEnded();
  if (detailsChannel) void loadDetails(detailsChannel);
}, 60_000);

const selectionLabel = (s: Selection): string =>
  s.kind === 'all' ? 'All channels' : s.kind === 'favorites' ? 'Favorites' : groupLabel(s.name);

const loadChannels = async ({ keepScroll = false } = {}): Promise<void> => {
  const playlistId = state.playlistId;
  if (playlistId === null) {
    list.setIds([]);
    renderEmpty();
    return;
  }
  const { selection, search } = state;
  const ids = await ChannelIDs({
    playlistId,
    allGroups: selection.kind !== 'group',
    group: selection.kind === 'group' ? selection.name : '',
    favoritesOnly: selection.kind === 'favorites',
    search,
  });
  // Ignore responses that arrive after the user moved on.
  if (playlistId !== state.playlistId || selection !== state.selection || search !== state.search) return;
  list.setIds(ids, { showGroup: selection.kind !== 'group', keepScroll });
  ui.title.textContent = search ? `${selectionLabel(selection)} · “${search}”` : selectionLabel(selection);
  ui.count.textContent = plural(ids.length, 'channel');
  renderEmpty();
};

const renderEmpty = (): void => {
  const reason =
    state.playlists.length === 0
      ? h(
          'div',
          null,
          h('p', null, 'No playlists yet.'),
          h('button', { class: 'primary', type: 'button', onclick: () => void addPlaylist() }, 'Add your first playlist'),
        )
      : state.playlistId === null
        ? firstEnabled()
          ? 'Select a playlist.'
          : 'All playlists are disabled.'
        : list.size > 0
          ? null
          : state.search
            ? `No channels match “${state.search}”.`
            : state.selection.kind === 'favorites'
              ? 'No favorites yet. Press F or click ☆ on a channel to add one.'
              : 'This group is empty.';
  ui.empty.hidden = reason === null;
  ui.empty.replaceChildren(...(reason === null ? [] : [reason]));
};

/** A selectable listbox option with a roving tabindex. */
const listItem = (selected: boolean, extraClass: string, onActivate: () => void, ...children: Child[]): HTMLLIElement => {
  const li = h(
    'li',
    {
      class: `list-item ${extraClass}`,
      role: 'option',
      onclick: onActivate,
      onkeydown: (e: KeyboardEvent) => e.key === 'Enter' && onActivate(),
    },
    ...children,
  );
  setSelected(li, selected, true);
  return li;
};

// ---------- groups ----------

const selectionKey = (s: Selection): string => (s.kind === 'group' ? `group:${s.name}` : s.kind);

const renderGroups = (): void => {
  if (state.playlistId === null) {
    ui.groups.replaceChildren();
    return;
  }
  const total = state.groups.reduce((sum, g) => sum + g.count, 0);
  const current = selectionKey(state.selection);
  const item = (selection: Selection, label: string, count?: number, extraClass = '') => {
    const key = selectionKey(selection);
    const li = listItem(
      key === current,
      extraClass,
      () => void selectGroup(selection),
      h('span', { class: 'item-name', title: label }, label),
      count !== undefined && h('span', { class: 'item-count' }, formatCount(count)),
    );
    li.dataset.key = key;
    return li;
  };
  ui.groups.replaceChildren(
    item({ kind: 'all' }, 'All channels', total, 'special'),
    item({ kind: 'favorites' }, '★ Favorites', undefined, 'special'),
    h('li', { class: 'separator', role: 'presentation' }),
    ...state.groups.map((g) => item({ kind: 'group', name: g.name }, groupLabel(g.name), g.count)),
  );
};

const selectGroup = guard(async (selection: Selection) => {
  state.selection = selection;
  // Restyle rather than rebuild: a big provider can have thousands of groups.
  const current = selectionKey(selection);
  for (const li of ui.groups.querySelectorAll<HTMLElement>('li[data-key]')) {
    setSelected(li, li.dataset.key === current, true);
  }
  await loadChannels();
});

// ---------- playlists ----------

const firstEnabled = (): main.Playlist | undefined => state.playlists.find((p) => !p.disabled);

const renderPlaylists = (): void => {
  const disabled = state.playlists.filter((p) => p.disabled).length;
  ui.playlists.replaceChildren(
    ...state.playlists.filter((p) => state.showDisabled || !p.disabled).map(playlistItem),
  );
  ui.showDisabled.hidden = disabled === 0;
  ui.showDisabled.textContent = state.showDisabled ? 'Hide disabled' : `Show ${formatCount(disabled)} disabled`;
};

const playlistItem = (p: main.Playlist): HTMLLIElement => {
  const meta = `${plural(p.channelCount, 'channel')} · ${p.sourceType === 'url' ? 'updated' : 'loaded'} ${timeAgo(p.lastRefreshedAt)}`;
  const li = listItem(
    p.id === state.playlistId,
    p.disabled ? 'playlist disabled' : 'playlist',
    () => !p.disabled && void selectPlaylist(p.id),
    h(
      'div',
      { class: 'playlist-text' },
      h('span', { class: 'item-name', title: p.name }, p.name),
      h('span', { class: 'item-meta', title: p.source }, p.disabled ? `Disabled · ${meta}` : meta),
    ),
    h(
      'span',
      { class: 'item-actions' },
      // Editing may download the playlist or its guide: enable it first.
      !p.disabled && iconButton('↻', 'Refresh', () => refreshPlaylist(p)),
      !p.disabled && iconButton('✎', 'Edit', () => editPlaylist(p)),
      p.disabled
        ? iconButton('✓', 'Enable', () => setPlaylistDisabled(p, false))
        : iconButton('⊘', 'Disable', () => setPlaylistDisabled(p, true)),
      iconButton('✕', 'Delete', () => deletePlaylist(p)),
    ),
  );
  li.dataset.id = String(p.id);
  li.draggable = true;
  return li;
};

// ---------- playlist order ----------

/** Moves playlist id next to target, before or after it, and saves the order. */
const movePlaylist = guard(async (id: number, target: number, after: boolean) => {
  if (id === target) return;
  const rest = state.playlists.filter((p) => p.id !== id);
  const moved = state.playlists.find((p) => p.id === id);
  const i = rest.findIndex((p) => p.id === target);
  if (!moved || i < 0) return;
  rest.splice(after ? i + 1 : i, 0, moved);
  state.playlists = rest;
  renderPlaylists();
  ui.playlists.querySelector<HTMLElement>(`li[data-id="${id}"]`)?.focus();
  try {
    await ReorderPlaylists(rest.map((p) => p.id));
  } catch (error) {
    await loadPlaylists();
    throw error;
  }
});

/** The playlist row an event happened in, with its playlist's ID. */
const playlistRow = (e: Event): { li: HTMLElement; id: number } | null => {
  const li = (e.target as HTMLElement).closest<HTMLElement>('li[data-id]');
  return li && { li, id: Number(li.dataset.id) };
};

let dragged: number | null = null;

const clearDropMarks = (): void => {
  for (const li of ui.playlists.querySelectorAll('.drop-before, .drop-after')) {
    li.classList.remove('drop-before', 'drop-after');
  }
};

// Drops in the lower half of a row land after it.
const dropsAfter = (e: DragEvent, li: HTMLElement): boolean => {
  const { top, height } = li.getBoundingClientRect();
  return e.clientY > top + height / 2;
};

ui.playlists.addEventListener('dragstart', (e) => {
  dragged = playlistRow(e)?.id ?? null;
  if (dragged === null || !e.dataTransfer) return;
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', ''); // some engines only drag with data set
  (e.target as HTMLElement).classList.add('dragging');
});
ui.playlists.addEventListener('dragover', (e) => {
  const row = playlistRow(e);
  if (dragged === null || !row) return;
  e.preventDefault();
  clearDropMarks();
  if (row.id !== dragged) row.li.classList.add(dropsAfter(e, row.li) ? 'drop-after' : 'drop-before');
});
ui.playlists.addEventListener('dragleave', (e) => {
  if (!ui.playlists.contains(e.relatedTarget as Node)) clearDropMarks();
});
ui.playlists.addEventListener('drop', (e) => {
  const row = playlistRow(e);
  if (dragged === null || !row) return;
  e.preventDefault();
  void movePlaylist(dragged, row.id, dropsAfter(e, row.li));
});
ui.playlists.addEventListener('dragend', () => {
  dragged = null;
  clearDropMarks();
  ui.playlists.querySelector('.dragging')?.classList.remove('dragging');
});

// Alt+Up/Down moves the focused playlist past its visible neighbour.
ui.playlists.addEventListener('keydown', (e) => {
  if (!e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
  const row = playlistRow(e);
  const up = e.key === 'ArrowUp';
  const neighbour = (up ? row?.li.previousElementSibling : row?.li.nextElementSibling) as HTMLElement | null;
  if (!row || !neighbour?.dataset.id) return;
  e.preventDefault();
  void movePlaylist(row.id, Number(neighbour.dataset.id), !up);
});

const iconButton = (icon: string, label: string, action: () => Promise<void>): HTMLButtonElement =>
  h(
    'button',
    {
      class: 'icon',
      type: 'button',
      title: label,
      'aria-label': label,
      onclick: (e: Event) => {
        e.stopPropagation();
        void action();
      },
    },
    icon,
  );

const loadPlaylists = async (): Promise<void> => {
  state.playlists = await ListPlaylists();
  if (!state.playlists.some((p) => p.disabled)) state.showDisabled = false;
  renderPlaylists();
};

const selectPlaylist = guard(async (id: number | null) => {
  state.playlistId = id;
  state.selection = { kind: 'all' };
  state.groups = [];
  ui.search.disabled = id === null;
  try {
    if (id === null) localStorage.removeItem(LAST_PLAYLIST_KEY);
    else localStorage.setItem(LAST_PLAYLIST_KEY, String(id));
  } catch {
    // Storage is a convenience only.
  }
  renderPlaylists();
  // Groups and channel IDs are independent full-playlist queries.
  const [groups] = await Promise.all([id === null ? [] : ListGroups(id), loadChannels()]);
  if (id !== state.playlistId) return; // the user moved on
  state.groups = groups;
  renderGroups();
});

// ---------- program guide ----------

const refreshGuide = async (p: main.Playlist): Promise<void> => {
  const result = await runImport(() => RefreshGuide(p.id));
  if (!result) return;
  setStatus(
    `Updated the program guide of “${p.name}”: ${plural(result.programmes, 'programme')} ` +
      `for ${plural(result.channels, 'channel')}`,
  );
  await reloadGuide(p.id);
};

/** Shows the new guide of playlist id. */
const reloadGuide = async (id: number): Promise<void> => {
  await loadPlaylists();
  if (state.playlistId === id) {
    list.reload();
    showDetails(detailsChannel);
  }
};

// ---------- imports ----------

/** An ImportEvent (importguard.go): an import started or ended in the app. */
interface ImportState {
  running: boolean;
  op: string;
  playlistId: number;
}

const importLabel = (s: ImportState): [label: string, unit: string] => {
  const name = state.playlists.find((x) => x.id === s.playlistId)?.name ?? '';
  switch (s.op) {
    case 'add_playlist':
      return ['Importing playlist', 'channel'];
    case 'set_playlist_url':
      return [`Importing “${name}” from the new URL`, 'channel'];
    case 'refresh_guide':
      return [`Updating the program guide of “${name}”`, 'programme'];
    default:
      return [`Refreshing “${name}”`, 'channel'];
  }
};

// The app runs one import at a time, started here or by its background
// sync; it reports them all, so the UI shows whichever runs.
let stopProgress: (() => void) | null = null;
let progressText = '';

const showProgress = (text: string): void => {
  progressText = text;
  setStatus(text);
};

EventsOn('import', (s: ImportState) => {
  stopProgress?.();
  stopProgress = null;
  state.importing = s.running;
  ui.add.disabled = s.running;
  ui.cancel.hidden = !s.running;
  if (!s.running) {
    // Clear the progress, unless the import's result is already shown.
    if (ui.status.textContent === progressText) setStatus('');
    return;
  }
  const [label, unit] = importLabel(s);
  showProgress(`${label}…`);
  stopProgress = EventsOn('import-progress', (n: number) => showProgress(`${label}… ${plural(n, unit)}`));
});

/** Runs an import; the app refuses it while another one runs. */
const runImport = async <T>(task: () => Promise<T>): Promise<T | null> => {
  try {
    return await task();
  } catch (error) {
    fail(error);
    return null;
  }
};

const describeImport = (r: main.ImportResult): string =>
  `${plural(r.imported, 'channel')} imported` +
  (r.skipped ? ` · ${formatCount(r.skipped)} skipped (unsupported or unsafe stream URLs)` : '');

/** A SyncEvent: a background refresh of stale data ended (sync.go). */
interface SyncUpdate {
  playlistId: number;
  guide: boolean;
  changed: boolean;
  error: string;
}

const onSync = guard(async (u: SyncUpdate) => {
  const name = state.playlists.find((x) => x.id === u.playlistId)?.name ?? 'a playlist';
  const what = u.guide ? `the program guide of “${name}”` : `“${name}”`;
  // Not a toast: a failing provider would interrupt every hour.
  setStatus(u.error ? `Could not update ${what}: ${u.error}` : u.changed ? `Updated ${what}` : '');
  if (!u.changed) return;
  if (u.guide) await reloadGuide(u.playlistId);
  else await reloadChannels(u.playlistId, true);
});

EventsOn('sync', (u: SyncUpdate) => void onSync(u));

const addPlaylist = async (): Promise<void> => {
  const name = h('input', { type: 'text', placeholder: 'Optional — e.g. My provider', autocomplete: 'off' });
  const url = playlistURLInput();
  const guide = guideInput();
  const choice = await showDialog(
    'Add playlist',
    [
      h('label', null, 'Name', name),
      h('label', null, 'Playlist URL', url),
      h('p', { class: 'hint' }, 'Or load an .m3u / .m3u8 file from this computer.'),
      h('label', null, 'Program guide (EPG) URL', guide),
      h('p', { class: 'hint' }, 'Optional: an XMLTV guide, if the playlist doesn’t name one.'),
      h('p', { class: 'hint' }, 'URLs are stored unencrypted on this computer.'),
    ],
    [
      { label: 'Cancel', value: '' },
      { label: 'Choose file…', value: 'file' },
      { label: 'Add URL', value: 'url', kind: 'primary' },
    ],
    (value) => {
      if (value === 'url' && !url.value.trim()) {
        url.setCustomValidity('Enter a playlist URL, or choose a file instead.');
        url.reportValidity();
        url.setCustomValidity('');
        return false;
      }
      return checkHTTPURL(guide);
    },
  );
  if (!choice) return;

  const result = await runImport(() =>
    choice === 'url' ? AddPlaylistURL(name.value, url.value.trim()) : AddPlaylistFile(name.value),
  );
  if (!result?.playlist) {
    if (result) setStatus(''); // file dialog cancelled
    return;
  }
  setStatus(`Added “${result.playlist.name}”: ${describeImport(result)}`);
  if (guide.value.trim()) {
    try {
      await SetPlaylistGuide(result.playlist.id, guide.value.trim());
    } catch (error) {
      fail(error);
    }
  }
  await loadPlaylists();
  const id = result.playlist.id;
  await selectPlaylist(id);
  const added = state.playlists.find((x) => x.id === id);
  if (added?.guideSource) await refreshGuide(added);
};

const playlistURLInput = (): HTMLInputElement =>
  h('input', {
    type: 'url',
    name: 'source',
    placeholder: 'https://provider.example/get.php?username=…',
    autocomplete: 'off',
    spellcheck: false,
  });

const guideInput = (): HTMLInputElement =>
  h('input', {
    type: 'url',
    placeholder: 'https://provider.example/xmltv.php?…  (.xml or .xml.gz)',
    autocomplete: 'off',
    spellcheck: false,
  });

const checkHTTPURL = (input: HTMLInputElement): boolean => {
  const value = input.value.trim();
  if (!value || /^https?:\/\/./i.test(value)) return true;
  input.setCustomValidity('Enter an http:// or https:// address.');
  input.reportValidity();
  input.setCustomValidity('');
  return false;
};

const refreshPlaylist = async (p: main.Playlist, force = false): Promise<void> => {
  const result = await runImport(() => RefreshPlaylist(p.id, force));
  if (!result) return;
  if (result.tooSoonMinutes > 0) {
    setStatus('');
    const ok = await confirmDialog(
      'Refresh anyway?',
      `“${p.name}” was refreshed recently. Many providers block accounts that download the playlist too often. ` +
        `It can be refreshed normally in about ${plural(result.tooSoonMinutes, 'minute')}.`,
      'Refresh anyway',
      'danger',
    );
    if (ok) await refreshPlaylist(p, true);
    return;
  }
  setStatus(result.notModified ? `“${p.name}” is already up to date` : `Refreshed “${p.name}”: ${describeImport(result)}`);
  await reloadAfterImport(p, result);
};

/** Shows the result of a refresh or URL change of playlist p. */
const reloadAfterImport = async (p: main.Playlist, result: main.ImportResult): Promise<void> => {
  await reloadChannels(p.id, !result.notModified);
  // A refresh asks for fresh data, and the playlist may name a new guide.
  // An unchanged playlist can't, and its channels still match the guide,
  // which the background sync keeps fresh.
  const updated = state.playlists.find((x) => x.id === p.id);
  if (updated?.guideSource && !result.notModified) await refreshGuide(updated);
};

/** Reloads the playlists and, if playlist id is shown and changed, its channels. */
const reloadChannels = async (id: number, changed: boolean): Promise<void> => {
  // Channel IDs change on refresh, so reload everything for this playlist.
  const reload = state.playlistId === id && changed;
  const [, groups] = await Promise.all([loadPlaylists(), reload ? ListGroups(id) : null]);
  if (groups && state.playlistId === id) {
    const selection = state.selection;
    state.groups = groups;
    const stillExists = selection.kind !== 'group' || state.groups.some((g) => g.name === selection.name);
    state.selection = stillExists ? selection : { kind: 'all' };
    renderGroups();
    await loadChannels();
  }
};

const editPlaylist = guard(async (p: main.Playlist) => {
  const name = h('input', { type: 'text', value: p.name, required: true, autocomplete: 'off', spellcheck: false });
  const offset = h('input', { type: 'number', value: p.titleTimeOffset, min: -23, max: 23, step: 1, required: true });
  const isURL = p.sourceType === 'url';
  const source = playlistURLInput();
  const guide = guideInput();
  const urls = await GetPlaylistURLs(p.id);
  source.value = urls.source;
  guide.value = urls.guide;
  let useDefault = false;
  const guideStatus = h('p', { class: 'hint' });
  const reset = h('button', { type: 'button', class: 'small' }, 'Use the playlist’s guide');
  const renderGuide = () => {
    // The playlist's own guide is shown redacted: it may contain credentials.
    guideStatus.textContent = useDefault
      ? 'The guide named in the playlist (if any) will be used.'
      : p.guideCustom
        ? 'Edit the URL above to replace the guide.'
        : p.guideSource
          ? `The playlist names a guide: ${p.guideSource}. Enter a URL to use another.`
          : 'No guide yet. Enter an XMLTV URL to show what is on.';
    reset.hidden = !p.guideCustom || useDefault;
  };
  reset.addEventListener('click', () => {
    useDefault = true;
    guide.value = '';
    renderGuide();
  });
  renderGuide();

  let reload = false;
  let retitle = false;
  const choice = await showDialog(
    'Edit playlist',
    [
      h('label', null, 'Name', name),
      ...(isURL
        ? [
            h('label', null, 'Playlist URL', source),
            h('p', { class: 'hint' }, 'Changing the URL downloads the playlist again.'),
          ]
        : []),
      h('label', null, 'Program guide (EPG) URL', guide),
      guideStatus,
      h('div', { class: 'row' }, reset),
      h('label', null, 'Time offset in titles (hours)', offset),
      h(
        'p',
        { class: 'hint' },
        'Added to times like 21:45 in channel and program titles, for providers that write them in another time zone. Use -1 if the title says 21:45 and it is 20:45 for you.',
      ),
    ],
    [
      { label: 'Cancel', value: '' },
      { label: 'Save', value: 'save', kind: 'primary' },
    ],
    async () => {
      if ((isURL && !checkHTTPURL(source)) || !checkHTTPURL(guide)) return false;
      try {
        const newName = name.value.trim();
        if (newName && newName !== p.name) await RenamePlaylist(p.id, newName);
        const hours = Number(offset.value);
        if (!Number.isInteger(hours) || Math.abs(hours) > 23) {
          toast('The time offset must be a whole number of hours between -23 and 23.');
          return false;
        }
        if (hours !== p.titleTimeOffset) {
          await SetPlaylistTitleTimeOffset(p.id, hours);
          retitle = true;
        }
        const url = guide.value.trim();
        if (url !== urls.guide || useDefault) {
          const updated = await SetPlaylistGuide(p.id, url);
          reload = updated.guideSource !== '';
        }
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    },
  );
  if (!choice) return;
  const url = source.value.trim();
  if (url && url !== urls.source) {
    const label = name.value.trim() || p.name;
    const result = await runImport(() => SetPlaylistURL(p.id, url));
    if (result) {
      setStatus(`Changed the URL of “${label}”: ${describeImport(result)}`);
      await reloadAfterImport(p, result); // also loads the guide, which the new playlist may name
      return;
    }
  }
  await loadPlaylists();
  if (retitle && state.playlistId === p.id) list.reload();
  const updated = state.playlists.find((x) => x.id === p.id);
  if (reload && updated) await refreshGuide(updated);
  else if (state.playlistId === p.id) showDetails(detailsChannel);
});

const deletePlaylist = guard(async (p: main.Playlist) => {
  const ok = await confirmDialog(
    'Delete playlist?',
    `“${p.name}” and its favorites will be removed from this app. This cannot be undone.`,
    'Delete',
    'danger',
  );
  if (!ok) return;
  await DeletePlaylist(p.id);
  await loadPlaylists();
  if (state.playlistId === p.id) await selectPlaylist(firstEnabled()?.id ?? null);
  setStatus(`Deleted “${p.name}”`);
});

const setPlaylistDisabled = guard(async (p: main.Playlist, disabled: boolean) => {
  // The import may be of this playlist; hiding it would orphan the progress.
  if (disabled && state.importing) {
    toast('Wait for the import to finish.');
    return;
  }
  await SetPlaylistDisabled(p.id, disabled);
  await loadPlaylists();
  if (disabled && state.playlistId === p.id) await selectPlaylist(firstEnabled()?.id ?? null);
  else if (!disabled && state.playlistId === null) await selectPlaylist(p.id);
  setStatus(disabled ? `Disabled “${p.name}”` : `Enabled “${p.name}”`);
});

// ---------- settings ----------

// Both the Settings button and the app menu can start a check.
let checkingForUpdates = false;

/**
 * Offers a newer release and installs it if confirmed, reporting progress
 * through busy. Returns true if the app is restarting into the update.
 */
const offerUpdate = async (info: main.UpdateInfo, busy: (text: string) => void): Promise<boolean> => {
  const ok = await confirmDialog(
    `Update to ${info.latest}?`,
    `IPTV Client ${info.latest} is available (you have ${info.current}). ` +
      'It will be downloaded and installed, and the app will restart.',
    'Install and restart',
  );
  if (!ok) return false;
  busy('Downloading…');
  const stop = EventsOn('update-progress', (pct: number) => busy(`Downloading… ${pct}%`));
  try {
    await InstallUpdate();
    busy('Restarting…');
    return true;
  } finally {
    stop();
  }
};

/** Finds a newer release and offers it. Returns true if the app is restarting. */
const checkForUpdates = async (busy: (text: string) => void): Promise<boolean> => {
  if (checkingForUpdates) return false;
  checkingForUpdates = true;
  try {
    busy('Checking for updates…');
    const info = await CheckForUpdate();
    if (!info.available) {
      toast(`You have the latest version (${info.current}).`, 'info');
      return false;
    }
    return await offerUpdate(info, busy);
  } finally {
    checkingForUpdates = false;
  }
};

let pendingUpdate: main.UpdateInfo | null = null;

/** Shows a status bar button when a release is newer than the running version. */
const checkForUpdatesQuietly = async (): Promise<void> => {
  if (checkingForUpdates) return;
  let info: main.UpdateInfo;
  try {
    info = await CheckForUpdate();
  } catch (error) {
    // Offline or rate limited: not worth interrupting the user.
    log.debug('background update check failed', { error: errorMessage(error) });
    return;
  }
  if (!info.available || checkingForUpdates) return;
  pendingUpdate = info;
  ui.updateAvailable.textContent = `Update to ${info.latest}`;
  ui.updateAvailable.hidden = false;
};

ui.updateAvailable.addEventListener('click', async () => {
  if (!pendingUpdate || checkingForUpdates) return;
  checkingForUpdates = true;
  const button = ui.updateAvailable;
  const before = button.textContent;
  button.disabled = true;
  try {
    if (await offerUpdate(pendingUpdate, (text) => (button.textContent = text))) return;
  } catch (error) {
    fail(error);
  } finally {
    checkingForUpdates = false;
  }
  button.disabled = false;
  button.textContent = before;
});

/** "Check for updates…" in Settings. */
const updateButton = (): HTMLButtonElement => {
  const label = 'Check for updates…';
  const button = h('button', { type: 'button', class: 'small' }, label);
  button.addEventListener('click', async () => {
    let restarting = false;
    try {
      restarting = await checkForUpdates((text) => {
        button.disabled = true;
        button.textContent = text;
      });
    } catch (error) {
      fail(error);
    } finally {
      if (!restarting) {
        button.disabled = false;
        button.textContent = label;
      }
    }
  });
  return button;
};

/** "Check for Updates…" in the macOS app menu: progress shows in the status bar. */
const checkForUpdatesFromMenu = async (): Promise<void> => {
  const before = ui.status.textContent ?? '';
  let shown = '';
  let restarting = false;
  try {
    restarting = await checkForUpdates((text) => setStatus((shown = text)));
  } catch (error) {
    fail(error);
  } finally {
    // Unless something else has set a newer status meanwhile.
    if (!restarting && ui.status.textContent === shown) setStatus(before);
  }
};

const openLogFolder = guard(() => OpenLogFolder());

const logFolderButton = (): HTMLButtonElement =>
  h('button', { type: 'button', class: 'small', onclick: () => void openLogFolder() }, 'Open log folder…');

const openSettings = async (): Promise<void> => {
  let settings: main.Settings;
  try {
    settings = await GetSettings();
  } catch (error) {
    // Usually the database failed to open; the log says why.
    await showDialog(
      'Settings unavailable',
      [h('p', null, errorMessage(error)), h('div', { class: 'row' }, logFolderButton())],
      [{ label: 'Close', value: '' }],
    );
    return;
  }
  const playerStatus = h('p', { class: 'player-status' });
  const reset = h('button', { type: 'button', class: 'small' }, 'Use VLC (auto-detect)');
  const renderPlayer = (s: main.Settings) => {
    playerStatus.className = `player-status ${s.playerPath ? 'ok' : 'error'}`;
    playerStatus.textContent = s.playerPath
      ? `${s.playerOverride ? 'Chosen' : 'Detected'} ${s.playerName}: ${s.playerPath}`
      : s.playerError || 'VLC not found';
    reset.hidden = !s.playerOverride;
  };
  const updatePlayer = guard(async (action: () => Promise<main.Settings>) => {
    settings = await action();
    renderPlayer(settings);
  });
  reset.addEventListener('click', () => void updatePlayer(ResetPlayer));
  renderPlayer(settings);

  const audioLanguages = h('input', {
    id: 'audio-languages',
    type: 'text',
    value: settings.audioLanguages,
    placeholder: 'en',
    autocomplete: 'off',
    spellcheck: false,
  });

  const userAgent = h('input', {
    id: 'user-agent',
    type: 'text',
    value: settings.userAgent,
    placeholder: settings.defaultAgent,
    autocomplete: 'off',
    spellcheck: false,
  });

  const savedTheme = theme;
  const themeLabels: Record<Theme, string> = { native: 'Native (follow the system)', light: 'Light', dark: 'Dark' };
  const themeSelect = h(
    'select',
    { id: 'theme', onchange: () => applyTheme(themeSelect.value) },
    ...themes.map((value) => h('option', { value, selected: value === theme }, themeLabels[value])),
  );

  const levels: [Level, string][] = [
    ['debug', 'Debug (until restart)'],
    ['info', 'Info'],
    ['warn', 'Warning'],
    ['error', 'Error'],
  ];
  const logLevel = h(
    'select',
    { id: 'log-level' },
    ...levels.map(([value, label]) => h('option', { value, selected: value === settings.logLevel }, label)),
  );

  const choice = await showDialog(
    'Settings',
    [
      h('fieldset', null, h('legend', null, 'Appearance'), h('label', null, 'Theme', themeSelect)),
      h(
        'fieldset',
        null,
        h('legend', null, 'Player'),
        playerStatus,
        h(
          'div',
          { class: 'row' },
          h('button', { type: 'button', class: 'small', onclick: () => void updatePlayer(ChoosePlayer) }, 'Choose player…'),
          reset,
        ),
        h(
          'p',
          { class: 'hint' },
          'VLC is used if installed. You can also choose mpv, MPC-HC, PotPlayer or IINA; ' +
            'MPC-HC and PotPlayer ignore the playlist’s User-Agent and Referrer.',
        ),
        h('label', null, 'Preferred audio languages', audioLanguages),
        h(
          'p',
          { class: 'hint' },
          'Language codes, most preferred first, e.g. “sv, en, deu”. The player picks the first ' +
            'language a channel has, otherwise its default track. MPC-HC and PotPlayer ignore this.',
        ),
      ),
      h(
        'fieldset',
        null,
        h('legend', null, 'Playlist downloads'),
        h('label', null, 'User-Agent', userAgent),
        h('p', { class: 'hint' }, 'Some providers only accept specific players. Leave empty for the default.'),
      ),
      h(
        'fieldset',
        null,
        h('legend', null, 'Logging'),
        h('label', null, 'Log level', logLevel),
        h('div', { class: 'row' }, logFolderButton()),
        h(
          'p',
          { class: 'hint' },
          'Use Debug when reporting a problem. Logs never contain stream or playlist URLs.',
        ),
      ),
      h(
        'div',
        { class: 'row version-row' },
        h('p', { class: 'hint' }, `IPTV Client ${settings.version} · Data folder: ${settings.dataDir}`),
        updateButton(),
      ),
    ],
    [
      { label: 'Cancel', value: '' },
      { label: 'Save', value: 'save', kind: 'primary' },
    ],
    async (value) => {
      if (value !== 'save') return true;
      try {
        await SetAudioLanguages(audioLanguages.value);
        await SetUserAgent(userAgent.value);
        await SetLogLevel(logLevel.value);
        await SetTheme(themeSelect.value);
        rememberTheme();
        return true;
      } catch (error) {
        fail(error);
        return false;
      }
    },
  );
  // The theme is previewed while choosing it.
  if (choice !== 'save') applyTheme(savedTheme);
};

// ---------- wiring ----------

// One search query at a time: on a big playlist a query can outlast the
// debounce, and starting another per keystroke only wastes work. Input that
// arrives meanwhile is searched once the running query finishes, even if
// that query failed.
let searching = false;
let searchAgain = false;
const search = async (): Promise<void> => {
  if (searching) {
    searchAgain = true;
    return;
  }
  searching = true;
  do {
    searchAgain = false;
    try {
      await loadChannels();
    } catch (error) {
      fail(error);
    }
  } while (searchAgain);
  searching = false;
};
const onSearch = debounce(search, 200);

ui.search.addEventListener('input', () => {
  state.search = ui.search.value.trim();
  onSearch();
});
ui.search.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && ui.search.value) {
    ui.search.value = '';
    state.search = '';
    onSearch();
  } else if (e.key === 'ArrowDown' || e.key === 'Enter') {
    e.preventDefault();
    list.focus();
  }
});
ui.add.addEventListener('click', () => void addPlaylist());
ui.showDisabled.addEventListener('click', () => {
  state.showDisabled = !state.showDisabled;
  renderPlaylists();
});
ui.cancel.addEventListener('click', () => void CancelImport());
$('#settings-button').addEventListener('click', () => void openSettings());

// macOS app menu items. Unlike the toolbar button, a menu item works while
// a dialog is open, so Settings does not open on top of one.
EventsOn('menu-settings', () => {
  if (!document.querySelector('dialog[open]')) void openSettings();
});
EventsOn('menu-check-update', () => void checkForUpdatesFromMenu());

document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f' && !ui.search.disabled) {
    e.preventDefault();
    ui.search.focus();
    ui.search.select();
  }
});

// Disable the webview's default context menu (Reload, Inspect, ...), except
// in text fields where cut/copy/paste is useful.
document.addEventListener('contextmenu', (e) => {
  if (!(e.target instanceof HTMLInputElement)) e.preventDefault();
});

const start = async (): Promise<void> => {
  try {
    await loadPlaylists();
  } catch (error) {
    fail(error);
    renderEmpty();
    return;
  }
  let last: number | null = null;
  try {
    last = Number(localStorage.getItem(LAST_PLAYLIST_KEY)) || null;
  } catch {
    // ignore
  }
  const initial = state.playlists.find((p) => p.id === last && !p.disabled) ?? firstEnabled();
  await selectPlaylist(initial?.id ?? null);
};

void loadTheme();
void start();
void checkForUpdatesQuietly();
setInterval(() => void checkForUpdatesQuietly(), 60 * 60 * 1000);
