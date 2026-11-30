interface ElectronWebContents {
	isFocused?: () => boolean;
}

interface ElectronWebviewElement extends HTMLElement {
	loadURL(url: string): Promise<void>;
	reload(): void;
	executeJavaScript(code: string): Promise<unknown>;
	setAudioMuted(muted: boolean): void;
	getWebContents?(): ElectronWebContents | null;
	canGoBack(): boolean;
	goBack(): void;
	canGoForward(): boolean;
	goForward(): void;
	getURL(): string;
}

export interface NavigationState {
	canGoBack: boolean;
	canGoForward: boolean;
	url: string;
}

export interface LoadFailure {
	url: string;
	description: string;
	code: number;
}

export interface WebviewPaneOptions {
	onOpenUrl: (url: string) => void;
	onNavigate?: (state: NavigationState) => void;
	onLoadFail?: (failure: LoadFailure) => void;
	/** 主框架导航真正提交成功时触发；失败时会显示 Chromium 错误页，不会触发。 */
	onCommitted?: () => void;
}

const OPEN_MARKER = '__MOYU_OPEN__';

/**
 * 负责一个 webview 元素的创建、导航与生命周期。
 * 首次加载用 src 属性，之后切换站点复用同一个元素，保留登录态与历史。
 */
export class WebviewPane {
	private readonly webview: ElectronWebviewElement;
	private ready = false;
	private currentUrl = '';

	constructor(container: HTMLElement, private readonly options: WebviewPaneOptions) {
		// webview 是 Electron 自定义元素，未收录在 HTMLElementTagNameMap 的类型里，运行时仍可按标签名创建。
		const webviewEl = container.createEl('webview' as keyof HTMLElementTagNameMap);
		this.webview = webviewEl as unknown as ElectronWebviewElement;
		this.webview.setAttribute('partition', 'persist:moyu');

		this.webview.addEventListener('dom-ready', () => {
			this.ready = true;
			this.injectClickInterceptor();
			this.emitNavigation();
		});

		this.webview.addEventListener('did-navigate', () => {
			this.options.onCommitted?.();
			this.emitNavigation();
		});

		this.webview.addEventListener('did-navigate-in-page', () => {
			this.options.onCommitted?.();
			this.emitNavigation();
		});

		this.webview.addEventListener('did-fail-load', (event: Event) => {
			const detail = event as Event & {
				errorCode?: number;
				errorDescription?: string;
				validatedURL?: string;
				isMainFrame?: boolean;
			};
			// -3 是用户主动中断或重定向取消，子框架失败不影响整页，都不算加载失败。
			if (detail.isMainFrame === false || detail.errorCode === -3) {
				return;
			}
			this.reportLoadFailure(
				detail.validatedURL || this.currentUrl,
				detail.errorDescription ?? '',
				detail.errorCode ?? 0,
			);
		});

		this.webview.addEventListener('console-message', (event: Event) => {
			const message = (event as Event & { message?: unknown }).message;
			if (typeof message !== 'string' || !message.startsWith(OPEN_MARKER)) {
				return;
			}
			const url = message.slice(OPEN_MARKER.length);
			if (url) {
				this.options.onOpenUrl(url);
			}
		});
	}

	async load(url: string): Promise<void> {
		if (!url) {
			return;
		}
		this.currentUrl = url;
		if (!this.ready) {
			this.webview.setAttribute('src', url);
			this.emitNavigation(url);
			return;
		}
		try {
			await this.webview.loadURL(url);
			this.emitNavigation(url);
		} catch (error) {
			console.error('摸鱼模式：网页加载失败', error);
			const message = error instanceof Error ? error.message : '';
			// 新导航取代旧导航时也会 reject，与 did-fail-load 的 -3 一样不算失败。
			if (/ERR_ABORTED|\(-3\)/.test(message)) {
				return;
			}
			this.reportLoadFailure(url, message, 0);
		}
	}

