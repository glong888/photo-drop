"""PhotoDrop Flask 主应用。

手机端上传照片 → 服务端临时存入 inbox 并生成缩略图 → 电脑端通过 SocketIO
实时收到通知，选目录后批量接收。内存清单 PHOTOS 维护 inbox 状态。

所有路由 / 字段名 / 事件名严格遵循 INTERFACE.md，请勿随意修改。
"""

import os
import shutil
import socket
import threading
import uuid
from datetime import datetime
from pathlib import Path

import qrcode
from flask import (
    Flask,
    abort,
    jsonify,
    render_template,
    request,
    send_file,
)
from flask_socketio import SocketIO
from PIL import Image
from werkzeug.utils import secure_filename

import config


# ────────────────────────────────────────────────────────────────────
# 全局状态
# ────────────────────────────────────────────────────────────────────

# inbox 内存清单：key = photo_id，value = 数据模型 dict（见 INTERFACE.md）
PHOTOS: dict[str, dict] = {}
# 保护 PHOTOS 字典并发读写（上传写、保存删、thumb 读）
PHOTOS_LOCK = threading.Lock()

app = Flask(__name__)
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


def _new_photo_id() -> str:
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


def _make_safe_name(original: str, ext: str) -> str:
    """对原始文件名做 secure_filename 清洗，保留白名单扩展名。

    secure_filename 会清掉中文/空格/特殊字符，stem 被清空时回退为 ``photo``。
    扩展名统一用白名单里的小写 ext（已经是 .lower()）。
    """
    raw_stem = original.rsplit(".", 1)[0] if "." in original else original
    safe_stem = secure_filename(raw_stem)
    if not safe_stem:
        safe_stem = "photo"
    return f"{safe_stem}.{ext}"


