"""PhotoDrop Flask 主应用（v2：局域网文件互传站）。

任意设备（手机/电脑）打开同一页面：上传文件 → 服务端临时存入 inbox →
所有已连接设备通过 SocketIO 实时收到通知。接收方式有两种：

1. 浏览器直接下载（单文件 / 选中多个打包 zip）——落到「当前设备」；
2. 保存到服务所在电脑的目录（预设/浏览选目录）——适合服务端主机归档。

内存清单 FILES 维护 inbox 状态。

所有路由 / 字段名 / 事件名严格遵循 INTERFACE.md，请勿随意修改。
"""

import io
import os
import re
import shutil
import socket
import tempfile
import threading
import time
import uuid
import zipfile
from datetime import datetime
from pathlib import Path

import qrcode
from flask import (
    Flask,
    abort,
    jsonify,
    redirect,
    render_template,
    request,
    send_file,
)
from flask_socketio import SocketIO
from PIL import Image

import config


# ────────────────────────────────────────────────────────────────────
# 全局状态
# ────────────────────────────────────────────────────────────────────

# inbox 内存清单：key = file_id，value = 数据模型 dict（见 INTERFACE.md）
FILES: dict[str, dict] = {}
# 保护 FILES 字典并发读写（上传写、保存删、下载/zip 读）
FILES_LOCK = threading.Lock()
# 串行化「探测唯一目标名 + shutil.move」——跨文件系统时 move 退化为
# copy+delete 可达数秒，不能放在 FILES_LOCK 里（会卡住上传/清单/缩略图）；
# 但 _unique_dest 的 exists 探测与 move 必须原子，否则并发保存会互相覆盖。
SAVE_LOCK = threading.Lock()

app = Flask(__name__)
# 请求体硬上限：Werkzeug 收到 Content-Length 超限的请求直接 413，
# 不会先把整个 body 落盘再由视图层拒绝（+2MB 留 multipart 编码开销）。
# 没有这一层，MAX_FILE_MB 的校验发生在完整收包之后，防线形同虚设。
app.config["MAX_CONTENT_LENGTH"] = (
    config.MAX_FILE_MB * 1024 * 1024 + 2 * 1024 * 1024
)

# 允许 CORS（局域网内部用，前端可能从任意 IP 访问后端）
socketio = SocketIO(app, cors_allowed_origins="*")


# ────────────────────────────────────────────────────────────────────
# 工具函数
# ────────────────────────────────────────────────────────────────────


def _human_size(num_bytes: int) -> str:
    """字节数 → 人类可读大小，例如 2147483 → '2.0 MB'。"""
    size = float(num_bytes)
    for unit in ("B", "KB", "MB", "GB"):
        if size < 1024.0:
            if unit == "B":
                return f"{int(size)} B"
            return f"{size:.1f} {unit}"
        size /= 1024.0
    return f"{size:.1f} TB"


def _new_file_id() -> str:
    """生成 6 位十六进制 id，用于前端引用。"""
    return uuid.uuid4().hex[:6]


def _home_real() -> str:
    """返回 realpath 后的 HOME 字符串（处理软链接情况）。"""
    return os.path.realpath(str(config.HOME))


def _ensure_within_home(target) -> Path | None:
    """解析路径，校验是否在 HOME 内。

    用 os.path.realpath 解析（消解 .. 和软链接），再判断是否以 HOME 开头。
    返回 realpath 后的 Path；越界返回 None。
    注意：必须用 ``home + os.sep`` 前缀判断，否则 /home/xll2 会被误判。
    """
    try:
        real = Path(os.path.realpath(str(target)))
    except (OSError, ValueError):
        return None
    home_str = _home_real()
    if str(real) == home_str or str(real).startswith(home_str + os.sep):
        return real
    return None


def _is_image_ext(ext: str) -> bool:
    """扩展名是否属于图片集合（决定是否生成缩略图）。"""
    return ext in config.IMAGE_EXTENSIONS


