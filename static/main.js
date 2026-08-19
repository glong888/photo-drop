/* ==========================================================================
   PhotoDrop 统一主页逻辑 (index.html) —— v2 局域网文件互传
   - 设备名：localStorage 记忆，上传时上报，收件卡片显示「来自 xx」
   - 发送：选择/拖拽任意文件 → 队列去重 → 串行 XHR（进度）→ 广播给其他端
   - 收件：SocketIO 实时追加卡片；图片显示缩略图，其他文件显示类型图标
   - 取件两种方式：
       1. 下载选中（单文件直下 / 多文件打包 zip）→ 存到当前设备
       2. 保存到服务端目录（预设/浏览）→ 存到跑服务的那台电脑
   ========================================================================== */

(function () {
  "use strict";

  // ---- DOM 引用 ----
  var connDot        = document.getElementById("connDot");
  var connText       = document.getElementById("connText");
  var fileCount      = document.getElementById("fileCount");
  var panelToggle    = document.getElementById("panelToggle");
  var dirPanel       = document.getElementById("dirPanel");
  var deviceNameBtn  = document.getElementById("deviceNameBtn");
  var deviceNameText = document.getElementById("deviceNameText");

  // 发送区
  var sendCard       = document.getElementById("sendCard");
  var pickerBtn      = document.getElementById("pickerBtn");
  var fileInput      = document.getElementById("fileInput");
  var selectedSection= document.getElementById("selectedSection");
  var selectedCount  = document.getElementById("selectedCount");
  var fileQueue      = document.getElementById("fileQueue");
  var clearAllBtn    = document.getElementById("clearAllBtn");
  var sendBtn        = document.getElementById("sendBtn");
  var sendProgress   = document.getElementById("sendProgress");
  var sendStatus     = document.getElementById("sendStatus");
  var progressFill   = document.getElementById("progressFill");
  var errBox         = document.getElementById("errBox");

  // 收件区
  var selectAllBtn   = document.getElementById("selectAllBtn");
  var invertBtn      = document.getElementById("invertBtn");
  var downloadBtn    = document.getElementById("downloadBtn");
  var downloadNum    = document.getElementById("downloadNum");
  var saveBtn        = document.getElementById("saveBtn");
  var selectedNum    = document.getElementById("selectedNum");
  var emptyState     = document.getElementById("emptyState");
  var fileGrid       = document.getElementById("fileGrid");
  var toastStack     = document.getElementById("toastStack");

  // tab / 目录面板
  var tabPresetBtn   = document.getElementById("tabPresetBtn");
  var tabBrowseBtn   = document.getElementById("tabBrowseBtn");
  var panePreset     = document.getElementById("panePreset");
  var paneBrowse     = document.getElementById("paneBrowse");
  var presetList     = document.getElementById("presetList");
  var browsePath     = document.getElementById("browsePath");
  var upBtn          = document.getElementById("upBtn");
  var browseList     = document.getElementById("browseList");
  var selectedPath   = document.getElementById("selectedPath");

  // ---- 状态 ----
  /** @type {Record<string, Object>} file_id -> file 对象 */
  var files = {};
  /** @type {Set<string>} 已勾选的 file_id */
  var checked = new Set();
  /** 当前选中的保存目录（绝对路径，服务端电脑上） */
  var selectedDir = "";
  /** 浏览模式当前路径、父路径、历史 */
  var browseCurrent = "";
  var browseParent = "";
  var browseHistory = [];

  /** @type {File[]} 待发送文件列表 */
  var queue = [];
  /** @type {Object<string, string>} file 标识 -> objectURL，便于移除时 revoke */
  var objectUrls = {};
  var isSending = false;
  var isDownloading = false;

  // ==========================================================================
  // 设备名：默认按 UA 猜一个 + 随机后缀（多台同类设备可区分），可点击改名
  // ==========================================================================
  var DEVICE_KEY = "pd_device_name";

  function guessDeviceName() {
    var ua = navigator.userAgent;
    if (/iPhone/.test(ua)) return "iPhone";
    if (/iPad/.test(ua)) return "iPad";
    if (/Android/.test(ua)) return "Android手机";
    if (/Windows/.test(ua)) return "Windows电脑";
    if (/Macintosh/.test(ua)) return "Mac";
    return "设备";
  }

  function loadDeviceName() {
    var name = "";
    try { name = window.localStorage.getItem(DEVICE_KEY) || ""; } catch (e) {}
    if (!name) {
      // 随机后缀避免两台同类设备撞名
      var suffix = Math.random().toString(16).slice(2, 4);
      name = guessDeviceName() + "-" + suffix;
      saveDeviceName(name);
    }
    return name;
  }

  function saveDeviceName(name) {
    try { window.localStorage.setItem(DEVICE_KEY, name); } catch (e) {}
  }

  var myDeviceName = loadDeviceName();

  function renderDeviceName() {
    deviceNameText.textContent = myDeviceName;
  }

  deviceNameBtn.addEventListener("click", function () {
    var input = window.prompt("设备名（其他设备会看到「来自 xx」）：", myDeviceName);
    if (input === null) return; // 取消
    var name = String(input).trim().slice(0, 32);
    if (!name) { toast("error", "设备名不能为空", ""); return; }
    myDeviceName = name;
    saveDeviceName(name);
    renderDeviceName();
    // 已显示的卡片「我」徽标依赖名字判断，刷新一遍
    renderGrid();
  });
  renderDeviceName();

  // ==========================================================================
  // Socket.IO 连接
  // ==========================================================================
  var socket = null;
  try {
    socket = io({ transports: ["websocket", "polling"] });
  } catch (e) {
    setConnState(false, "Socket.IO 加载失败");
  }

  if (socket) {
    socket.on("connect", function () {
      setConnState(true, "已连接");
      socket.emit("new_connection", { role: "device", name: myDeviceName });
      // 连接/重连后立即拉一次收件清单，补齐离线期间错过的文件
      syncFiles();
    });
    socket.on("disconnect", function () {
      setConnState(false, "已断开");
    });
    socket.on("connect_error", function () {
      setConnState(false, "连接失败…");
    });

    // 其他设备上传了新文件
    socket.on("file_received", function (file) {
      if (!file || !file.id) return;
      if (files[file.id]) return; // 自己上传后服务端也会广播回来
      files[file.id] = file;
      renderGrid();
      updateCount();
      if (file.from_device !== myDeviceName) {
        toast("info", "收到来自 " + (file.from_device || "未知设备") + " 的文件", file.name || "");
      }
    });

    // 某端把文件保存到了服务端目录 → 所有端移除卡片
    socket.on("files_saved", function (data) {
      onFilesSaved(data || {});
    });
  }

  function setConnState(connected, text) {
    connDot.className = "dot " + (connected ? "connected" : "disconnected");
    connText.textContent = text;
  }

  /**
   * 收到保存回执：{ ids, saved_count, names, target_dir }
   * 无论保存在哪端触发，所有端都同步移除卡片（文件已离开收件箱）。
   */
  function onFilesSaved(data) {
    var ids = Array.isArray(data.ids) ? data.ids : [];
    var removed = false;
    ids.forEach(function (id) {
      if (files[id]) { delete files[id]; removed = true; }
      checked.delete(id);
    });
    if (removed) {
      renderGrid();
      updateCount();
    }
    updateSelectedNum();
    if (data.saved_count > 0) {
      if (data.target_dir) {
        toast("success", "已保存 " + data.saved_count + " 个到服务端", shortDirFor(data.target_dir));
      }
    }
  }

  // ==========================================================================
  // 收件箱：同步 / 渲染 / 勾选
  // ==========================================================================
  function syncFiles() {
    fetch("/api/files")
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.ok || !Array.isArray(data.files)) return;
        var changed = false;
        data.files.forEach(function (f) {
          if (f && f.id && !files[f.id]) {
            files[f.id] = f;
            changed = true;
          }
        });
        if (changed) {
          renderGrid();
          updateCount();
        }
      })
      .catch(function () { /* 静默：连接态由 SocketIO 负责反馈 */ });
  }

  function updateCount() {
    var n = Object.keys(files).length;
    fileCount.textContent = n + " 个文件";
  }

  function updateSelectedNum() {
    var n = checked.size;
    selectedNum.textContent = "(" + n + ")";
    saveBtn.disabled = n === 0;
    downloadNum.textContent = "(" + n + ")";
    downloadBtn.disabled = n === 0 || isDownloading;
  }

  /** 重新渲染整个网格（保留 checked 状态） */
  function renderGrid() {
    var ids = Object.keys(files);
    if (!ids.length) {
      emptyState.hidden = false;
      fileGrid.hidden = true;
      fileGrid.innerHTML = "";
      return;
    }
    emptyState.hidden = true;
    fileGrid.hidden = false;

    var frag = document.createDocumentFragment();
    ids.forEach(function (id) {
      frag.appendChild(buildCard(files[id]));
    });
    fileGrid.innerHTML = "";
    fileGrid.appendChild(frag);
  }

  // 文件类型 → 图标（非图片文件的占位）
  function iconFor(name) {
    var ext = (String(name).split(".").pop() || "").toLowerCase();
    if (["mp4", "mov", "mkv", "avi", "webm", "m4v"].indexOf(ext) >= 0) return "🎬";
    if (["mp3", "flac", "wav", "aac", "ogg", "m4a"].indexOf(ext) >= 0) return "🎵";
    if (["zip", "rar", "7z", "tar", "gz", "bz2", "xz"].indexOf(ext) >= 0) return "🗜️";
    if (ext === "pdf") return "📕";
    if (["doc", "docx", "odt", "rtf"].indexOf(ext) >= 0) return "📘";
    if (["xls", "xlsx", "csv", "ods"].indexOf(ext) >= 0) return "📗";
    if (["ppt", "pptx", "odp"].indexOf(ext) >= 0) return "📙";
    if (["txt", "md", "log", "json", "xml", "yml", "yaml", "toml", "ini", "conf"].indexOf(ext) >= 0) return "📝";
    if (ext === "apk") return "🤖";
    if (["exe", "msi", "dmg", "deb", "rpm", "appimage", "iso", "img"].indexOf(ext) >= 0) return "💽";
    if (["py", "js", "ts", "c", "cpp", "h", "hpp", "java", "go", "rs", "sh", "html", "css"].indexOf(ext) >= 0) return "📜";
    return "📦";
  }

  /** 构造单个文件卡片 */
  function buildCard(file) {
    var card = document.createElement("div");
    card.className = "photo-card" + (checked.has(file.id) ? " checked" : "");
    card.dataset.id = file.id;

    // 缩略图 / 图标区
    var wrap = document.createElement("div");
    wrap.className = "thumb-wrap";

    if (file.is_image && file.thumb_url) {
      var img = document.createElement("img");
      img.src = file.thumb_url;
      img.alt = file.name || "";
      img.loading = "lazy";
      // 缩略图加载失败 → 类型图标占位
      img.addEventListener("error", function () {
        img.style.display = "none";
        wrap.appendChild(buildIconPlaceholder(file.name));
      });
      wrap.appendChild(img);
    } else {
      wrap.appendChild(buildIconPlaceholder(file.name));
    }

    // 左上角复选框（点击切换选中）
    var check = document.createElement("div");
    check.className = "check";
    check.setAttribute("role", "checkbox");
    check.setAttribute("aria-checked", checked.has(file.id) ? "true" : "false");
    check.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleCheck(file.id);
    });
    wrap.appendChild(check);

    // 整张卡片点击也能切换选中
    wrap.addEventListener("click", function () {
      toggleCheck(file.id);
    });

    card.appendChild(wrap);

    // 元数据
    var meta = document.createElement("div");
    meta.className = "photo-meta";
    var name = document.createElement("div");
    name.className = "photo-name";
    name.textContent = file.name || "(未命名)";
    name.title = (file.name || "") + "（点击预览/下载）";
    // 点名字：新窗口打开（图片/视频/PDF 浏览器可直接预览，其他触发下载）
    name.addEventListener("click", function (e) {
      e.stopPropagation();
      window.open("/file/" + encodeURIComponent(file.id), "_blank");
    });
    var sub = document.createElement("div");
    sub.className = "photo-sub";
    var sizeSpan = document.createElement("span");
    sizeSpan.textContent = file.size_human || "";
    var timeSpan = document.createElement("span");
    timeSpan.textContent = formatTime(file.uploaded_at);
    sub.appendChild(sizeSpan);
    sub.appendChild(timeSpan);
    meta.appendChild(name);
    meta.appendChild(sub);

    // 来源徽标：自己的文件标「我」，其他设备显示设备名
    var from = document.createElement("div");
    from.className = "from-badge" + (file.from_device === myDeviceName ? " mine" : "");
    from.textContent = file.from_device === myDeviceName ? "我" : ("来自 " + (file.from_device || "未知设备"));
    meta.appendChild(from);

    card.appendChild(meta);
    return card;
  }

  function buildIconPlaceholder(name) {
    var ph = document.createElement("div");
    ph.className = "file-icon";
    ph.textContent = iconFor(name);
    return ph;
  }

  function toggleCheck(id) {
    if (checked.has(id)) checked.delete(id);
    else checked.add(id);
    var card = fileGrid.querySelector('.photo-card[data-id="' + cssEscape(id) + '"]');
    if (card) {
      var isOn = checked.has(id);
      card.classList.toggle("checked", isOn);
      var checkEl = card.querySelector(".check");
      if (checkEl) checkEl.setAttribute("aria-checked", isOn ? "true" : "false");
    }
    updateSelectedNum();
  }

  // 时间格式：ISO -> "HH:MM"
  function formatTime(iso) {
    if (!iso) return "";
    var m = String(iso).match(/T(\d{2}:\d{2})/);
    return m ? m[1] : "";
  }

  // CSS.escape polyfill（id 是 6 位随机，通常安全，但稳妥起见）
  function cssEscape(s) {
    if (window.CSS && typeof window.CSS.escape === "function") {
      return window.CSS.escape(s);
    }
    return String(s).replace(/[^a-zA-Z0-9_-]/g, function (c) {
      return "\\" + c;
    });
  }

  // ---- 工具栏：全选 / 反选 ----
  selectAllBtn.addEventListener("click", function () {
    Object.keys(files).forEach(function (id) { checked.add(id); });
    refreshCardChecked();
    updateSelectedNum();
  });

  invertBtn.addEventListener("click", function () {
    Object.keys(files).forEach(function (id) {
      if (checked.has(id)) checked.delete(id);
      else checked.add(id);
    });
    refreshCardChecked();
    updateSelectedNum();
  });

  function refreshCardChecked() {
    Array.prototype.forEach.call(
      fileGrid.querySelectorAll(".photo-card"),
      function (card) {
        var id = card.dataset.id;
        var on = checked.has(id);
        card.classList.toggle("checked", on);
        var checkEl = card.querySelector(".check");
        if (checkEl) checkEl.setAttribute("aria-checked", on ? "true" : "false");
      }
    );
  }

  // ==========================================================================
  // 取件方式一：下载选中（存到当前设备）
  // ==========================================================================
  downloadBtn.addEventListener("click", function () {
    var ids = Array.from(checked);
    if (!ids.length || isDownloading) return;

    if (ids.length === 1) {
      // 单文件直接下载（同源，download 属性有效）
      var a = document.createElement("a");
      a.href = "/file/" + encodeURIComponent(ids[0]) + "?dl=1";
      a.download = (files[ids[0]] && files[ids[0]].name) || "";
      document.body.appendChild(a);
      a.click();
      a.remove();
      toast("info", "已开始下载", files[ids[0]] ? files[ids[0]].name : "");
      return;
    }

    // 多文件 → 服务端打包 zip
    isDownloading = true;
    updateSelectedNum();
    downloadBtn.firstChild.nodeValue = "⏳ 打包中… ";
    toast("info", "正在打包 " + ids.length + " 个文件", "大文件可能需要一会儿");

    fetch("/api/download_zip", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_ids: ids }),
    })
      .then(function (resp) {
        if (!resp.ok) {
          return resp.json().then(function (j) {
            throw new Error((j && j.error) || ("HTTP " + resp.status));
          });
        }
        // 快照后有文件被其他端保存移走时，服务端会少打包——
        // 用 X-Packed-Count 提示用户，避免无声少文件
        var packed = parseInt(resp.headers.get("X-Packed-Count"), 10);
        if (!isNaN(packed) && packed < ids.length) {
          toast("info", "打包了 " + packed + "/" + ids.length + " 个",
                (ids.length - packed) + " 个刚被其他设备取走，未打包");
        }
        return resp.blob();
      })
      .then(function (blob) {
        var url = URL.createObjectURL(blob);
        var a = document.createElement("a");
        a.href = url;
        a.download = "photodrop_" + Date.now() + ".zip";
        document.body.appendChild(a);
        a.click();
        a.remove();
        // 释放 objectURL（给浏览器一点触发下载的时间）
        setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
        toast("success", "已开始下载 zip", ids.length + " 个文件");
      })
      .catch(function (err) {
        toast("error", "打包下载失败", (err && err.message) || "请重试");
      })
      .finally(function () {
        isDownloading = false;
        downloadBtn.firstChild.nodeValue = "⬇ 下载选中 ";
        updateSelectedNum();
      });
  });

  // ==========================================================================
  // 取件方式二：保存到服务端目录（预设/浏览）
  // ==========================================================================
  saveBtn.addEventListener("click", function () {
    if (checked.size === 0) return;
    if (!selectedDir) {
      toast("error", "请先选择保存目录", "打开右上「📂 保存到目录…」选一个目标目录");
      openPanel(true);
      return;
    }
    var ids = Array.from(checked);
    saveBtn.disabled = true;
    // 注意：不能改整个按钮文字，会销毁内部 <span id="selectedNum">，
    // 导致后续 updateSelectedNum() 写到已分离的旧节点。
    var numSpan = document.getElementById("selectedNum");
    numSpan.style.display = "none";
    saveBtn.firstChild.nodeValue = "保存中…";

    fetch("/api/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ file_ids: ids, target_dir: selectedDir }),
    })
      .then(function (resp) {
        return resp.json().then(function (data) { return { ok: resp.ok, data: data }; });
      })
      .then(function (res) {
        if (res.ok && res.data.ok) {
          // 卡片移除由 files_saved 广播统一处理（本端也在广播名单里）
          var failed = res.data.failed || [];
          if (failed.length) {
            setTimeout(function () {
              toast("error", failed.length + " 个保存失败", failed.map(function (f) { return f.name; }).join("、"));
            }, 400);
          }
        } else {
          toast("error", "保存失败", (res.data && res.data.error) || "请稍后重试");
        }
      })
      .catch(function (err) {
        toast("error", "保存失败", "网络错误：" + (err && err.message ? err.message : "请检查连接"));
      })
      .finally(function () {
        saveBtn.firstChild.nodeValue = "💾 保存到服务端 ";
        numSpan.style.display = "";
        saveBtn.disabled = checked.size === 0;
        updateSelectedNum();
      });
  });

  /** 目录路径显示太长时做简化 */
  function shortDirFor(p) {
    if (!p) return "";
    var parts = p.split("/");
    if (parts.length <= 4) return p;
    return parts.slice(0, 2).join("/") + "/…/" + parts.slice(-2).join("/");
  }

  // ---- 目录面板开合 ----
  function openPanel(open) {
    dirPanel.classList.toggle("open", open);
    // 无论从哪个入口打开（topbar 按钮 / 保存按钮引导），都要拉预设，
    // 否则首次从「保存」引导打开时会一直停在「加载中…」
    if (open) maybeLoadPresets();
  }
  panelToggle.addEventListener("click", function () {
    dirPanel.classList.toggle("open");
  });

  // --- tab 切换 ---
  tabPresetBtn.addEventListener("click", function () { switchTab("preset"); });
  tabBrowseBtn.addEventListener("click", function () {
    switchTab("browse");
    if (!browseCurrent) loadBrowse(""); // 首次切到浏览 tab，从 HOME 加载
  });

  function switchTab(which) {
    var isPreset = which === "preset";
    tabPresetBtn.classList.toggle("active", isPreset);
    tabBrowseBtn.classList.toggle("active", !isPreset);
    panePreset.classList.toggle("active", isPreset);
    paneBrowse.classList.toggle("active", !isPreset);
  }

  // --- 快捷目录：面板打开时拉取（懒加载） ---
  var presetsLoaded = false;
  function maybeLoadPresets() {
    if (presetsLoaded) return;
    presetsLoaded = true;
    fetch("/api/presets", { method: "POST" })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.ok) {
          presetList.innerHTML = '<li style="color:var(--c-danger);font-size:13px;">加载失败</li>';
          return;
        }
        var presets = data.presets || [];
        if (!presets.length) {
          presetList.innerHTML =
            '<li style="color:var(--c-text-faint);font-size:13px;">暂无预设目录（在 config.py 里配）</li>';
          return;
        }
        presetList.innerHTML = "";
        presets.forEach(function (p) {
          presetList.appendChild(buildDirItem({
            path: p.path,
            name: p.name || shortDirFor(p.path),
            selected: p.path === selectedDir,
            onClick: function () {
              selectDir(p.path);
              highlightSelectedInLists();
            },
          }));
        });
      })
      .catch(function () {
        presetsLoaded = false; // 失败允许下次打开重试
        presetList.innerHTML =
          '<li style="color:var(--c-danger);font-size:13px;">网络错误，无法加载预设</li>';
      });
  }

  panelToggle.addEventListener("click", function () {
    if (dirPanel.classList.contains("open")) maybeLoadPresets();
  });

  // --- 浏览目录 ---
  function loadBrowse(path, pushHistory) {
    var url = "/api/browse" + (path ? ("?path=" + encodeURIComponent(path)) : "");
    fetch(url)
      .then(function (r) {
        return r.json().then(function (data) { return { ok: r.ok, data: data }; });
      })
      .then(function (res) {
        if (!res.ok || !res.data.ok) {
          toast("error", "无法访问目录", (res.data && res.data.error) || "路径越界或不存在");
          return;
        }
        if (pushHistory && browseCurrent) {
          browseHistory.push(browseCurrent);
        }
        browseCurrent = res.data.current;
        browseParent = res.data.parent;
        browsePath.textContent = browseCurrent || "/";
        upBtn.disabled = !browseParent || browseParent === "/";

        var dirs = res.data.dirs || [];
        browseList.innerHTML = "";
        if (!dirs.length) {
          var li = document.createElement("li");
          li.style.cssText = "color:var(--c-text-faint);font-size:13px;padding:8px 12px;";
          li.textContent = "（无子目录）";
          browseList.appendChild(li);
          return;
        }
        dirs.forEach(function (name) {
          var full = browseCurrent.endsWith("/")
            ? browseCurrent + name
            : browseCurrent + "/" + name;
          browseList.appendChild(buildDirItem({
            path: full,
            name: name,
            selected: full === selectedDir,
            icon: "📁",
            onClick: function () { loadBrowse(full, true); },
          }));
        });
        highlightSelectedInLists();
      })
      .catch(function () {
        toast("error", "网络错误", "无法加载目录列表");
      });
  }

  upBtn.addEventListener("click", function () {
    if (!browseParent) return;
    // 优先用 history 回到上一次浏览的目录（更符合直觉）
    if (browseHistory.length) {
      var prev = browseHistory.pop();
      loadBrowse(prev, false);
    } else if (browseParent && browseParent !== "/") {
      loadBrowse(browseParent, false);
    }
  });

  /** 构造一个目录条目 li */
  function buildDirItem(opts) {
    var li = document.createElement("li");
    li.className = "dir-item" + (opts.selected ? " selected" : "");
    li.dataset.path = opts.path;
    li.setAttribute("role", "button");
    li.tabIndex = 0;

    var icon = document.createElement("span");
    icon.className = "dir-icon";
    icon.textContent = opts.icon || "📂";
    li.appendChild(icon);

    var txt = document.createElement("span");
    txt.textContent = opts.name;
    txt.style.flex = "1";
    txt.style.minWidth = "0";
    txt.style.overflow = "hidden";
    txt.style.textOverflow = "ellipsis";
    txt.style.whiteSpace = "nowrap";
    li.appendChild(txt);

    var mark = document.createElement("span");
    mark.textContent = "✓";
    mark.style.cssText =
      "color:var(--c-primary);font-weight:700;opacity:" + (opts.selected ? "1" : "0") + ";";
    mark.className = "dir-mark";
    li.appendChild(mark);

    var handler = function (e) {
      e && e.preventDefault();
      opts.onClick && opts.onClick();
    };
    li.addEventListener("click", handler);
    li.addEventListener("keydown", function (e) {
      if (e.key === "Enter" || e.key === " ") handler(e);
    });
    return li;
  }

  function selectDir(path) {
    selectedDir = path;
    selectedPath.innerHTML =
      '<span class="selected-path">' + escapeHtml(path || "") + "</span>";
    highlightSelectedInLists();
  }

  function highlightSelectedInLists() {
    Array.prototype.forEach.call(
      dirPanel.querySelectorAll(".dir-item"),
      function (li) {
        var on = li.dataset.path === selectedDir;
        li.classList.toggle("selected", on);
        var mk = li.querySelector(".dir-mark");
        if (mk) mk.style.opacity = on ? "1" : "0";
      }
    );
  }

  // ==========================================================================
  // 发送：选择 / 拖拽 / 队列 / 串行上传
  // ==========================================================================

  function humanSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + " MB";
    return (bytes / 1024 / 1024 / 1024).toFixed(2) + " GB";
  }

  function fileKey(f) {
    return f.name + "|" + f.size + "|" + (f.lastModified || 0);
  }

  pickerBtn.addEventListener("click", function () {
    if (isSending) return;
    fileInput.click();
  });

  fileInput.addEventListener("change", function () {
    var list = Array.prototype.slice.call(fileInput.files || []);
    if (!list.length) return;
    addFiles(list);
    fileInput.value = ""; // 允许再次选同一批文件
  });

  // 桌面端拖拽：整个发送卡作为落点
  ["dragover", "dragenter"].forEach(function (evt) {
    sendCard.addEventListener(evt, function (e) {
      e.preventDefault();
      e.stopPropagation();
      sendCard.classList.add("dragging");
    });
  });
  ["dragleave", "drop"].forEach(function (evt) {
    sendCard.addEventListener(evt, function (e) {
      e.preventDefault();
      e.stopPropagation();
      sendCard.classList.remove("dragging");
    });
  });
  sendCard.addEventListener("drop", function (e) {
    if (isSending) return;
    var list = Array.prototype.slice.call((e.dataTransfer && e.dataTransfer.files) || []);
    if (list.length) addFiles(list);
  });

  function addFiles(list) {
    list.forEach(function (f) {
      // 去重：同名同大小同修改时间不重复加
      var k = fileKey(f);
      if (queue.some(function (q) { return fileKey(q) === k; })) return;
      queue.push(f);
    });
    renderQueue();
    updateSendBtn();
  }

  /** 渲染待发送列表（图片用本地预览，其他用类型图标） */
  function renderQueue() {
    if (!queue.length) {
      selectedSection.hidden = true;
      fileQueue.innerHTML = "";
      releaseObjectUrls();
      return;
    }
    selectedSection.hidden = false;

    var frag = document.createDocumentFragment();
    queue.forEach(function (f, idx) {
      var li = document.createElement("li");
      li.className = "thumb-item";

      var preview = document.createElement("div");
      preview.className = "queue-preview";
      if (f.type && f.type.indexOf("image/") === 0) {
        var k = fileKey(f);
        if (!objectUrls[k]) {
          try { objectUrls[k] = URL.createObjectURL(f); } catch (e) { objectUrls[k] = ""; }
        }
        if (objectUrls[k]) {
          var img = document.createElement("img");
          img.src = objectUrls[k];
          img.alt = f.name;
          preview.appendChild(img);
        } else {
          preview.textContent = iconFor(f.name);
        }
      } else {
        preview.textContent = iconFor(f.name);
      }

      var meta = document.createElement("div");
      meta.className = "thumb-meta";
      var nameEl = document.createElement("div");
      nameEl.className = "thumb-name";
      nameEl.textContent = f.name;
      nameEl.title = f.name;
      var sizeEl = document.createElement("div");
      sizeEl.className = "thumb-size";
      sizeEl.textContent = humanSize(f.size);
      meta.appendChild(nameEl);
      meta.appendChild(sizeEl);

      var rm = document.createElement("button");
      rm.type = "button";
      rm.className = "thumb-remove";
      rm.textContent = "×";
      rm.title = "移除";
      rm.setAttribute("aria-label", "移除 " + f.name);
      rm.addEventListener("click", function () {
        if (isSending) return;
        // 释放该项的预览 objectURL，避免会话期内 blob 引用滞留
        var k = fileKey(f);
        if (objectUrls[k]) {
          URL.revokeObjectURL(objectUrls[k]);
          delete objectUrls[k];
        }
        queue.splice(idx, 1);
        renderQueue();
        updateSendBtn();
      });

      li.appendChild(preview);
      li.appendChild(meta);
      li.appendChild(rm);
      frag.appendChild(li);
    });
    fileQueue.innerHTML = "";
    fileQueue.appendChild(frag);

    selectedCount.textContent = String(queue.length);
  }

  function releaseObjectUrls() {
    Object.keys(objectUrls).forEach(function (k) {
      URL.revokeObjectURL(objectUrls[k]);
    });
    objectUrls = {};
  }

  clearAllBtn.addEventListener("click", function () {
    if (isSending) return;
    queue = [];
    renderQueue();
    updateSendBtn();
    hideErrors();
  });

  function updateSendBtn() {
    sendBtn.disabled = isSending || queue.length === 0;
    sendBtn.textContent = queue.length ? ("发送 " + queue.length + " 个") : "发送";
  }

  sendBtn.addEventListener("click", function () {
    if (isSending || !queue.length) return;
    startSend();
  });

  function startSend() {
    isSending = true;
    updateSendBtn();
    pickerBtn.disabled = true;
    hideErrors();

    sendProgress.hidden = false;
    var totalBytes = queue.reduce(function (s, f) { return s + f.size; }, 0);
    var uploadedBytes = 0;
    var total = queue.length;
    var done = 0;
    var failed = [];
    var sentKeys = {}; // fileKey -> true，成功项（finishSend 只清成功的）

    sendStatus.textContent = "正在发送 0/" + total;
    progressFill.style.width = "0%";

    // 串行发送（避免并发把局域网挤爆，进度也好算）
    var i = 0;
    function next() {
      if (i >= total) {
        finishSend(done, failed, sentKeys);
        return;
      }
      var f = queue[i];
      i++;
      uploadOne(f, function onProgress(loaded) {
        var cur = uploadedBytes + loaded;
        var pct = totalBytes > 0 ? Math.min(100, (cur / totalBytes) * 100) : 0;
        progressFill.style.width = pct.toFixed(1) + "%";
      }, function onSuccess(fileObj) {
        uploadedBytes += f.size;
        done++;
        sentKeys[fileKey(f)] = true;
        // 服务端返回的 file 对象直接进本端收件箱（不等 socket 广播）；
        // 广播回来时 files[id] 已存在，会被 file_received 分支跳过
        if (fileObj && fileObj.id && !files[fileObj.id]) {
          files[fileObj.id] = fileObj;
          renderGrid();
          updateCount();
        }
        sendStatus.textContent = "正在发送 " + done + "/" + total;
        next();
      }, function onFailure(reason) {
        uploadedBytes += f.size; // 仍按总大小推进进度
        failed.push({ name: f.name, reason: reason });
        renderErrors(failed);
        next();
      });
    }
    next();
  }

  /**
   * 上传单个文件（带设备名，供收件方显示来源）
   */
  function uploadOne(file, onProgress, onSuccess, onFailure) {
    var xhr = new XMLHttpRequest();
    var fd = new FormData();
    fd.append("file", file);
    fd.append("from_device", myDeviceName);

    xhr.open("POST", "/api/upload", true);
    // 超时按文件大小动态算：保底 15 分钟，按 0.5 MB/s 的慢链路速率加时，
    // 避免 1GB 级大文件在慢速 WiFi 上被固定值误杀；同时保证链路僵死时
    // 不会无限 pending（xhr.timeout=0 时 ontimeout 永远不触发）
    xhr.timeout = Math.max(
      15 * 60 * 1000,
      Math.ceil(file.size / (512 * 1024) * 1000)
    );

    if (xhr.upload) {
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onProgress) onProgress(e.loaded);
      };
    }

    xhr.onload = function () {
      if (xhr.status === 200) {
        try {
          var data = JSON.parse(xhr.responseText || "{}");
          // 把服务端返回的 file 对象交给回调：HTTP 上传与 socket 连接
          // 相互独立，本端回显不能依赖 file_received 广播回环
          if (data.ok) { onSuccess && onSuccess(data.file); return; }
          onFailure && onFailure(data.error || "上传失败");
          return;
        } catch (e) {
          onFailure && onFailure("响应解析失败");
          return;
        }
      }
      var msg = "HTTP " + xhr.status;
      try {
        var j = JSON.parse(xhr.responseText || "{}");
        if (j.error) msg = j.error;
      } catch (e) {}
      onFailure && onFailure(msg);
    };

    xhr.onerror = function () { onFailure && onFailure("网络错误"); };
    xhr.ontimeout = function () { onFailure && onFailure("请求超时"); };

    try {
      xhr.send(fd);
    } catch (e) {
      onFailure && onFailure("发送异常：" + e.message);
    }
  }

  function finishSend(done, failed, sentKeys) {
    isSending = false;
    pickerBtn.disabled = false;
    progressFill.style.width = "100%";

    if (done > 0) {
      sendStatus.textContent = "发送完成";
      toast("success", "已发送 " + done + " 个文件",
            "其他设备可在下方收件箱查看/下载" + (failed.length ? "（" + failed.length + " 个失败，已留在待发列表）" : ""));
      // 只清成功的；失败的留在待发列表里可直接再点「发送」重试
      queue.forEach(function (f) {
        var k = fileKey(f);
        if (sentKeys[k] && objectUrls[k]) {
          // 成功项：释放预览 objectURL
          URL.revokeObjectURL(objectUrls[k]);
          delete objectUrls[k];
        }
      });
      queue = queue.filter(function (f) { return !sentKeys[fileKey(f)]; });
      renderQueue();
    } else {
      sendProgress.hidden = true;
      toast("error", "发送失败", "请检查网络后重试");
    }

    updateSendBtn();

    if (failed.length) {
      renderErrors(failed);
    } else {
      setTimeout(function () { sendProgress.hidden = true; }, 800);
    }
  }

  function renderErrors(failed) {
    if (!failed || !failed.length) { hideErrors(); return; }
    errBox.hidden = false;
    errBox.innerHTML = "";
    failed.forEach(function (it) {
      var line = document.createElement("div");
      line.className = "err-line";
      line.textContent = "✗ " + it.name + " — " + it.reason;
      errBox.appendChild(line);
    });
  }
  function hideErrors() {
    errBox.hidden = true;
    errBox.innerHTML = "";
  }

  // ==========================================================================
  // Toast 通知
  // ==========================================================================
  function toast(type, title, body) {
    var t = document.createElement("div");
    t.className = "toast " + (type || "info");
    var tt = document.createElement("div");
    tt.className = "toast-title";
    tt.textContent = title || "";
    t.appendChild(tt);
    if (body) {
      var bb = document.createElement("div");
      bb.className = "toast-body";
      bb.textContent = body;
      t.appendChild(bb);
    }
    toastStack.appendChild(t);
    setTimeout(function () {
      t.classList.add("leaving");
      setTimeout(function () {
        if (t.parentNode) t.parentNode.removeChild(t);
      }, 260);
    }, 3000);
  }

  // ==========================================================================
  // 小工具
  // ==========================================================================
  function escapeHtml(s) {
    return String(s)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // ==========================================================================
  // 初始化
  // ==========================================================================
  // 页面加载即拉一次收件清单：即使 Socket.IO 失败，也能看到已有文件
  syncFiles();
  updateCount();
  updateSelectedNum();
})();
