// 回归测试：远程配图本地化——防盗链 CDN 需按站点带 Referer，失败保留原 URL（全部使用虚构夹具）
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Vault } from 'obsidian';
import {
  collectRemoteImages,
  refererFor,
  imageFileName,
  localizeRemoteImages,
  type ImageFetcher,
} from '../src/image-localizer';

const SOURCE = 'https://example.org/post/1?utm_source=test';
// 仅使用公开 CDN 域名 + 虚构路径来覆盖 Referer 规则，不引用任何真实资源 ID
const IMG_A = 'https://img3.doubanio.com/example/example-a.webp';
const IMG_B = 'https://img9.doubanio.com/example/example-b.webp';

const ARTICLE_MD = [
  '正文第一段',
  `![](${IMG_A})`,
  `![](${IMG_B})`,
  `![](${IMG_B})`,
  '![](EasyWebClipper/attachments/local-already.jpg)',
  '![](data:image/png;base64,AAAA)',
  '正文最后一段',
].join('\n\n');

const SETTINGS = { savePath: 'EasyWebClipper' } as never;

function fakeVault(existingPaths: string[] = []) {
  const files = new Map<string, ArrayBuffer>();
  const folders: string[] = [];
  const existing = new Set(existingPaths);
  const vault = {
    getAbstractFileByPath: (p: string) =>
      existing.has(p) || files.has(p) || folders.includes(p) ? { path: p } : null,
    createFolder: async (p: string) => {
      folders.push(p);
      existing.add(p);
      return {} as never;
    },
    createBinary: async (p: string, data: ArrayBuffer) => {
      files.set(p, data);
      existing.add(p);
      return {} as never;
    },
  };
  return { vault: vault as unknown as Vault, files, folders };
}

const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x57, 0x45, 0x42, 0x50]).buffer;

test('收集远程图片：去重、忽略本地附件/data:、补全根相对地址', () => {
  const refs = collectRemoteImages(
    `${ARTICLE_MD}\n\n![](/images/cover.png)\n\n<img src="https://img1.doubanio.com/example/c.jpg">`,
    SOURCE
  );
  const urls = refs.map((r) => r.url);
  assert.deepEqual(
    urls.slice(0, 2),
    [IMG_A, IMG_B],
    '两张正文图应被抽取，重复 URL 只算一次'
  );
  assert.ok(urls.includes('https://example.org/images/cover.png'), '根相对地址应按来源站补全');
  assert.ok(urls.includes('https://img1.doubanio.com/example/c.jpg'), 'HTML <img> 也应识别');
  assert.equal(urls.length, 4, '本地附件路径与 data: 不应被当作远程图');
});

test('Referer：命中站点规则时用对应域名，其它站点按来源站兜底', () => {
  assert.equal(refererFor(IMG_A, SOURCE), 'https://www.douban.com/');
  assert.equal(
    refererFor('https://wx1.sinaimg.cn/example/abc.jpg', SOURCE),
    'https://weibo.com/'
  );
  assert.equal(
    refererFor('https://sns-webpic-qc.xhscdn.com/example/a.webp', SOURCE),
    'https://www.xiaohongshu.com/'
  );
  assert.equal(
    refererFor('https://cdn.example.com/p.jpg', 'https://blog.example.org/post/1'),
    'https://blog.example.org/'
  );
});

test('文件名：保留真实扩展名，无扩展名时按 Content-Type 推断且稳定', () => {
  assert.match(imageFileName(IMG_A), /^web-[0-9a-f]{8}-example-a\.webp$/);
  assert.equal(imageFileName(IMG_A), imageFileName(IMG_A), '同一 URL 应得到稳定文件名');
  assert.notEqual(imageFileName(IMG_A), imageFileName(IMG_B), '不同 URL 不应撞名');
  assert.match(
    imageFileName('https://cdn.example.com/photo?id=1', 'image/webp'),
    /\.webp$/,
    'URL 无扩展名时应以响应类型为准'
  );
});

test('本地化成功：下载到 attachments、带规则 Referer、回填本地路径', async () => {
  const { vault, files, folders } = fakeVault();
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetchImage: ImageFetcher = async (url, headers) => {
    requests.push({ url, headers });
    return { status: 200, data: WEBP_BYTES, contentType: 'image/webp' };
  };

  const out = await localizeRemoteImages(
    ARTICLE_MD,
    SOURCE,
    vault,
    SETTINGS,
    undefined,
    fetchImage
  );

  assert.deepEqual(folders, ['EasyWebClipper/attachments']);
  assert.equal(requests.length, 2, '重复 URL 只下载一次');
  assert.ok(requests.every((r) => r.headers['Referer'] === 'https://www.douban.com/'));
  assert.ok(requests.every((r) => r.headers['User-Agent']));
  assert.equal(files.size, 2);
  assert.ok([...files.keys()].every((p) => p.startsWith('EasyWebClipper/attachments/web-')));
  assert.ok([...files.keys()].every((p) => p.endsWith('.webp')));
  assert.ok(!out.includes('doubanio.com'), '不应残留远程图片链接');
  assert.ok(out.includes('![](EasyWebClipper/attachments/web-'));
  assert.ok(out.includes('![](EasyWebClipper/attachments/local-already.jpg)'), '已有本地附件保持原样');
  assert.ok(out.includes('正文最后一段'));
});

test('下载失败（418 / 非图片响应 / 抛错）保留远程地址，不写盘、不中断', async () => {
  const cases: ImageFetcher[] = [
    async () => ({ status: 418, data: WEBP_BYTES, contentType: 'text/html' }),
    async () => ({ status: 200, data: WEBP_BYTES, contentType: 'text/html; charset=utf-8' }),
    async () => ({ status: 200, data: new ArrayBuffer(0), contentType: 'image/webp' }),
    async () => { throw new Error('network down'); },
  ];
  for (const fetchImage of cases) {
    const { vault, files } = fakeVault();
    const out = await localizeRemoteImages(
      `![](${IMG_A})`,
      SOURCE,
      vault,
      SETTINGS,
      undefined,
      fetchImage
    );
    assert.equal(files.size, 0, '失败时不应写入附件');
    assert.ok(out.includes(IMG_A), '失败时保留原 URL 兜底');
  }
});

test('附件已存在时直接复用，不重复下载', async () => {
  const existing = ['EasyWebClipper/attachments', `EasyWebClipper/attachments/${imageFileName(IMG_A)}`];
  const { vault, files } = fakeVault(existing);
  let calls = 0;
  const fetchImage: ImageFetcher = async () => {
    calls++;
    return { status: 200, data: WEBP_BYTES, contentType: 'image/webp' };
  };
  const out = await localizeRemoteImages(
    `![](${IMG_A})`,
    SOURCE,
    vault,
    SETTINGS,
    undefined,
    fetchImage
  );
  assert.equal(calls, 0);
  assert.equal(files.size, 0);
  assert.ok(out.includes('EasyWebClipper/attachments/web-'));
});

test('正文无远程图时不动附件目录', async () => {
  const { vault, folders } = fakeVault();
  const md = '纯文字段落\n\n![](EasyWebClipper/attachments/a.jpg)';
  const out = await localizeRemoteImages(md, SOURCE, vault, SETTINGS, undefined, async () => {
    throw new Error('不应发起请求');
  });
  assert.equal(out, md);
  assert.deepEqual(folders, []);
});
