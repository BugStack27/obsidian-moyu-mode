import type MoyuPlugin from './main';
import { MoyuWebView, VIEW_TYPE_MOYU_WEB } from './moyu-view';
import { getToolCatalog, MoyuToolDescriptor } from './tool-catalog';
import type { SelectionState, WebviewPane } from './webview-pane';

/** 当前网页标签的只读状态快照。 */
export interface MoyuWebState {
	/** 站点配置 id；未配置站点时为 null。 */
	siteId: string | null;
	/** 浏览器当前真实地址；页面尚未就绪时回退为站点配置地址。 */
	url: string;
	/** 标签显示名称。 */
	title: string;
	/** 视图当前是否可见。 */
	visible: boolean;
	/** 视图是否为当前激活标签。 */
	active: boolean;
	/** 网页是否被钉住（不因鼠标离开或窗口失焦自动切换）。 */
	pinned: boolean;
}

/**
 * 供 Obsidian 官方 CLI `obsidian eval` 访问的稳定只读接口。
 * 调用形式：`app.plugins.plugins['moyu-mode'].api.<method>()`
 */
export interface MoyuPublicApi {
	/** 自发现：返回本插件所有可调用工具的名称、简介、API、参数与 CLI 示例。 */
	tools(): MoyuToolDescriptor[];
	getCurrentWebState(): MoyuWebState | null;
	getSelection(): Promise<string>;
	getSelectionStatus(): Promise<SelectionState>;
	getPageText(): Promise<string>;
}

function resolveViews(plugin: MoyuPlugin): MoyuWebView[] {
	return plugin.app.workspace
		.getLeavesOfType(VIEW_TYPE_MOYU_WEB)
		.map((leaf) => leaf.view)
		.filter((candidate): candidate is MoyuWebView => candidate instanceof MoyuWebView);
}

/** 优先当前激活/可见视图；失焦回退后复用后台保留的网页视图。 */
function resolveView(plugin: MoyuPlugin): MoyuWebView | null {
	const views = resolveViews(plugin);
	const active = plugin.app.workspace.getActiveViewOfType(MoyuWebView);
	return (active && views.includes(active) ? active : null)
		?? views.find((candidate) => candidate.isVisible())
		?? views.find((candidate) => candidate.getPane() !== null)
		?? null;
}

async function readFromWebview<T>(
	plugin: MoyuPlugin,
	read: (pane: WebviewPane) => Promise<T>,
): Promise<T> {
	const pane = resolveView(plugin)?.getPane() ?? null;
	if (!pane) {
		throw new Error('未打开摸鱼网页标签');
	}
	try {
		return await read(pane);
	} catch (error) {
		console.error('摸鱼模式：读取网页内容失败', error);
		throw new Error('无法读取网页内容（页面尚未就绪或禁止脚本注入）');
	}
}

export function createPublicApi(plugin: MoyuPlugin): MoyuPublicApi {
	return {
		tools: () => getToolCatalog(),
		getCurrentWebState(): MoyuWebState | null {
			const view = resolveView(plugin);
			const pane = view?.getPane() ?? null;
			if (!view || !pane) {
				return null;
			}
			const state = view.getState();
			return {
				siteId: typeof state.siteId === 'string' ? state.siteId : null,
				url: pane.getCurrentUrl(),
				title: view.getDisplayText(),
				visible: view.isVisible(),
				active: plugin.app.workspace.getActiveViewOfType(MoyuWebView) === view,
				pinned: view.isPinned(),
			};
		},
		getSelection: () => readFromWebview(plugin, (pane) => pane.getSelection()),
		getSelectionStatus: async () => {
			const raw = await readFromWebview(plugin, (pane) => pane.getSelectionStatus());
			try {
				return JSON.parse(raw) as SelectionState;
			} catch {
				throw new Error('无法解析选区状态');
			}
		},
		getPageText: () => readFromWebview(plugin, (pane) => pane.getPageText()),
	};
}
