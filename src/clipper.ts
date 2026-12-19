/**
 * Easy Web Clipper - 核心剪藏逻辑
 * 
 * 负责:
 * - 抓取网页内容
 * - 使用 Readability.js 提取正文
 * - 清洗 HTML (去除广告、导航、页脚等)
 * - 使用 Turndown 转换为 Markdown
 * - 保存到 Obsidian
 */

import { requestUrl, Notice, Vault, normalizePath, TFile } from 'obsidian';
import { Readability } from '@mozilla/readability';
import TurndownService from 'turndown';
import { gfm } from 'turndown-plugin-gfm';
import { WebClippersSettings } from './settings';
import { isZhihuUrl, fetchZhihuRenderedHtml } from './zhihu';
import { isXhsUrl, extractXhsArticle, localizeXhsImages } from './xhs';
import { isWeiboUrl, extractWeiboArticle, localizeWeiboImages } from './weibo';
import { isYoutubeUrl, extractYoutubeArticle } from './youtube';
import { isBilibiliUrl, extractBilibiliArticle } from './bilibili';
import { localizeRemoteImages } from './image-localizer';

/**
 * 抓取网页 HTML
 */
export async function fetchWebPage(url: string): Promise<string> {
  try {
    const response = await requestUrl({
      url,
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8',
        'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
      },
      throw: false,
    });

    if (response.status !== 200) {
      throw new Error(`HTTP ${response.status}: ${response.statusText || '请求失败'}`);
    }

    return response.text;
  } catch (error) {
    throw new Error(`抓取网页失败: ${error.message}`);
  }
}

/**
 * 后清洗：对 Readability / 微信提取器输出的 HTML 做二次清理
 * 去除备案号、版权声明、多余空段落、占位元素等
 */
