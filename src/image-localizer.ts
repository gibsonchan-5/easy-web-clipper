/**
 * 通用网页配图本地化
 *
 * 微博/小红书有自己的站点适配器（xhs.ts / weibo.ts）负责下载配图，其余网页
 * （豆瓣影评、公众号、知乎、普通博客……）走 Readability → Turndown 的通用链路，
 * 图片只会以 ![](远程URL) 写进笔记。豆瓣 img*.doubanio.com 等 CDN 校验 Referer：
 * 无 Referer → 418，非豆瓣 Referer → 403，Obsidian 从 app://obsidian.md 加载时
 * 图片必然挂掉。因此在生成 Markdown 之后、写入笔记之前，把正文远程图下载到
 * savePath/attachments 并回填本地路径；下载失败保留原 URL，不中断剪藏。
 */
import { requestUrl, Vault, normalizePath } from 'obsidian';
import { WebClippersSettings } from './settings';

export interface ImageFetchResult {
  status: number;
  data: ArrayBuffer;
  contentType: string;
}

/** 依赖注入点：无头测试传入假实现，线上默认走 Obsidian requestUrl */
export type ImageFetcher = (
  url: string,
  headers: Record<string, string>
) => Promise<ImageFetchResult>;

export interface RemoteImageRef {
  /** Markdown 里出现的原始写法（可能是根相对地址） */
  raw: string;
  /** 补全后的绝对地址 */
  url: string;
}

const IMAGE_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/** 需要专用 Referer 才能取到图的 CDN；其余站点用来源站 origin 兜底 */
const REFERER_RULES: Array<{ host: RegExp; referer: string }> = [
  { host: /(^|\.)(doubanio|douban)\.com$/i, referer: 'https://www.douban.com/' },
  { host: /(^|\.)(sinaimg\.cn|weibo\.com|weibo\.cn)$/i, referer: 'https://weibo.com/' },
  { host: /(^|\.)(xhscdn\.com|xiaohongshu\.com)$/i, referer: 'https://www.xiaohongshu.com/' },
  { host: /(^|\.)(zhimg\.com|zhihu\.com)$/i, referer: 'https://www.zhihu.com/' },
  { host: /(^|\.)(qpic\.cn|gtimg\.com)$/i, referer: 'https://mp.weixin.qq.com/' },
];

const URL_EXT = /\.(jpe?g|png|webp|gif|avif|svg|bmp|ico|tiff?)$/i;

const MIME_EXT: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/bmp': 'bmp',
  'image/x-icon': 'ico',
  'image/tiff': 'tiff',
};

/** FNV-1a 32 位：同名不同 URL 不撞车，同一 URL 重复剪藏可复用附件 */
function hash8(value: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 依据 URL（或响应 Content-Type）生成稳定的本地文件名，扩展名必须与真实格式一致 */
export function imageFileName(remote: string, contentType = ''): string {
  let base = 'image';
  try {
    const parsed = new URL(remote);
    base = decodeURIComponent(parsed.pathname.split('/').filter(Boolean).pop() || 'image');
  } catch {
    // 非法 URL：用占位名，后续下载失败也会保留原地址
  }
  const urlExt = base.match(URL_EXT)?.[1]?.toLowerCase();
  const mime = contentType.split(';')[0].trim().toLowerCase();
  const ext = MIME_EXT[mime] || urlExt || 'jpg';
  const stem = (urlExt ? base.slice(0, -(urlExt.length + 1)) : base)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '')
    .slice(0, 60) || 'image';
  return `web-${hash8(remote)}-${stem}.${ext}`;
}

/** 下载时的 Referer：防盗链 CDN 用白名单域名，其余站点伪装成从原文页面加载 */
export function refererFor(imageUrl: string, sourceUrl: string): string {
  let host = '';
  try {
    host = new URL(imageUrl).hostname;
  } catch {
    return '';
  }
  for (const rule of REFERER_RULES) {
    if (rule.host.test(host)) return rule.referer;
  }
  try {
    return new URL(sourceUrl).origin + '/';
  } catch {
    return new URL(imageUrl).origin + '/';
  }
}

