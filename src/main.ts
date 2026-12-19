import { App, Plugin, PluginSettingTab, Setting, Notice, Modal, Platform, TFolder } from 'obsidian';
import {
	WebClippersSettings, DEFAULT_SETTINGS,
	MODAL_MIN_WIDTH, MODAL_DEFAULT_WIDTH, MODAL_VIEWPORT_MARGIN, MODAL_RECT_VERSION,
} from './settings';
import { clipWebPage, extractUrl } from './clipper';
import { stageProgress } from './progress';

export default class WebClippersPlugin extends Plugin {
	settings: WebClippersSettings;

	/** 后台剪藏槽位（同一时间只允许一个，第二个接管请求会被提示等待） */
	backgroundActive: boolean = false;
	private statusBarEl: HTMLElement | null = null;

	tryAcquireBackgroundSlot(): boolean {
		if (this.backgroundActive) return false;
		this.backgroundActive = true;
		return true;
	}

	updateBackgroundStatus(message: string) {
		if (!this.statusBarEl) return;
		this.statusBarEl.setText(message);
		this.statusBarEl.show();
	}

	releaseBackgroundSlot() {
		this.backgroundActive = false;
		if (this.statusBarEl) {
			this.statusBarEl.hide();
			this.statusBarEl.empty();
		}
	}

	async onload() {
		await this.loadSettings();

		this.statusBarEl = this.addStatusBarItem();
		this.statusBarEl.hide();

		this.addRibbonIcon('scissors', '网页剪藏', () => {
			new WebClipperModal(this.app, this).open();
		});

		this.addCommand({
			id: 'clip-web-page',
			name: '剪藏网页',
			callback: () => {
				new WebClipperModal(this.app, this).open();
			},
		});

		this.addCommand({
			id: 'clip-clipboard-url',
			name: '剪藏剪贴板中的链接',
			callback: async () => {
				try {
					const text = await navigator.clipboard.readText();
					const url = extractUrl(text);
					if (!url) {
						new Notice('剪贴板中没有有效的 URL');
						return;
					}
					await this.performClip(url);
				} catch (e) {
					new Notice('读取剪贴板失败：' + (e as Error).message);
				}
			},
		});

		this.addSettingTab(new WebClippersSettingTab(this.app, this));
	}

	onunload() {
		this.statusBarEl?.remove();
		this.statusBarEl = null;
	}

	async performClip(url: string) {
		const notice = new Notice('正在剪藏...', 0);
		try {
			const { file, updated } = await clipWebPage(url, this.vault, this.settings, (msg) => {
				notice.setMessage(msg);
			});
			notice.hide();
			new Notice((updated ? '已更新：' : '已剪藏：') + file.basename);
			if (this.settings.openAfterClip) {
				this.app.workspace.openLinkText(file.path, '', true);
			}
		} catch (e) {
			notice.hide();
			new Notice('剪藏失败：' + (e as Error).message);
		}
	}

	async loadSettings() {
		const saved = await this.loadData() || {};
		// 迁移：旧版本 savePath 为根目录或旧默认值时，升级到新默认值
		const oldPaths = ['', '/', 'Easy Web Clipper'];
		if (!saved.savePath || oldPaths.includes(saved.savePath)) {
			saved.savePath = DEFAULT_SETTINGS.savePath;
		}
		this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);

		// 布局规则变更（改为只记忆宽度、默认宽度收窄）后作废旧记录
		if (this.settings.modalRectVersion !== MODAL_RECT_VERSION) {
			this.settings.modalRect = null;
			this.settings.modalRectVersion = MODAL_RECT_VERSION;
		}
	}

	async saveSettings() {
		await this.saveData(this.settings);
	}
}

/**
 * 剪藏窗口：可拖拽（顶部标题栏）、可拖动左右边缘调整宽度（高度随内容自适应），
 * 位置与宽度会记住，下次打开时恢复。
 */
class WebClipperModal extends Modal {
	plugin: WebClippersPlugin;
	settings: WebClippersSettings;
	url: string = '';
	isProcessing: boolean = false;

	/** 已移交后台：窗口关闭后进度改走状态栏，DOM 引用不再使用 */
	private detached = false;
	/** 是否持有后台状态栏槽位（未持有时完成后只提示不占状态栏） */
	private ownsStatusSlot = false;
	private lastMessage = '';
	private lastProgress = 0;
	private progressEl: HTMLElement | null = null;
	private progressFill: HTMLElement | null = null;
	private progressText: HTMLElement | null = null;

