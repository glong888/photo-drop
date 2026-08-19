"""PhotoDrop 配置文件。

修改 PRESET_DIRS 来管理「预设常用目录」——这些目录会出现在收件区
「保存到服务端目录」面板的快捷下拉里。可以增删，启动时会自动过滤掉
不存在的目录并在终端提示。
"""

from pathlib import Path

# 用户主目录，目录浏览的根边界（安全限制：只能在此目录内浏览/保存）
HOME: Path = Path.home()

# 预设常用目录 —— 快捷下拉里显示的选项
# 启动时会校验是否存在，不存在的会被过滤并打印警告
PRESET_DIRS: list[Path] = [
    HOME / "Pictures",
    HOME / "Pictures" / "raw",
    HOME / "Pictures" / "photo_drop",
    HOME / "Downloads",
]

# 服务端口（改这里即可）
PORT: int = 8000

# 收件临时区 —— 放在项目外，避免项目目录变动时误删未处理的文件
INBOX_DIR: Path = HOME / ".local" / "share" / "photo_drop" / "inbox"
THUMB_DIR: Path = INBOX_DIR / ".thumbs"

# 图片扩展名集合 —— 仅用于「是否生成缩略图」的判断，不再限制上传类型：
# v2 起支持任意文件互传（文档/视频/压缩包/安装包…），非图片在收件区
# 显示类型图标占位。
IMAGE_EXTENSIONS: set[str] = {"jpg", "jpeg", "png", "heic", "webp", "gif", "bmp"}

# 单文件大小上限（单位 MB）—— 防止误传撑爆磁盘；局域网传视频/镜像常见
# 几百 MB，默认放宽到 1GB，按需调整。服务端会按此设置请求体硬上限
#（超限请求直接 413，不会先落盘）。
MAX_FILE_MB: int = 1024

# inbox 残留文件保留天数：启动时清理超过此天数的未取文件，防止磁盘
# 只增不减。设 0 禁用清理（永不自动删）。
INBOX_MAX_AGE_DAYS: int = 7

# 设备名最大长度（前端上报的 from_device 字段按此截断）
MAX_DEVICE_NAME: int = 32

# SocketIO 事件名（前后端共用，勿随意改动）
EVENT_FILE_RECEIVED = "file_received"      # 服务端 -> 所有端：有新文件到达
EVENT_FILES_SAVED = "files_saved"          # 服务端 -> 所有端：文件已被保存到目录
EVENT_NEW_CONNECTION = "new_connection"    # 客户端 -> 服务端：报告自己是哪种端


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