def _generate_thumbnail(src_path: Path, thumb_path: Path) -> None:
    """生成 200x200 JPEG 缩略图，写至 thumb_path。

    Pillow 默认不支持 HEIC（需 pillow-heif），打不开时不让上传失败：
    捕获异常 → 生成灰色占位图，保证 thumb 接口总有图可返回。
    """
    try:
        with Image.open(src_path) as img:
            img.thumbnail((200, 200))
            # 统一转 RGB 存 JPEG，避免 RGBA/P/LA 透明通道与 JPEG 不兼容
            if img.mode in ("RGBA", "P", "LA"):
                img = img.convert("RGB")
            img.save(thumb_path, "JPEG", quality=85)
    except Exception as e:  # noqa: BLE001 —— 缩略图失败不能影响上传
        print(f"  [警告] 缩略图生成失败，改用占位图：{src_path.name} ({e})")
        try:
            placeholder = Image.new("RGB", (200, 200), color=(200, 200, 200))
            placeholder.save(thumb_path, "JPEG", quality=85)
        except Exception as e2:  # noqa: BLE001
            print(f"  [错误] 占位图也生成失败：{e2}")


def _strip_unsafe(s: str) -> str:
    """去掉路径分隔符与控制字符（保留中文/空格等正常字符）。"""
    return "".join(
        ch for ch in s if ord(ch) >= 32 and ch not in ("/", "\\")
    )


def _split_name(original: str) -> tuple[str, str]:
    """把原始文件名清洗为 (stem, ext)。

    v2 起不再用 secure_filename——它会把中文名（简历.pdf）塌缩成空串。
    这里只去掉路径分隔符与控制字符（防穿越/防乱码），保留中文：
    - 先取 basename（客户端可能传带路径的名字）；
    - 裸 ".."/"." 塌缩为空时回退 stem="file"；
    - 扩展名仅保留字母数字且 ≤10 位（否则视作无扩展名），统一小写。
    拼目标路径时 stem 不含 "/"、".."，因此不存在穿越风险。
    """
    base = _strip_unsafe(original.replace("\\", "/").rsplit("/", 1)[-1]).strip()
    if base and set(base) == {"."}:
        base = ""  # 裸 ".."、"." 等
    if "." in base:
        stem, _, raw_ext = base.rpartition(".")
        if not stem and base.startswith("."):
            # 点开头文件(.gitignore/.bashrc)：整体视为无扩展名的 stem，
            # 否则 rpartition 会把 ".gitignore" 拆成 stem="" + ext="gitignore"
            stem, raw_ext = base, ""
    else:
        stem, raw_ext = base, ""
    ext = re.sub(r"[^0-9a-zA-Z]", "", raw_ext).lower()[:10]
    stem = stem.strip()[:120] or "file"
    return stem, ext


def _clean_device_name(raw: str | None) -> str:
    """清洗前端上报的设备名：去控制字符、截断、空则「未知设备」。"""
    name = _strip_unsafe((raw or "").strip())[: config.MAX_DEVICE_NAME]
    return name or "未知设备"


def _unique_dest(directory: Path, stem: str, fext: str) -> Path:
    """在 directory 下找一个不存在的目标路径，避免批量保存时同名覆盖。

    优先用 ``stem.ext``；已存在则加 ``_YYYYMMDD_HHMMSS`` 后缀；同秒内若仍
    冲突（批量场景常见），再追加 ``_2``、``_3`` … 直到唯一。这样即使一次保存
    多个经清洗后同名的文件，也不会互相覆盖丢数据。
    """
    base = f"{stem}.{fext}" if fext else stem
    dest = directory / base
    if not dest.exists():
        return dest

    ts = datetime.now().strftime("%Y%m%d_%H%M%S")
    ts_name = f"{stem}_{ts}.{fext}" if fext else f"{stem}_{ts}"
    dest = directory / ts_name
    if not dest.exists():
        return dest

    # 同秒内仍冲突 → 追加序号
    seq = 2
    while dest.exists():
        seq_name = f"{stem}_{ts}_{seq}.{fext}" if fext else f"{stem}_{ts}_{seq}"
        dest = directory / seq_name
        seq += 1
    return dest


def _make_payload(record: dict) -> dict:
    """内部记录 → 对外 file 对象（不含服务端内部 path）。"""
    payload = {
        "id": record["id"],
        "name": record["name"],
        "size": record["size"],
        "size_human": record["size_human"],
        "uploaded_at": record["uploaded_at"],
        "from_device": record.get("from_device", "未知设备"),
        "is_image": _is_image_ext(record["ext"]),
    }
    if payload["is_image"]:
        payload["thumb_url"] = f"/thumb/{record['id']}"
    return payload