	private handleWindowResize = () => this.clampIntoViewport();
	private handleGeometries: Array<{ handle: HTMLElement; dir: 'w' | 'e' }> = [];

	constructor(app: App, plugin: WebClippersPlugin) {
		super(app);
		this.plugin = plugin;
		this.settings = plugin.settings;
	}

	onOpen() {
		const { contentEl, modalEl, containerEl, titleEl } = this;
		contentEl.empty();

		// 移动端（含平板）：不走「可拖拽浮动窗口」范式，交还 Obsidian 默认的居中布局，
		// 由 .ewc-mobile 样式提供大触摸目标的居中卡片形态；跳过拖拽 / 缩放 / 坐标恢复。
		if (Platform.isMobile) {
			modalEl.addClass('ewc-modal', 'ewc-mobile');
			titleEl.addClass('ewc-modal-header');
			titleEl.setText('网页剪藏');
			contentEl.addClass('ewc-modal-content');
			this.buildContent(contentEl);
			return;
		}

		containerEl.addClass('ewc-modal-container');
		modalEl.addClass('ewc-modal');
		// 标题栏 = 拖拽把手
		titleEl.addClass('ewc-modal-header');
		titleEl.setText('网页剪藏');
		contentEl.addClass('ewc-modal-content');

		// 窗口的静态样式全部由 styles.css 的 ewc-* 类提供（遵循官方「不要硬编码样式」要求）
		// JS 只负责动态值：坐标、宽度、高度上限

		this.buildContent(contentEl);
		this.createResizeHandles(modalEl);

		// 兜底：若 styles.css 未生效（例如手动部署时漏掉该文件），补上布局必需样式，
		// 避免窗口退化成「固定居中、不能拖拽也不能缩放」。只设几何，不含任何颜色值。
		this.ensureLayoutStyles();

		// 恢复上次的窗口位置与尺寸（无记录则居中 + 内容自然高度）
		this.applyInitialLayout();

		this.setupDrag();
		window.addEventListener('resize', this.handleWindowResize);
	}

	onClose() {
		window.removeEventListener('resize', this.handleWindowResize);
		// 剪藏进行中直接关窗（右上角 X / Esc）= 自动移交后台，不中断任务
		if (this.isProcessing) this.detachToBackground();
		this.contentEl.empty();
		this.progressEl = null;
		this.progressFill = null;
		this.progressText = null;
	}

	// ---------- 内容 ----------

	private buildContent(contentEl: HTMLElement) {
		// URL 输入框（样式见 styles.css 的 .ewc-input）
		const urlInput = contentEl.createEl('input', {
			type: 'text',
			cls: 'ewc-input',
			attr: { placeholder: '粘贴网页链接或分享文案' },
		});

		navigator.clipboard.readText().then(clipText => {
			const url = extractUrl(clipText);
			if (url) { urlInput.value = url; this.url = url; }
		}).catch(() => { });

		urlInput.addEventListener('input', (e: Event) => {
			this.url = (e.target as HTMLInputElement).value;
		});
		// 粘贴时自动清洗：分享文案整段粘贴（知乎/小红书「标题 + 链接」等），只保留其中的 URL
		urlInput.addEventListener('paste', (e: ClipboardEvent) => {
			const text = e.clipboardData?.getData('text/plain') ?? '';
			const cleaned = extractUrl(text);
			if (cleaned) {
				e.preventDefault();
				urlInput.value = cleaned;
				this.url = cleaned;
			}
		});
		urlInput.addEventListener('keydown', (e: KeyboardEvent) => {
			if (e.key === 'Enter' && !this.isProcessing) this.doClip();
		});

		// 保存路径（只读文本 + 提示）
		contentEl.createDiv({ cls: 'ewc-label', text: '保存至' });
		contentEl.createDiv({ cls: 'ewc-path', text: this.settings.savePath });
		contentEl.createDiv({ cls: 'ewc-hint', text: '可在设置中修改默认保存路径' });

		// 底部按钮（窄窗口时自动换行，不会被截断）
		// 主按钮复用 Obsidian 内置的 .mod-cta 样式，避免硬编码颜色
		// 剪藏进行中（contentEl 挂 is-clipping）时取消/剪藏隐藏、后台按钮出现
		const actions = contentEl.createDiv({ cls: 'ewc-actions' });

		const cancelBtn = actions.createEl('button', { cls: 'ewc-btn ewc-btn-cancel', text: '取消' });
		cancelBtn.addEventListener('click', () => this.close());

		const clipBtn = actions.createEl('button', { cls: 'ewc-btn mod-cta ewc-btn-clip', text: '剪藏' });
		clipBtn.addEventListener('click', () => this.doClip());

		const bgBtn = actions.createEl('button', { cls: 'ewc-btn ewc-btn-bg', text: '后台' });
		bgBtn.addEventListener('click', () => {
			this.detachToBackground();
			this.close();
		});

		// 进度区：细进度条 + 阶段文字（默认隐藏，is-clipping 时显示，样式见 styles.css）
		this.progressEl = contentEl.createDiv({ cls: 'ewc-progress' });
		const track = this.progressEl.createDiv({ cls: 'ewc-progress-track' });
		this.progressFill = track.createDiv({ cls: 'ewc-progress-fill' });
		this.progressText = this.progressEl.createDiv({ cls: 'ewc-progress-text' });
	}

