# 无人机样本平台

Netlify 部署从 `site/` 发布网页，并从 `netlify/functions/` 发布 API。Netlify Blobs 持久保存原图和样本元数据。`npm run check` 检查 JavaScript。生产浏览器和设备使用联调密钥，服务端只保存 SHA-256。可用环境变量 `UAV_TOKEN_SHA256` 轮换验证摘要。不要把原始密钥提交到仓库。

照片原图走 2 MiB 分块并在服务器校验 SHA-256。旧 p2 兼容路由 `group1/upload` 限制为 4 MiB。`mine/opr/save/ossRecord` 关联巡检记录，`api/pred` 返回模拟识别结果。平台支持按照片查看和下载原图。
