// 查重：同一来源已剪藏过时，用新版本整篇覆盖旧笔记，不再生成时间戳副本（全部使用虚构夹具）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from 'linkedom';
import type { Vault } from 'obsidian';
import { setRequestUrlHandler } from './obsidian-mock';

(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = DOMParser;

const { clipWebPage } = await import('../src/clipper');

const PAGE = 'https://example.com/post/42';
const PARAS = Array.from({ length: 6 }, (_, i) =>
	`<p>第${i + 1}段：这是一篇用于验证剪藏查重的示例文章，正文需要足够长才能让 Readability 正常提取主体，避免被判定为无效页面而中断剪藏流程。</p>`
).join('\n');

function pageHtml(title: string, extra = '') {
	return `<!doctype html><html><head><title>${title}</title></head><body><article>
<h1>${title}</h1>
${PARAS}
${extra}
${PARAS}
</article></body></html>`;
}

function serve(html: () => string) {
	setRequestUrlHandler((params: { url: string }) => {
		if (params.url.startsWith(PAGE)) {
			return Promise.resolve({ status: 200, statusText: 'OK', text: html() });
		}
		throw new Error('意外请求：' + params.url);
	});
}

interface FakeFile {
	path: string;
	basename: string;
	stat: { mtime: number };
}

function fakeVault(seed: Array<{ path: string; content: string; mtime?: number }> = []) {
	const files = new Map<string, string>(seed.map((f) => [f.path, f.content]));
	const mtimes = new Map<string, number>(seed.map((f) => [f.path, f.mtime ?? 0]));
	const folders = new Set<string>();
	const modified: string[] = [];
	const toFile = (p: string): FakeFile => ({
		path: p,
		basename: p.split('/').pop()!.replace(/\.md$/, ''),
		stat: { mtime: mtimes.get(p) ?? 0 },
	});
	const vault = {
		getAbstractFileByPath: (p: string) => {
			if (files.has(p)) return toFile(p);
			if (folders.has(p)) return { path: p };
			return null;
		},
		createFolder: async (p: string) => { folders.add(p); return {} as never; },
		create: async (p: string, content: string) => {
			files.set(p, content);
			mtimes.set(p, Date.now());
			return toFile(p) as never;
		},
		modify: async (f: FakeFile, content: string) => {
			files.set(f.path, content);
			mtimes.set(f.path, Date.now());
			modified.push(f.path);
		},
		getMarkdownFiles: () =>
			[...files.keys()].sort().map((p) => toFile(p)),
		cachedRead: async (f: FakeFile) => files.get(f.path) || '',
		read: async (f: FakeFile) => files.get(f.path) || '',
	};
	return { vault: vault as unknown as Vault, files, modified };
}

const SETTINGS = {
	savePath: 'EasyWebClipper',
	fileNameTemplate: '{{title}}',
	includeFrontMatter: true,
	includeSourceUrl: true,
	includeClipDate: true,
	downloadImages: false,
} as never;

test('同源二次剪藏：覆盖原笔记而不是新增时间戳副本', async () => {
	let body = '旧版正文';
	serve(() => pageHtml('dedupe-article', `<p>${body}</p>`));
	const { vault, files, modified } = fakeVault();

	const first = await clipWebPage(PAGE, vault, SETTINGS);
	assert.equal(first.updated, false, '首次剪藏不是更新');
	assert.equal(first.file.path, 'EasyWebClipper/dedupe-article.md');

	body = '新版正文';
	const second = await clipWebPage(PAGE, vault, SETTINGS);
	assert.equal(second.updated, true, '第二次同源剪藏应标记为更新');
	assert.equal(files.size, 1, '只应保留一篇笔记');
	assert.equal(second.file.path, first.file.path, '覆盖后路径不变');
	assert.deepEqual(modified, [first.file.path], '应通过 modify 覆盖原文件');
	const content = files.get(first.file.path) || '';
	assert.ok(content.includes('新版正文'), '内容应为新版');
	assert.ok(!content.includes('旧版正文'), '旧正文应被整篇替换');
});

test('URL 变体（尾斜杠 / 锚点 / utm 参数）也能命中旧笔记', async () => {
	serve(() => pageHtml('variant-article'));
	const { vault, files } = fakeVault();

	const first = await clipWebPage(PAGE, vault, SETTINGS);
	const second = await clipWebPage(`${PAGE}?utm_source=x&utm_medium=y#section`, vault, SETTINGS);
	assert.equal(second.updated, true);
	assert.equal(second.file.path, first.file.path);
	assert.equal(files.size, 1);
});

test('同标题不同来源：仍生成时间戳副本，不互相覆盖', async () => {
	setRequestUrlHandler((params: { url: string }) =>
		Promise.resolve({
			status: 200,
			statusText: 'OK',
			text: pageHtml('same-title', `<p>来源 ${params.url}</p>`),
		})
	);
	const { vault, files } = fakeVault();
	const other = 'https://another.example.com/post/7';

	await clipWebPage(PAGE, vault, SETTINGS);
	const second = await clipWebPage(other, vault, SETTINGS);
	assert.equal(second.updated, false);
	assert.equal(files.size, 2, '不同来源应各留一篇');
	assert.notEqual(second.file.path, 'EasyWebClipper/same-title.md', '第二篇应带时间戳后缀');
});

test('覆盖是整篇替换：旧笔记里额外追加的内容也会被清掉', async () => {
	const path = 'EasyWebClipper/dedupe-article.md';
	serve(() => pageHtml('dedupe-article'));
	const { vault, files } = fakeVault([
		{
			path,
			content:
				'---\ntitle: "dedupe-article"\nsource: https://example.com/post/42\ndate: 2026-01-01T00:00:00.000Z\n---\n\n## Notes\n\nold supplementary content',
			mtime: 1,
		},
	]);

	const result = await clipWebPage(PAGE, vault, SETTINGS);
	assert.equal(result.updated, true);
	assert.equal(files.size, 1);
	const content = files.get(path) || '';
	assert.ok(!content.includes('## Notes'), '旧笔记追加的段落应被整篇覆盖');
	assert.ok(!content.includes('old supplementary content'));
});

test('存在多份重复副本时，覆盖最近修改的那篇', async () => {
	const a = 'EasyWebClipper/dedupe-article.md';
	const b = 'EasyWebClipper/dedupe-article_1700000000000.md';
	serve(() => pageHtml('dedupe-article'));
	const { vault, files } = fakeVault([
		{ path: a, content: '---\nsource: https://example.com/post/42\n---\n\nold A', mtime: 100 },
		{ path: b, content: '---\nsource: https://example.com/post/42\n---\n\nold B', mtime: 200 },
	]);

	const result = await clipWebPage(PAGE, vault, SETTINGS);
	assert.equal(result.updated, true);
	assert.equal(result.file.path, b, '应覆盖最近修改的那份');
	assert.equal(files.size, 2, '其他旧副本不动');
	assert.ok(files.get(b)!.includes('第1段'), '被覆盖的是新内容');
	assert.ok(files.get(a)!.includes('old A'), '旧副本保持原样');
});

test('关闭「包含来源链接」时不查重，保持时间戳副本行为', async () => {
	serve(() => pageHtml('no-source-setting'));
	const { vault, files } = fakeVault();
	const settings = { ...(SETTINGS as object), includeSourceUrl: false } as never;

	const first = await clipWebPage(PAGE, vault, settings);
	const second = await clipWebPage(PAGE, vault, settings);
	assert.equal(second.updated, false);
	assert.notEqual(second.file.path, first.file.path);
	assert.equal(files.size, 2);
});

test('关闭「查重覆盖」开关时不查重，保持时间戳副本行为', async () => {
	serve(() => pageHtml('dedupe-off-test'));
	const { vault, files } = fakeVault();
	const settings = { ...(SETTINGS as object), dedupeOverwrite: false } as never;

	const first = await clipWebPage(PAGE, vault, settings);
	const second = await clipWebPage(PAGE, vault, settings);
	assert.equal(first.updated, false);
	assert.equal(second.updated, false, '关闭开关后第二次也不应标记为更新');
	assert.notEqual(second.file.path, first.file.path, '应生成时间戳副本');
	assert.equal(files.size, 2);
});

test('「查重覆盖」默认开启：旧数据未保存该字段时仍覆盖', async () => {
	serve(() => pageHtml('dedupe-default-on-test'));
	const { vault, files } = fakeVault();
	const settings = { ...(SETTINGS as object) };
	delete (settings as { dedupeOverwrite?: boolean }).dedupeOverwrite;

	const first = await clipWebPage(PAGE, vault, settings as never);
	const second = await clipWebPage(PAGE, vault, settings as never);
	assert.equal(first.updated, false);
	assert.equal(second.updated, true, '未配置字段时应按默认开启处理');
	assert.equal(second.file.path, first.file.path);
	assert.equal(files.size, 1);
});