	// ---------- 进度 ----------

	/** 阶段文字 → 窗口进度条 / 状态栏（requestUrl 无法流式，按阶段加权映射） */
	private handleProgress(message: string) {
		this.lastMessage = message;
		if (this.detached) {
			if (this.ownsStatusSlot) this.plugin.updateBackgroundStatus(message);
			return;
		}
		if (!this.progressEl || !this.progressText) return;
		this.progressText.setText(message);
		const value = stageProgress(message);
		if (typeof value === 'number') {
			this.progressEl.removeClass('ewc-progress-pulse');
			this.lastProgress = Math.max(this.lastProgress, value);
			if (this.progressFill) this.progressFill.style.width = (this.lastProgress * 100).toFixed(1) + '%';
		} else if (value === 'pulse') {
			this.progressEl.addClass('ewc-progress-pulse');
		}
	}

	/** 移交后台：窗口可关，任务继续；槽位被占时降级为"完成后直接弹笔记" */
	private detachToBackground() {
		if (!this.isProcessing || this.detached) return;
		this.detached = true;
		this.ownsStatusSlot = this.plugin.tryAcquireBackgroundSlot();
		if (this.ownsStatusSlot) {
			this.plugin.updateBackgroundStatus(this.lastMessage || '正在剪藏...');
		} else {
			new Notice('已有后台剪藏进行中，本次将在完成后直接提示并打开笔记');
		}
	}

	// ---------- 布局：位置 / 宽度 ----------

	private applyInitialLayout() {
		const modal = this.modalEl;
		const saved = this.plugin.settings.modalRect;

		// 高度不可调整，始终由内容决定；只记忆位置与宽度
		const width = saved && saved.width > 0 ? saved.width : MODAL_DEFAULT_WIDTH;
		modal.style.width = this.clampWidth(width) + 'px';
		this.applyMaxHeight();

		if (saved && (saved.x !== 0 || saved.y !== 0)) {
			this.setPosition(saved.x, saved.y);
			return;
		}

		// 首次打开：按内容算出自然高度，再居中
		this.setPosition(
			(window.innerWidth - modal.offsetWidth) / 2,
			(window.innerHeight - modal.offsetHeight) / 2.4
		);
	}

	private clampWidth(width: number): number {
		return Math.round(Math.max(MODAL_MIN_WIDTH, Math.min(width, window.innerWidth)));
	}

	/** 高度上限：内容再高也不超出屏幕，超出部分在内容区滚动 */
	private applyMaxHeight() {
		const max = Math.max(120, window.innerHeight - MODAL_VIEWPORT_MARGIN * 2);
		this.modalEl.style.setProperty('max-height', max + 'px', 'important');
	}

	/** 把窗口限制在可视区域内 */
	private clampPosition(x: number, y: number): { x: number; y: number } {
		const winW = window.innerWidth;
		const winH = window.innerHeight;
		const w = this.modalEl.offsetWidth;
		const h = this.modalEl.offsetHeight;
		const left = Math.min(Math.max(0, x), Math.max(0, winW - w));
		const top = Math.min(Math.max(0, y), Math.max(0, winH - h));
		return { x: Math.round(left), y: Math.round(top) };
	}

	private setPosition(x: number, y: number) {
		const pos = this.clampPosition(x, y);
		this.modalEl.style.left = pos.x + 'px';
		this.modalEl.style.top = pos.y + 'px';
	}