export function cleanExtractedContent(html: string, url: string): string {
  const parser = new DOMParser();
  const doc = parser.parseFromString(html, 'text/html');

  // 判断元素是否"视觉为空"：忽略 NBSP(\u00a0)、全角空格(\u3000)、零宽字符(\u200b-\u200d)、纯 <br>
  const isVisuallyEmpty = (el: Element): boolean => {
    // 媒体/替换元素自身即内容，绝不能当作空元素删除
    // （微信提取器会给图片写内联 style="height:auto"，若无此判断会被下面的 spacer 规则误杀）
    if (/^(img|picture|source|video|audio|canvas|svg|iframe|embed|object|input|textarea|hr|br|pre|code|table)$/i.test(el.tagName)) {
      return false;
    }
    if (el.querySelector('img, video, audio, canvas, svg, pre, code')) return false;
    const text = el.textContent || '';
    const stripped = text.replace(/[\s\u00a0\u3000\u200b-\u200d\ufeff]/g, '');
    if (stripped.length > 0) return false;
    const nonBr = Array.from(el.children).filter(
      (c) => c.tagName.toLowerCase() !== 'br'
    );
    return nonBr.length === 0;
  };

  // 移除备案号
  doc.querySelectorAll('p, div, section').forEach((el) => {
    const text = el.textContent?.trim() || '';
    if (/^(京|沪|粤|浙|苏|鲁|川|渝|鄂|湘|豫|冀|闽|皖|赣|陕|黔|滇|黑|吉|辽|晋|蒙|新|藏|青|宁|甘|桂|津)?ICP(备|证)?\d+/.test(text)) {
      el.remove();
    }
  });

  // 移除版权声明
  doc.querySelectorAll('p, div').forEach((el) => {
    const text = el.textContent?.trim() || '';
    if (/^(Copyright|版权所有|All Rights Reserved)/i.test(text)) {
      el.remove();
    }
  });

  // 移除视觉为空的块级元素（扩展 selector 覆盖 article/aside/figure 等容器）
  doc.querySelectorAll(
    'div, section, article, aside, main, header, footer, figure, figcaption, blockquote, ' +
      'p, span, ul, ol, li, h1, h2, h3, h4, h5, h6, table, tr, td, th'
  ).forEach((el) => {
    if (isVisuallyEmpty(el)) el.remove();
  });

  // 移除"高度撑开但无可见文本"的 spacer
  doc.querySelectorAll('[style*="height" i]').forEach((el) => {
    if (isVisuallyEmpty(el)) el.remove();
  });

  // 移除空 src / 1x1 透明占位图
  doc.querySelectorAll('img').forEach((img) => {
    const src = img.getAttribute('src') || '';
    if (!src) {
      img.remove();
      return;
    }
    if (/data:image\/gif;base64,R0lGODlhAQABAIAAAP\/\/\/yH5BAEAAAAALAAAAAABAAEAAAIBRAA7/i.test(src)) {
      img.remove();
      return;
    }
    // 仍停留在 1x1 svg 占位（说明没找到真图）时移除，避免笔记里出现空白图
    if (/^data:image\/svg\+xml/i.test(src)) {
      try {
        if (/width=['"]?1(px)?['"]?/i.test(decodeURIComponent(src))) {
          img.remove();
          return;
        }
      } catch {
        /* 解码失败则保留 */
      }
    }
    const w = img.getAttribute('width');
    const h = img.getAttribute('height');
    if (w === '1' && h === '1') img.remove();
  });

  // 强调标签里包着块级元素（公众号常用 <strong><p>小标题</p></strong> 做彩色标题条）时，
  // Turndown 会把块级换行夹进 ** 中间，输出「**\n\n正文\n\n**」——星号单独成段，
  // Obsidian 只能显示成字面量。这里把强调"下推"到最内层块的行内内容，再解包原标签，
  // 既不丢加粗，也不留孤立星号。代码块内的强调原样保留，避免改动字面内容。
  // 必须放在"移除过短段落"之前：否则「<strong><p>来之不易</p></strong>」这类短标题
  // 会被短段落规则当成导航残留删掉（p 自己没有强调后代，强调是它的祖先）。
  const BLOCK_SELECTOR =
    'p, div, section, article, aside, header, footer, blockquote, figure, figcaption, ' +
    'ul, ol, li, h1, h2, h3, h4, h5, h6, table, thead, tbody, tr, td, th, pre';
  for (const el of Array.from(doc.querySelectorAll('strong, b, em, i'))) {
    if (!el.isConnected || !el.querySelector(BLOCK_SELECTOR)) continue;
    if (el.closest('pre, code')) continue;
    const deepestBlocks = Array.from(el.querySelectorAll(BLOCK_SELECTOR)).filter(
      (block) =>
        !block.querySelector(BLOCK_SELECTOR) && (block.textContent || '').trim().length > 0
    );
    for (const block of deepestBlocks) {
      const emphasis = doc.createElement(el.tagName);
      while (block.firstChild) emphasis.appendChild(block.firstChild);
      block.appendChild(emphasis);
    }
    el.replaceWith(...Array.from(el.childNodes));
  }

  // 移除过短的段落（可能是导航残留）
  doc.querySelectorAll('p').forEach((p) => {
    const text = (p.textContent || '').replace(/[\s\u00a0\u3000\u200b-\u200d\ufeff]/g, '');
    if (text.length > 0 && text.length < 8 && !p.querySelector('a, strong, em, code, img')) {
      p.remove();
    }
  });

  // 清理空链接和锚点链接
  doc.querySelectorAll('a').forEach((a) => {
    const href = a.getAttribute('href') || '';
    if (!href || href === '#' || href.startsWith('javascript:')) {
      a.replaceWith(...Array.from(a.childNodes));
    }
  });

  // 展平同类嵌套的强调标签：微信公众号文章常见 <strong> 里再套 <strong>/<b>
  //（编辑器排版叠加所致），Turndown 会给每层各打一对 **，产出「****情****」这类损坏的强调。
  // 加粗家族（strong/b）与斜体家族（em/i）各视为同类，内层解包；从外到内可能多层嵌套，循环到无变化。
  const sameEmphasis = (a: string, b: string): boolean => {
    const bold = (t: string) => t === 'STRONG' || t === 'B';
    const italic = (t: string) => t === 'EM' || t === 'I';
    return (bold(a) && bold(b)) || (italic(a) && italic(b));
  };
  const hasSameEmphasisAncestor = (el: Element): boolean => {
    let p = el.parentElement;
    while (p) {
      if (sameEmphasis(p.tagName, el.tagName)) return true;
      p = p.parentElement;
    }
    return false;
  };
  let flattened = true;
  while (flattened) {
    flattened = false;
    for (const el of Array.from(doc.querySelectorAll('strong, b, em, i'))) {
      if (el.isConnected && hasSameEmphasisAncestor(el)) {
        el.replaceWith(...Array.from(el.childNodes));
        flattened = true;
      }
    }
  }

  // 拆掉"纯包裹"的行内容器（<span>/<font> 里只有强调标签、没有自己的文字）。
  // 公众号常见写法：<span><strong>前半</strong></span><strong>后半</strong>，
  // 两层 strong 之间隔着一层 span，不是直接相邻兄弟，下面的合并逻辑够不着，
  // Turndown 仍会输出「**前半****后半**」。拆掉这层空壳后交给合并逻辑处理。
  let unwrapped = true;
  while (unwrapped) {
    unwrapped = false;
    for (const el of Array.from(doc.querySelectorAll('span, font'))) {
      if (!el.isConnected) continue;
      const kids = Array.from(el.childNodes);
      if (kids.some((n) => n.nodeType === 3 && (n.textContent || '').trim().length > 0)) continue;
      const elems = kids.filter((n): n is Element => n.nodeType === 1);
      if (elems.length === 0) continue;
      if (!elems.every((e) => /^(strong|b|em|i)$/i.test(e.tagName))) continue;
      el.replaceWith(...kids);
      unwrapped = true;
    }
  }

  // 合并紧邻的同级强调标签：<strong>a</strong><strong>b</strong> → <strong>ab</strong>。
  // Turndown 对这种相邻标签会输出「**a****b**」，Obsidian 的解析器切不动四连星号交界，
  // 会把星号当文字露出来；必须合并成单个标签。只合并真正紧邻（中间无任何节点）的兄弟，
  // 绝不跨过文本节点，防止把「**a** 正文 **b**」的两段加粗错误拼接。
  let merged = true;
  while (merged) {
    merged = false;
    for (const el of Array.from(doc.querySelectorAll('strong, b, em, i'))) {
      let n = el.nextSibling;
      while (
        n &&
        n.nodeType === 1 &&
        sameEmphasis((n as Element).tagName, el.tagName)
      ) {
        const after = n.nextSibling;
        el.append(...Array.from(n.childNodes));
        n.parentNode?.removeChild(n);
        merged = true;
        n = after;
      }
    }
  }

  return doc.body?.innerHTML || html;
}

/**
 * 提取页面标题（从各种 meta 标签中获取）
 */
function extractTitle(doc: Document): string {
  // 优先 og:title
  const ogTitle = doc.querySelector('meta[property="og:title"]');
  if (ogTitle?.getAttribute('content')?.trim()) {
    return ogTitle.getAttribute('content')!.trim();
  }
  // 然后 <title>
  const titleEl = doc.querySelector('title');
  if (titleEl?.textContent?.trim()) {
    return titleEl.textContent.trim();
  }
  return '无标题';
}

/**
 * 提取文章作者
 */
function extractAuthor(doc: Document): string {
  // 微信公众号：profile_nickname
  const wxAuthor = doc.querySelector('.rich_media_meta_nickname, #js_name, .rich_media_meta_text');
  if (wxAuthor?.textContent?.trim()) {
    return wxAuthor.textContent.trim();
  }
  // 通用：article:author
  const ogAuthor = doc.querySelector('meta[property="article:author"]');
  if (ogAuthor?.getAttribute('content')?.trim()) {
    return ogAuthor.getAttribute('content')!.trim();
  }
  return '';
}

/** 公众号装饰性微图的显示宽度上限（px）：头部的引导关注类装饰图普遍是 20px */
const DECORATIVE_IMAGE_MAX_PX = 32;

/** 从内联 style 里取 width 的像素值；百分比 / auto / 缺省一律返回 0（视为不确定） */
function parseInlineWidthPx(style: string | null): number {
  const m = (style || '').match(/(?:^|;)\s*width\s*:\s*([\d.]+)px/i);
  if (!m) return 0;
  const px = parseFloat(m[1]);
  return Number.isFinite(px) ? px : 0;
}

/**
 * 微信公众号文章专用提取器
 * 微信文章结构特殊，Readability 经常提取失败
 */
function extractWeixinArticle(doc: Document, url: string): {
  title: string;
  content: string;
  textContent: string;
  excerpt: string;
  byline: string;
  length: number;
} | null {
  // 微信文章正文在 #js_content 内
  const contentEl = doc.getElementById('js_content');
  if (!contentEl) return null;

  // 克隆一份避免修改原始 DOM
  const clone = contentEl.cloneNode(true) as HTMLElement;

  // 清理微信文章中的非正文元素
  const selectorsToRemove = [
    '#qr_code', '.qr_code_pc',  // 二维码
    '.reward_area', '#content_bottom_area',  // 打赏
    '.ct_mpda_wrp',  // 底部广告
    '#js_temp_bottom_area',  // 临时底部区域
    '.mp_profile_iframe_wrp',  // 作者名片 iframe
    '#js_sg_bar',  // 分享栏
    '.page_footer', '.footer',  // 页脚
    '#js_article_comment',  // 评论区
    'script', 'style', 'noscript', 'iframe', 'svg:not([data-type])',
  ];
  for (const selector of selectorsToRemove) {
    clone.querySelectorAll(selector).forEach(el => el.remove());
  }

  // 提取图片：微信图片通常用 data-src 而非 src（懒加载）
  clone.querySelectorAll('img').forEach(img => {
    // 装饰性微图（公众号头部的引导关注图、分隔线等）：画布常是 300×300 或更宽，
    // 内容却只有白色图形 + 透明背景，原页靠内联 background-color 染色、内联 width
    // 缩到 20px 才看得见。Markdown 留不住内联样式，保留下来只会在白底上变成一块
    // 300px 的空白大白块（用户反馈「图片不显示」），直接丢弃。
    const inlineWidth = parseInlineWidthPx(img.getAttribute('style'));
    if (inlineWidth > 0 && inlineWidth <= DECORATIVE_IMAGE_MAX_PX) {
      img.remove();
      return;
    }
    const dataSrc = img.getAttribute('data-src');
    if (dataSrc) {
      img.setAttribute('src', dataSrc);
    }
    // 设置 max-width 防止过宽
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
    // 移除不必要的属性
    img.removeAttribute('data-src');
    img.removeAttribute('data-ratio');
    img.removeAttribute('data-w');
    img.removeAttribute('data-origtype');
    img.removeAttribute('class');
  });

  // 清理内联样式（保留必要的排版样式）
  clone.querySelectorAll('*').forEach(el => {
    const htmlEl = el as HTMLElement;
    // 移除微信特有的内联样式属性
    htmlEl.removeAttribute('data-min');
    htmlEl.removeAttribute('data-max');
    htmlEl.removeAttribute('data-pluginname');
    htmlEl.removeAttribute('data-lazy');
  });

  // 修正微信编辑器的伪标题：新版编辑器（ProseMirror）常把视觉上是正文的导语
  // 写成语义 <h1>，再用内联 font-size:17px 伪装成正文。微信提取器 bypass 了
  // Readability 的 h1→h2 降级，Turndown 会按 h1 输出 `#`，比文章真实小节标题
  // `##` 还大一级。按内联字号判断：≤18px（正文水平）还原为段落，否则降级为 h2
  // （对齐 Readability 语义）；无内联字号时保守回落 h2。仅移动子节点、保留原
  // 属性，不删除任何内容。
  const BODY_LIKE_H1_PX = 18;
  clone.querySelectorAll('h1').forEach((h1) => {
    let maxPx = 0;
    const candidates: Element[] = [h1, ...Array.from(h1.querySelectorAll('[style*="font-size" i]'))];
    for (const el of candidates) {
      const m = (el.getAttribute('style') || '').match(/font-size:\s*([\d.]+)px/i);
      if (m) maxPx = Math.max(maxPx, parseFloat(m[1]));
    }
    const tag = maxPx > 0 && maxPx <= BODY_LIKE_H1_PX ? 'p' : 'h2';
    const repl = h1.ownerDocument!.createElement(tag);
    while (h1.firstChild) repl.appendChild(h1.firstChild);
    for (const attr of Array.from(h1.attributes)) repl.setAttribute(attr.name, attr.value);
    h1.replaceWith(repl);
  });

  const content = clone.innerHTML;
  const textContent = clone.textContent || '';

  if (textContent.trim().length < 50) {
    return null;
  }

  return {
    title: extractTitle(doc),
    content,
    textContent,
    excerpt: textContent.substring(0, 200),
    byline: extractAuthor(doc),
    length: textContent.length,
  };
}

/**
 * 把懒加载图片的 data-src / data-original 等属性提升为 src。
 * 很多站点（人民网、新华网等）正文图只有 data-src、没有 src，
 * 不提前提升会被 Readability / Turndown 当作"不可加载图片"丢弃。
 */
function resolveLazyImages(doc: Document, baseUrl: string): void {
  const LAZY_ATTRS = [
    'data-src', 'data-original', 'data-lazy-src', 'data-actualsrc',
    'data-url', 'data-echo', 'data-original-src', 'data-src-original',
  ];
  // 占位图 URL 特征：懒加载库普遍用 poster/loading/blank 等命名的灰底文件占位
  //（例如 https://static.example.com/template/img/poster.png）。
  // 这类 src 是合法 http URL，单靠 data: URI 判定识别不出，会导致真图永不提升。
  const PLACEHOLDER_URL =
    /\/(poster|placeholder|loading|grey|gray|blank|spacer|pixel)(?:[-_.a-z0-9]*)?\.(png|jpe?g|gif|webp|svg)$/i;
  doc.querySelectorAll('img').forEach((img) => {
    // onerror 属性是脚本代码或误写成 URL 的坏属性，一律移除；
    // contenteditable 是编辑器私有属性，同样与正文无关
    img.removeAttribute('onerror');
    img.removeAttribute('contenteditable');
    const cur = img.getAttribute('src') || '';
    // 已有真实 src 就跳过；1x1 占位 GIF / SVG / data:image 占位 / 占位图 URL 则继续找真图
    const isPlaceholder = !cur ||
      cur === 'about:blank' ||
      cur.startsWith('data:image/gif') ||
      cur.startsWith('data:image/svg+xml') ||
      (cur.startsWith('data:image') && cur.length < 100) ||
      PLACEHOLDER_URL.test(cur);
    if (!isPlaceholder) return;

    for (const attr of LAZY_ATTRS) {
      const lazy = img.getAttribute(attr);
      if (!lazy || lazy === 'about:blank' || lazy.startsWith('data:image') && lazy.length < 100) continue;
      // 阿里云 OSS 缩放参数剥掉，剪藏保存原图
      const resolved = stripOssProcess(lazy);
      // 相对地址用页面 URL 补全为绝对地址
      if (/^https?:\/\//i.test(resolved)) {
        img.setAttribute('src', resolved);
      } else {
        try {
          img.setAttribute('src', new URL(resolved, baseUrl).href);
        } catch {
          img.setAttribute('src', resolved);
        }
      }
      img.removeAttribute(attr);
      break;
    }
  });
}

/** 剥掉阿里云 OSS 图片处理参数（如 ?x-oss-process=style/w640），非 OSS URL 原样返回 */
function stripOssProcess(url: string): string {
  try {
    const u = new URL(url);
    if (u.searchParams.has('x-oss-process')) {
      u.searchParams.delete('x-oss-process');
      return u.toString();
    }
  } catch {
    /* 非 URL 原样返回 */
  }
  return url;
}

/**
 * 使用 Readability 提取正文
 */
export function extractArticle(html: string, url: string): {
  title: string;
  content: string;
  textContent: string;
  excerpt: string;
  byline: string;
  length: number;
} | null {
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');

    // 设置 base URL 以处理相对路径
    const base = doc.createElement('base');
    base.setAttribute('href', url);
    doc.head?.appendChild(base);

    // 先提升懒加载图片 src，避免 Readability 丢弃正文图
    resolveLazyImages(doc, url);

    // 先尝试微信公众号专用提取器（微信文章结构特殊，Readability 经常失败）
    if (url.includes('mp.weixin.qq.com')) {
      const wxArticle = extractWeixinArticle(doc, url);
      if (wxArticle) return wxArticle;
    }

    // Readability 提取（不做 cleanHTML 预处理，让 Readability 自己判断）
    const reader = new Readability(doc, {
      charThreshold: 100,
      classesToPreserve: '',
    });

    const article = reader.parse();
    
    if (!article) {
      return null;
    }

    // 知乎专用清洗：知乎标题形如「问题标题 - XX 的回答 - 知乎」或「问题标题 - 知乎」，
    // 直接用会把尾巴带进笔记文件名；拆出问题标题作标题、回答者作作者
    let zhihuTitle = article.title || extractTitle(doc);
    let zhihuByline = article.byline || extractAuthor(doc);
    if (isZhihuUrl(url)) {
      const answerMatch = zhihuTitle.match(/^(.*?)\s*-\s*(.+?)\s*的?回答(\s*-\s*知乎)?\s*$/);
      if (answerMatch) {
        zhihuTitle = answerMatch[1];
        if (!zhihuByline) zhihuByline = answerMatch[2];
      } else {
        zhihuTitle = zhihuTitle.replace(/\s*-\s*知乎\s*$/, '');
      }
      // 回答页的 data-zop 属性带权威作者名（{"authorName":"...","itemId":...}）
      if (!zhihuByline) {
        const zopRaw = doc.querySelector('.AnswerItem')?.getAttribute('data-zop');
        if (zopRaw) {
          try {
            const zop = JSON.parse(zopRaw) as { authorName?: string };
            if (zop.authorName) zhihuByline = zop.authorName;
          } catch {
            // data-zop 解析失败则忽略，作者留空
          }
        }
      }
    }

    return {
      title: zhihuTitle,
      content: article.content,
      textContent: article.textContent,
      excerpt: article.excerpt || '',
      byline: zhihuByline,
      length: article.length,
    };
  } catch (error) {
    console.error('Readability 解析失败:', error);
    return null;
  }
}