def _hex6_or_404(file_id: str) -> None:
    """id 必须是 6 位十六进制，否则 404（防路径穿越/注入）。"""
    if len(file_id) != 6 or not all(
        c in "0123456789abcdef" for c in file_id
    ):
        abort(404)


# ────────────────────────────────────────────────────────────────────
# 页面路由
# ────────────────────────────────────────────────────────────────────


@app.route("/")
def page_index():
    """统一主页：任何设备都能在这里发文件 + 收文件。"""
    return render_template("index.html")


@app.route("/receive")
def page_receive_legacy():
    """旧版电脑端收件页入口，重定向到统一主页（兼容历史书签/二维码）。"""
    return redirect("/")


# ────────────────────────────────────────────────────────────────────
# REST API
# ────────────────────────────────────────────────────────────────────


@app.route("/api/upload", methods=["POST"])
def api_upload():
    """上传一个文件（任意类型）。

    流程：取文件 → 清洗文件名/设备名 → 校验大小 → 生成 id →
    存入 inbox（文件名带 id 后缀防重名）→ 图片生成缩略图 → 写 FILES →
    SocketIO 广播 file_received → 返回 file 对象。
    """
    # 1. 取文件
    if "file" not in request.files:
        return jsonify(ok=False, error="没有文件"), 400
    file = request.files["file"]
    if file is None or not file.filename:
        return jsonify(ok=False, error="没有文件"), 400
    original = file.filename

    # 2. 清洗文件名与设备名
    stem, ext = _split_name(original)
    from_device = _clean_device_name(request.form.get("from_device"))
    display_name = f"{stem}.{ext}" if ext else stem

    # 3. 校验大小（seek 到末尾 tell 拿字节数）
    try:
        stream = file.stream
        stream.seek(0, os.SEEK_END)
        size = stream.tell()
        stream.seek(0)
    except Exception as e:  # noqa: BLE001
        return jsonify(ok=False, error=f"读取文件失败：{e}"), 500
    if size == 0:
        return jsonify(ok=False, error="文件为空"), 400
    if size > config.MAX_FILE_MB * 1024 * 1024:
        return jsonify(
            ok=False, error=f"文件过大（上限 {config.MAX_FILE_MB} MB）"
        ), 400

    # 4. 生成 id 与存盘文件名（带 id 后缀防 inbox 内重名）
    file_id = _new_file_id()
    saved_name = f"{stem}_{file_id}" + (f".{ext}" if ext else "")
    saved_path = config.INBOX_DIR / saved_name

    # 5. 存盘（文件名本身唯一，无需加锁）
    try:
        file.save(saved_path)
    except Exception as e:  # noqa: BLE001
        return jsonify(ok=False, error=f"保存失败：{e}"), 500

    # 6. 图片才生成缩略图（失败用占位图，不阻断上传）
    if _is_image_ext(ext):
        thumb_path = config.THUMB_DIR / f"{file_id}.jpg"
        _generate_thumbnail(saved_path, thumb_path)

    # 7. 写入内存清单（加锁）
    now = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    record = {
        "id": file_id,
        "name": display_name,
        "saved_name": saved_name,
        "path": str(saved_path),
        "ext": ext,
        "size": size,
        "size_human": _human_size(size),
        "uploaded_at": now,
        "from_device": from_device,
    }
    with FILES_LOCK:
        FILES[file_id] = record

    # 8. 广播给所有在线设备
    # 注：从 REST 处理函数调用 socketio.emit 时，不传 ``to=`` 即默认广播给
    # 所有连接的客户端（见 flask_socketio.SocketIO.emit 文档）。
    socketio.emit(config.EVENT_FILE_RECEIVED, _make_payload(record))

    return jsonify(ok=True, file=_make_payload(record)), 200


@app.route("/api/files", methods=["GET"])
def api_files():
    """返回当前 inbox 中所有文件的清单。

    用途：设备连接/SocketIO 重连后拉一次做初始同步，解决
    「接收端晚连错过 file_received 广播」「CDN 加载失败收不到事件」
    「服务重启后内存清单丢失」等问题。
    """
    with FILES_LOCK:
        items = [_make_payload(r) for r in FILES.values()]
    # 按上传时间排序，新文件在后面（与实时追加顺序一致）
    items.sort(key=lambda x: x["uploaded_at"])
    return jsonify(ok=True, files=items), 200


