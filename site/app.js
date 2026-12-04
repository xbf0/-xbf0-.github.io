const byId = id => document.getElementById(id);
let key = sessionStorage.getItem("uav-key") || "";
let rows = [];
const text = (id, content) => { byId(id).textContent = content; };

async function api(path, options = {}, raw = false) {
  const response = await fetch(path, { ...options, headers: { "X-UAV-Key": key, ...options.headers } });
  if (raw && response.ok) return response.blob();
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "接口请求失败。");
  return result;
}

function node(tag, value) {
  const element = document.createElement(tag);
  if (value) element.textContent = value;
  return element;
}

async function imageDownload(row, button) {
  button.disabled = true;
  try {
    const url = URL.createObjectURL(await api(row.image_url, {}, true));
    const link = node("a");
    link.href = url;
    link.download = row.filename;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (error) { text("list-status", error.message); }
  finally { button.disabled = false; }
}

function render() {
  const query = byId("search").value.trim().toLowerCase();
  const matches = rows.filter(row => [row.filename, row.device, row.area].some(value => value.toLowerCase().includes(query)));
  text("list-status", matches.length ? `${matches.length} 张照片` : "当前没有符合条件的样本。");
  byId("samples").replaceChildren(...matches.map(row => {
    const item = node("li");
    item.className = "entry";
    item.append(node("h3", row.filename), node("p", [row.device, row.area, new Date(row.uploaded_at).toLocaleString("zh-CN")].filter(Boolean).join(" · ")));
    if (row.note) {
      const details = node("details");
      details.append(node("summary", "拍摄信息或备注"));
      let content = row.note;
      try { content = JSON.stringify(JSON.parse(content), null, 2); } catch {}
      details.append(node("pre", content));
      item.append(details);
    }
    const download = node("button", "下载原图");
    download.className = "secondary";
    download.addEventListener("click", () => imageDownload(row, download));
    item.append(download);
    return item;
  }));
}

async function refresh() {
  rows = (await api("/api/samples")).samples;
  render();
}

async function enter() {
  try {
    await refresh();
    sessionStorage.setItem("uav-key", key);
    byId("signin").hidden = true;
    byId("workspace").hidden = false;
  } catch (error) {
    sessionStorage.removeItem("uav-key");
    text("auth-status", error.message);
  }
}

byId("key-form").addEventListener("submit", event => { event.preventDefault(); key = byId("key").value.trim(); enter(); });
byId("search").addEventListener("input", render);
byId("refresh").addEventListener("click", () => refresh().catch(error => text("list-status", error.message)));

byId("upload").addEventListener("submit", async event => {
  event.preventDefault();
  const button = event.currentTarget.querySelector("button");
  if (button.disabled) return;
  const photo = byId("photo").files[0];
  if (!photo || photo.size > 20 * 1024 * 1024) return text("upload-status", "请选择 20 MB 以内的照片。");
  button.disabled = true;
  try {
    text("upload-status", "正在校验照片…");
    const sha = new Uint8Array(await crypto.subtle.digest("SHA-256", await photo.arrayBuffer()));
    const sha256 = Array.from(sha, byte => byte.toString(16).padStart(2, "0")).join("");
    const id = crypto.randomUUID().replaceAll("-", "");
    const start = await api("/api/samples", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, sha256, bytes: photo.size, filename: photo.name, device: byId("device").value, area: byId("area").value, note: byId("note").value }),
    });
    for (let offset = 0, index = 0; offset < photo.size; offset += start.partSize, index++) {
      text("upload-status", `正在上传第 ${index + 1} 块…`);
      await api(`/api/samples/${id}/parts/${index}`, { method: "PUT", body: photo.slice(offset, offset + start.partSize) });
    }
    await api(`/api/samples/${id}/complete`, { method: "POST" });
    text("upload-status", "原图已入库。");
    byId("upload").reset();
    await refresh();
  } catch (error) { text("upload-status", error.message); }
  finally { button.disabled = false; }
});

if (key) enter();
