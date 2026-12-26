import { DropdownComponent, ItemView, setIcon, ViewStateResult, WorkspaceLeaf } from 'obsidian';
import type MoyuPlugin from './main';
import { WindowFocusWatcher } from './focus-watcher';
import { MouseWatcher } from './mouse-watcher';
import { normalizeUrl, SiteConfig } from './settings';
import { TabWatcher } from './tab-watcher';
import { LoadFailure, NavigationState, WebviewPane } from './webview-pane';

export const VIEW_TYPE_MOYU_WEB = 'moyu-webview';

export class MoyuWebView extends ItemView {
	private siteId: string | null = null;
	private pane: WebviewPane | null = null;
	private dropdown: DropdownComponent | null = null;
	private watcher: MouseWatcher | null = null;
	private tabWatcher: TabWatcher | null = null;
	private focusWatcher: WindowFocusWatcher | null = null;
	private windowFocused = true;
	private mediaPaused = false;
	private backButton: HTMLButtonElement | null = null;
	private forwardButton: HTMLButtonElement | null = null;
	/** 钉住后不因鼠标离开或窗口失焦自动回退，只受手动切换影响。 */
	private pinned = false;
	private pinButton: HTMLButtonElement | null = null;
	private addressEl: HTMLElement | null = null;
	private bodyEl: HTMLElement | null = null;
	private statusEl: HTMLElement | null = null;
	private statusKind: 'empty' | 'error' | null = null;
	private statusKey = '';
	private persistedUrl = '';
	private eventsBound = false;

	constructor(leaf: WorkspaceLeaf, private readonly plugin: MoyuPlugin) {
		super(leaf);
	}

	getViewType(): string {
		return VIEW_TYPE_MOYU_WEB;
	}

	getDisplayText(): string {
		return this.findSite(this.siteId)?.name ?? '网页';
	}

	getIcon(): string {
		return 'globe';
	}

	getState(): Record<string, unknown> {
		return { siteId: this.siteId, url: this.pane?.getCurrentUrl() ?? '', pinned: this.pinned };
	}

	async setState(state: unknown, result: ViewStateResult): Promise<void> {
		if (state && typeof state === 'object') {
			const raw = state as { siteId?: unknown; pinned?: unknown };
			if (typeof raw.siteId === 'string') {
				this.siteId = raw.siteId;
			}
			if (typeof raw.pinned === 'boolean') {
				this.pinned = raw.pinned;
			}
		}
		await super.setState(state, result);
	}

	async onOpen(): Promise<void> {
		this.disposeWatchers();
		this.contentEl.empty();
		this.contentEl.addClass('moyu-view');
		this.backButton = null;
		this.forwardButton = null;
		this.pinButton = null;
		this.addressEl = null;
		this.bodyEl = null;
		this.statusEl = null;
		this.statusKind = null;
		this.statusKey = '';
		this.persistedUrl = '';

		const sites = this.plugin.settings.sites;
		this.siteId = this.resolveSiteId(sites);
		this.bindWorkspaceEvents();

		if (sites.length === 0) {
			this.renderEmptyState();
			return;
		}

		this.buildToolbar(sites);
		this.mountPane(sites);
		this.createTabWatcher();
		this.createWatcher();
		this.createFocusWatcher();
		this.syncVisibility();
		if (this.app.workspace.getActiveViewOfType(MoyuWebView) === this) {
			this.pane?.focus();
		}
	}

	async onClose(): Promise<void> {
		this.disposeWatchers();
		this.pane?.destroy();
		this.pane = null;
		this.dropdown = null;
		this.pinButton = null;
		this.bodyEl = null;
		this.statusEl = null;
		this.statusKind = null;
		this.statusKey = '';
		this.persistedUrl = '';
		this.contentEl.removeClass('moyu-view');
	}

	/** 站点列表变化后重建界面，例如新增站点或修改配置。 */
	async refresh(): Promise<void> {
		this.disposeWatchers();
		this.pane?.destroy();
		this.pane = null;
		this.dropdown = null;
		await this.onOpen();
		this.refreshTabHeader();
	}