	/** 浏览器窗口尺寸变化时，保证弹窗仍完整可见 */
	private clampIntoViewport() {
		const r = this.modalEl.getBoundingClientRect();
		if (!r.width || !r.height) return;
		this.applyMaxHeight();
		this.setPosition(r.left, r.top);
	}

	private saveLayout() {
		const r = this.modalEl.getBoundingClientRect();
		if (!r.width || !r.height) return;
		this.plugin.settings.modalRect = {
			x: Math.round(r.left),
			y: Math.round(r.top),
			width: Math.round(r.width),
			height: Math.round(r.height),
		};
		void this.plugin.saveSettings();
	}

	// ---------- 拖拽 ----------

	private setupDrag() {
		const header = this.titleEl;
		const doc = this.containerEl.ownerDocument;

		header.addEventListener('pointerdown', (e: PointerEvent) => {
			if (e.pointerType === 'mouse' && e.button !== 0) return;
			const target = e.target as HTMLElement;
			// 关闭按钮 / 输入控件上不触发拖拽
			if (target.closest('.modal-close-button, input, textarea, select, button, a')) return;

			const rect = this.modalEl.getBoundingClientRect();
			const offsetX = e.clientX - rect.left;
			const offsetY = e.clientY - rect.top;

			const body = doc.body;
			body.addClass('ewc-dragging');

			const onMove = (ev: PointerEvent) => {
				// 拖拽只改变坐标，宽度保持不变
				this.setPosition(ev.clientX - offsetX, ev.clientY - offsetY);
			};

			const onUp = () => {
				doc.removeEventListener('pointermove', onMove, true);
				doc.removeEventListener('pointerup', onUp, true);
				doc.removeEventListener('pointercancel', onUp, true);
				body.removeClass('ewc-dragging');
				this.saveLayout();
			};

			doc.addEventListener('pointermove', onMove, true);
			doc.addEventListener('pointerup', onUp, true);
			doc.addEventListener('pointercancel', onUp, true);
			e.preventDefault();
		});
	}

	// ---------- 缩放 ----------

	private createResizeHandles(modalEl: HTMLElement) {
		const doc = this.containerEl.ownerDocument;
		this.handleGeometries = [];

		// 只保留左右两条边：宽度可调，高度由内容自适应
		// 手柄的几何与光标由 styles.css 的 .ewc-resize-* 提供
		for (const dir of ['w', 'e'] as const) {
			const handle = modalEl.createDiv({ cls: ['ewc-resize-handle', `ewc-resize-${dir}`] });
			handle.addEventListener('pointerdown', (e: PointerEvent) => this.startResize(e, doc, dir));
			this.handleGeometries.push({ handle, dir });
		}
	}

	/**
	 * 兜底：仅当 styles.css 未生效时补写布局必需样式（不含任何颜色值）。
	 * 正常环境下 styles.css 一定会加载，这里不会执行任何写入，
	 * 因此既满足官方「不要硬编码样式」要求，也不会出现窗口无法拖拽/缩放的退化。
	 */
	private ensureLayoutStyles() {
		const computed = this.modalEl.ownerDocument.defaultView?.getComputedStyle(this.modalEl);
		if (computed && computed.position === 'fixed') return; // 样式表已生效，无需兜底

		this.modalEl.style.cssText +=
			';position:fixed;margin:0;max-width:none;display:flex;flex-direction:column;' +
			'box-sizing:border-box;overflow:hidden;';
		this.contentEl.style.cssText += ';flex:1 1 auto;overflow:auto;';
		for (const { handle, dir } of this.handleGeometries) {
			handle.style.cssText +=
				`;position:absolute;top:0;bottom:0;${dir === 'w' ? 'left' : 'right'}:0;` +
				'width:10px;cursor:ew-resize;touch-action:none;';
		}
	}

