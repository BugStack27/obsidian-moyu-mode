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

/** 最后一次划选的校验状态：inPage 为 true 才视为真实选区。 */
export interface SelectionState {
	text: string;
	source: 'current' | 'cache' | 'none' | 'invalid';
	inPage: boolean;
	currentInPage: boolean;
	at: number;
	url: string;
	frames?: number;
	bodyLength?: number;
	currentRaw?: string;
	cachedRaw?: string;
	iframeSrcs?: string[];
	boundFrames?: number;
}

const PAGE_TEXT_PROBE = `
	(() => {
		const bodies = [];
		const visit = (win) => {
			try { if (!win.document?.body) return; } catch (_) { return; }
			bodies.push(String(win.document.body.innerText ?? ''));
			try {
				for (const el of Array.from(win.document.querySelectorAll('iframe'))) {
					if (el.contentWindow) visit(el.contentWindow);
				}
			} catch (_) {}
		};
		visit(window);
		return bodies.join('\\n');
	})()
`;

const SELECTION_PROBE = `
	(() => {
		window.__moyuBindSelection?.();
		const norm = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim();
		const frames = [];
		const visit = (win) => {
			try { if (!win.document?.body) return; } catch (_) { return; }
			frames.push(win);
			try {
				for (const el of Array.from(win.document.querySelectorAll('iframe'))) {
					if (el.contentWindow) visit(el.contentWindow);
				}
			} catch (_) {}
		};
		visit(window);
		const bodies = [];
		let current = '';
		for (const w of frames) {
			try {
				bodies.push(String(w.document.body.innerText ?? ''));
				const sel = String(w.getSelection()?.toString() ?? '');
				if (sel && !current) current = sel;
			} catch (_) {}
		}
		const body = norm(bodies.join(' '));
		const cached = String(window.__moyuLastSelection ?? '');
		const inBody = (t) => !!t && body.includes(norm(t));
		const currentValid = inBody(current);
		const cachedValid = inBody(cached);
		let text = '';
		let source = 'none';
		if (currentValid) {
			window.__moyuLastSelection = current;
			text = current;
			source = 'current';
		} else if (cachedValid) {
			text = cached;
			source = 'cache';
		} else {
			window.__moyuLastSelection = '';
			source = current || cached ? 'invalid' : 'none';
		}
		const iframeSrcs = [];
		const collectSrcs = (w) => {
			try {
				for (const el of Array.from(w.document.querySelectorAll('iframe'))) {
					iframeSrcs.push(String(el.getAttribute('src') ?? '').slice(0, 120));
					if (el.contentWindow) collectSrcs(el.contentWindow);
				}
			} catch (_) {}
		};
		collectSrcs(window);
		return JSON.stringify({
			text,
			source,
			inPage: inBody(text),
			currentInPage: currentValid,
			cachedInPage: cachedValid,
			frames: frames.length,
			boundFrames: frames.filter((w) => w.__moyuFrameBound).length,
			bodyLength: body.length,
			currentRaw: current.slice(0, 100),
			cachedRaw: cached.slice(0, 100),
			iframeSrcs: iframeSrcs.slice(0, 12),
			url: location.href
		});
	})()
`;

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
			this.injectSelectionCache();
			this.emitNavigation();
		});

		this.webview.addEventListener('did-navigate', () => {
			this.clearSelectionCache();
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

	/** 浏览器当前真实地址（含页内导航），供外部查询用户正在看的页面。 */
	getCurrentUrl(): string {
		if (!this.ready) {
			return this.currentUrl;
		}
		try {
			return this.webview.getURL() || this.currentUrl;
		} catch {
			return this.currentUrl;
		}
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

	/** 读取经页面正文校验的真实选区；隐藏标签读不到当前选区时回退到最近一次缓存。 */
	async getSelection(): Promise<string> {
		return (await this.probeSelection()).text;
	}

	/** 返回最后一次划选的完整校验状态，供外部判断选区是否真实。 */
	async getSelectionStatus(): Promise<string> {
		return JSON.stringify(await this.probeSelection());
	}

	private async probeSelection(): Promise<SelectionState> {
		if (!this.ready) {
			return {
				text: '',
				source: 'none',
				inPage: false,
				currentInPage: false,
				at: Date.now(),
				url: this.currentUrl,
			};
		}
		try {
			const raw = await this.webview.executeJavaScript(SELECTION_PROBE);
			const parsed = typeof raw === 'string' ? JSON.parse(raw) as Partial<SelectionState> : {};
			const state: SelectionState = {
				text: typeof parsed.text === 'string' ? parsed.text : '',
				source: parsed.source ?? 'none',
				inPage: parsed.inPage === true,
				currentInPage: parsed.currentInPage === true,
				at: Date.now(),
				url: typeof parsed.url === 'string' ? parsed.url : this.currentUrl,
				frames: typeof parsed.frames === 'number' ? parsed.frames : undefined,
				bodyLength: typeof parsed.bodyLength === 'number' ? parsed.bodyLength : undefined,
				currentRaw: typeof parsed.currentRaw === 'string' ? parsed.currentRaw : undefined,
				cachedRaw: typeof parsed.cachedRaw === 'string' ? parsed.cachedRaw : undefined,
				iframeSrcs: Array.isArray(parsed.iframeSrcs) ? parsed.iframeSrcs : undefined,
				boundFrames: typeof parsed.boundFrames === 'number' ? parsed.boundFrames : undefined,
			};
			return state;
		} catch (error) {
			console.error('摸鱼模式：校验选区失败', error);
			return {
				text: '',
				source: 'invalid',
				inPage: false,
				currentInPage: false,
				at: Date.now(),
				url: this.currentUrl,
			};
		}
	}

	/** 读取页面正文文本（含可读的同源 iframe）。 */
	async getPageText(): Promise<string> {
		if (!this.ready) {
			return '';
		}
		const result = await this.webview.executeJavaScript(PAGE_TEXT_PROBE);
		return typeof result === 'string' ? result : '';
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

	/** 选区活跃时记录文本：窗口失焦或标签隐藏后 getSelection() 读不到，需要这份缓存。 */
	private injectSelectionCache(): void {
		this.webview
			.executeJavaScript(`
				(() => {
					if (window.__moyuSelectionBound) return;
					window.__moyuSelectionBound = true;
					const keep = (event) => {
						try {
							const target = event?.target;
							const doc = target?.nodeType === 9 ? target : (target?.ownerDocument ?? document);
							const win = doc.defaultView ?? window;
							const text = String(win.getSelection()?.toString() ?? '');
							if (text) window.__moyuLastSelection = text;
						} catch (_) {}
					};
					const bind = (win) => {
						try {
							if (!win.document?.body || win.__moyuFrameBound) return;
							win.__moyuFrameBound = true;
							win.document.addEventListener('selectionchange', keep, true);
							win.document.addEventListener('mouseup', keep, true);
							win.document.addEventListener('keyup', keep, true);
							for (const el of Array.from(win.document.querySelectorAll('iframe'))) {
								if (el.contentWindow) bind(el.contentWindow);
							}
						} catch (_) {}
					};
					window.__moyuBindSelection = () => bind(window);
					window.addEventListener('load', window.__moyuBindSelection, true);
					bind(window);
				})();
			`)
			.catch(() => {
				// 页面禁止脚本注入时无缓存，getSelection() 仍尝试实时读取。
			});
	}

	/** 主框架导航后清掉旧页面选区，避免跨页面返回无关文本。 */
	private clearSelectionCache(): void {
		if (!this.ready) {
			return;
		}
		this.webview
			.executeJavaScript('window.__moyuLastSelection = "";')
			.catch(() => {});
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