def _unique_dest(directory: Path, stem: str, fext: str) -> Path:
    """在 directory 下找一个不存在的目标路径，避免批量保存时同名覆盖。

    优先用 ``stem.ext``；已存在则加 ``_YYYYMMDD_HHMMSS`` 后缀；同秒内若仍
    冲突（批量场景常见），再追加 ``_2``、``_3`` … 直到唯一。这样即使一次保存
    多张经 secure_filename 塌缩成同名的照片，也不会互相覆盖丢文件。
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


# ────────────────────────────────────────────────────────────────────
# 页面路由
# ────────────────────────────────────────────────────────────────────


@app.route("/")
def page_upload():
    """手机端上传页。"""
    return render_template("upload.html")


@app.route("/receive")
def page_receive():
    """电脑端收件页。"""
    return render_template("receive.html")


# ────────────────────────────────────────────────────────────────────
# REST API
# ────────────────────────────────────────────────────────────────────


@app.route("/api/upload", methods=["POST"])
def api_upload():
    """手机端上传一张照片。

    流程：取文件 → 校验扩展名 → 校验大小 → secure_filename 清洗 → 生成 id →
    存入 inbox（文件名带 id 后缀防重名）→ 生成缩略图 → 写 PHOTOS →
    SocketIO 广播 photo_received → 返回 photo 对象。
    """
    # 1. 取文件
    if "file" not in request.files:
        return jsonify(ok=False, error="没有文件"), 400
    file = request.files["file"]
    if file is None or not file.filename:
        return jsonify(ok=False, error="没有文件"), 400
    original = file.filename

    # 2. 校验扩展名（白名单）
    ext = original.rsplit(".", 1)[-1].lower() if "." in original else ""
    if ext not in config.ALLOWED_EXTENSIONS:
        return jsonify(ok=False, error="不支持的文件类型"), 400

    # 3. secure_filename 清洗
    safe_name = _make_safe_name(original, ext)

    # 4. 校验大小（seek 到末尾 tell 拿字节数）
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
        return jsonify(ok=False, error="文件过大"), 400

    # 5. 生成 id 与存盘文件名（带 id 后缀防 inbox 内重名）
    photo_id = _new_photo_id()
    stem = safe_name.rsplit(".", 1)[0]
    saved_name = f"{stem}_{photo_id}.{ext}"
    saved_path = config.INBOX_DIR / saved_name

    # 6. 存盘（文件名本身唯一，无需加锁）
    try:
        file.save(saved_path)
    except Exception as e:  # noqa: BLE001
        return jsonify(ok=False, error=f"保存失败：{e}"), 500

    # 7. 缩略图（失败用占位图，不阻断上传）
    thumb_path = config.THUMB_DIR / f"{photo_id}.jpg"
    _generate_thumbnail(saved_path, thumb_path)

    # 8. 写入内存清单（加锁）
    now = datetime.now().strftime("%Y-%m-%dT%H:%M:%S")
    size_human = _human_size(size)
    record = {
        "id": photo_id,
        "name": safe_name,
        "saved_name": saved_name,
        "path": str(saved_path),
        "size": size,
        "size_human": size_human,
        "uploaded_at": now,
    }
    with PHOTOS_LOCK:
        PHOTOS[photo_id] = record

    # 9. 构造对外 photo 对象（用 thumb_url 而非内部 path）
    photo_payload = {
        "id": photo_id,
        "name": safe_name,
        "size": size,
        "size_human": size_human,
        "uploaded_at": now,
        "thumb_url": f"/thumb/{photo_id}",
    }

    # 10. 广播给电脑端
    # 注：从 REST 处理函数调用 socketio.emit 时，不传 ``to=`` 即默认广播给
    # 所有连接的客户端（见 flask_socketio.SocketIO.emit 文档）。
    # 旧版的 ``broadcast=True`` 参数已被移除，传了会透传给底层 Server.emit
    # 并抛 TypeError。
    socketio.emit(config.EVENT_PHOTO_RECEIVED, photo_payload)

    return jsonify(ok=True, photo=photo_payload), 200


@app.route("/api/photos", methods=["GET"])
def api_photos():
    """返回当前 inbox 中所有照片的清单。

    用途：电脑端收件页加载时/SocketIO 重连后拉一次做初始同步，解决
    「接收端晚连错过 photo_received 广播」「CDN 加载失败收不到事件」
    「服务重启后内存清单丢失」等问题。
    """
    with PHOTOS_LOCK:
        items = [
            {
                "id": r["id"],
                "name": r["name"],
                "size": r["size"],
                "size_human": r["size_human"],
                "uploaded_at": r["uploaded_at"],
                "thumb_url": f"/thumb/{r['id']}",
            }
            for r in PHOTOS.values()
        ]
    # 按上传时间排序，新照片在后面（与实时追加顺序一致）
    items.sort(key=lambda x: x["uploaded_at"])
    return jsonify(ok=True, photos=items), 200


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
    """返回预设目录列表 + HOME 路径（电脑端快捷下拉用）。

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
    """电脑端把选中照片保存到指定目录。

    对每个 photo_id：从 inbox 移动到 target_dir，同名文件加时间戳后缀，
    删缩略图，从 PHOTOS 移除。最后广播 phone_update 通知手机端。
    """
    data = request.get_json(silent=True) or {}
    photo_ids = data.get("photo_ids", [])
    target_dir_raw = data.get("target_dir", "")

    if not isinstance(photo_ids, list) or not photo_ids:
        return jsonify(ok=False, error="photo_ids 为空"), 400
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

    with PHOTOS_LOCK:
        for photo_id in photo_ids:
            record = PHOTOS.get(photo_id)
            if not record:
                failed.append({"id": photo_id, "name": photo_id,
                               "error": "照片不在 inbox 中"})
                continue

            src = Path(record["path"])
            # 移到目标目录时用原始 name（不带 id 后缀）
            base_name = record["name"]
            # 扩展名（来自白名单清洗，已小写）
            if "." in base_name:
                stem, _, fext = base_name.rpartition(".")
            else:
                stem, fext = base_name, ""

            try:
                # 同名冲突 → 循环找唯一目标名，避免批量同秒时间戳重复导致覆盖丢照片。
                # 优先 _YYYYMMDD_HHMMSS 后缀；同秒内再追加 _2、_3 …
                dest = _unique_dest(target, stem, fext)

                shutil.move(str(src), str(dest))

                # 删缩略图（失败不影响保存结果）
                try:
                    (config.THUMB_DIR / f"{photo_id}.jpg").unlink(missing_ok=True)
                except Exception:  # noqa: BLE001
                    pass

                saved.append({
                    "id": photo_id,
                    "name": record["name"],
                    "final_path": str(dest),
                })

                # 从内存清单移除
                del PHOTOS[photo_id]
            except Exception as e:  # noqa: BLE001
                failed.append({"id": photo_id, "name": record["name"],
                               "error": str(e)})

    # 广播给手机端（saved_count / names / target_dir）
    socketio.emit(
        config.EVENT_PHONE_UPDATE,
        {
            "saved_count": len(saved),
            "names": [s["name"] for s in saved],
            "target_dir": str(target),
        },
    )

    return jsonify(ok=True, saved=saved, failed=failed), 200


@app.route("/thumb/<photo_id>")
def thumb(photo_id):
    """返回指定照片的缩略图（image/jpeg，200x200）。"""
    # 输入校验：必须是 6 位十六进制（防止路径穿越）
    if len(photo_id) != 6 or not all(
        c in "0123456789abcdef" for c in photo_id
    ):
        abort(404)

    # 必须在 inbox 中存在
    with PHOTOS_LOCK:
        if photo_id not in PHOTOS:
            abort(404)

    thumb_path = config.THUMB_DIR / f"{photo_id}.jpg"
    if not thumb_path.is_file():
        abort(404)

    return send_file(thumb_path, mimetype="image/jpeg")