@app.route("/file/<file_id>")
def file_download(file_id):
    """取原文件。默认 inline（浏览器可预览图片/视频/PDF），?dl=1 强制下载。

    conditional=True 让 Flask 支持 Range 请求，视频预览拖进度条需要。
    """
    _hex6_or_404(file_id)
    with FILES_LOCK:
        record = FILES.get(file_id)
        if record is None:
            abort(404)
        path = record["path"]
        name = record["name"]

    if not Path(path).is_file():
        # 刚被其他设备「保存到目录」移走了
        abort(404)

    try:
        return send_file(
            path,
            as_attachment=request.args.get("dl") == "1",
            download_name=name,
            conditional=True,
        )
    except FileNotFoundError:
        # is_file 检查与 send_file 打开之间被并发 /api/save move 走 → 404
        abort(404)


@app.route("/api/download_zip", methods=["POST"])
def api_download_zip():
    """把选中的多个文件打包成 zip 返回（浏览器端「批量下载」用）。

    SpooledTemporaryFile：64MB 以内走内存，超过自动落盘临时文件，
    响应发送完在 after_this_request 里关闭，不产生残留。
    """
    data = request.get_json(silent=True) or {}
    file_ids = data.get("file_ids", [])
    if not isinstance(file_ids, list) or not file_ids:
        return jsonify(ok=False, error="file_ids 为空"), 400

    # 快照记录（加锁取引用，打包在锁外做，避免长时间持锁阻塞上传）
    records = []
    with FILES_LOCK:
        for fid in file_ids:
            r = FILES.get(str(fid))
            if r:
                records.append(dict(r))

    if not records:
        return jsonify(ok=False, error="文件不在 inbox 中"), 400

    spool = tempfile.SpooledTemporaryFile(max_size=64 * 1024 * 1024)
    packed: list[str] = []
    with zipfile.ZipFile(spool, "w", zipfile.ZIP_DEFLATED) as zf:
        used_names: set[str] = set()
        for r in records:
            src = Path(r["path"])
            if not src.is_file():
                continue  # 已被其他端保存/移走，跳过
            # zip 内用对外显示名；不同设备传来同名文件时加序号防覆盖
            arc = r["name"]
            stem, dot, ext = arc.rpartition(".")
            if not dot:
                stem, ext = arc, ""
            seq = 2
            while arc in used_names:
                suffix = f"_{seq}"
                arc = f"{stem}{suffix}.{ext}" if ext else f"{stem}{suffix}"
                seq += 1
            used_names.add(arc)
            try:
                zf.write(src, arcname=arc)
                packed.append(arc)
            except (OSError, ValueError) as e:  # noqa: BLE001
                print(f"  [警告] 打包跳过 {arc}：{e}")

    if not packed:
        spool.close()
        return jsonify(ok=False, error="选中的文件都已不在 inbox 中"), 400

    spool.seek(0)
    zip_name = f"photodrop_{datetime.now().strftime('%Y%m%d_%H%M%S')}.zip"

    # 不要用 after_this_request 关 spool：回调在视图返回后、响应体尚未发送时
    # 执行，会把文件提前关掉（实测 ValueError: I/O operation on closed file）。
    # send_file 内部用 werkzeug 的 FileWrapper 包裹文件对象，响应发送完成后
    # 自动 close——SpooledTemporaryFile 随之删除滚落的临时文件，无残留。
    resp = send_file(
        spool,
        as_attachment=True,
        download_name=zip_name,
        mimetype="application/zip",
    )
    # 快照后部分文件可能被其他端保存移走而跳过打包：把实际打包数告诉
    # 前端，避免「选 10 个只收到 7 个」无声丢文件。
    resp.headers["X-Packed-Count"] = str(len(packed))
    return resp


