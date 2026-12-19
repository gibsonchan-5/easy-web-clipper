// 回归测试：懒加载占位图、公众号装饰性微图与强调排版（全部使用虚构夹具）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from 'linkedom';

// extractArticle 在运行期使用 DOMParser，linkedom 提供无头实现
(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = DOMParser;

const { extractArticle, htmlToMarkdown, cleanExtractedContent } = await import('../src/clipper');

const LAZY_URL = 'https://news.example.com/article/lazy-image-test';

// 正文文字加长以满足 Readability 阈值
const PARAS = Array.from({ length: 6 }, (_, i) =>
	`<p>这是第${i + 1}段示例正文，用于让 Readability 认为这是一篇值得提取的文章，长度必须超过阈值才行。</p>`
).join('\n');

// 模拟懒加载写法：src 是合法 http 占位图（poster.png），真图在 data-original 且带 OSS 缩放参数
const LAZY_HTML = `<!doctype html>
<html><head><title>示例文章：懒加载图片测试</title></head>
<body>
<article>
<h1>示例文章：懒加载图片测试</h1>
${PARAS}
<img contenteditable="false" data-original="https://img.example.com/2026/10/photo-a.jpg?x-oss-process=style/w640" src="https://static.example.com/template/img/poster.png" class="lazyload" onerror="https://static.example.com/template/img/poster.png">
<p>这是文章中段的示例正文段落，用于模拟真实文章的行文长度与结构，不包含任何真实内容。</p>
<img alt="示例配图" contenteditable="false" data-original="https://img.example.com/2026/10/photo-b.jpg?x-oss-process=style/w640" src="https://static.example.com/template/img/poster.png" class="lazyload" onerror="https://static.example.com/template/img/poster.png">
${PARAS}
</article>
</body></html>`;

test('懒加载占位图：data-original 应被提升为 src 且剥掉 x-oss-process', () => {
	const article = extractArticle(LAZY_HTML, LAZY_URL);
	assert.ok(article, 'extractArticle 应成功提取');

	const md = htmlToMarkdown(article.content, { imageStyle: 'default' } as never);

	assert.ok(
		md.includes('img.example.com/2026/10/photo-a.jpg'),
		'应包含 data-original 中的真实图片 URL'
	);
	assert.ok(
		md.includes('img.example.com/2026/10/photo-b.jpg'),
		'第二张图同样应被提升'
	);
	assert.ok(!md.includes('x-oss-process'), '不应残留 OSS 缩放参数（保存原图）');
	assert.ok(!md.includes('poster.png'), '不应残留占位图 poster.png');
});

test('普通已有真实 src 的图片不受占位图判定影响', () => {
	const HTML = `<!doctype html><html><head><title>t</title></head><body><article>
<h1>标题</h1>
<img src="https://example.com/photos/poster-design.jpg" alt="设计海报">
${PARAS}
</article></body></html>`;
	const article = extractArticle(HTML, 'https://example.com/post');
	assert.ok(article, 'extractArticle 应成功提取');
	const md = htmlToMarkdown(article.content, { imageStyle: 'default' } as never);
	assert.ok(
		md.includes('poster-design.jpg'),
		'URL 含 poster 字样但没有懒加载属性时，src 不应被改动（占位判定只在存在懒加载属性时生效）'
	);
});

// 回归测试：公众号头图是「装饰性微图」——画布很大但只有透明/白色图形，
// 原页靠 <img> 内联 background-color 染色、内联 width:20px 缩小才看得见。
// 剪藏只保留 src/alt，样式一丢就变成 300px 的空白大白块（用户反馈「图片不显示」）。
// 期望：内联显示宽度 ≤ 32px 的图直接丢弃，正文配图照常保留。
const WX_URL = 'https://mp.weixin.qq.com/s/example-decorative-header';

const WX_HTML = `<!doctype html><html><head><title>示例公众号文章</title></head><body>
<div id="js_content">
<p><span><img data-src="https://images.example.com/decorative-badge.gif" data-w="300" alt="装饰图" style="background-color: rgb(0, 122, 170);height: auto !important;width: 20px !important;"></span><span><strong>示例引导语</strong></span><strong>示例标题后缀</strong></p>
${PARAS}
<p><img data-src="https://images.example.com/body-photo.jpg" data-w="1080" alt="示例配图"></p>
<p>这是用于触发公众号提取器正文长度门槛的示例段落，不包含任何真实文章内容。</p>
</div>
</body></html>`;

test('公众号装饰性微图（内联显示宽度 20px）应丢弃，正文配图保留', () => {
	const article = extractArticle(WX_HTML, WX_URL);
	assert.ok(article, 'extractArticle 应成功提取');

	const md = htmlToMarkdown(article.content, { imageStyle: 'default' } as never);

	assert.ok(!md.includes('decorative-badge.gif'), '装饰性微图不应进入笔记（否则渲染成 300px 空白块）');
	assert.ok(md.includes('body-photo.jpg'), '正文配图应保留');
});

// 回归测试：公众号把前一段加粗包在 <span> 里，后一段加粗是它的兄弟节点，
// 两层 <strong> 因此不是"直接相邻兄弟"，合并逻辑吃不到，Turndown 输出
// `**A****B**`，Obsidian 会把星号当字面量显示。期望拆掉纯包裹 span 后能合并。
test('被 span 包裹的相邻加粗应合并，不产生 **** 拼接', () => {
	// linkedom 解析片段时必须带 <html><body>，否则 body 序列化为空（会误走 fallback）
	const html = `<html><body><p><span style="font-size: 12px"><strong>示例前缀</strong></span><strong>示例后缀</strong></p></body></html>`;
	const cleaned = cleanExtractedContent(html, 'https://mp.weixin.qq.com/s/example');
	const md = htmlToMarkdown(cleaned, { imageStyle: 'default' } as never);

	assert.ok(!md.includes('****'), `不应残留 **** 拼接，实际输出：${md}`);
	assert.ok(
		md.includes('**示例前缀示例后缀**'),
		`相邻加粗应合并为一段，实际输出：${md}`
	);
});

// 回归测试：公众号用 <strong><p>小标题</p></strong> 做彩色标题条（块级元素被包进强调里）。
// Turndown 会把块内容的换行夹进 ** 中间，产出「**\n\n正文\n\n**」——星号单独成段，
// Obsidian 只能显示成字面量。期望把强调下推到最内层块，输出一行 **小标题**。
test('强调标签里包块级元素时，下推到块内，不产生孤立的 ** 段', () => {
	const html = `<html><body>
<p><strong>普通加粗行</strong></p>
<section><section><strong><p>彩色标题条示例</p></strong></section></section>
<p>这是用于验证强调下推的示例正文段落。</p>
</body></html>`;
	const cleaned = cleanExtractedContent(html, 'https://mp.weixin.qq.com/s/example');
	const md = htmlToMarkdown(cleaned, { imageStyle: 'default' } as never);

	assert.ok(!/^\*\*$/m.test(md), `不应出现只有 ** 的段落，实际输出：${md}`);
	assert.ok(
		md.includes('**彩色标题条示例**'),
		`小标题应保留加粗且在同一行，实际输出：${md}`
	);
	assert.ok(md.includes('**普通加粗行**'), '普通行内加粗不应受影响');
});

test('强调包多层块级容器时也能下推到最内层块', () => {
	const html = `<html><body>
<strong><section><div><p>示例小标题</p></div></section></strong>
</body></html>`;
	const cleaned = cleanExtractedContent(html, 'https://mp.weixin.qq.com/s/example');
	const md = htmlToMarkdown(cleaned, { imageStyle: 'default' } as never);

	assert.ok(!/^\*\*$/m.test(md), `不应出现只有 ** 的段落，实际输出：${md}`);
	assert.ok(md.includes('**示例小标题**'), `应保留加粗，实际输出：${md}`);
});