	reload(): void {
		if (this.ready) {
			this.webview.reload();
		}
	}

	canGoBack(): boolean {
		return this.ready && this.webview.canGoBack();
	}

	goBack(): void {
		if (this.canGoBack()) {
			this.webview.goBack();
		}
	}

	canGoForward(): boolean {
		return this.ready && this.webview.canGoForward();
	}

	goForward(): void {
		if (this.canGoForward()) {
			this.webview.goForward();
		}
	}

	/** 当前配置的站点地址，用于和设置比较是否需要重新加载。 */
	getUrl(): string {
		return this.currentUrl;
	}

	setMuted(muted: boolean): void {
		if (!this.ready) {
			return;
		}
		this.webview.setAudioMuted(muted);
	}

	focus(): void {
		this.webview.focus();
	}

	/** 焦点是否落在网页内容里，用于区分「点了网页」和「切到其他应用」。 */
	isFocused(): boolean {
		if (!this.ready) {
			return false;
		}
		try {
			return this.webview.getWebContents?.()?.isFocused?.() ?? false;
		} catch {
			return false;
		}
	}

	/** 记下正在播放的媒体并暂停，恢复后由 resumeMedia 续播。 */
	pauseMedia(): void {
		if (!this.ready) {
			return;
		}
		this.webview
			.executeJavaScript(`
				(() => {
					const paused = [];
					document.querySelectorAll('video, audio').forEach((media) => {
						try {
							if (media.paused) return;
							media.pause();
							paused.push(media);
						} catch (error) {
							// 部分媒体元素不可控，忽略即可。
						}
					});
					const previous = Array.isArray(window.__moyuPausedMedia) ? window.__moyuPausedMedia : [];
					window.__moyuPausedMedia = previous.concat(paused);
				})();
			`)
			.catch(() => {
				// 页面禁止脚本注入时无法暂停，静音仍然生效。
			});
	}

	/** 只续播此前由插件暂停的媒体，用户自己暂停的不动。 */
	resumeMedia(): void {
		if (!this.ready) {
			return;
		}
		this.webview
			.executeJavaScript(`
				(() => {
					const paused = Array.isArray(window.__moyuPausedMedia) ? window.__moyuPausedMedia : [];
					window.__moyuPausedMedia = [];
					paused.forEach((media) => {
						try {
							const result = media.play();
							if (result && typeof result.catch === 'function') {
								result.catch(() => {});
							}
						} catch (error) {
							// 自动播放受限或页面禁止时忽略，保持静音即可。
						}
					});
				})();
			`)
			.catch(() => {
				// 页面禁止脚本注入时无法续播，忽略即可。
			});
	}

	destroy(): void {
		this.webview.remove();
	}

	private reportLoadFailure(url: string, description: string, code: number): void {
		this.options.onLoadFail?.({ url, description, code });
	}

	private emitNavigation(url?: string): void {
		const resolved = url ?? (this.ready ? this.webview.getURL() : '');
		this.options.onNavigate?.({
			canGoBack: this.canGoBack(),
			canGoForward: this.canGoForward(),
			url: resolved,
		});
	}

	/**
	 * 拦截 target="_blank" 的链接，让它们在当前视图内导航。
	 */
	private injectClickInterceptor(): void {
		this.webview
			.executeJavaScript(`
				(() => {
					if (window.__moyuClickBound) return;
					window.__moyuClickBound = true;
					document.addEventListener('click', (event) => {
						const target = event.target;
						if (!(target instanceof Element)) return;
						const anchor = target.closest('a[target="_blank"]');
						if (!anchor || !anchor.href) return;
						event.preventDefault();
						console.log('${OPEN_MARKER}' + anchor.href);
					}, true);
				})();
			`)
			.catch(() => {
				// 部分页面禁止注入脚本，忽略即可，链接会在页面内正常跳转。
			});
	}
}