@app.route("/api/browse", methods=["GET"])
def api_browse():
    """浏览 HOME 下的子目录列表。

    安全要点：path 用 realpath 解析后校验是否在 HOME 内，
    越界 → 403。HOME 本身的 parent 返回 "/"（到顶）。
    """
    raw_path = (request.args.get("path") or "").strip()

    # 解析 + 越界校验
    if raw_path:
        target = _ensure_within_home(raw_path)
        if target is None:
            return jsonify(ok=False, error="路径越界，仅允许访问主目录内"), 403
    else:
        # 省略 path → HOME 本身
        target = Path(_home_real())

    if not target.is_dir():
        return jsonify(ok=False, error="路径不存在或不是目录"), 400

    # parent：HOME 的父返回 "/"（到顶），否则取真实父目录
    home_str = _home_real()
    if str(target) == home_str:
        parent = "/"
    else:
        parent = str(target.parent)

    # 子目录名（隐藏目录跳过，按字母序）
    try:
        dirs = sorted(
            p.name for p in target.iterdir()
            if p.is_dir() and not p.name.startswith(".")
        )
    except PermissionError:
        return jsonify(ok=False, error="无权限访问该目录"), 403

    return jsonify(
        ok=True,
        current=str(target),
        parent=parent,
        dirs=dirs,
    ), 200


@app.route("/api/presets", methods=["POST"])
def api_presets():
    """返回预设目录列表 + HOME 路径（「保存到服务端目录」快捷下拉用）。

    注：INTERFACE.md 约定此接口用 POST。
    name 取相对 HOME 的路径（如 ``Pictures/raw``），HOME 之外则取最后一级目录名。
    """
    valid = config.validate_preset_dirs()
    presets = []
    for d in valid:
        try:
            name = str(d.relative_to(config.HOME))
        except ValueError:
            name = d.name
        presets.append({"path": str(d), "name": name})
    return jsonify(
        ok=True,
        presets=presets,
        home=str(config.HOME),
    ), 200


@app.route("/api/save", methods=["POST"])
def api_save():
    """把选中文件保存到服务所在电脑的指定目录。

    对每个 file_id：从 inbox 移动到 target_dir，同名文件加时间戳后缀，
    删缩略图，从 FILES 移除。最后广播 files_saved 通知所有端。
    请求体兼容旧字段名 photo_ids。
    """
    data = request.get_json(silent=True) or {}
    file_ids = data.get("file_ids") or data.get("photo_ids") or []
    target_dir_raw = data.get("target_dir", "")

    if not isinstance(file_ids, list) or not file_ids:
        return jsonify(ok=False, error="file_ids 为空"), 400
    if not target_dir_raw:
        return jsonify(ok=False, error="target_dir 为空"), 400

    # 校验 target_dir 在 HOME 内 + 是目录
    target = _ensure_within_home(target_dir_raw)
    if target is None:
        return jsonify(ok=False, error="目标目录越界，仅允许主目录内"), 403
    if not target.is_dir():
        return jsonify(ok=False, error="目标目录不存在或不是目录"), 400

    saved = []
    failed = []

    # SAVE_LOCK：保证「选唯一目标名 + move」原子（不互相覆盖）；
    # FILES_LOCK 只在读写清单的瞬间持有，move 的慢 IO 不阻塞上传端。
    with SAVE_LOCK:
        for file_id in file_ids:
            with FILES_LOCK:
                record = FILES.get(str(file_id))
                if not record:
                    failed.append({"id": file_id, "name": str(file_id),
                                   "error": "文件不在 inbox 中"})
                    continue

                src = Path(record["path"])
                # 移到目标目录时用原始 name（不带 id 后缀）
                base_name = record["name"]
                if "." in base_name:
                    stem, _, fext = base_name.rpartition(".")
                else:
                    stem, fext = base_name, ""

                try:
                    # 同名冲突 → 循环找唯一目标名，避免批量同秒时间戳重复导致覆盖。
                    # 优先 _YYYYMMDD_HHMMSS 后缀；同秒内再追加 _2、_3 …
                    dest = _unique_dest(target, stem, fext)
                except Exception as e:  # noqa: BLE001
                    failed.append({"id": file_id, "name": record["name"],
                                   "error": str(e)})
                    continue

            try:
                shutil.move(str(src), str(dest))

                # 删缩略图（失败不影响保存结果）
                try:
                    (config.THUMB_DIR / f"{file_id}.jpg").unlink(missing_ok=True)
                except Exception:  # noqa: BLE001
                    pass

                saved.append({
                    "id": file_id,
                    "name": record["name"],
                    "final_path": str(dest),
                })

                # 从内存清单移除（move 已成功；统一转 str，与 get 的
                # key 类型一致，防止调用方传非字符串 id 时记录残留）
                with FILES_LOCK:
                    FILES.pop(str(file_id), None)
            except Exception as e:  # noqa: BLE001
                failed.append({"id": file_id, "name": record["name"],
                               "error": str(e)})

    # 只有真的保存了文件才广播；全部失败（如已被其他端保存）时
    # 发「已保存 0 个」会误导发送方以为成功。
    if saved:
        socketio.emit(
            config.EVENT_FILES_SAVED,
            {
                "ids": [str(s["id"]) for s in saved],
                "saved_count": len(saved),
                "names": [s["name"] for s in saved],
                "target_dir": str(target),
            },
        )

    return jsonify(ok=True, saved=saved, failed=failed), 200


