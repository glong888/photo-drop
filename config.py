"""PhotoDrop 配置文件。

修改 PRESET_DIRS 来管理「预设常用目录」——这些目录会出现在电脑端收件页的
快捷下拉里。可以增删，启动时会自动过滤掉不存在的目录并在终端提示。
"""

from pathlib import Path

# 用户主目录，目录浏览的根边界（安全限制：只能在此目录内浏览/保存）
HOME: Path = Path.home()

# 预设常用目录 —— 电脑端收件页快捷下拉里显示的选项
# 启动时会校验是否存在，不存在的会被过滤并打印警告
PRESET_DIRS: list[Path] = [
    HOME / "Pictures",
    HOME / "Pictures" / "raw",
    HOME / "Pictures" / "photo_drop",
    HOME / "Projects" / "cv-playground" / "datasets",
    HOME / "ZCodeProject" / "inventory_system" / "images",
]

# 服务端口（已确认 8000 空闲；改这里即可）
PORT: int = 8000

# 收件临时区 —— 放在项目外，避免项目目录变动时误删未处理的照片
INBOX_DIR: Path = HOME / ".local" / "share" / "photo_drop" / "inbox"
THUMB_DIR: Path = INBOX_DIR / ".thumbs"

# 允许上传的图片扩展名
ALLOWED_EXTENSIONS: set[str] = {"jpg", "jpeg", "png", "heic", "webp", "gif", "bmp"}

# 单文件大小上限（单位 MB）—— 防止误传超大文件撑爆 inbox
MAX_FILE_MB: int = 50

# SocketIO 事件名（前后端共用，勿随意改动）
EVENT_PHOTO_RECEIVED = "photo_received"      # 服务端 -> 电脑端：有新照片
EVENT_PHONE_UPDATE = "phone_update"          # 服务端 -> 手机端：电脑已接收
EVENT_NEW_CONNECTION = "new_connection"      # 客户端 -> 服务端：报告自己是哪种端


def validate_preset_dirs() -> list[Path]:
    """启动时校验预设目录，返回存在的那些；不存在的打印警告。"""
    valid: list[Path] = []
    for d in PRESET_DIRS:
        try:
            real = d.resolve()
        except (OSError, RuntimeError):
            print(f"  [警告] 预设目录路径异常，已忽略：{d}")
            continue
        if real.is_dir():
            valid.append(real)
        else:
            print(f"  [提示] 预设目录不存在，已从下拉列表移除：{d}")
    return valid
