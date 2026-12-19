// 无头测试用 obsidian 模块替身：只提供被测代码 import 的符号。
// 默认一律抛错以免误用；集成测试可通过 setRequestUrlHandler 注入假网络响应。
type RequestUrlHandler = (params: any) => unknown;
let requestUrlHandler: RequestUrlHandler | null = null;

export function setRequestUrlHandler(handler: RequestUrlHandler | null): void {
	requestUrlHandler = handler;
}

export function requestUrl(params: unknown): unknown {
	if (requestUrlHandler) return requestUrlHandler(params);
	throw new Error('obsidian-mock: requestUrl 不应在测试中被直接调用（请用依赖注入）');
}

// 以下符号仅被 import 满足模块加载（clipper.ts / xhs.ts 等），测试中不应触发行为
export class Notice {
	constructor(_msg?: string, _timeout?: number) {}
}

export class Vault {}

export class TFile {}

export function normalizePath(p: string): string {
	return p;
}

export const Platform = { isMobile: false, isDesktopApp: true };