	private startResize(e: PointerEvent, doc: Document, dir: 'w' | 'e') {
		if (e.pointerType === 'mouse' && e.button !== 0) return;
		e.preventDefault();
		e.stopPropagation();

		const start = this.modalEl.getBoundingClientRect();
		const originX = e.clientX;
		const body = doc.body;
		// 注意：Obsidian 的 addClass 底层是 classList.add()，一个参数里不能带空格
		body.addClass('ewc-resizing', `ewc-resizing-${dir}`);

		const onMove = (ev: PointerEvent) => {
			const dx = ev.clientX - originX;
			let left = start.left;
			let width = dir === 'e' ? start.width + dx : start.width - dx;
			if (dir === 'w') left = start.left + dx;

			// 最小宽度：贴住最小边时位置跟着吸附，避免鼠标与窗口脱节
			if (width < MODAL_MIN_WIDTH) {
				if (dir === 'w') left = start.left + start.width - MODAL_MIN_WIDTH;
				width = MODAL_MIN_WIDTH;
			}

			this.modalEl.style.width = this.clampWidth(width) + 'px';
			// 高度随内容重排，重新校正纵向位置，避免底部被顶出屏幕
			this.setPosition(left, this.modalEl.getBoundingClientRect().top);
		};

		const onUp = () => {
			doc.removeEventListener('pointermove', onMove, true);
			doc.removeEventListener('pointerup', onUp, true);
			doc.removeEventListener('pointercancel', onUp, true);
			body.removeClass('ewc-resizing', `ewc-resizing-${dir}`);
			this.saveLayout();
		};

		doc.addEventListener('pointermove', onMove, true);
		doc.addEventListener('pointerup', onUp, true);
		doc.addEventListener('pointercancel', onUp, true);
	}

	// ---------- 剪藏 ----------

	async doClip() {
		if (this.isProcessing) return;
		// 支持直接粘贴分享文案整段文本（如小红书「标题+短链+链接」），自动提取其中的 URL
		const url = extractUrl(this.url.trim()) || this.url.trim();
		if (!url) { new Notice('请输入网页链接'); return; }
		if (!url.startsWith('http://') && !url.startsWith('https://')) { new Notice('请输入有效的 URL'); return; }

		this.isProcessing = true;
		this.detached = false;
		this.ownsStatusSlot = false;
		this.lastMessage = '';
		this.lastProgress = 0;
		this.contentEl.addClass('is-clipping');
		try {
			const { file, updated } = await clipWebPage(
				url,
				this.app.vault,
				this.settings,
				(msg) => this.handleProgress(msg)
			);
			const doneText = (updated ? '已更新：' : '已剪藏：') + file.basename;
			this.isProcessing = false;
			if (this.detached) {
				// 后台完成：无视 openAfterClip，始终自动弹出笔记
				if (this.ownsStatusSlot) this.plugin.releaseBackgroundSlot();
				new Notice(doneText);
				this.app.workspace.openLinkText(file.path, '', true);
			} else {
				this.close();
				new Notice(doneText);
				if (this.settings.openAfterClip) {
					this.app.workspace.openLinkText(file.path, '', true);
				}
			}
		} catch (e) {
			this.isProcessing = false;
			if (this.detached) {
				if (this.ownsStatusSlot) this.plugin.releaseBackgroundSlot();
				new Notice('剪藏失败：' + (e as Error).message);
			} else {
				this.contentEl.removeClass('is-clipping', 'ewc-progress-pulse');
				new Notice('剪藏失败：' + (e as Error).message);
			}
		}
	}
}

class WebClippersSettingTab extends PluginSettingTab {
	plugin: WebClippersPlugin;

