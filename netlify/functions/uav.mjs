import { getStore } from "@netlify/blobs";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";

const CHUNK = 2 * 1024 * 1024;
const MAX = 20 * 1024 * 1024;
const idPattern = /^[0-9a-f]{32}$/;
const digestPattern = /^[0-9a-f]{64}$/;
const keyDigest = process.env.UAV_TOKEN_SHA256 || "162b596e91ebb6a51d32dbea3466f095e1a6168266dbbb63bccc6843891e0bd9";
const hash = data => createHash("sha256").update(data).digest("hex");
const headers = { "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" };
const json = (data, status = 200) => Response.json(data, { status, headers });
const problem = (message, status = 400) => json({ error: message }, status);
const compatible = data => json({ code: 0, msg: "ok", data });
const idOf = path => typeof path === "string" && /^\/api\/samples\/([0-9a-f]{32})\/image\/photo\.(jpg|png)$/.exec(path)?.[1];
const imageUrl = row => `/api/samples/${row.id}/image/photo.${row.mime === "image/jpeg" ? "jpg" : "png"}`;
const publicRow = row => ({ ...row, status: "pending_annotation", image_url: imageUrl(row) });

function authorized(request) {
  const token = request.headers.get("X-UAV-Key") || "";
  return digestPattern.test(token) && digestPattern.test(keyDigest) &&
    timingSafeEqual(Buffer.from(hash(token), "hex"), Buffer.from(keyDigest, "hex"));
}

function imageType(bytes) {
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return "image/jpeg";
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "image/png";
  return "";
}

function fields(input) {
  return {
    filename: (typeof input.filename === "string" ? input.filename : "photo").split(/[\\/]/).pop().slice(0, 180) || "photo",
    note: typeof input.note === "string" ? input.note.slice(0, 2000) : "",
    device: typeof input.device === "string" ? input.device.slice(0, 80) : "",
    area: typeof input.area === "string" ? input.area.slice(0, 80) : "",
  };
}

async function complete(store, row, bytes) {
  const mime = imageType(bytes);
  if (!mime) return problem("请上传 JPEG 或 PNG 原图。");
  await store.set(`image/${row.id}`, bytes);
  const saved = { ...row, mime, uploaded_at: new Date().toISOString() };
  await store.setJSON(`sample/${row.id}`, saved);
  return json({ sample: publicRow(saved) }, 201);
}

async function startUpload(request, store) {
  const input = await request.json().catch(() => null);
  if (!input || !idPattern.test(input.id || "") || !digestPattern.test(input.sha256 || "") ||
      !Number.isSafeInteger(input.bytes) || input.bytes < 8 || input.bytes > MAX) {
    return problem("图片大小、上传编号或 SHA-256 无效。");
  }
  const existing = await store.get(`sample/${input.id}`, { type: "json" });
  if (existing) return existing.sha256 === input.sha256
    ? json({ id: input.id, completed: true, sample: publicRow(existing) })
    : problem("该编号已绑定另一张图片。", 409);
  const manifest = { id: input.id, bytes: input.bytes, sha256: input.sha256, ...fields(input) };
  const slot = `pending/${input.id}`;
  await store.setJSON(slot, manifest, { onlyIfNew: true });
  const saved = await store.get(slot, { type: "json" });
  return saved && JSON.stringify(saved) === JSON.stringify(manifest)
    ? json({ id: input.id, partSize: CHUNK }) : problem("该编号已绑定另一笔上传。", 409);
}

async function acceptPart(request, store, id, partNumber) {
  const manifest = await store.get(`pending/${id}`, { type: "json" });
  if (!manifest) return problem("尚未建立上传。", 404);
  const expected = Math.min(CHUNK, manifest.bytes - partNumber * CHUNK);
  if (expected < 1 || Number(request.headers.get("Content-Length")) !== expected) return problem("分块长度无效。");
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength !== expected) return problem("分块未完整接收。");
  await store.set(`part/${id}/${partNumber}`, bytes);
  return json({ partNumber });
}

async function finishUpload(store, id) {
  const saved = await store.get(`sample/${id}`, { type: "json" });
  if (saved) return json({ sample: publicRow(saved) });
  const manifest = await store.get(`pending/${id}`, { type: "json" });
  if (!manifest) return problem("尚未建立上传。", 404);
  const positions = Array.from({ length: Math.ceil(manifest.bytes / CHUNK) }, (_, i) => `part/${id}/${i}`);
  const parts = await Promise.all(positions.map(key => store.get(key, { type: "arrayBuffer" })));
  if (parts.some(part => part == null)) return problem("仍有分块未上传。", 409);
  const bytes = Buffer.concat(parts.map(part => Buffer.from(part)));
  if (bytes.length !== manifest.bytes || hash(bytes) !== manifest.sha256) return problem("原图校验失败，请重试上传。", 409);
  const result = await complete(store, manifest, bytes);
  if (result.ok) await Promise.allSettled([...positions, `pending/${id}`].map(key => store.delete(key)));
  return result;
}

