import { PLUGIN_ID } from './constants.js';
import { AiPlaylistSyncService } from './service.js';
import { createMainPage } from './ui/MainPage.js';
import { createSettingsPanel } from './ui/SettingsPanel.js';

let activeService = null;

export async function activate(ctx) {
  const service = new AiPlaylistSyncService(ctx);
  await service.init();
  activeService = service;

  const openSettings = () => {
    try {
      ctx.router?.push('/main/settings/plugins');
    } catch {
      ctx.toast.info('请在「设置 → 插件管理 → AI 分类歌单同步」中打开配置面板');
    }
  };

  const MainPage = createMainPage(ctx, service, { openSettings });
  const SettingsPanel = createSettingsPanel(ctx, service);

  ctx.ui.addPage({
    id: 'main',
    title: 'AI 歌单同步',
    icon: 'tabler:sparkles',
    component: MainPage,
    sidebar: {
      id: 'ai-playlist-sync-nav',
      title: 'AI 歌单同步',
      icon: 'tabler:sparkles',
      section: 'plugins',
      order: 10,
    },
  });

  ctx.ui.settings.define({
    id: 'settings',
    title: 'AI 分类歌单同步设置',
    description: '配置云端/本机大模型、同步安全阈值与永久忽略清单（歌单维度与语义由大模型自动识别）',
    component: SettingsPanel,
  });

  if (ctx.commands?.register) {
    ctx.commands.register(
      'open',
      () => {
        ctx.router?.push(`/main/plugin/${PLUGIN_ID}/main`);
      },
      { title: '打开 AI 分类歌单同步' }
    );
  }

  ctx.dispose(() => {
    if (activeService === service) {
      activeService = null;
    }
    service.dispose().catch(() => {});
  });
}

export async function deactivate() {
  if (activeService) {
    const s = activeService;
    activeService = null;
    await s.dispose().catch(() => {});
  }
}

export default activate;
