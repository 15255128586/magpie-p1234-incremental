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

  // Bridge ready hook (pagebridge.js sets window.magpie after loading)
  function boot() {
    loadStats();
  }
  if (window.magpie && window.magpie.ready) {
    Promise.resolve(window.magpie.ready).then(boot).catch(boot);
  } else {
    setTimeout(boot, 300);
  }
})();