	/** 当前视图持有的 webview，供外部能力读取网页内容。 */
	getPane(): WebviewPane | null {
		return this.pane;
	}

	/** 视图是否在布局中可见。 */
	isVisible(): boolean {
		return this.contentEl.isShown();
	}

	/** 网页是否被钉住：钉住后鼠标离开与窗口失焦都不会自动回退。 */
	isPinned(): boolean {
		return this.pinned;
	}

	/** 停止鼠标轮询、标签头监听与窗口焦点监听，插件卸载或视图关闭时调用。 */
	disposeWatchers(): void {
		this.watcher?.stop();
		this.watcher = null;
		this.tabWatcher?.detach();
		this.tabWatcher = null;
		this.focusWatcher?.detach();
		this.focusWatcher = null;
		this.windowFocused = true;
		this.mediaPaused = false;
	}

	/** 轮询参数变化后即时生效，不重建 webview。 */
	applySettings(): void {
		this.watcher?.restart();
	}

	/** 站点列表变化后同步下拉列表、标签标题与当前地址，不重建 webview。 */
	updateSites(): void {
		const sites = this.plugin.settings.sites;
		if (sites.length === 0 || !this.pane) {
			void this.refresh();
			return;
		}

		this.siteId = this.resolveSiteId(sites);
		this.rebuildDropdown(sites);

		const site = this.findSite(this.siteId);
		if (!site) {
			return;
		}
		const url = site.url.trim() ? normalizeUrl(site.url) : '';
		if (!url) {
			this.showEmptyUrlState();
		} else if (url !== this.pane.getUrl()) {
			this.clearStatus();
			void this.pane.load(url);
		} else if (this.statusKind === 'empty') {
			// 网址被清空后又填回同一个地址：重新加载一次，顺便覆盖之前的失败错误页。
			this.clearStatus();
			void this.pane.load(url);
		}
		this.refreshTabHeader();
	}

	private resolveSiteId(sites: SiteConfig[]): string | null {
		if (sites.length === 0) {
			return null;
		}
		if (this.siteId && sites.some((site) => site.id === this.siteId)) {
			return this.siteId;
		}
		if (this.plugin.settings.activeSiteId && sites.some((site) => site.id === this.plugin.settings.activeSiteId)) {
			return this.plugin.settings.activeSiteId;
		}
		return sites[0]?.id ?? null;
	}

	private buildToolbar(sites: SiteConfig[]): void {
		const toolbar = this.contentEl.createDiv({ cls: 'moyu-toolbar' });

		this.dropdown = new DropdownComponent(toolbar);
		this.dropdown.onChange((value) => {
			void this.switchSite(value);
		});
		this.rebuildDropdown(sites);

		this.addressEl = toolbar.createDiv({ cls: 'moyu-address' });

		this.backButton = this.createNavButton(toolbar, 'arrow-left', '后退', () => {
			this.pane?.goBack();
		});
		this.forwardButton = this.createNavButton(toolbar, 'arrow-right', '前进', () => {
			this.pane?.goForward();
		});

		const refresh = toolbar.createEl('button', {
			cls: 'clickable-icon moyu-refresh',
			attr: { 'aria-label': '刷新网页' },
		});
		setIcon(refresh, 'refresh-cw');
		refresh.addEventListener('click', () => {
			this.pane?.reload();
		});

		this.pinButton = toolbar.createEl('button', {
			cls: 'clickable-icon moyu-pin',
			attr: { 'aria-pressed': 'false' },
		});
		setIcon(this.pinButton, 'pin');
		this.renderPinState();
		this.pinButton.addEventListener('click', () => {
			this.setPinned(!this.pinned);
		});
	}

	/** 钉住状态只影响按钮外观，不重建 webview。 */
	private setPinned(pinned: boolean): void {
		if (this.pinned === pinned) {
			return;
		}
		this.pinned = pinned;
		this.renderPinState();
		// 钉住时停掉鼠标轮询，避免离开触发无意义的判定；取消后恢复。
		this.syncVisibility();
		// 让 workspace.json 落盘 pinned 状态，重载布局后仍保持钉住。
		this.app.workspace.requestSaveLayout();
	}