@app.route("/thumb/<file_id>")
def thumb(file_id):
    """返回指定图片的缩略图（image/jpeg，200x200）。"""
    _hex6_or_404(file_id)

    # 锁内把小缩略图（约 10KB）读进内存再返回：避免「检查存在 →
    # send_file 打开」之间被并发的 /api/save 删掉文件导致 500。
    with FILES_LOCK:
        if file_id not in FILES:
            abort(404)
        thumb_path = config.THUMB_DIR / f"{file_id}.jpg"
        try:
            data = thumb_path.read_bytes()
        except OSError:
            abort(404)

    return send_file(io.BytesIO(data), mimetype="image/jpeg")


# ────────────────────────────────────────────────────────────────────
# SocketIO 连接事件（仅日志，业务事件由 REST 处理函数内 emit）
# ────────────────────────────────────────────────────────────────────


@socketio.on("connect")
def on_connect():
    print(f"  [SocketIO] 客户端已连接：sid={request.sid}")


@socketio.on("disconnect")
def on_disconnect():
    print(f"  [SocketIO] 客户端已断开：sid={request.sid}")


@socketio.on(config.EVENT_NEW_CONNECTION)
def on_new_connection(data):
    """设备上线时上报身份（页面 connect 后 emit）。仅日志诊断用。"""
    name = (data or {}).get("name") if isinstance(data, dict) else None
    print(f"  [SocketIO] 设备上线：{name or '未署名'} (sid={request.sid})")


# ────────────────────────────────────────────────────────────────────
# 启动逻辑
# ────────────────────────────────────────────────────────────────────


def _get_lan_ip() -> str:
    """获取本机局域网 IP。

    通过临时连接一个外部地址（不发数据），拿 socket 本端地址。
    失败回退 127.0.0.1。
    """
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        # 不实际发包，只是让内核选路并填上本端 IP
        s.connect(("8.8.8.8", 80))
        ip = s.getsockname()[0]
    except Exception:  # noqa: BLE001
        ip = "127.0.0.1"
    finally:
        s.close()
    return ip


def _rebuild_index_from_inbox() -> int:
    """启动时扫描 inbox，把残留的文件重新登记进 FILES。

    inbox 文件名格式是 ``{stem}_{file_id}.{ext}``，末尾的 6 位 hex 即
    file_id。这样服务重启后，上次未处理的文件不会变成看不到的孤儿文件，
    各端通过 ``GET /api/files`` 仍能看到。from_device 是内存信息，
    重启后无法恢复，统一显示「未知设备」。

    返回恢复的记录数。无法解析的文件保留在磁盘上但不登记（不删用户数据）。
    """
    restored = 0
    hex6 = re.compile(r"_([0-9a-f]{6})$")
    for f in config.INBOX_DIR.iterdir():
        if not f.is_file():
            continue
        # 从 saved_name 反解 file_id：{stem}_{6hex}.{ext}
        m = hex6.search(f.stem)
        if not m:
            continue  # 文件名不符合命名规则，跳过（不删）
        file_id = m.group(1)
        with FILES_LOCK:
            if file_id in FILES:
                continue  # 已登记（几乎不会发生）
        ext = f.suffix.lstrip(".").lower()
        # 还原对外 name：去掉 _{file_id} 后缀
        display_stem = f.stem[: m.start()]
        name = f"{display_stem}.{ext}" if display_stem else (
            f"file.{ext}" if ext else "file"
        )
        stat = f.stat()
        with FILES_LOCK:
            FILES[file_id] = {
                "id": file_id,
                "name": name,
                "saved_name": f.name,
                "path": str(f),
                "ext": ext,
                "size": stat.st_size,
                "size_human": _human_size(stat.st_size),
                "uploaded_at": datetime.fromtimestamp(
                    stat.st_mtime
                ).strftime("%Y-%m-%dT%H:%M:%S"),
                "from_device": "未知设备",
            }
        # 缩略图缺失则补生成（仅图片）
        if _is_image_ext(ext):
            thumb_path = config.THUMB_DIR / f"{file_id}.jpg"
            if not thumb_path.is_file():
                _generate_thumbnail(f, thumb_path)
        restored += 1
    return restored


