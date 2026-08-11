/* ==========================================================================
   PhotoDrop 手机端上传逻辑 (upload.html)
   - SocketIO 连接 + 监听 phone_update（电脑已接收）
   - 文件选择 → 本地缩略预览（URL.createObjectURL）
   - 逐张上传 FormData + XMLHttpRequest + xhr.upload.onprogress 累计进度
   - 失败的文件单独提示，不影响其他文件
   ========================================================================== */

(function () {
  "use strict";

  // ---- DOM 引用 ----
  var pickerBtn      = document.getElementById("pickerBtn");
  var fileInput      = document.getElementById("fileInput");
  var selectedSection= document.getElementById("selectedSection");
  var selectedCount  = document.getElementById("selectedCount");
  var thumbList      = document.getElementById("thumbList");
  var clearAllBtn    = document.getElementById("clearAllBtn");
  var sendBtn        = document.getElementById("sendBtn");
  var sendProgress   = document.getElementById("sendProgress");
  var sendStatus     = document.getElementById("sendStatus");
  var progressFill   = document.getElementById("progressFill");
  var errBox         = document.getElementById("errBox");
  var doneCard       = document.getElementById("doneCard");
  var doneTitle      = document.getElementById("doneTitle");
  var doneSub        = document.getElementById("doneSub");
  var connDot        = document.getElementById("connDot");
  var connText       = document.getElementById("connText");

  // ---- 状态 ----
  /** @type {File[]} 待发送文件列表 */
  var queue = [];
  /** @type {Object<string, string>} file 标识 -> objectURL，便于移除时 revoke */
  var objectUrls = {};
  var isSending = false;

  // ---- Socket.IO 连接（io() 自动连当前域）----
  var socket = null;
  try {
    socket = io({ transports: ["websocket", "polling"] });
  } catch (e) {
    setConnState(false, "Socket.IO 加载失败");
  }

  if (socket) {
    socket.on("connect", function () {
      setConnState(true, "已连接服务器");
      // 上报身份：手机端
      socket.emit("new_connection", { role: "phone" });
    });
    socket.on("disconnect", function () {
      setConnState(false, "连接已断开");
    });
    socket.on("connect_error", function () {
      setConnState(false, "连接失败，重试中…");
    });

    // 电脑端保存后通知手机端
    socket.on("phone_update", function (data) {
      onPhoneUpdate(data || {});
    });
  }

  /**
   * 收到电脑端的接收回执
   * payload: { saved_count, names, target_dir }
   */
  function onPhoneUpdate(data) {
    var count = data.saved_count || 0;
    var dir = data.target_dir || "";
    var names = Array.isArray(data.names) ? data.names : [];

    showDoneCard(
      "✓ 电脑已接收 " + count + " 张",
      dir ? ("已保存到：" + dir) : (names.length ? names.join("、") : "")
    );
    // 顶部连接栏闪一下"已接收"提示
    showToast("电脑已接收 " + count + " 张照片");
  }

  // ---- 工具：连接状态 ----
  function setConnState(connected, text) {
    connDot.className = "dot " + (connected ? "connected" : "disconnected");
    connText.textContent = text;
  }

  // ---- 工具：可读文件大小 ----
  function humanSize(bytes) {
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1024 / 1024).toFixed(1) + " MB";
  }

  // ---- 工具：用 File 对象做稳定 key（name+size+lastModified）----
  function fileKey(f) {
    return f.name + "|" + f.size + "|" + (f.lastModified || 0);
  }

  // ---- 文件选择 ----
  pickerBtn.addEventListener("click", function () {
    if (isSending) return;
    fileInput.click();
  });

  fileInput.addEventListener("change", function () {
    var files = Array.prototype.slice.call(fileInput.files || []);
    if (!files.length) return;
    addFiles(files);
    // 清空 input.value 允许用户再次选同一批文件
    fileInput.value = "";
  });

  /** 把新文件追加到队列并重渲染 */
  function addFiles(files) {
    files.forEach(function (f) {
      // 去重：同名同大小同修改时间不重复加
      var k = fileKey(f);
      if (queue.some(function (q) { return fileKey(q) === k; })) return;
      queue.push(f);
    });
    renderList();
    updateSendBtn();
  }

  /** 渲染已选列表 */
  function renderList() {
    if (!queue.length) {
      selectedSection.hidden = true;
      thumbList.innerHTML = "";
      // 释放 objectURL
      Object.keys(objectUrls).forEach(function (k) {
        URL.revokeObjectURL(objectUrls[k]);
      });
      objectUrls = {};
      return;
    }
    selectedSection.hidden = false;

    // 构建 DOM
    var frag = document.createDocumentFragment();
    queue.forEach(function (f, idx) {
      var li = document.createElement("li");
      li.className = "thumb-item";
      li.dataset.idx = String(idx);

      var img = document.createElement("img");
      img.alt = f.name;
      var k = fileKey(f);
      // 为本地预览创建 objectURL
      if (!objectUrls[k]) {
        try {
          objectUrls[k] = URL.createObjectURL(f);
        } catch (e) {
          objectUrls[k] = "";
        }
      }
      if (objectUrls[k]) img.src = objectUrls[k];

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
        queue.splice(idx, 1);
        renderList();
        updateSendBtn();
      });

      li.appendChild(img);
      li.appendChild(meta);
      li.appendChild(rm);
      frag.appendChild(li);
    });
    thumbList.innerHTML = "";
    thumbList.appendChild(frag);

    selectedCount.textContent = String(queue.length);
  }

  /** 全部清空 */
  clearAllBtn.addEventListener("click", function () {
    if (isSending) return;
    queue = [];
    renderList();
    updateSendBtn();
    hideDoneCard();
    hideErrors();
  });

  /** 发送按钮启用条件：有文件且未在发送中 */
  function updateSendBtn() {
    sendBtn.disabled = isSending || queue.length === 0;
    if (queue.length) {
      sendBtn.textContent = "发送 " + queue.length + " 张";
    } else {
      sendBtn.textContent = "发送";
    }
  }

  // ---- 发送流程 ----
  sendBtn.addEventListener("click", function () {
    if (isSending || !queue.length) return;
    startSend();
  });

  function startSend() {
    isSending = true;
    updateSendBtn();
    pickerBtn.disabled = true;
    hideDoneCard();
    hideErrors();

    // 准备进度展示
    sendProgress.hidden = false;
    var totalBytes = queue.reduce(function (s, f) { return s + f.size; }, 0);
    var uploadedBytes = 0;
    var total = queue.length;
    var done = 0;
    var failed = [];

    sendStatus.textContent = "正在发送 0/" + total;
    progressFill.style.width = "0%";

    // 串行发送（避免并发把局域网挤爆，进度也好算）
    var i = 0;
    function next() {
      if (i >= total) {
        finishSend(done, failed);
        return;
      }
      var f = queue[i];
      i++;
      uploadOne(f, function onProgress(loaded) {
        // 累计已上传字节：之前所有文件的总大小 + 当前文件已上传
        var cur = uploadedBytes + loaded;
        var pct = totalBytes > 0 ? Math.min(100, (cur / totalBytes) * 100) : 0;
        progressFill.style.width = pct.toFixed(1) + "%";
      }, function onSuccess() {
        uploadedBytes += f.size;
        done++;
        sendStatus.textContent = "正在发送 " + done + "/" + total;
        next();
      }, function onFailure(reason) {
        // 单文件失败：记录原因，继续下一个
        uploadedBytes += f.size; // 仍按总大小推进进度
        failed.push({ name: f.name, reason: reason });
        // 失败时进度也要推进到「假设已传完这个」
        var cur = uploadedBytes;
        var pct = totalBytes > 0 ? Math.min(100, (cur / totalBytes) * 100) : 0;
        progressFill.style.width = pct.toFixed(1) + "%";
        renderErrors(failed);
        next();
      });
    }
    next();
  }

  /**
   * 上传单个文件
   * @param {File} file
   * @param {(loaded:number)=>void} onProgress 当前文件已上传字节
   * @param {()=>void} onSuccess
   * @param {(reason:string)=>void} onFailure
   */
  function uploadOne(file, onProgress, onSuccess, onFailure) {
    var xhr = new XMLHttpRequest();
    var fd = new FormData();
    fd.append("file", file);

    xhr.open("POST", "/api/upload", true);

    // 上传进度（仅当前文件）
    if (xhr.upload) {
      xhr.upload.onprogress = function (e) {
        if (e.lengthComputable && onProgress) {
          onProgress(e.loaded);
        }
      };
    }

    xhr.onload = function () {
      if (xhr.status === 200) {
        // 服务端 { ok, photo }
        try {
          var data = JSON.parse(xhr.responseText || "{}");
          if (data.ok) {
            onSuccess && onSuccess();
            return;
          }
          onFailure && onFailure(data.error || "上传失败");
          return;
        } catch (e) {
          onFailure && onFailure("响应解析失败");
          return;
        }
      }
      // HTTP 错误：尝试取服务端 error 字段
      var msg = "HTTP " + xhr.status;
      try {
        var j = JSON.parse(xhr.responseText || "{}");
        if (j.error) msg = j.error;
      } catch (e) {}
      onFailure && onFailure(msg);
    };

    xhr.onerror = function () {
      onFailure && onFailure("网络错误");
    };

    xhr.ontimeout = function () {
      onFailure && onFailure("请求超时");
    };

    try {
      xhr.send(fd);
    } catch (e) {
      onFailure && onFailure("发送异常：" + e.message);
    }
  }

  /** 全部上传结束 */
  function finishSend(done, failed) {
    isSending = false;
    pickerBtn.disabled = false;
    progressFill.style.width = "100%";

    if (done > 0) {
      // 进入"等待接收"状态
      sendStatus.textContent = "发送完成";
      showDoneCard(
        "✓ 已发送 " + done + " 张照片到电脑",
        "等待电脑接收并保存…" + (failed.length ? "（" + failed.length + " 张失败）" : "")
      );
      // 清空已成功队列（保留失败项让用户重试？这里全部清空，失败的已通过 errBox 提示）
      queue = [];
      Object.keys(objectUrls).forEach(function (k) {
        URL.revokeObjectURL(objectUrls[k]);
      });
      objectUrls = {};
      renderList();
    } else {
      // 全部失败
      sendProgress.hidden = true;
      showDoneCard("✗ 发送失败", "请检查网络或文件类型后重试");
    }

    updateSendBtn();

    if (failed.length) {
      renderErrors(failed);
    } else {
      // 隐藏进度条
      setTimeout(function () { sendProgress.hidden = true; }, 800);
    }
  }

  // ---- 错误展示 ----
  function renderErrors(failed) {
    if (!failed || !failed.length) {
      hideErrors();
      return;
    }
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

  // ---- 完成卡片 ----
  function showDoneCard(title, sub) {
    doneCard.hidden = false;
    doneTitle.textContent = title;
    doneSub.textContent = sub || "";
  }
  function hideDoneCard() {
    doneCard.hidden = true;
    doneSub.textContent = "";
  }

  // ---- 简易 toast（手机端也复用，从右上角滑入不太合适，改成顶部居中）----
  // 注：这里用 receive 端共用样式，但定位稍微调整避免遮挡标题
  function showToast(text) {
    var stack = document.querySelector(".toast-stack");
    if (!stack) {
      stack = document.createElement("div");
      stack.className = "toast-stack";
      // 手机端把 toast 放顶部居中
      stack.style.top = "12px";
      stack.style.right = "50%";
      stack.style.transform = "translateX(50%)";
      document.body.appendChild(stack);
    }
    var t = document.createElement("div");
    t.className = "toast info";
    t.innerHTML = '<div class="toast-title"></div>';
    t.querySelector(".toast-title").textContent = text;
    stack.appendChild(t);
    setTimeout(function () {
      t.classList.add("leaving");
      setTimeout(function () {
        if (t.parentNode) t.parentNode.removeChild(t);
      }, 260);
    }, 3000);
  }

  // ---- 初始化 ----
  updateSendBtn();
})();
