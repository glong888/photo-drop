# PhotoDrop 前后端接口约定

> 后端 `app.py` 和前端静态资源都按此约定实现，保证两端对接一致。

## 页面路由

| 路由 | 用途 | 模板 |
|------|------|------|
| `GET /` | 手机端上传页 | `templates/upload.html` |
| `GET /receive` | 电脑端收件页 | `templates/receive.html` |

## REST API

### `POST /api/upload`
手机端上传一张照片（多张时循环调用，每张一次请求）。
- **Content-Type**: `multipart/form-data`
- **表单字段**: `file`（单个文件）
- **成功响应** `200`:
```json
{
  "ok": true,
  "photo": {
    "id": "a1b2c3",            // 6位随机id，用于后续引用
    "name": "IMG_4523.jpg",     // 原始文件名（已 secure_filename 清洗）
    "size": 2147483,            // 字节数
    "size_human": "2.0 MB",     // 人类可读大小
    "uploaded_at": "2026-08-11T14:30:22",  // ISO 格式本地时间
    "thumb_url": "/thumb/a1b2c3"           // 缩略图URL
  }
}
```
- **失败响应** `400`:
```json
{"ok": false, "error": "不支持的文件类型" / "文件过大" / "没有文件"}
```
- **副作用**: 服务端把文件存入 `INBOX_DIR`，生成缩略图，通过 SocketIO 广播 `photo_received` 事件。

### `GET /api/browse?path=<绝对路径>`
浏览 `$HOME` 下的子目录（电脑端「浏览目录」用）。
- **查询参数**: `path`，绝对路径。省略或为空时返回 `$HOME` 本身。
- **成功响应** `200`:
```json
{
  "ok": true,
  "current": "/home/xll",       // 当前所在目录（realpath 后）
  "parent": "/",                // 父目录（HOME 的父为 "/"，到顶）
  "dirs": ["Projects", "Pictures", "..."]   // 当前目录下的子目录名，按字母序
}
```
- **失败响应** `403`（路径越界，不在 `$HOME` 内）:
```json
{"ok": false, "error": "路径越界，仅允许访问主目录内"}
```
- **安全**：服务端用 `os.path.realpath` 解析后校验是否 `$HOME` 开头。

### `POST /api/presets`
返回预设目录列表（电脑端收件页加载快捷下拉用）。
- **响应** `200`:
```json
{
  "ok": true,
  "presets": [
    {"path": "/home/xll/Pictures", "name": "Pictures"},
    {"path": "/home/xll/Projects/cv-playground/datasets", "name": "cv-playground/datasets"}
  ],
  "home": "/home/xll"
}
```

### `POST /api/save`
电脑端把选中的照片保存到指定目录。
- **Content-Type**: `application/json`
- **请求体**:
```json
{
  "photo_ids": ["a1b2c3", "d4e5f6"],   // inbox 中的照片 id 列表
  "target_dir": "/home/xll/Pictures/raw" // 目标目录（绝对路径，必须在 $HOME 内）
}
```
- **成功响应** `200`:
```json
{
  "ok": true,
  "saved": [
    {"id": "a1b2c3", "name": "IMG_4523.jpg", "final_path": "/home/xll/Pictures/raw/IMG_4523.jpg"},
    {"id": "d4e5f6", "name": "IMG_4524.jpg", "final_path": "/home/xll/Pictures/raw/IMG_4524_20260811_143022.jpg"}
  ],
  "failed": [
    {"id": "x7y8z9", "name": "坏图.jpg", "error": "照片不在 inbox 中"}
  ]
}
```
- **副作用**: 用 `shutil.move` 从 inbox 移到目标目录；同名文件循环找唯一名（时间戳后缀 → 再加序号），避免批量保存撞名覆盖；删除缩略图；通过 SocketIO 广播 `phone_update` 通知手机端。

### `GET /api/photos`
返回当前 inbox 中所有照片清单（电脑端连接/重连时拉取，补齐错过的实时事件）。
- **响应** `200`:
```json
{
  "ok": true,
  "photos": [
    {"id": "a1b2c3", "name": "IMG_4523.jpg", "size": 2147483, "size_human": "2.0 MB", "uploaded_at": "2026-08-11T14:30:22", "thumb_url": "/thumb/a1b2c3"}
  ]
}
```

### `GET /thumb/<photo_id>`
返回指定照片的缩略图（`image/jpeg`，200x200）。供收件页 `<img>` 直接用。

## SocketIO 事件

### `photo_received`（服务端 → 电脑端）
手机上传成功后广播。payload 同 `/api/upload` 成功响应里的 `photo` 对象。

### `phone_update`（服务端 → 手机端）
电脑端保存后广播。payload:
```json
{
  "saved_count": 3,
  "names": ["IMG_4523.jpg", "IMG_4524.jpg", "IMG_4525.jpg"],
  "target_dir": "/home/xll/Pictures/raw"
}
```

## 数据模型

inbox 中每个照片由服务端维护一个内存清单 `PHOTOS: dict[str, dict]`，key 是 id：
```python
{
    "id": "a1b2c3",
    "name": "IMG_4523.jpg",            # 对外显示名（secure_filename 清洗后）
    "saved_name": "IMG_4523_a1b2c3.jpg",  # inbox 内存盘文件名（带 id 后缀防重名）
    "path": "/home/xll/.local/share/photo_drop/inbox/IMG_4523_a1b2c3.jpg",
    "size": 2147483,
    "size_human": "2.0 MB",
    "uploaded_at": "2026-08-11T14:30:22",
}
```
> 注：inbox 存盘文件名带 id 后缀（`{stem}_{id}.{ext}`）防重名；移动到目标目录时用 `name`（不带 id 后缀），冲突时循环找唯一名（时间戳后缀 → 再加序号）。服务重启时扫描 inbox，从文件名反解 id 重建此清单。
