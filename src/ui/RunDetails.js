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
        added: [], removed: [], failures: [], ignored: false,
      });
    }
    const song = groups.get(key);
    const playlist = item.listName || (item.listId ? `歌单 ${item.listId}` : '未知歌单');
    if (item.status !== 'ok') {
      const action = item.action === 'add' ? '新增' : '移出';
      song.failures.push({ action, playlist, error: item.error });
    } else if (item.action === 'add') {
      song.added.push(playlist);
    } else if (item.action === 'remove') {
      song.removed.push(playlist);
    } else if (item.action === 'ignore') {
      song.ignored = true;
    }
  }
  return [...groups.values()];
}

export function createRunDetails(ctx, db) {
  const { defineComponent, ref, computed, onMounted, h } = ctx.vue;
  return defineComponent({
    name: 'AiPlaylistSyncRunDetails',
    props: { run: { type: Object, required: true } },
    setup({ run }) {
      // 完成页已有本次执行结果，历史批次才需要读取 SQLite。
      const songs = ref(run.songs ?? null);
      const loadError = ref('');
      const query = ref('');
      const page = ref(0);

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
        if (!keyword) return songs.value;
        return songs.value.filter((s) =>
          [s.title, s.artistText, ...s.added, ...s.removed, ...s.failures.map((f) => f.playlist)]
            .some((value) => value.toLowerCase().includes(keyword))
        );
      });

      const playlistName = (name) => run.songs ? name.replace(/^【AI】\s*/, '') || name : name;
      const change = (label, tone, text) =>
        h('div', { class: 'aips-change' }, [
          h('span', { class: ['aips-badge', `aips-badge-${tone}`] }, label),
          h('span', null, text),
        ]);

      const renderSong = (song) =>
        h('li', { class: 'aips-change-song', key: song.key }, [
          h('div', null, [
            h('strong', null, song.title),
            song.artistText ? h('div', { class: 'aips-text-xs aips-muted aips-mt-2' }, song.artistText) : null,
          ]),
          h('div', null, [
            song.added.length ? change('新增', 'new', song.added.map(playlistName).join('、')) : null,
            song.removed.length ? change('移出', 'warn', song.removed.map(playlistName).join('、')) : null,
            song.ignored ? change('永久忽略', 'muted', '以后整理时跳过这首歌') : null,
            ...song.failures.map((f) =>
              change(`${f.action}失败`, 'danger', [playlistName(f.playlist), f.error].filter(Boolean).join(' · '))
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
          run.error ? h('div', { class: 'aips-text-danger' }, run.error) : null,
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
                    query.value = event.target.value;
                    page.value = 0;
                  },
                }),
              ])
            : null,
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