	private renderPinState(): void {
		const button = this.pinButton;
		if (!button) {
			return;
		}
		button.toggleClass('is-active', this.pinned);
		button.setAttribute('aria-pressed', String(this.pinned));
		const label = this.pinned ? '取消钉住（恢复自动切换）' : '钉住网页（不自动切换）';
		button.setAttribute('aria-label', label);
		button.title = label;
	}

	private createNavButton(
		toolbar: HTMLElement,
		icon: string,
		label: string,
		onClick: () => void,
	): HTMLButtonElement {
		const button = toolbar.createEl('button', {
			cls: 'clickable-icon moyu-nav',
			attr: { 'aria-label': label },
		});
		setIcon(button, icon);
		button.disabled = true;
		button.addEventListener('click', onClick);
		return button;
	}

	private updateNavigation(state: NavigationState): void {
		if (this.backButton) {
			this.backButton.disabled = !state.canGoBack;
		}
		if (this.forwardButton) {
			this.forwardButton.disabled = !state.canGoForward;
		}
		if (this.addressEl) {
			this.addressEl.setText(state.url);
			this.addressEl.title = state.url;
		}
		// 地址变化时让 Obsidian 把 getState().url 落盘到 workspace.json，供纯文件契约读取。
		if (state.url && state.url !== this.persistedUrl) {
			this.persistedUrl = state.url;
			this.app.workspace.requestSaveLayout();
		}
	}

	private rebuildDropdown(sites: SiteConfig[]): void {
		if (!this.dropdown) {
			return;
		}
		this.dropdown.selectEl.empty();
		for (const site of sites) {
			this.dropdown.addOption(site.id, site.name);
		}
		if (this.siteId) {
			this.dropdown.setValue(this.siteId);
		}
	}

	private mountPane(sites: SiteConfig[]): void {
		this.bodyEl = this.contentEl.createDiv({ cls: 'moyu-body' });
		this.pane = new WebviewPane(this.bodyEl, {
			onOpenUrl: (url) => {
				void this.pane?.load(url);
			},
			onNavigate: (state) => {
				this.updateNavigation(state);
			},
			onCommitted: () => {
				// 失败时 Chromium 的错误页也会触发 dom-ready，只有真正提交成功才清掉提示。
				if (this.statusKind === 'error') {
					this.clearStatus();
				}
			},
			onLoadFail: (failure) => {
				this.showLoadErrorState(failure);
			},
		});

		const site = this.findSite(this.siteId);
		if (site) {
			this.loadSite(site);
		}
	}

	/** 按站点网址加载；网址为空时给出说明，不触碰 webview。 */
	private loadSite(site: SiteConfig): void {
		const url = site.url.trim() ? normalizeUrl(site.url) : '';
		if (!url) {
			this.showEmptyUrlState();
			return;
		}
		this.clearStatus();
		void this.pane?.load(url);
	}

	private renderEmptyState(): void {
		this.contentEl.createDiv({ cls: 'moyu-empty' }, (empty) => {
			empty.createEl('p', { text: '还没有配置网页。' });
			empty.createEl('p', {
				cls: 'moyu-empty-hint',
				text: '在插件设置里添加站点后即可在这个标签里浏览。',
			});
			const button = empty.createEl('button', { cls: 'mod-cta', text: '打开设置' });
			button.addEventListener('click', () => {
				this.openPluginSettings();
			});
		});
	}

	/** 打开插件自己的设置页，空状态里的按钮共用。 */
	private openPluginSettings(): void {
		const setting = (
			this.app as unknown as {
				setting?: { open(): void; openTabById(id: string): void };
			}
		).setting;
		setting?.open();
		setting?.openTabById(this.plugin.manifest.id);
	}

