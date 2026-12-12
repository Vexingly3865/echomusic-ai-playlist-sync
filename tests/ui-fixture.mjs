// 用最小的 Vue 接口驱动组件的真实事件处理器，不依赖浏览器或真实账号。
export function mount(setup) {
  const callbacks = [];
  const vue = {
    defineComponent: (c) => c,
    reactive: (v) => v,
    ref: (value) => ({ value }),
    computed: (get) => ({ get value() { return get(); } }),
    onMounted: (callback) => callbacks.push(callback),
    h: (tag, props, children) => ({ tag, props, children }),
  };
  const render = setup(vue);
  return { render, mounted: async () => Promise.all(callbacks.map((callback) => callback())) };
}

export function nodes(tree) {
  if (!tree) return [];
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  return [tree, ...nodes(tree.children)];
}

export function text(tree) {
  return nodes(tree).filter((x) => typeof x === 'string').join(' ');
}