/**
 * 将 HTML 转换为 Markdown
 */
export function htmlToMarkdown(html: string, settings: WebClippersSettings): string {
  const turndownService = new TurndownService({
    headingStyle: 'atx',
    codeBlockStyle: 'fenced',
    emDelimiter: '*',
    bulletListMarker: '-',
    hr: '---',
  });

  // 使用 GFM 插件支持表格、删除线、任务列表
  turndownService.use(gfm);

  // 自定义规则: 图片处理
  turndownService.addRule('imageHandler', {
    filter: 'img',
    replacement: (content, node) => {
      const img = node as HTMLImageElement;
      // src 缺失时用懒加载属性兜底（data-src / data-original / data-lazy-src 等）
      let src = img.getAttribute('src') || '';
      if (!src) {
        src = img.getAttribute('data-src') ||
          img.getAttribute('data-original') ||
          img.getAttribute('data-lazy-src') ||
          img.getAttribute('data-actualsrc') ||
          img.getAttribute('data-url') || '';
      }
      const alt = img.getAttribute('alt') || '';
      
      if (!src) return '';
      
      // Obsidian 格式: ![[image.png]]
      // 标准 Markdown: ![alt](src)
      if (settings.imageStyle === 'obsidian') {
        // 提取文件名
        const filename = src.split('/').pop() || src;
        return `![${alt}](${filename})`;
      }
      
      return `![${alt}](${src})`;
    },
  });

  // 自定义规则: 移除空链接
  turndownService.addRule('emptyLinkRemoval', {
    filter: (node) => {
      if (node.nodeName !== 'A') return false;
      const anchor = node as HTMLAnchorElement;
      const href = anchor.getAttribute('href');
      return !href || href === '#' || href === 'javascript:void(0)';
    },
    replacement: (content) => content,
  });

  // 自定义规则: 移除锚点链接(只保留文本)
  turndownService.addRule('anchorLinkRemoval', {
    filter: (node) => {
      if (node.nodeName !== 'A') return false;
      const anchor = node as HTMLAnchorElement;
      const href = anchor.getAttribute('href') || '';
      return href.startsWith('#');
    },
    replacement: (content) => content,
  });

  // 转换 HTML
  let markdown = turndownService.turndown(html);

  // 清理多余的空行（连续 3+ 折成 2 个换行）
  markdown = markdown.replace(/\n{3,}/g, '\n\n');
  // 去掉末尾的连续空行 / 空段落（修复 Obsidian 阅读模式把末尾空段渲染成大块留白的问题）
  markdown = markdown.replace(/(?:\n[ \t\u00a0\u3000]*)+$/g, '');
  if (markdown.length > 0 && !markdown.endsWith('\n')) markdown += '\n';

  return markdown;
}