	/**
	 * 在网页区域上方显示状态说明，样式与零站点空状态一致。
	 * 同一状态重复上报时直接跳过，避免加载失败事件多次触发造成闪烁。
	 */
	private showStatus(kind: 'empty' | 'error', key: string, build: (status: HTMLElement) => void): void {
		if (this.statusKind === kind && this.statusKey === key) {
			return;
		}
		this.clearStatus();
		if (!this.bodyEl) {
			return;
		}
		this.bodyEl.addClass('moyu-has-status');
		const status = this.bodyEl.createDiv({ cls: 'moyu-empty moyu-status' });
		this.statusEl = status;
		this.statusKind = kind;
		this.statusKey = key;
		build(status);
		this.applyMediaState();
	}

	private clearStatus(): void {
		if (!this.statusEl && !this.statusKind) {
			return;
		}
		this.statusEl?.remove();
		this.statusEl = null;
		this.statusKind = null;
		this.statusKey = '';
		this.bodyEl?.removeClass('moyu-has-status');
		this.applyMediaState();
	}

	private showEmptyUrlState(): void {
		const name = this.findSite(this.siteId)?.name || '这个站点';
		this.showStatus('empty', `empty-url:${this.siteId}:${name}`, (status) => {
			status.createEl('p', { text: `${name}还没有填写网址。` });
			status.createEl('p', {
				cls: 'moyu-empty-hint',
				text: '在插件设置里填写网址后，这个标签会自动加载页面。',
			});
			const button = status.createEl('button', { cls: 'mod-cta', text: '打开设置' });
			button.addEventListener('click', () => {
				this.openPluginSettings();
			});
		});
	}

	private showLoadErrorState(failure: LoadFailure): void {
		this.showStatus('error', failure.url, (status) => {
			status.createEl('p', { text: '网页加载失败。' });
			const reason = failure.description ? `原因：${failure.description}` : '地址可能无法访问。';
			status.createEl('p', {
				cls: 'moyu-empty-hint',
				text: `${failure.url} ｜ ${reason}`,
			});
			status.createEl('p', {
				cls: 'moyu-empty-hint',
				text: '检查网址是否正确，或在设置里更换站点。',
			});
			const retry = status.createEl('button', { cls: 'mod-cta', text: '重试' });
			retry.addEventListener('click', () => {
				this.clearStatus();
				const site = this.findSite(this.siteId);
				if (site) {
					this.loadSite(site);
				}
			});
			const settings = status.createEl('button', { text: '打开设置' });
			settings.addEventListener('click', () => {
				this.openPluginSettings();
			});
		});
	}

	private async switchSite(siteId: string): Promise<void> {
		const site = this.findSite(siteId);
		if (!site) {
			return;
		}
		this.siteId = site.id;
		this.plugin.settings.activeSiteId = site.id;
		await this.plugin.saveSettings();
		this.loadSite(site);
		this.refreshTabHeader();
	}

	private refreshTabHeader(): void {
		const leaf = this.leaf as unknown as { updateHeader?: () => void };
		leaf.updateHeader?.();
	}

	/** 监听本视图的激活/失活，重复 onOpen 时不会重复绑定。 */
	private bindWorkspaceEvents(): void {
		if (this.eventsBound) {
			return;
		}
		this.eventsBound = true;
		this.registerEvent(
			this.app.workspace.on('active-leaf-change', (leaf) => {
				if (leaf === this.leaf) {
					this.pane?.focus();
				}
				this.tabWatcher?.attach();
				this.syncVisibility();
			}),
		);
		this.registerEvent(
			this.app.workspace.on('layout-change', () => {
				this.tabWatcher?.attach();
				this.syncVisibility();
			}),
		);
	}

	/**
	 * 可见时轮询鼠标，切到别的标签后停止轮询；隐藏或窗口失焦时暂停媒体。
	 * 分屏时视图即使不是激活 leaf 也仍然可见，此时判定要继续工作。
	 * 钉住期间不轮询，也不会因鼠标离开而回退。
	 */
	private syncVisibility(): void {
		if (!this.pane) {
			return;
		}
		if (this.contentEl.isShown() && !this.pinned) {
			this.watcher?.start();
		} else {
			this.watcher?.stop();
		}
		this.applyMediaState();
	}

