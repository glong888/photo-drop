/* ==========================================================================
   PhotoDrop 电脑端收件逻辑 (receive.html)
   - SocketIO 连接 + 监听 photo_received（实时追加卡片）
   - 快捷目录（fetch /api/presets）+ 浏览目录（fetch /api/browse?path=）
   - 选中目录统一存 selectedDir，面板底部显示
   - 全选 / 反选 / 单选
   - 保存：POST /api/save { photo_ids, target_dir }，成功移除已保存卡片
   ========================================================================== */

(function () {
  "use strict";

  // ---- DOM 引用 ----
  var connDot        = document.getElementById("connDot");
  var connText       = document.getElementById("connText");
  var photoCount     = document.getElementById("photoCount");
  var panelToggle    = document.getElementById("panelToggle");
  var dirPanel       = document.getElementById("dirPanel");

  // tab
  var tabPresetBtn   = document.getElementById("tabPresetBtn");
  var tabBrowseBtn   = document.getElementById("tabBrowseBtn");
  var panePreset     = document.getElementById("panePreset");
  var paneBrowse     = document.getElementById("paneBrowse");

  // 快捷
  var presetList     = document.getElementById("presetList");

  // 浏览
  var browsePath     = document.getElementById("browsePath");
  var upBtn          = document.getElementById("upBtn");
  var browseList     = document.getElementById("browseList");

  // 当前选中
  var selectedPath   = document.getElementById("selectedPath");

  // 工具栏
  var selectAllBtn   = document.getElementById("selectAllBtn");
  var invertBtn      = document.getElementById("invertBtn");
  var saveBtn        = document.getElementById("saveBtn");
  var selectedNum    = document.getElementById("selectedNum");

  // 网格
  var emptyState     = document.getElementById("emptyState");
  var photoGrid      = document.getElementById("photoGrid");

  // toast
  var toastStack     = document.getElementById("toastStack");

  // ---- 状态 ----
  /** @type {Record<string, Object>} photo_id -> photo 对象 */
  var photos = {};
  /** @type {Set<string>} 已勾选的 photo_id */
  var checked = new Set();
  /** 当前选中的保存目录（绝对路径） */
  var selectedDir = "";
  /** 浏览模式当前路径、父路径 */
  var browseCurrent = "";
  var browseParent = "";
  var browseHistory = []; // 用于"返回上级"时回到上一次浏览的目录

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
      socket.emit("new_connection", { role: "receiver" });
      // 连接/重连后立即拉一次 inbox 清单，补齐离线期间错过的照片
      syncPhotos();
    });
    socket.on("disconnect", function () {
      setConnState(false, "已断开");
    });
    socket.on("connect_error", function () {
      setConnState(false, "连接失败…");
    });

    // 服务端 -> 电脑端：手机上传了新照片
    socket.on("photo_received", function (photo) {
      if (!photo || !photo.id) return;
      addPhoto(photo);
    });
  }

  function setConnState(connected, text) {
    connDot.className = "dot " + (connected ? "connected" : "disconnected");
    connText.textContent = text;
  }

  // ==========================================================================
  // 照片网格
  // ==========================================================================

  /** 连接/重连时从服务端拉取当前 inbox 清单，补齐错过的实时事件。 */
  function syncPhotos() {
    fetch("/api/photos")
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.ok || !Array.isArray(data.photos)) return;
        var changed = false;
        data.photos.forEach(function (p) {
          if (p && p.id && !photos[p.id]) {
            photos[p.id] = p;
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

  function addPhoto(photo) {
    photos[photo.id] = photo;
    renderGrid();
    updateCount();
  }

  /** 重新渲染整个网格（保留 checked 状态） */
  function renderGrid() {
    var ids = Object.keys(photos);
    if (!ids.length) {
      emptyState.hidden = false;
      photoGrid.hidden = true;
      photoGrid.innerHTML = "";
      return;
    }
    emptyState.hidden = true;
    photoGrid.hidden = false;

    var frag = document.createDocumentFragment();
    ids.forEach(function (id) {
      frag.appendChild(buildCard(photos[id]));
    });
    photoGrid.innerHTML = "";
    photoGrid.appendChild(frag);
  }

  /** 构造单张照片卡片 */
  function buildCard(photo) {
    var card = document.createElement("div");
    card.className = "photo-card" + (checked.has(photo.id) ? " checked" : "");
    card.dataset.id = photo.id;

    // 缩略图区
    var wrap = document.createElement("div");
    wrap.className = "thumb-wrap";

    var img = document.createElement("img");
    img.src = photo.thumb_url || ("/thumb/" + photo.id);
    img.alt = photo.name || "";
    img.loading = "lazy";
    // 缩略图加载失败占位
    img.addEventListener("error", function () {
      img.style.display = "none";
      var ph = document.createElement("div");
      ph.style.cssText =
        "width:100%;height:100%;display:flex;align-items:center;justify-content:center;color:#94a3b8;font-size:28px;";
      ph.textContent = "🖼";
      wrap.appendChild(ph);
    });
    wrap.appendChild(img);

    // 左上角复选框（点击切换选中）
    var check = document.createElement("div");
    check.className = "check";
    check.setAttribute("role", "checkbox");
    check.setAttribute("aria-checked", checked.has(photo.id) ? "true" : "false");
    check.addEventListener("click", function (e) {
      e.stopPropagation();
      toggleCheck(photo.id);
    });
    wrap.appendChild(check);

    // 整张卡片点击也能切换选中（点缩略图区域更顺手）
    wrap.addEventListener("click", function () {
      toggleCheck(photo.id);
    });

    card.appendChild(wrap);

    // 元数据
    var meta = document.createElement("div");
    meta.className = "photo-meta";
    var name = document.createElement("div");
    name.className = "photo-name";
    name.textContent = photo.name || "(未命名)";
    name.title = photo.name || "";
    var sub = document.createElement("div");
    sub.className = "photo-sub";
    var sizeSpan = document.createElement("span");
    sizeSpan.textContent = photo.size_human || "";
    var timeSpan = document.createElement("span");
    timeSpan.textContent = formatTime(photo.uploaded_at);
    sub.appendChild(sizeSpan);
    sub.appendChild(timeSpan);
    meta.appendChild(name);
    meta.appendChild(sub);

    card.appendChild(meta);
    return card;
  }

  /** 单选切换 */
  function toggleCheck(id) {
    if (checked.has(id)) checked.delete(id);
    else checked.add(id);
    var card = photoGrid.querySelector('.photo-card[data-id="' + cssEscape(id) + '"]');
    if (card) {
      var isOn = checked.has(id);
      card.classList.toggle("checked", isOn);
      var checkEl = card.querySelector(".check");
      if (checkEl) checkEl.setAttribute("aria-checked", isOn ? "true" : "false");
    }
    updateSelectedNum();
  }

  function updateCount() {
    var n = Object.keys(photos).length;
    photoCount.textContent = n + " 张";
  }

  function updateSelectedNum() {
    var n = checked.size;
    selectedNum.textContent = "(" + n + ")";
    saveBtn.disabled = n === 0;
  }

  // 时间格式：ISO -> "HH:MM"
  function formatTime(iso) {
    if (!iso) return "";
    // ISO 格式："2026-08-11T14:30:22"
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

  // ==========================================================================
  // 工具栏：全选 / 反选 / 保存
  // ==========================================================================
  selectAllBtn.addEventListener("click", function () {
    Object.keys(photos).forEach(function (id) {
      checked.add(id);
    });
    refreshCardChecked();
    updateSelectedNum();
  });

  invertBtn.addEventListener("click", function () {
    Object.keys(photos).forEach(function (id) {
      if (checked.has(id)) checked.delete(id);
      else checked.add(id);
    });
    refreshCardChecked();
    updateSelectedNum();
  });

  function refreshCardChecked() {
    Array.prototype.forEach.call(
      photoGrid.querySelectorAll(".photo-card"),
      function (card) {
        var id = card.dataset.id;
        var on = checked.has(id);
        card.classList.toggle("checked", on);
        var checkEl = card.querySelector(".check");
        if (checkEl) checkEl.setAttribute("aria-checked", on ? "true" : "false");
      }
    );
  }

  saveBtn.addEventListener("click", function () {
    if (checked.size === 0) return;
    if (!selectedDir) {
      toast("error", "请先选择保存目录", "在左侧面板选择一个目标目录后再保存");
      return;
    }
    var ids = Array.from(checked);
    saveBtn.disabled = true;
    // 注意：不能用 saveBtn.textContent="保存中…"，那样会销毁内部的 <span id="selectedNum">，
    // 导致后续 updateSelectedNum() 写到已分离的旧节点，选中计数永远不再更新。
    // 改法：保存按钮第一个子文本节点改文字 + 隐藏计数 span；保存完恢复。
    var numSpan = document.getElementById("selectedNum");
    var oldNumDisplay = numSpan.style.display;
    numSpan.style.display = "none";
    saveBtn.firstChild.nodeValue = "保存中…";

    fetch("/api/save", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ photo_ids: ids, target_dir: selectedDir }),
    })
      .then(function (resp) {
        return resp.json().then(function (data) {
          return { ok: resp.ok, data: data };
        });
      })
      .then(function (res) {
        if (res.ok && res.data.ok) {
          var saved = res.data.saved || [];
          var failed = res.data.failed || [];

          // 从网格与状态中移除已保存的
          saved.forEach(function (p) {
            delete photos[p.id];
            checked.delete(p.id);
          });

          renderGrid();
          updateCount();
          updateSelectedNum();

          // 主提示
          var shortDir = shortDirFor(selectedDir);
          toast(
            "success",
            "已保存 " + saved.length + " 张",
            "目标：" + shortDir
          );

          // 部分失败
          if (failed.length) {
            setTimeout(function () {
              toast("error", failed.length + " 张保存失败", failed.map(function (f) { return f.name; }).join("、"));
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
        // 恢复按钮文字 + 计数 span（不销毁 DOM 结构，保证 updateSelectedNum 仍有效）
        saveBtn.firstChild.nodeValue = "保存选中 ";
        numSpan.style.display = oldNumDisplay;
        saveBtn.disabled = checked.size === 0;
        updateSelectedNum();
      });
  });

  /** 目录路径显示太长时做简化 */
  function shortDirFor(p) {
    if (!p) return "";
    // 截断中间路径，保留首尾两段
    var parts = p.split("/");
    if (parts.length <= 4) return p;
    return parts.slice(0, 2).join("/") + "/…/" + parts.slice(-2).join("/");
  }

  // ==========================================================================
  // 目录选择面板
  // ==========================================================================

  // --- tab 切换 ---
  tabPresetBtn.addEventListener("click", function () {
    switchTab("preset");
  });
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

  // --- 快捷目录：页面加载时拉取 ---
  function loadPresets() {
    fetch("/api/presets", { method: "POST" })
      .then(function (r) { return r.json(); })
      .then(function (data) {
        if (!data || !data.ok) {
          presetList.innerHTML = '<li style="color:var(--c-danger);font-size:13px;">加载失败</li>';
          return;
        }
        var presets = data.presets || [];
        var home = data.home || "";
        if (!presets.length) {
          presetList.innerHTML =
            '<li style="color:var(--c-text-faint);font-size:13px;">暂无预设目录</li>';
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
        // 默认把 home 也作为可选项？不显示，仅展示 presets。
      })
      .catch(function () {
        presetList.innerHTML =
          '<li style="color:var(--c-danger);font-size:13px;">网络错误，无法加载预设</li>';
      });
  }

  // --- 浏览目录 ---
  /**
   * @param {string} path 绝对路径，空串表示 HOME
   * @param {boolean} pushHistory 是否把"上一次路径"压入历史用于返回
   */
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
            onClick: function () {
              loadBrowse(full, true);
            },
          }));
        });
        highlightSelectedInLists();
      })
      .catch(function () {
        toast("error", "网络错误", "无法加载目录列表");
      });
  }

  /** 返回上级：用接口返回的 parent 字段 */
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

    // 右侧"选中"小标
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

  /** 选中某个目录（统一入口） */
  function selectDir(path) {
    selectedDir = path;
    selectedPath.innerHTML =
      '<span class="selected-path">' + escapeHtml(path || "") + "</span>";
    highlightSelectedInLists();
  }

  /** 在两个列表中刷新"选中"高亮 */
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

  // 窄屏：折叠/展开左面板
  panelToggle.addEventListener("click", function () {
    dirPanel.classList.toggle("open");
  });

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
  loadPresets();
  // 页面加载即拉一次 inbox 清单：即使 Socket.IO 连接失败/CDN 加载失败，
  // 用户也能看到已有照片，不会卡在"等待手机发送照片"空状态。
  syncPhotos();
  updateCount();
  updateSelectedNum();
})();
