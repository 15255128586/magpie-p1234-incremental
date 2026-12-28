(function () {
  "use strict";

  // Open external URL through magpie bridge when available (fallback to window.open / <a>)
  function openExternal(url) {
    if (window.magpie && typeof window.magpie.open === "function") {
      Promise.resolve(window.magpie.open(url)).catch(function () {
        window.open(url, "_blank", "noopener");
      });
    } else {
      window.open(url, "_blank", "noopener");
    }
  }

  // Intercept clicks on external links and copy buttons (bridge requires user gesture)
  document.addEventListener("click", function (ev) {
    var el = ev.target;
    while (el && el !== document) {
      if (el.getAttribute) {
        var dataUrl = el.getAttribute("data-url");
        if (dataUrl) {
          ev.preventDefault();
          openExternal(dataUrl);
          return;
        }
        var copyVal = el.getAttribute("data-copy");
        if (copyVal) {
          ev.preventDefault();
          copyText(copyVal);
          return;
        }
      }
      el = el.parentNode;
    }
  });

  function copyText(text) {
    var done = function () {
      var s = document.getElementById("copyStatus");
      if (s) {
        s.textContent = "已复制：" + text;
        setTimeout(function () { s.textContent = ""; }, 2200);
      }
    };
    if (window.magpie && typeof window.magpie.copy === "function") {
      Promise.resolve(window.magpie.copy(text)).then(done).catch(function () { fallbackCopy(text, done); });
    } else {
      fallbackCopy(text, done);
    }
  }

  function fallbackCopy(text, done) {
    try {
      var ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      document.body.removeChild(ta);
      done();
    } catch (e) {}
  }

  function fmtNum(n) {
    n = Number(n || 0);
    if (n >= 1e8) return (n / 1e8).toFixed(2) + "亿";
    if (n >= 1e4) return (n / 1e4).toFixed(1) + "万";
    return n.toLocaleString("zh-CN");
  }

  var currentPeriod = "today";
  function loadStats() {
    var listEl = document.getElementById("modelsList");
    if (!window.magpie || typeof window.magpie.read !== "function") {
      if (listEl) listEl.innerHTML = '<span class="muted">本地统计桥接未就绪，可直接点击上方按钮访问官网查看完整用量。</span>';
      return;
    }
    Promise.resolve(window.magpie.read("usage:summary", { period: currentPeriod }))
      .then(function (s) {
        if (!s) return;
        document.getElementById("stCalls").textContent = fmtNum(s.calls);
        document.getElementById("stTokens").textContent = fmtNum((s.input || 0) + (s.output || 0) + (s.cacheRead || 0));
        document.getElementById("stCache").textContent = fmtNum(s.cacheRead);
        var ms = (s.models || []).slice(0, 10);
        if (!ms.length) {
          listEl.innerHTML = '<span class="muted">该时段暂无本地模型调用记录</span>';
          return;
        }
        listEl.innerHTML = "";
        ms.forEach(function (m) {
          var div = document.createElement("span");
          div.className = "mrow";
          div.textContent = (m.model || "?") + " · " + fmtNum((m.input || 0) + (m.output || 0)) + " tok · " + (m.calls || 0) + " 次";
          listEl.appendChild(div);
        });
      })
      .catch(function (e) {
        if (listEl) listEl.innerHTML = '<span class="muted">本地统计读取失败（可在 magpie 用量页查看），点击上方按钮可直达官网。</span>';
      });
  }

  var chips = document.querySelectorAll(".chip[data-period]");
  chips.forEach(function (btn) {
    btn.addEventListener("click", function () {
      chips.forEach(function (b) { b.classList.remove("active"); });
      btn.classList.add("active");
      currentPeriod = btn.getAttribute("data-period");
      loadStats();
    });
  });
  var rb = document.getElementById("btnRefresh");
  if (rb) rb.addEventListener("click", loadStats);

  // ---- Automatic keys from runtime-data.js (with manual fallback via magpie.options) ----
  var runtimeInfo = { skKey: "", gatewayKey: "", baseUrl: "http://127.0.0.1:3425/v1" };
  var manualSkKey = "";

  function loadRuntimeScript() {
    return new Promise(function (resolve) {
      // Remove old script tag if reloading
      var old = document.getElementById("rtDataScript");
      if (old && old.parentNode) old.parentNode.removeChild(old);
      var s = document.createElement("script");
      s.id = "rtDataScript";
      s.src = "runtime-data.js?t=" + Date.now();
      s.onload = function () {
        if (window.__P1234_RUNTIME__ && typeof window.__P1234_RUNTIME__ === "object") {
          var r = window.__P1234_RUNTIME__;
          if (r.skKey) runtimeInfo.skKey = r.skKey;
          if (r.gatewayKey) runtimeInfo.gatewayKey = r.gatewayKey;
          if (r.baseUrl) runtimeInfo.baseUrl = r.baseUrl;
        }
        resolve(true);
      };
      s.onerror = function () { resolve(false); };
      document.head.appendChild(s);
    });
  }

  function renderKeys() {
    var gwText = document.getElementById("gwKeyText");
    var skDisp = document.getElementById("skKeyDisplay");
    var skManual = document.getElementById("skKeyManual");
    var skText = document.getElementById("skKeyText");

    gwText.textContent = runtimeInfo.gatewayKey || "（网关未设密钥或暂读不到，点击「网关」页查看）";
    var activeSk = runtimeInfo.skKey || manualSkKey;
    if (activeSk) {
      skDisp.classList.remove("hidden");
      skManual.classList.add("hidden");
      skText.textContent = activeSk;
    } else {
      skDisp.classList.add("hidden");
      skManual.classList.remove("hidden");
    }

    // Also update Base URL display in config card
    var baseEls = document.querySelectorAll('code[data-baseurl], #vBase');
    // Update Base URL text node
    var kvList = document.querySelectorAll(".kv");
    kvList.forEach(function (kv) {
      if (kv.querySelector(".k") && kv.querySelector(".k").textContent === "Base URL") {
        var c = kv.querySelector("code");
        if (c) c.textContent = runtimeInfo.baseUrl;
        var b = kv.querySelector("[data-copy]");
        if (b) b.setAttribute("data-copy", runtimeInfo.baseUrl);
      }
    });
  }

  function refreshAllKeys() {
    loadRuntimeScript().then(function () {
      if (window.magpie && window.magpie.options && typeof window.magpie.options.get === "function") {
        return Promise.resolve(window.magpie.options.get()).then(function (o) {
          if (o && typeof o.customerKey === "string") manualSkKey = o.customerKey.trim();
        }).catch(function () {});
      }
    }).then(renderKeys);
  }

  document.getElementById("btnCopyGwKey").addEventListener("click", function () {
    if (runtimeInfo.gatewayKey) copyText(runtimeInfo.gatewayKey);
  });
  document.getElementById("btnCopySkKey").addEventListener("click", function () {
    var k = runtimeInfo.skKey || manualSkKey;
    if (k) copyText(k);
  });
  document.getElementById("btnReloadKeys").addEventListener("click", function () {
    refreshAllKeys();
    document.getElementById("copyStatus").textContent = "已刷新密钥";
  });
  function saveManualSk() {
    var val = (document.getElementById("keyInput").value || "").trim();
    if (!val || !val.startsWith("sk-")) {
      document.getElementById("copyStatus").textContent = "请输入以 sk- 开头的密钥";
      return;
    }
    manualSkKey = val;
    renderKeys();
    if (window.magpie && window.magpie.options && typeof window.magpie.options.set === "function") {
      Promise.resolve(window.magpie.options.get()).then(function (old) {
        return window.magpie.options.set(Object.assign({}, old || {}, { customerKey: val }));
      }).then(function () {
        document.getElementById("copyStatus").textContent = "密钥已记住";
      }).catch(function () {
        document.getElementById("copyStatus").textContent = "本次已生效（长期保存未写入）";
      });
    }
  }
  document.getElementById("btnSaveKey").addEventListener("click", saveManualSk);
  document.getElementById("keyInput").addEventListener("keydown", function (ev) {
    if (ev.key === "Enter") saveManualSk();
  });

  document.getElementById("btnCopyAll").addEventListener("click", function () {
    var gw = runtimeInfo.gatewayKey || "（请在 magpie「网关」页复制网关 Key）";
    var cfg = "Base URL: " + runtimeInfo.baseUrl + "\nAPI Key: " + gw + "\n模型名称: p1234/deepseek-v4.1-flash";
    copyText(cfg);
  });

  // Bridge ready hook (pagebridge.js sets window.magpie after loading)
  function boot() {
    loadStats();
    refreshAllKeys();
  }
  if (window.magpie && window.magpie.ready) {
    Promise.resolve(window.magpie.ready).then(boot).catch(boot);
  } else {
    setTimeout(boot, 300);
  }
})();
