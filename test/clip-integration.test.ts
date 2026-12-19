// 端到端回归：通用网页走「通用网页」分支时，clipWebPage 生成的笔记必须含本地图片路径。
// 只测 image-localizer 模块不够——若主流程漏掉调用，笔记仍会写成防盗链的远程 URL。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DOMParser } from 'linkedom';
import type { Vault } from 'obsidian';
import { setRequestUrlHandler } from './obsidian-mock';

(globalThis as unknown as { DOMParser: typeof DOMParser }).DOMParser = DOMParser;

const { clipWebPage } = await import('../src/clipper');

const PAGE = 'https://example.org/review/1';
// 仅使用公开 CDN 域名 + 虚构路径来覆盖 Referer 规则，不引用任何真实资源 ID
const IMGS = [
  'https://img3.doubanio.com/example/review-a.webp',
  'https://img9.doubanio.com/example/review-b.webp',
  'https://img9.doubanio.com/example/review-c.webp',
];
const PARAS = Array.from({ length: 6 }, (_, i) =>
  `<p>第${i + 1}段：这是一篇用于验证剪藏主流程的示例文章，正文需要足够长才能让 Readability 正常提取文章主体内容，避免被判定为无效页面而中断剪藏。</p>`
).join('\n');
const HTML = `<!doctype html><html><head><title>clip-integration-test</title></head><body><article>
<h1>clip-integration-test</h1>
${PARAS}
<p><img src="${IMGS[0]}" alt="示例图一"></p>
<p><img src="${IMGS[1]}" alt="示例图二"></p>
<p><img src="${IMGS[2]}" alt="示例图三"></p>
${PARAS}
</article></body></html>`;

const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50]).buffer;

function fakeVault() {
  const existing = new Set<string>();
  const binaries: string[] = [];
  let note = '';
  const vault = {
    getAbstractFileByPath: (p: string) => (existing.has(p) ? { path: p } : null),
    createFolder: async (p: string) => { existing.add(p); return {} as never; },
    createBinary: async (p: string) => { binaries.push(p); existing.add(p); return {} as never; },
    create: async (p: string, content: string) => { note = content; return { path: p } as never; },
    // 查重扫描用：该测试库为空，不命中任何旧笔记
    getMarkdownFiles: () => [],
    cachedRead: async () => '',
    read: async () => '',
    modify: async () => {},
  };
  return { vault: vault as unknown as Vault, binaries, getNote: () => note };
}

function fakeNetwork(imageRequests: Array<{ url: string; headers: Record<string, string> }>) {
  setRequestUrlHandler((params: { url: string; headers?: Record<string, string> }) => {
    if (params.url === PAGE) {
      return Promise.resolve({ status: 200, statusText: 'OK', text: HTML });
    }
    if (IMGS.includes(params.url)) {
      imageRequests.push({ url: params.url, headers: params.headers || {} });
      return Promise.resolve({
        status: 200,
        arrayBuffer: WEBP,
        headers: { 'content-type': 'image/webp' },
      });
    }
    throw new Error('意外请求：' + params.url);
  });
}

const SETTINGS = {
  savePath: 'EasyWebClipper',
  fileNameTemplate: '{{title}}',
  includeFrontMatter: true,
  includeSourceUrl: true,
  includeClipDate: true,
} as never;

test('剪藏示例文章：图片下载到 attachments 并回填本地路径', async () => {
  const imageRequests: Array<{ url: string; headers: Record<string, string> }> = [];
  fakeNetwork(imageRequests);
  const { vault, binaries, getNote } = fakeVault();

  const file = await clipWebPage(PAGE, vault, { ...SETTINGS, downloadImages: true } as never);

  assert.ok(file, '应成功生成笔记');
  assert.equal(imageRequests.length, 3, '三张正文图都应发起下载');
  assert.ok(
    imageRequests.every((r) => r.headers['Referer'] === 'https://www.douban.com/'),
    '命中 Referer 规则时必须带对应站点 Referer，否则 CDN 会拒绝'
  );
  assert.equal(binaries.length, 3, '三张图都应写入 attachments');
  assert.ok(binaries.every((p) => p.endsWith('.webp')), '扩展名应与真实格式一致');
  assert.ok(!getNote().includes('doubanio.com'), '笔记中不应残留远程图片链接');
  assert.equal((getNote().match(/EasyWebClipper\/attachments\/web-/g) || []).length, 3);
  setRequestUrlHandler(null);
});

test('关闭「下载网页图片到本地」时保留远程 URL，不发图片请求', async () => {
  const imageRequests: Array<{ url: string; headers: Record<string, string> }> = [];
  fakeNetwork(imageRequests);
  const { vault, binaries, getNote } = fakeVault();

  await clipWebPage(PAGE, vault, { ...SETTINGS, downloadImages: false } as never);

  assert.equal(imageRequests.length, 0);
  assert.equal(binaries.length, 0);
  assert.ok(getNote().includes(IMGS[0]), '关闭开关时保留原始链接');
  setRequestUrlHandler(null);
});
