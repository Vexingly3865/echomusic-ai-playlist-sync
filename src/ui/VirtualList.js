// 高度未知的歌单卡片在窄窗口会换行。根据实际高度修正滚动位置，保留当前可见歌曲。
function rowAt(offsets, y) {
  let first = 0;
  let last = offsets.length - 1;
  while (last - first > 1) {
    const mid = (first + last) >> 1;
    if (offsets[mid] <= y) first = mid;
    else last = mid;
  }
  return first;
}

export function createVirtualList(ctx) {
  const { defineComponent, h, ref, computed } = ctx.vue;
  return defineComponent({
    name: 'AiPlaylistPreviewList',
    props: ['items', 'renderRow', 'kind'],
    setup(props) {
      const top = ref(0);
      const height = ref(640);
      const revision = ref(0);
      const sizes = new WeakMap();
      const offsets = computed(() => {
        void revision.value;
        const estimate = props.kind === 'cleanup' ? 48 : 88;
        const positions = [0];
        for (const item of props.items) {
          positions.push(positions[positions.length - 1] + (sizes.get(item) || estimate));
        }
        return positions;
      });
      let viewport;
      // 滚动时先记下是否到达末尾。新行换行后，测量前的 scrollHeight 已经变大。
      let atEnd = false;
      const onScroll = ({ currentTarget }) => {
        const { scrollTop, clientHeight, scrollHeight } = currentTarget;
        atEnd = scrollTop > 0 && scrollTop + clientHeight >= scrollHeight - 1;
        top.value = scrollTop;
      };
      const measure = new ResizeObserver((entries) => {
        if (!viewport) return;
        const before = offsets.value;
        const y = viewport.scrollTop;
        const anchor = rowAt(before, y);
        let changed = false;
        for (const { target, borderBoxSize } of entries) {
          if (target === viewport) {
            height.value = viewport.clientHeight;
            continue;
          }
          const item = props.items[Number(target.dataset.index)];
          const size = borderBoxSize?.[0]?.blockSize ?? target.offsetHeight;
          if (!item || !size || sizes.get(item) === size) continue;
          sizes.set(item, size);
          changed = true;
        }
        if (!changed) return;
        revision.value++;
        const delta = offsets.value[anchor] - before[anchor];
        Promise.resolve().then(() => {
          if (!viewport) return;
          if (atEnd) viewport.scrollTop = viewport.scrollHeight;
          else if (delta) viewport.scrollTop = y + delta;
          top.value = viewport.scrollTop;
        });
      });

      return () => {
        const positions = offsets.value;
        const start = rowAt(positions, top.value - 360);
        const end = rowAt(positions, top.value + height.value + 360) + 1;
        const rows = props.items.slice(start, end).map((item, index) => h('div', {
          key: item.trackKey || item.id,
          'data-index': start + index,
          style: { paddingBottom: props.kind === 'cleanup' ? '4px' : '8px' },
          onVnodeMounted: ({ el }) => measure.observe(el),
          onVnodeUnmounted: ({ el }) => measure.unobserve(el),
        }, [props.renderRow(item)]));
        return h('div', {
          class: 'aips-virtual', role: 'tabpanel', tabindex: 0,
          'aria-label': props.kind === 'cleanup' ? '待清理列表' : '待归类列表',
          onVnodeMounted: ({ el }) => { viewport = el; measure.observe(el); },
          onVnodeUnmounted: () => { viewport = null; measure.disconnect(); },
          onScroll,
        }, [
          h('div', { style: { height: positions[start] + 'px' } }),
          ...rows,
          h('div', { style: { height: (positions[positions.length - 1] - positions[end]) + 'px' } }),
        ]);
      };
    },
  });
}
