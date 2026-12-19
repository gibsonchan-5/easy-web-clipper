/**
 * Easy Web Clipper - 阶段文案 → 进度值映射（纯函数，无 Obsidian 依赖）
 *
 * 剪藏各平台的 onProgress 文案是既有的稳定信号，这里把它们映射到 0-1 的
 * 进度刻度：无法测速的阶段（本机 Chrome 渲染等）返回 'pulse' 走不确定进度动画；
 * 未知文案返回 null，由 UI 保持前值。
 * 注意：映射值允许回退（不同平台顺序不同），单调不减由 UI 侧兜底。
 */

export type ProgressValue = number | 'pulse' | null;

/** 「第 i/n」或「（i/n）」片段计数（如配图下载文案「正在下载微博配图（1/2）...」） */
export function parseChunkInfo(
	message: string
): { i: number; n: number } | null {
	const m = message.match(/(?:第\s*|[（(])(\d+)\s*\/\s*(\d+)/);
	if (!m) return null;
	const i = parseInt(m[1], 10);
	const n = parseInt(m[2], 10);
	if (!(n >= 1) || !(i >= 1) || i > n) return null;
	return { i, n };
}

/** 进度值统一保留 4 位小数，避免浮点尾差泄漏到断言与样式 width */
const round4 = (x: number) => Math.round(x * 10000) / 10000;

/** 图片下载阶段区间：0.65 起 0.15 宽 */
const IMG_START = 0.65;
const IMG_SPAN = 0.15;

export function stageProgress(message: string): ProgressValue {
	// 配图下载：按「（i/n）」分片在 0.65–0.80 区间推进（网页/微博/小红书共用）
	if (/下载.*(配图|图片)/.test(message)) {
		const c = parseChunkInfo(message);
		if (c) return round4(IMG_START + (IMG_SPAN * (c.i - 1)) / c.n);
		return IMG_START;
	}
	// 不可测速阶段：本机 Chrome 渲染 / 较慢重试
	if (/渲染|较慢|重试/.test(message)) return 'pulse';
	// 离散阶段（各平台顺序不同，提前到达的档位由 UI 的单调不减兜底）
	if (/抓取( YouTube|B站|小红书|微博|网页)/.test(message)) return 0.08;
	if (/解析B站/.test(message)) return 0.12;
	if (/获取视频信息/.test(message)) return 0.2;
	if (/获取字幕/.test(message)) return 0.35;
	if (/下载字幕/.test(message)) return 0.4;
	if (/翻译字幕/.test(message)) return 0.5;
	if (/提取正文/.test(message)) return 0.6;
	if (/转换为 Markdown/.test(message)) return 0.75;
	if (/保存笔记|写入笔记/.test(message)) return 0.95;
	return null;
}
