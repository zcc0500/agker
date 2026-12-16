/**
 * 构建期注入的版本号（scripts/build.mjs 通过 esbuild define 写入）。
 * 未构建直接跑源码时退回 0.0.0-dev，避免误报成某个已发布版本。
 */
const injected: unknown = typeof __AGKER_VERSION__ === 'string' ? __AGKER_VERSION__ : undefined;

export const AGKER_VERSION: string = typeof injected === 'string' ? injected : '0.0.0-dev';

declare const __AGKER_VERSION__: string | undefined;
