/** 草稿上传前检查 JPEG 结束标记。动态照片可能在 JPEG 后附带视频。 */
export async function draftPhotoIssue(file: Blob) {
  const header = new Uint8Array(await file.slice(0, 3).arrayBuffer())
  if (header[0] !== 0xff || header[1] !== 0xd8 || header[2] !== 0xff) return null
  const tail = new Uint8Array(await file.slice(-2).arrayBuffer())
  if (tail[0] === 0xff && tail[1] === 0xd9) return null

  // 跳过带长度的段，避免把 EXIF 内嵌缩略图的结束标记当作原图的结束标记。
  const bytes = new Uint8Array(await file.arrayBuffer())
  let offset = 2
  while (offset < bytes.length) {
    const marker = bytes.indexOf(0xff, offset)
    if (marker < 0) break
    offset = marker + 1
    const code = bytes[offset]
    if (code === 0xd9) return null
    if (code === 0xff) continue
    offset++
    // 转义字节、独立标记和重启标记没有长度字段。
    if (code === 0 || code === 1 || (code >= 0xd0 && code <= 0xd8)) continue
    const length = bytes[offset] * 256 + bytes[offset + 1]
    if (length < 2) break
    offset += length
  }
  return 'JPEG 数据被截断，缺少结束标记。请重新选择原图或导出新副本后上传。'
}