/**
 * 生成文件名
 */
export function generateFileName(title: string, template: string): string {
  const date = new Date();
  const dateStr = date.toISOString().split('T')[0];
  const timeStr = date.toTimeString().slice(0, 5).replace(':', '');

  let fileName = template
    .replace('{{title}}', title)
    .replace('{{date}}', dateStr)
    .replace('{{time}}', timeStr);

  // 清理文件名中的非法字符
  fileName = fileName
    .replace(/[\\/:*?"<>|]/g, '_')
    // Obsidian 链接保留字符（#^[] 会把 openLinkText 拆成「路径 + 标题锚点」，
    // 导致打开笔记时按截断路径新建出空笔记），直接剔除而不是替换
    .replace(/[#\[\]^]/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  // 限制文件名长度
  if (fileName.length > 100) {
    fileName = fileName.substring(0, 100);
  }

  return `${fileName}.md`;
}

/**
 * 生成 Front Matter
 */
export function generateFrontMatter(
  title: string,
  url: string,
  settings: WebClippersSettings,
  excerpt?: string,
  byline?: string
): string {
  if (!settings.includeFrontMatter) return '';

  const lines: string[] = ['---'];
  
  lines.push(`title: "${title.replace(/\r?\n/g, ' ').replace(/"/g, '\\"')}"`);
  
  if (settings.includeSourceUrl) {
    lines.push(`source: ${url}`);
  }
  
  if (settings.includeClipDate) {
    lines.push(`date: ${new Date().toISOString()}`);
  }
  
  if (byline) {
    lines.push(`author: "${byline.replace(/\r?\n/g, ' ').replace(/"/g, '\\"')}"`);
  }
  
  if (excerpt) {
    // YAML 双引号标量不允许裸换行（会整块解析失败 → Obsidian 显示「无效属性」），压成空格
    const cleanExcerpt = excerpt.replace(/\r?\n/g, ' ').replace(/"/g, '\\"').substring(0, 200);
    lines.push(`description: "${cleanExcerpt}"`);
  }
  
  lines.push('tags: [web-clip]');
  lines.push('---\n');

  return lines.join('\n');
}

/**
 * 来源 URL 规范化：查重比较用，写入笔记的仍是原始链接。
 * 去首尾空白与引号、去 # 锚点、去 utm_* 追踪参数、去尾部斜杠。
 */
export function normalizeSourceUrl(raw: string): string {
  let url = (raw || '').trim().replace(/^["']|["']$/g, '');
  if (!url) return '';
  const hash = url.indexOf('#');
  if (hash >= 0) url = url.slice(0, hash);
  try {
    const u = new URL(url);
    for (const key of [...u.searchParams.keys()]) {
      if (/^utm_/i.test(key)) u.searchParams.delete(key);
    }
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return url.replace(/\/+$/, '');
  }
}

/**
 * 在保存路径下按 front matter 的 source 找已有剪藏笔记。
 * 同一来源有多份旧副本时返回最近修改的那份。
 */
export async function findNoteBySource(
  vault: Vault,
  settings: WebClippersSettings,
  sourceUrl: string
): Promise<TFile | null> {
  const target = normalizeSourceUrl(sourceUrl);
  if (!target) return null;
  const root = normalizePath(settings.savePath);
  let best: TFile | null = null;
  let bestMtime = -1;
  for (const file of vault.getMarkdownFiles()) {
    if (!file.path.startsWith(`${root}/`)) continue;
    const content = await vault.cachedRead(file);
    const m = content.match(/^source:\s*(.+?)\s*$/m);
    if (!m) continue;
    if (normalizeSourceUrl(m[1]) !== target) continue;
    const mtime = file.stat?.mtime ?? 0;
    if (mtime >= bestMtime) {
      bestMtime = mtime;
      best = file;
    }
  }
  return best;
}

/**
 * 保存笔记到 Obsidian
 */
export async function saveNote(
  vault: Vault,
  filePath: string,
  content: string
): Promise<TFile> {
  const normalizedPath = normalizePath(filePath);
  
  // 自动创建目标文件夹
  const lastSlash = normalizedPath.lastIndexOf('/');
  if (lastSlash > 0) {
    const dir = normalizedPath.substring(0, lastSlash);
    const existingDir = vault.getAbstractFileByPath(dir);
    if (!existingDir) {
      await vault.createFolder(dir);
    }
  }
  
  // 检查文件是否已存在
  const existingFile = vault.getAbstractFileByPath(normalizedPath);
  if (existingFile) {
    // 如果文件已存在,添加时间戳
    const timestamp = Date.now();
    const ext = filePath.endsWith('.md') ? '.md' : '';
    const baseName = filePath.slice(0, -ext.length || undefined);
    filePath = `${baseName}_${timestamp}${ext}`;
  }

  return await vault.create(filePath, content);
}

/**
 * 从文本中提取 URL
 */
export function extractUrl(text: string): string | null {
  const urlRegex = /https?:\/\/[^\s<>"{}|\\^`\[\]]+/g;
  const match = text.match(urlRegex);
  return match ? match[0] : null;
}

/**
 * 完整的剪藏流程
 */
export async function clipWebPage(
  url: string,
  vault: Vault,
  settings: WebClippersSettings,
  onProgress?: (message: string) => void
): Promise<{ file: TFile; updated: boolean }> {
  try {
    let html: string;
    // 小红书走独立提取器（SSR + INITIAL_STATE 解析），产出与 extractArticle 同形的结构
    let prebuilt: Awaited<ReturnType<typeof extractXhsArticle>> | null = null;
    // 来源链接（小红书会被规范化为带 token 的永久形态）
    let sourceUrl = url;

    if (isZhihuUrl(url)) {
      // 知乎：zse-ck 反爬拦截纯 HTTP 请求，改用本机 Chrome 无头渲染取 DOM（仅桌面端）
      html = await fetchZhihuRenderedHtml(url, onProgress);
    } else if (isXhsUrl(url)) {
      // 小红书：分享链接自带 xsec_token，纯 HTTP 抓 SSR 解析笔记数据；图片带时效签名需立即本地化
      onProgress?.('正在抓取小红书笔记...');
      prebuilt = await extractXhsArticle(url, onProgress);
      sourceUrl = prebuilt.canonicalUrl;
      const imgMap = await localizeXhsImages(prebuilt.images, vault, settings, onProgress);
      for (const [remote, local] of imgMap) {
        prebuilt.article.content = prebuilt.article.content.split(remote).join(local);
      }
      html = '';
    } else if (isWeiboUrl(url)) {
      // 微博：游客系统拦截纯 HTTP 请求，走本机 Chrome 无头渲染（仅桌面端）；
      // sinaimg 对非微博 Referer 返回 403（Obsidian 内加载即挂），配图需下载到本地
      onProgress?.('正在抓取微博...');
      prebuilt = await extractWeiboArticle(url, onProgress);
      sourceUrl = prebuilt.canonicalUrl;
      const imgMap = await localizeWeiboImages(prebuilt.images, vault, settings, onProgress);
      for (const [remote, local] of imgMap) {
        prebuilt.article.content = prebuilt.article.content.split(remote).join(local);
      }
      html = '';
    } else if (isYoutubeUrl(url)) {
      // YouTube：InnerTube API 取视频信息与字幕，产出成品 Markdown（嵌入播放器 + 时间戳字幕，
      // 可选微软机翻对照）；页面导航/广告等一概不进笔记
      onProgress?.('正在抓取 YouTube 视频...');
      prebuilt = await extractYoutubeArticle(url, settings, onProgress);
      sourceUrl = prebuilt.canonicalUrl;
      html = '';
    } else if (isBilibiliUrl(url)) {
      // B站：view API（无需登录）取视频信息，字幕接口需登录态（可选 SESSDATA）；
      // 产出成品 Markdown（iframe 嵌入播放器 + 时间戳字幕），无字幕降级为简介
      onProgress?.('正在抓取B站视频...');
      prebuilt = await extractBilibiliArticle(url, settings, onProgress);
      sourceUrl = prebuilt.canonicalUrl;
      html = '';
    } else {
      // 1. 抓取网页
      onProgress?.('正在抓取网页内容...');
      html = await fetchWebPage(url);
    }

    // 2. 提取正文（先提取，后清洗，避免误删正文元素）
    onProgress?.('正在提取正文...');
    const article = prebuilt ? prebuilt.article : extractArticle(html, url);

    if (!article) {
      throw new Error('无法提取网页正文,该页面可能需要 JavaScript 渲染或不支持');
    }

    if (article.length < 100 && !prebuilt) {
      throw new Error('提取的内容过少,可能不是有效的文章页面');
    }

    // 3. 后清洗（在 Readability 输出上清洗，不影响提取效果）；
    // YouTube 的 prebuilt.markdown 是成品正文，跳过清洗与转换，避免 Turndown 破坏嵌入语法
    const cleanedContent =
      prebuilt?.markdown != null ? '' : cleanExtractedContent(article.content, url);

    // 4. 转换为 Markdown
    onProgress?.('正在转换为 Markdown...');
    const markdown =
      prebuilt?.markdown != null ? prebuilt.markdown : htmlToMarkdown(cleanedContent, settings);

    // 5. 配图本地化：通用网页（豆瓣等）的远程图会被 CDN 防盗链拒绝，下载到
    // attachments 后回填本地路径；站点适配器已处理过的本地路径不是 http(s)，自动跳过
    const finalMarkdown =
      settings.downloadImages === false
        ? markdown
        : await localizeRemoteImages(markdown, sourceUrl, vault, settings, onProgress);

    // 6. 生成完整内容
    const frontMatter = generateFrontMatter(
      article.title,
      sourceUrl,
      settings,
      article.excerpt,
      article.byline
    );
    
    const fullContent = frontMatter + finalMarkdown;

    // 7. 保存笔记（查重：同一来源已剪藏过则整篇覆盖，路径不变；设置中可关闭）
    onProgress?.('正在保存笔记...');
    if (settings.dedupeOverwrite !== false && settings.includeFrontMatter && settings.includeSourceUrl) {
      const existing = await findNoteBySource(vault, settings, sourceUrl);
      if (existing) {
        await vault.modify(existing, fullContent);
        return { file: existing, updated: true };
      }
    }

    const fileName = generateFileName(article.title, settings.fileNameTemplate);
    const filePath = `${settings.savePath}/${fileName}`;
    
    const file = await saveNote(vault, filePath, fullContent);

    return { file, updated: false };
  } catch (error) {
    throw error;
  }
}
