# 聊天图片持久访问

图片上传必须启用 MinIO/S3。配置 `MINIO_ENDPOINT`、`MINIO_BUCKET`、`MINIO_ROOT_USER`、`MINIO_ROOT_PASSWORD`，或现有 `S3_*` 对应配置；不要把这些凭据下发给 App。

`POST /uploads` 将原始字节写到 `uploads/<fileId>/v1`，将版本元数据写到 `uploads/<fileId>/meta.json`，两次写入成功才返回 `storage: minio` 和 `/uploads/<fileId>`。未配置对象存储的图片上传明确返回 503，其他既有文件路线不变。

`GET /uploads/:fileId` 经应用的 `BOT_API_TOKEN` 中间件后，从对象存储流式代理字节。它不返回临时签名跳转，响应为 `Cache-Control: private, no-cache` 并区分 Authorization。不要开放公共 bucket 或给长期聊天记录追加服务 token。

聊天持久记录存相对代理路径；视觉模型通过 `readUploadBytes` 读取，而不是要求供应商访问手机缓存或内部 MinIO 域名。App 上传完成后必须同步替换本地临时 URI，历史图片加载需要鉴权。

运维检查：确认图片上传响应的 `storage` 和 `url`，检查对应原图和 metadata 对象存在，验证带 Bearer 的代理 GET 是 200、无凭据为 401。重启应用及后端再读取同一个 URL；验证不会跳转到内部 MinIO 地址。检查部署的数据卷、bucket 生命周期和备份，持久引用不能阻止运维删除对象。

旧消息仅保留手机临时文件路径且没有云端引用时不能自动找回。沙箱历史 URL 仍走旧代理兼容，但沙箱文件消失后无法恢复；不要把这类失效误诊为签名过期。

测试：`npx vitest run --config vitest.models.config.ts`，其中上传测试使用对象存储替身，覆盖字节/元数据写入、模块重新加载和推进时钟后的读取、缺少/故障存储不成功确认。尚需生产部署上的真实对象存储冒烟验收。
