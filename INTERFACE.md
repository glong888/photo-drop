# PhotoDrop 前后端接口约定（v2）

> 后端 `app.py` 和前端静态资源都按此约定实现，保证两端对接一致。
> v2：统一主页（发 + 收一体），支持任意文件类型，新增下载/打包接口。

## 页面路由

| 路由 | 用途 | 模板 |
|------|------|------|
| `GET /` | 统一主页：任何设备都能发文件 + 收文件 | `templates/index.html` |
| `GET /receive` | 旧版收件页入口，**302 重定向到 `/`**（兼容历史书签/二维码） | — |

## 数据模型

inbox 中每个文件由服务端维护内存清单 `FILES: dict[str, dict]`，key 是 id：
```python
{
    "id": "a1b2c3",
    "name": "简历.pdf",                # 对外显示名（清洗后，保留中文）
    "saved_name": "简历_a1b2c3.pdf",   # inbox 内存盘文件名（带 id 后缀防重名）
    "path": "~/.local/share/photo_drop/inbox/简历_a1b2c3.pdf",
    "ext": "pdf",                      # 小写扩展名，无扩展名为空串
    "size": 2147483,
    "size_human": "2.0 MB",
    "uploaded_at": "2026-08-19T14:30:22",
    "from_device": "小新的手机",        # 上报设备名（重启恢复后为「未知设备」）
}
```
> 注：inbox 存盘文件名带 id 后缀（`{stem}_{id}.{ext}`）防重名；移动到目标目录时用 `name`（不带 id 后缀），冲突时循环找唯一名（时间戳后缀 → 再加序号）。服务重启时扫描 inbox，从文件名反解 id 重建此清单。

**对外 file 对象**（API/事件里出现的就是它，不含服务端内部 path）：
```json
{
  "id": "a1b2c3",
  "name": "简历.pdf",
  "size": 2147483,
  "size_human": "2.0 MB",
  "uploaded_at": "2026-08-19T14:30:22",
  "from_device": "小新的手机",
  "is_image": false,
  "thumb_url": "/thumb/a1b2c3"   // 仅 is_image=true 时存在
}
```

## REST API

### `POST /api/upload`
上传一个文件（任意类型；多文件时前端循环调用）。
- **Content-Type**: `multipart/form-data`
- **表单字段**: `file`（单个文件）、`from_device`（可选，设备名，≤32 字符）
- **成功响应** `200`: `{"ok": true, "file": <file 对象>}`
- **失败响应** `400`: `{"ok": false, "error": "没有文件" / "文件为空" / "文件过大（上限 1024 MB）"}`
- **副作用**: 文件存入 `INBOX_DIR`，图片生成缩略图，广播 `file_received`。

### `GET /api/files`
返回当前 inbox 所有文件清单（连接/重连时初始同步用）。
- **响应** `200`: `{"ok": true, "files": [<file 对象>, ...]}`（按 uploaded_at 升序）

### `GET /file/<file_id>`
取原文件。默认 inline（浏览器直接预览图片/视频/PDF，支持 Range）。
- **查询参数**: `dl=1` 强制以附件下载（`Content-Disposition: attachment`）
- **失败** `404`：id 非法 / 不在 inbox / 文件已被保存移走

### `POST /api/download_zip`
把多个文件打包成 zip 返回（「⬇ 下载选中」多选时用）。
- **请求体**: `{"file_ids": ["a1b2c3", "d4e5f6"]}`
- **成功响应** `200`: `application/zip` 附件，文件名 `photodrop_YYYYMMDD_HHMMSS.zip`；zip 内用对外显示名，同名自动加序号
- **失败响应** `400`: `{"ok": false, "error": "file_ids 为空" / "文件不在 inbox 中" / "选中的文件都已不在 inbox 中"}`

### `GET /api/browse?path=<绝对路径>`
浏览 `$HOME` 下的子目录（「浏览目录」tab 用）。
- 省略 `path` 时返回 `$HOME` 本身
- **成功响应** `200`:
```json
{
  "ok": true,
  "current": "/home/xll",
  "parent": "/",                 // HOME 的父为 "/"（到顶）
  "dirs": ["Projects", "Pictures"]
}
```
- **失败** `403` 路径越界 / `400` 不存在 / `403` 无权限
- **安全**: `os.path.realpath` 解析后校验在 `$HOME` 内。

### `POST /api/presets`
返回预设目录列表 + HOME 路径。
- **响应** `200`:
```json
{
  "ok": true,
  "presets": [{"path": "/home/xll/Pictures", "name": "Pictures"}],
  "home": "/home/xll"
}
```

### `POST /api/save`
把选中文件保存到**服务所在电脑**的指定目录。
- **请求体**:
```json
{
  "file_ids": ["a1b2c3", "d4e5f6"],       // 兼容旧字段名 photo_ids
  "target_dir": "/home/xll/Pictures/raw"
}
```
- **成功响应** `200`:
```json
{
  "ok": true,
  "saved": [{"id": "a1b2c3", "name": "简历.pdf", "final_path": "/home/xll/Pictures/raw/简历.pdf"}],
  "failed": [{"id": "x7y8z9", "name": "...", "error": "文件不在 inbox 中"}]
}
```
- **副作用**: `shutil.move` 移动 + 同名找唯一名 + 删缩略图；广播 `files_saved`。

### `GET /thumb/<file_id>`
返回图片缩略图（`image/jpeg`，200x200）。非图片/不存在 → 404，前端回退类型图标。

## SocketIO 事件

### `file_received`（服务端 → 所有端）
上传成功后广播。payload 为 file 对象。

### `files_saved`（服务端 → 所有端）
任一端保存到目录后广播，各端据此移除卡片。
```json
{
  "ids": ["a1b2c3", "d4e5f6"],
  "saved_count": 2,
  "names": ["简历.pdf", "IMG_4523.jpg"],
  "target_dir": "/home/xll/Pictures/raw"
}
```

### `new_connection`（客户端 → 服务端）
连接建立时上报：`{"role": "device", "name": "<设备名>"}`（仅日志用途）。

## 客户端 → 服务端的设备名约定

- 前端 localStorage 记忆设备名（`pd_device_name`），首次按 UA 猜测 + 随机后缀，用户可点击修改；
- 随 `POST /api/upload` 的 `from_device` 字段上报；服务端清洗（去控制字符/截断 32 字符）后随 file 对象广播；
- 收件卡片显示「来自 xx」；`from_device === 本机设备名` 时显示青色「我」徽标。