# ────────────────────────────────────────────────────────────────────
# SocketIO 连接事件（仅日志，业务事件由 REST 处理函数内 emit）
# ────────────────────────────────────────────────────────────────────


@socketio.on("connect")
def on_connect():
    print(f"  [SocketIO] 客户端已连接：sid={request.sid}")


@socketio.on("disconnect")
def on_disconnect():
    print(f"  [SocketIO] 客户端已断开：sid={request.sid}")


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
    """启动时扫描 inbox，把残留的照片文件重新登记进 PHOTOS。

    inbox 文件名格式是 ``{stem}_{photo_id}.{ext}``，末尾的 6 位 hex 即
    photo_id。这样服务重启后，上次未保存的照片不会变成看不到的孤儿文件，
    电脑端通过 ``GET /api/photos`` 仍能看到。

    返回恢复的记录数。无法解析的文件保留在磁盘上但不登记（不删用户数据）。
    """
    import re

    restored = 0
    hex6 = re.compile(r"_([0-9a-f]{6})$")
    for f in config.INBOX_DIR.iterdir():
        if not f.is_file():
            continue
        # 从 saved_name 反解 photo_id：{stem}_{6hex}.{ext}
        m = hex6.search(f.stem)
        if not m:
            continue  # 文件名不符合命名规则，跳过（不删）
        photo_id = m.group(1)
        with PHOTOS_LOCK:
            if photo_id in PHOTOS:
                continue  # 已登记（几乎不会发生）
        ext = f.suffix.lstrip(".").lower()
        if ext not in config.ALLOWED_EXTENSIONS:
            continue
        # 还原对外 name：去掉 _{photo_id} 后缀
        display_stem = f.stem[: m.start()]
        name = f"{display_stem}.{ext}" if display_stem else f"photo.{ext}"
        stat = f.stat()
        with PHOTOS_LOCK:
            PHOTOS[photo_id] = {
                "id": photo_id,
                "name": name,
                "saved_name": f.name,
                "path": str(f),
                "size": stat.st_size,
                "size_human": _human_size(stat.st_size),
                "uploaded_at": datetime.fromtimestamp(
                    stat.st_mtime
                ).strftime("%Y-%m-%dT%H:%M:%S"),
            }
        # 缩略图缺失则补生成
        thumb_path = config.THUMB_DIR / f"{photo_id}.jpg"
        if not thumb_path.is_file():
            _generate_thumbnail(f, thumb_path)
        restored += 1
    return restored


def main():
    # 1. 建目录
    config.INBOX_DIR.mkdir(parents=True, exist_ok=True)
    config.THUMB_DIR.mkdir(parents=True, exist_ok=True)

    print("=" * 60)
    print("  PhotoDrop 启动中")
    print("=" * 60)

    # 2. 恢复上次未保存的 inbox 照片（防止重启后变孤儿）
    print("\n[1/4] 扫描 inbox 恢复未处理照片...")
    restored = _rebuild_index_from_inbox()
    if restored:
        print(f"      恢复 {restored} 张未处理照片")
    else:
        print("      inbox 为空，无需恢复")

    # 3. 校验预设目录（config 内部会打印过滤提示）
    print("\n[2/4] 校验预设目录...")
    valid = config.validate_preset_dirs()
    print(f"      有效预设 {len(valid)} 个")

    # 4. 获取本机 IP 并打印访问地址
    ip = _get_lan_ip()
    computer_url = f"http://{ip}:{config.PORT}/receive"
    phone_url = f"http://{ip}:{config.PORT}/"

    print(f"\n[3/4] 本机局域网 IP：{ip}")
    print(f"      电脑端收件页： {computer_url}")
    print(f"      手机端上传页： {phone_url}")

    # 5. 打印手机端访问二维码（方便扫码）
    # 注意：print_ascii(tty=True) 在非交互终端(重定向/脚本)会抛 OSError: Not a tty，
    # 改用 tty=False 输出为字符串再打印，TTY/非 TTY 都兼容。
    print("\n[4/4] 用手机扫码直接打开上传页：")
    qr = qrcode.QRCode(border=1)
    qr.add_data(phone_url)
    import io
    buf = io.StringIO()
    qr.print_ascii(out=buf, tty=False)
    print(buf.getvalue())

    print("\n  服务运行中，按 Ctrl+C 退出。\n")

    # 5. 启动服务（0.0.0.0 监听所有网卡，局域网可访问）
    socketio.run(
        app,
        host="0.0.0.0",
        port=config.PORT,
        allow_unsafe_werkzeug=True,
    )


if __name__ == "__main__":
    main()
