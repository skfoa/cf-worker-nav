/**
 * src/utils/helpers.ts - 通用工具函数
 */

/**
 * 安全地将数据注入到 <script> 标签中
 * 防止 XSS + JSON 截断 + 模板字符串注入
 */
export function safeJsonStringify(data: unknown): string {
  return JSON.stringify(data)
    .replace(/</g, '\\u003c')       // 防止 </script> 注入
    .replace(/>/g, '\\u003e')
    .replace(/\u2028/g, '\\u2028')  // Line Separator
    .replace(/\u2029/g, '\\u2029')  // Paragraph Separator
}