	/** 视图可见且窗口处于激活状态时才发声，其余情况按开关暂停并静音。 */
	private applyMediaState(): void {
		if (!this.pane) {
			return;
		}
		// 状态说明把网页藏起来时，旧页面可能还在后台播放声音，先静音。
		if (this.statusKind) {
			this.pane.setMuted(true);
			return;
		}
		if (this.windowFocused && this.contentEl.isShown()) {
			this.pane.setMuted(false);
			if (this.mediaPaused) {
				this.mediaPaused = false;
				this.pane.resumeMedia();
			}
			return;
		}
		if (this.plugin.settings.pauseMediaOnHide) {
			this.mediaPaused = true;
			this.pane.pauseMedia();
			this.pane.setMuted(true);
		}
	}

	private createWatcher(): void {
		this.watcher = new MouseWatcher({
			doc: this.contentEl.ownerDocument,
			getRect: () => this.getWatchRect(),
			intervalMs: () => this.plugin.settings.pollIntervalMs,
			hideDelayMs: () => this.plugin.settings.hideDelayMs,
			tolerancePx: () => this.plugin.settings.edgeTolerancePx,
			isBlocked: () => this.contentEl.ownerDocument.querySelector('.modal-container') !== null,
			onLeave: () => {
				if (this.pinned) {
					return;
				}
				this.plugin.handleMouseLeave(this.leaf);
			},
		});
	}

	private createFocusWatcher(): void {
		this.focusWatcher = new WindowFocusWatcher({
			win: this.contentEl.ownerDocument.defaultView ?? window,
			isGuestFocused: () => this.pane?.isFocused() ?? false,
			onChange: (focused) => {
				this.windowFocused = focused;
				this.syncVisibility();
				if (!focused) {
					this.fallbackOnBlur();
				}
			},
		});
		this.focusWatcher.attach();
	}

	/**
	 * 窗口失焦时直接回退一次，不再等待光标移出网页区域。
	 * 只在网页是当前视图时生效：分屏里用户正在笔记侧操作，切走应用不应把笔记换掉。
	 */
	private fallbackOnBlur(): void {
		if (this.pinned || !this.plugin.settings.hideOnBlur || !this.pane || !this.contentEl.isShown()) {
			return;
		}
		if (this.app.workspace.getActiveViewOfType(MoyuWebView) !== this) {
			return;
		}
		if (this.contentEl.ownerDocument.querySelector('.modal-container') !== null) {
			return;
		}
		this.plugin.handleMouseLeave(this.leaf);
	}

	private createTabWatcher(): void {
		this.tabWatcher = new TabWatcher({
			leaf: this.leaf,
			getDelayMs: () => this.plugin.settings.restoreDelayMs,
			onHover: () => {
				this.activateSelf();
			},
		});
		this.tabWatcher.attach();
	}

	private activateSelf(): void {
		if (this.app.workspace.getActiveViewOfType(MoyuWebView) === this) {
			return;
		}
		this.app.workspace.setActiveLeaf(this.leaf, { focus: true });
	}

	/** 判定区域 = 内容区 ∪ 网页标签头，保证从标签头切回后不会立刻被判为离开。 */
	private getWatchRect(): DOMRect | null {
		const content = this.contentEl.getBoundingClientRect();
		if (content.width <= 0 || content.height <= 0) {
			return null;
		}

		// 实时取标签头：标签栏重建后缓存的元素可能是已脱离文档的旧节点。
		const leaf = this.leaf as WorkspaceLeaf & { tabHeaderEl?: HTMLElement };
		const header = leaf.tabHeaderEl?.getBoundingClientRect() ?? null;
		if (!header || header.width <= 0 || header.height <= 0) {
			return content;
		}

		const left = Math.min(content.left, header.left);
		const top = Math.min(content.top, header.top);
		const right = Math.max(content.right, header.right);
		const bottom = Math.max(content.bottom, header.bottom);
		return new DOMRect(left, top, right - left, bottom - top);
	}

	private findSite(siteId: string | null): SiteConfig | undefined {
		if (!siteId) {
			return undefined;
		}
		return this.plugin.settings.sites.find((site) => site.id === siteId);
	}
}
