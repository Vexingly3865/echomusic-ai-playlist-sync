import { splitArtistAndTitle } from '../classifier/features.js';

const PAGE_SIZE = 10;

// 使用整理当时的曲目和歌单快照，避免歌单改名或移动曲目后改变历史记录。
export function groupByTrack(items) {
  const groups = new Map();
  for (const [index, item] of items.entries()) {
    const track = item.track || {};
    const key = item.trackKey || track.trackKey || `row:${item.id ?? index}`;
    if (!groups.has(key)) {
      const { title, artistText } = splitArtistAndTitle(track.name, Array.isArray(track.singers) ? track.singers : []);
      groups.set(key, {
        key, title: title || item.trackKey || '未知歌曲', artistText,
        added: [], removed: [], failures: [], undone: [], retried: [], ignored: false,
      });
    }
    const song = groups.get(key);
    const playlist = item.listName || (item.listId ? `歌单 ${item.listId}` : '未知歌单');
    const action = item.action === 'add' ? '新增' : '移出';
    if (item.status === 'undone') {
      song.undone.push(action + ' · ' + playlist);
    } else if (item.status === 'retried') {
      song.retried.push(action + ' · ' + playlist + (item.error ? '（原失败原因 · ' + item.error + '）' : ''));
    } else if (item.status !== 'ok') {
      song.failures.push({ id: item.id, action, playlist, error: item.error });
    } else if (item.action === 'add') {
      song.added.push(playlist);
    } else if (item.action === 'remove') {
      song.removed.push(playlist);
    } else if (item.action === 'ignore') {
      song.ignored = true;
    }
  }
  return [...groups.values()].sort((a, b) => b.failures.length - a.failures.length);
}