async function legacyUpload(request, store) {
  const form = await request.formData().catch(() => null);
  const photo = form?.get("file");
  if (!(photo instanceof File) || photo.size < 8 || photo.size > 4 * 1024 * 1024) {
    return problem("此接口只接收 4 MiB 内的图片，请用分块接口上传大图。", 413);
  }
  const bytes = Buffer.from(await photo.arrayBuffer());
  const id = randomUUID().replaceAll("-", "");
  const result = await complete(store, {
    id, sha256: hash(bytes), bytes: bytes.length, ...fields({ ...Object.fromEntries(form), filename: photo.name }),
  }, bytes);
  if (!result.ok) return result;
  const { sample } = await result.json();
  return json({ retcode: 0, retmsg: "ok", path: sample.image_url });
}

export function createHandler(openStore) {
return async function handler(request) {
  if (!authorized(request)) return problem("请提供有效的联调密钥。", 401);
  const path = new URL(request.url).pathname;
  const method = request.method;
  try {
    const store = openStore();
    if (path === "/api/samples" && method === "POST") return await startUpload(request, store);
    if (path === "/api/samples" && method === "GET") {
      const { blobs } = await store.list({ prefix: "sample/" });
      const rows = await Promise.all(blobs.map(({ key }) => store.get(key, { type: "json" })));
      return json({ samples: rows.filter(Boolean).sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at)).map(publicRow) });
    }
    const match = /^\/api\/samples\/([0-9a-f]{32})(?:\/(metadata|complete|image\/photo\.(?:jpg|png)|parts\/(\d{1,2})))?$/.exec(path);
    if (match) {
      const [, id, operation, part] = match;
      if (operation === "complete" && method === "POST") return await finishUpload(store, id);
      if (part != null && method === "PUT") return await acceptPart(request, store, id, Number(part));
      if (method === "GET") {
        const row = await store.get(`sample/${id}`, { type: "json" });
        if (!row) return problem("没有找到这张照片。", 404);
        if (!operation) return json({ sample: publicRow(row) });
        if (operation === "metadata") return json({ note: row.note });
        if (path === imageUrl(row)) {
          const stream = await store.get(`image/${id}`, { type: "stream" });
          if (stream) return new Response(stream, { headers: { ...headers, "Content-Type": row.mime, "Content-Length": String(row.bytes) } });
        }
      }
    }
    if (path === "/group1/upload" && method === "POST") return await legacyUpload(request, store);
    if (path === "/mine/opr/save/ossRecord" && method === "POST") {
      const body = await request.formData().catch(() => null);
      const id = idOf(body?.get("path"));
      const businessId = body?.get("bussinessId");
      const businessType = body?.get("bussinessType");
      const row = id && await store.get(`sample/${id}`, { type: "json" });
      if (!row || !/^\d{1,10}$/.test(businessId || "") || !/^\d{1,10}$/.test(businessType || "") ||
          imageUrl(row) !== body.get("path") || !imageUrl(row).endsWith(String(body.get("suffix") || "invalid"))) {
        return json({ code: 1, msg: "巡检记录参数无效。", data: {} });
      }
      const data = { path: imageUrl(row), bussinessType: Number(businessType), bussinessId: Number(businessId) };
      await store.setJSON(`inspection/${id}/${businessType}/${businessId}`, data);
      return compatible(data);
    }
    if (path === "/api/pred" && method === "POST") {
      const args = await request.json().catch(() => null);
      if (!Array.isArray(args?.listUri) || !args.listUri.length || args.listUri.length > 30) {
        return json({ code: 1, msg: "缺少图片路径。", data: {} });
      }
      const ids = args.listUri.map(idOf);
      if (ids.some(id => !id) || (await Promise.all(ids.map(id => store.get(`sample/${id}`, { type: "json" })))).some(row => !row)) {
        return json({ code: 1, msg: "识别图片未入库。", data: {} });
      }
      const result = { jobId: randomUUID(), status: "simulated", listUri: args.listUri, detections: [] };
      await store.setJSON(`prediction/${result.jobId}`, result);
      return compatible(result);
    }
    const jobId = /^\/api\/pred\/([0-9a-f-]{36})$/.exec(path)?.[1];
    if (jobId && method === "GET") {
      const result = await store.get(`prediction/${jobId}`, { type: "json" });
      return result ? compatible(result) : problem("找不到模拟任务。", 404);
    }
    return problem("找不到接口。", 404);
  } catch {
    return problem("存储服务暂不可用。", 503);
  }
};
}

export default createHandler(() => getStore({ name: "uav-samples-v1", consistency: "strong" }));
export const config = { path: ["/api/*", "/group1/upload", "/mine/opr/save/ossRecord"] };
