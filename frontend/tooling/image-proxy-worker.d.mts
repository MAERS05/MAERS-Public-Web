/** 提供外链图片 Worker 处理器在 Vite 中使用的 TypeScript 边界。 */

export function handleImageProxy(
  request: Request,
  env: { ASSETS?: { fetch(request: Request): Promise<Response> } },
): Promise<Response>