def _cleanup_expired_files() -> int:
    """清理登记表中超过 INBOX_MAX_AGE_DAYS 天的残留文件（在 rebuild 之后调用）。

    inbox 长期「只增不减」会单调吃磁盘（收件方忘了取、设备早已离线）。
    只删「已登记进 FILES」的文件——即文件名能严格反解出 file_id 的；
    用户手放的普通文件（哪怕碰巧以 6 位十六进制结尾，如 IMG_123456.jpg）
    不会进登记表，因此绝不会被误删。默认保留 7 天，0 禁用。
    """
    max_age = getattr(config, "INBOX_MAX_AGE_DAYS", 0)
    if max_age <= 0:
        return 0
    cutoff = time.time() - max_age * 86400
    with FILES_LOCK:
        candidates = list(FILES.values())
    expired = []
    for r in candidates:
        try:
            if Path(r["path"]).stat().st_mtime < cutoff:
                expired.append(r)
        except OSError:
            # 文件已不在磁盘（被手动删过）：也纳入清理，顺手移除登记
            expired.append(r)
    removed = 0
    for r in expired:
        try:
            Path(r["path"]).unlink(missing_ok=True)
            (config.THUMB_DIR / f"{r['id']}.jpg").unlink(missing_ok=True)
            with FILES_LOCK:
                FILES.pop(r["id"], None)
            removed += 1
        except OSError as e:  # noqa: BLE001
            print(f"  [警告] 清理过期文件失败：{r['name']} ({e})")
    return removed


def main():
    # 1. 建目录
    config.INBOX_DIR.mkdir(parents=True, exist_ok=True)
    config.THUMB_DIR.mkdir(parents=True, exist_ok=True)

    print("=" * 60)
    print("  PhotoDrop 启动中（v2 · 局域网文件互传站）")
    print("=" * 60)

    # 2. 恢复上次未处理的 inbox 文件（防止重启后变孤儿）→ 清理过期残留
    print("\n[1/4] 扫描 inbox...")
    restored = _rebuild_index_from_inbox()
    expired = _cleanup_expired_files()
    if expired:
        print(f"      已清理 {expired} 个超过保留期（{config.INBOX_MAX_AGE_DAYS} 天）的文件")
    if restored:
        print(f"      恢复 {restored} 个未处理文件")
    elif not expired:
        print("      inbox 无待处理文件")

    # 3. 校验预设目录（config 内部会打印过滤提示）
    print("\n[2/4] 校验预设目录...")
    valid = config.validate_preset_dirs()
    print(f"      有效预设 {len(valid)} 个")

    # 4. 获取本机 IP 并打印访问地址
    ip = _get_lan_ip()
    page_url = f"http://{ip}:{config.PORT}/"

    print(f"\n[3/4] 本机局域网 IP：{ip}")
    print(f"      所有设备访问同一页面（发文件 + 收文件）：")
    print(f"      {page_url}")

    # 5. 打印二维码（方便其他设备扫码直开）
    # 注意：print_ascii(tty=True) 在非交互终端(重定向/脚本)会抛 OSError: Not a tty，
    # 改用 tty=False 输出为字符串再打印，TTY/非 TTY 都兼容。
    print("\n[4/4] 手机/其他电脑扫码直接打开：")
    qr = qrcode.QRCode(border=1)
    qr.add_data(page_url)
    buf = io.StringIO()
    qr.print_ascii(out=buf, tty=False)
    print(buf.getvalue())

    print("\n  服务运行中，按 Ctrl+C 退出。\n")

    # 6. 启动服务（0.0.0.0 监听所有网卡，局域网可访问）
    socketio.run(
        app,
        host="0.0.0.0",
        port=config.PORT,
        allow_unsafe_werkzeug=True,
    )


if __name__ == "__main__":
    main()