export function createRunDetails(ctx, db) {
  const { defineComponent, ref, computed, onMounted, h } = ctx.vue;
  return defineComponent({
    name: 'AiPlaylistSyncRunDetails',
    props: {
      run: { type: Object, required: true }, busy: Boolean, undoTrack: Function, retry: Function,
    },
    setup(props) {
      const { run } = props;
      // 完成页已有本次执行结果，历史批次才需要读取 SQLite。
      const songs = ref(run.songs ?? null);
      const loadError = ref('');
      const query = ref('');
      const page = ref(0);
      const failedOnly = ref(false);
      const confirming = ref('');
      const failureCount = computed(() => songs.value?.reduce((n, s) => n + s.failures.length, 0) || 0);

      const load = async () => {
        loadError.value = '';
        try {
          songs.value = groupByTrack(await db.getSyncRunItems(run.runId));
        } catch (err) {
          loadError.value = err?.message || String(err);
        }
      };
      if (!songs.value) onMounted(load);

      const matches = computed(() => {
        const keyword = query.value.trim().toLowerCase();
        const entries = failedOnly.value ? songs.value.filter((s) => s.failures.length) : songs.value;
        if (!keyword) return entries;
        return entries.filter((s) =>
          [s.title, s.artistText, ...s.added, ...s.removed, ...s.undone, ...s.retried, ...s.failures.map((f) => f.playlist)]
            .some((value) => value.toLowerCase().includes(keyword))
        );
      });

      const playlistName = (name) => run.songs ? name.replace(/^【AI】\s*/, '') || name : name;
      const actionButton = (key, label, confirm, perform) => {
        const pending = confirming.value === key;
        return h('span', { class: 'aips-row-gap aips-item-action' }, [
          h('button', {
            type: 'button', class: ['aips-btn aips-btn-xs', pending ? 'aips-btn-primary' : ''],
            disabled: props.busy,
            onClick: () => {
              if (!pending) { confirming.value = key; return; }
              confirming.value = '';
              return perform();
            },
          }, pending ? confirm : label),
          pending ? h('button', {
            type: 'button', class: 'aips-btn aips-btn-xs', onClick: () => { confirming.value = ''; },
          }, '取消') : null,
        ]);
      };
      const change = (label, tone, text, action = null) =>
        h('div', { class: 'aips-change' }, [
          h('span', { class: ['aips-badge', `aips-badge-${tone}`] }, label),
          h('span', null, text),
          action,
        ]);

      const renderSong = (song) =>
        h('li', { class: ['aips-change-song', song.failures.length ? 'has-failures' : ''], key: song.key }, [
          h('div', null, [
            h('strong', null, song.title),
            song.artistText ? h('div', { class: 'aips-text-xs aips-muted aips-mt-2' }, song.artistText) : null,
            props.undoTrack && (song.added.length || song.removed.length)
              ? actionButton('undo:' + song.key, '撤销此曲', '确认撤销 ' + (song.added.length + song.removed.length) + ' 条',
                  () => props.undoTrack(song.key))
              : null,
          ]),
          h('div', null, [
            song.added.length ? change('新增', 'new', song.added.map(playlistName).join('、')) : null,
            song.removed.length ? change('移出', 'warn', song.removed.map(playlistName).join('、')) : null,
            song.ignored ? change('永久忽略', 'muted', '以后整理时跳过这首歌') : null,
            song.undone.length ? change('已撤销', 'muted', song.undone.join('、')) : null,
            song.retried.length ? change('重试成功', 'new', song.retried.join('、')) : null,
            ...song.failures.map((f) =>
              change(`${f.action}失败`, 'danger', [playlistName(f.playlist), f.error].filter(Boolean).join(' · '),
                props.retry && f.id ? actionButton('retry:' + f.id, '重试此项', '确认重试', () => props.retry(f.id)) : null)
            ),
          ]),
        ]);

      return () => {
        if (loadError.value) {
          return h('div', { class: 'aips-row-gap', role: 'alert' }, [
            h('span', { class: 'aips-text-danger' }, `读取改动失败：${loadError.value}`),
            h('button', { class: 'aips-btn aips-btn-xs', onClick: load }, '重试'),
          ]);
        }
        if (!songs.value) return h('div', { class: 'aips-muted', role: 'status' }, '正在读取改动…');

        const results = matches.value;
        const pages = Math.ceil(results.length / PAGE_SIZE);
        const start = page.value * PAGE_SIZE;
        const hasIgnored = songs.value.some((song) => song.ignored);
        const ignoredCount = run.summary?.ignoredAdded || 0;
        return h('div', { class: 'aips-run-details' }, [
          run.error ? h('div', { class: run.retried && !run.failed ? 'aips-muted' : 'aips-text-danger' }, '原批次提示 · ' + run.error) : null,
          run.retried ? h('div', { class: 'aips-muted' }, '重试成功的改动保存在新的整理记录中，可在对应批次撤销。') : null,
          run.status === 'running' ? h('div', { class: 'aips-muted' }, '正在整理，完成后请刷新记录。') : null,
          ignoredCount && !hasIgnored
            ? h('div', { class: 'aips-muted' }, `永久忽略 ${ignoredCount} 首，旧记录未保存忽略的歌名。`)
            : null,
          hasIgnored ? h('div', { class: 'aips-muted' }, '撤销批次只恢复歌单变动，永久忽略设置会保留。') : null,
          songs.value.length
            ? h('div', { class: 'aips-subtab-bar' }, [
                h('strong', null, query.value.trim() ? `匹配 ${results.length} 首` : `本次涉及 ${results.length} 首歌`),
                h('input', {
                  type: 'search',
                  class: 'aips-input aips-input-sm',
                  placeholder: '搜索歌曲、歌手或歌单',
                  'aria-label': '搜索歌曲、歌手或歌单',
                  value: query.value,
                  onInput: (event) => {
                    confirming.value = '';
                    query.value = event.target.value;
                    page.value = 0;
                  },
                }),
              ])
            : null,
          failureCount.value ? h('div', { class: 'aips-row-gap' }, [
            h('button', {
              class: ['aips-btn aips-btn-xs', failedOnly.value ? 'aips-btn-primary' : ''],
              'aria-pressed': failedOnly.value,
              onClick: () => { failedOnly.value = !failedOnly.value; page.value = 0; confirming.value = ''; },
            }, failedOnly.value ? '显示全部' : `只看失败（${failureCount.value} 条）`),
            props.retry && failureCount.value > 1 && !query.value.trim()
              ? actionButton('all', '重试本批失败项', `确认重试 ${failureCount.value} 条`, () => props.retry(null)) : null,
          ]) : null,
          results.length
            ? h('ul', { class: 'aips-change-list' }, results.slice(start, start + PAGE_SIZE).map(renderSong))
            : songs.value.length
              ? h('div', { class: 'aips-muted' }, '没有匹配的歌曲。')
              : run.status !== 'running' && !ignoredCount
                ? h('div', { class: 'aips-muted' }, '该批次没有保存逐曲改动明细。')
                : null,
          pages > 1
            ? h('div', { class: 'aips-row-gap aips-change-pages' }, [
                h('button', { class: 'aips-btn aips-btn-xs', disabled: !page.value, onClick: () => page.value-- }, '上一页'),
                h('span', { class: 'aips-text-xs aips-muted' }, `${page.value + 1} / ${pages}`),
                h('button', { class: 'aips-btn aips-btn-xs', disabled: page.value + 1 >= pages, onClick: () => page.value++ }, '下一页'),
              ])
            : null,
        ]);
      };
    },
  });
}
