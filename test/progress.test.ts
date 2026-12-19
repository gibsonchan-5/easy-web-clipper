import { test } from 'node:test';
import assert from 'node:assert/strict';

import { stageProgress, parseChunkInfo } from '../src/progress';

test('stageProgress 抓取/解析/字幕/正文/保存按阶段递增', () => {
	assert.equal(stageProgress('正在抓取网页内容...'), 0.08);
	assert.equal(stageProgress('正在抓取 YouTube 视频...'), 0.08);
	assert.equal(stageProgress('正在抓取B站视频...'), 0.08);
	assert.equal(stageProgress('正在抓取小红书笔记...'), 0.08);
	assert.equal(stageProgress('正在抓取微博...'), 0.08);
	assert.equal(stageProgress('正在解析B站视频...'), 0.12);
	assert.equal(stageProgress('正在获取视频信息...'), 0.2);
	assert.equal(stageProgress('正在获取字幕...'), 0.35);
	assert.equal(stageProgress('正在下载字幕...'), 0.4);
	assert.equal(stageProgress('正在翻译字幕（微软机翻）...'), 0.5);
	assert.equal(stageProgress('正在提取正文...'), 0.6);
	assert.equal(stageProgress('正在转换为 Markdown...'), 0.75);
	assert.equal(stageProgress('正在保存笔记...'), 0.95);
});

test('stageProgress 不可测速阶段（本机 Chrome 渲染 / 重试）返回 pulse', () => {
	assert.equal(stageProgress('正在调用本机 Chrome 渲染知乎页面（约需数秒）...'), 'pulse');
	assert.equal(stageProgress('页面加载较慢，正在用更长等待重试...'), 'pulse');
	assert.equal(stageProgress('快速通道不可用，正在用备用方式渲染（较慢）...'), 'pulse');
});

test('stageProgress 配图下载按（i/n）在 0.65–0.80 区间推进', () => {
	assert.equal(stageProgress('正在下载网页配图（1/3）...'), 0.65);
	assert.equal(stageProgress('正在下载网页配图（2/3）...'), 0.7);
	assert.equal(stageProgress('正在下载笔记图片（2/2）...'), 0.725);
	assert.equal(stageProgress('正在下载微博配图（2/2）...'), 0.725);
	assert.equal(stageProgress('正在下载网页配图...'), 0.65);
});

test('stageProgress 未知消息返回 null（保持前值）', () => {
	assert.equal(stageProgress('随便什么新文案'), null);
	assert.equal(stageProgress(''), null);
});

test('parseChunkInfo 提取「第 i/n」/「（i/n）」；无则 null', () => {
	assert.deepEqual(parseChunkInfo('正在下载笔记图片（10/12）...'), { i: 10, n: 12 });
	assert.deepEqual(parseChunkInfo('正在下载微博配图（1/2）...'), { i: 1, n: 2 });
	assert.deepEqual(parseChunkInfo('第 2/3 段'), { i: 2, n: 3 });
	assert.equal(parseChunkInfo('正在保存笔记...'), null);
	assert.equal(parseChunkInfo('第 0/3'), null);
	assert.equal(parseChunkInfo('第 4/3'), null);
});