	constructor(app: App, plugin: WebClippersPlugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();

		containerEl.createEl('h2', { text: 'Easy Web Clipper 设置' });

		// 获取所有文件夹
		// 直接枚举 TFolder 自身，而不是取条目的 f.parent.path：后者只能拿到「有子条目」的
		// 文件夹的父级，空文件夹不会被任何条目带出来，因而永远不出现在下拉里。
		// 这里用 getAllLoadedFiles() + TFolder（均为 @since 0.9.7）而不是 vault.getAllFolders()
		// （@since 1.6.6），因为本插件 minAppVersion 为 0.15.0，需要兼容老版本 Obsidian。
		const folderSet = new Set<string>();
		this.app.vault.getAllLoadedFiles().forEach((f) => {
			if (f instanceof TFolder && !f.isRoot()) {
				folderSet.add(f.path);
			}
		});
		folderSet.add(''); // 根目录
		const folders = Array.from(folderSet).sort((a, b) => {
			if (a === '') return -1;
			if (b === '') return 1;
			return a.localeCompare(b);
		});

		const saveSetting = new Setting(containerEl)
			.setName('默认保存路径')
			.setDesc('剪藏笔记保存的默认文件夹路径');

		// 文本输入框
		saveSetting.addText((text) =>
			text
				.setPlaceholder('EasyWebClipper')
				.setValue(this.plugin.settings.savePath)
				.onChange(async (value) => {
					this.plugin.settings.savePath = value || DEFAULT_SETTINGS.savePath;
					await this.plugin.saveSettings();
				})
		);

		// 文件夹下拉选择器
		saveSetting.addDropdown((dropdown) => {
			dropdown.addOption('', '/（根目录）');
			folders.filter(f => f !== '').forEach(f => {
				dropdown.addOption(f, f);
			});
			dropdown.setValue(this.plugin.settings.savePath);
			dropdown.onChange(async (value) => {
				this.plugin.settings.savePath = value || DEFAULT_SETTINGS.savePath;
				await this.plugin.saveSettings();
			});
		});

		new Setting(containerEl)
			.setName('包含 Front Matter')
			.setDesc('是否在笔记开头添加 YAML 元数据')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.includeFrontMatter)
					.onChange(async (value) => {
						this.plugin.settings.includeFrontMatter = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('包含来源链接')
			.setDesc('在 Front Matter 中记录原始网页地址')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.includeSourceUrl)
					.onChange(async (value) => {
						this.plugin.settings.includeSourceUrl = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('查重覆盖')
			.setDesc('同一来源链接重复剪藏时整篇覆盖已有笔记，不生成时间戳副本（默认开）；关闭则每次新建。需同时开启「包含 Front Matter」和「包含来源链接」')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.dedupeOverwrite !== false)
					.onChange(async (value) => {
						this.plugin.settings.dedupeOverwrite = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('包含剪藏日期')
			.setDesc('在 Front Matter 中记录剪藏时间')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.includeClipDate)
					.onChange(async (value) => {
						this.plugin.settings.includeClipDate = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('剪藏后打开笔记')
			.setDesc('剪藏成功后自动打开新创建的笔记')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.openAfterClip)
					.onChange(async (value) => {
						this.plugin.settings.openAfterClip = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('下载网页图片到本地')
			.setDesc('把正文远程图片保存到 attachments 文件夹，可解决豆瓣、微博等站点的防盗链；关闭则保留原始链接')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.downloadImages)
					.onChange(async (value) => {
						this.plugin.settings.downloadImages = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('视频字幕翻译')
			.setDesc('剪藏 YouTube / B站视频时，非目标语言的字幕每段附微软机翻对照（关闭则只保留原字幕）')
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.youtubeTranslate)
					.onChange(async (value) => {
						this.plugin.settings.youtubeTranslate = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName('B站登录凭据（SESSDATA）')
			.setDesc('可选。B站字幕接口需要登录态：在浏览器登录B站后，从开发者工具 → 应用 → Cookie 中复制 SESSDATA 的值粘贴到此处（仅保存在本地）。留空则剪B站视频时只保留嵌入播放器与 UP主简介')
			.addText((text) => {
				text.setPlaceholder('粘贴 SESSDATA 值')
					.setValue(this.plugin.settings.bilibiliSessdata)
					.onChange(async (value) => {
						this.plugin.settings.bilibiliSessdata = value.trim();
						await this.plugin.saveSettings();
					});
				text.inputEl.type = 'password';
			});

		new Setting(containerEl)
			.setName('翻译目标语言')
			.setDesc('YouTube 字幕翻译使用的目标语言（仅当开启字幕翻译时生效）')
			.addDropdown((dropdown) => {
				dropdown.addOption('zh-Hans', '简体中文');
				dropdown.addOption('zh-Hant', '繁體中文');
				dropdown.addOption('en', 'English');
				dropdown.addOption('ja', '日本語');
				dropdown.addOption('ko', '한국어');
				dropdown.setValue(this.plugin.settings.youtubeTranslateTarget);
				dropdown.onChange(async (value) => {
					this.plugin.settings.youtubeTranslateTarget = value || 'zh-Hans';
					await this.plugin.saveSettings();
				});
			});

		new Setting(containerEl)
			.setName('剪藏窗口')
			.setDesc('可拖拽标题栏移动窗口，也可拖动左右边缘调整宽度（高度随内容自适应）。位置与宽度会自动记住，若窗口跑出屏幕可点此恢复。')
			.addButton((button) =>
				button
					.setButtonText('恢复默认布局')
					.onClick(async () => {
						this.plugin.settings.modalRect = null;
						await this.plugin.saveSettings();
						new Notice('已恢复剪藏窗口默认位置与大小');
					})
			);
	}
}