/** 抽取 Markdown / 内嵌 HTML 里的远程图片地址；本地附件、data:、重复 URL 一律跳过 */
export function collectRemoteImages(markdown: string, sourceUrl: string): RemoteImageRef[] {
  const refs: RemoteImageRef[] = [];
  const seen = new Set<string>();

  const add = (value: string) => {
    const raw = value.trim().replace(/&amp;/g, '&');
    // 只认 http(s)、协议相对、根相对地址；EasyWebClipper/attachments/x.jpg 这类
    // 已本地化的相对路径与 data: 不是远程资源，保持原样
    if (!/^(https?:\/\/|\/\/|\/(?!\/))/i.test(raw)) return;
    let url: string;
    try {
      url = new URL(raw, sourceUrl || undefined).href;
    } catch {
      return;
    }
    if (!/^https?:\/\//i.test(url) || seen.has(url)) return;
    seen.add(url);
    refs.push({ raw, url });
  };

  const mdImage = /!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^\s)]+))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  for (const match of markdown.matchAll(mdImage)) add(match[1] || match[2] || '');

  const htmlImage = /<img\b[^>]*?\bsrc\s*=\s*["']([^"']+)["']/gi;
  for (const match of markdown.matchAll(htmlImage)) add(match[1]);

  return refs;
}

const defaultImageFetcher: ImageFetcher = async (url, headers) => {
  const resp = await requestUrl({ url, method: 'GET', headers, throw: false });
  const rawHeaders: Record<string, string> = (resp.headers as Record<string, string>) || {};
  const contentType =
    Object.entries(rawHeaders).find(([key]) => key.toLowerCase() === 'content-type')?.[1] || '';
  return { status: resp.status, data: resp.arrayBuffer, contentType };
};

/**
 * 把正文中的远程图片下载到 savePath/attachments 并回填 vault 路径。
 * 返回处理后的 Markdown；单张失败、非图片响应、写入异常都保留原 URL 兜底。
 */
export async function localizeRemoteImages(
  markdown: string,
  sourceUrl: string,
  vault: Vault,
  settings: WebClippersSettings,
  onProgress?: (message: string) => void,
  fetchImage: ImageFetcher = defaultImageFetcher
): Promise<string> {
  const refs = collectRemoteImages(markdown, sourceUrl);
  if (refs.length === 0) return markdown;

  const dir = normalizePath(`${settings.savePath}/attachments`);
  if (!vault.getAbstractFileByPath(dir)) {
    await vault.createFolder(dir);
  }

  let result = markdown;
  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    onProgress?.(`正在下载网页配图（${i + 1}/${refs.length}）...`);
    try {
      let filename = imageFileName(ref.url);
      let path = normalizePath(`${dir}/${filename}`);
      let cached = !!vault.getAbstractFileByPath(path);

      if (!cached) {
        const resp = await fetchImage(ref.url, {
          'User-Agent': IMAGE_UA,
          'Accept': 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          'Referer': refererFor(ref.url, sourceUrl),
        });
        if (resp.status !== 200 || resp.data.byteLength === 0) continue;
        // 418/403 有时伪装成 200 的 HTML 错误页，不能当成图片写进 vault
        if (resp.contentType && !/^image\//i.test(resp.contentType)) continue;

        const finalName = imageFileName(ref.url, resp.contentType);
        if (finalName !== filename) {
          filename = finalName;
          path = normalizePath(`${dir}/${filename}`);
          cached = !!vault.getAbstractFileByPath(path);
        }
        if (!cached) await vault.createBinary(path, resp.data);
      }

      // 同一张图可能以绝对 / 根相对两种写法出现，两种都回填
      for (const from of new Set([ref.url, ref.raw])) {
        result = result.split(from).join(path);
      }
    } catch {
      // 单张失败不中断剪藏：保留远程地址兜底
    }
  }

  return result;
}
