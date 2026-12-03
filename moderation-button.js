/* Pre & Post Moderation folder (dashboard card).
 * Adds a "Pre & Post Moderation folder" card directly AFTER the SPIP card on the
 * teacher dashboard. It lists the signed-in teacher's saved moderation forms
 * (from GET /api/moderation/draft, scoped to their own login) and opens any
 * one for editing in pre-post-moderation.html. Runs at runtime because the
 * dashboard is rendered by the bundled app.js; it re-adds the card whenever the
 * dashboard re-renders without it.
 */
(function () {
  "use strict";
  var CARD_ID = "moderation-dashboard-card";
  var state = { loaded: false, loading: false, records: [] };

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  function formatDate(iso) {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? "" : d.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
  }

  function folderHtml() {
    if (!state.loaded) return '<div style="font-size:13px;color:#177e8c;">Loading your moderation forms…</div>';
    var records = state.records || [];
    if (!records.length) {
      return '<div style="font-size:13px;color:#177e8c;margin-top:8px;">No moderation forms saved yet. Tap “Open Moderation” to start one.</div>';
    }
    var html = '<div style="display:flex;flex-direction:column;gap:6px;margin-top:10px;">';
    records.forEach(function (r) {
      var label = (r.subject || "No subject") + (r.grade ? " · Grade " + r.grade : "");
      var meta = (r.educator ? r.educator + " · " : "") + formatDate(r.updated_at);
      html += '<a href="pre-post-moderation.html?record=' + encodeURIComponent(r.id) + '"' +
        ' style="display:flex;gap:10px;align-items:center;justify-content:space-between;text-decoration:none;' +
        'background:#fff;border:1px solid #7fcbd6;border-radius:8px;padding:8px 10px;">' +
        '<span style="min-width:0;">' +
        '<span style="display:block;font-weight:600;font-size:13px;color:#0f3b42;">' + esc(label) + '</span>' +
        '<span style="display:block;font-size:12px;color:#177e8c;">' + esc(meta) + '</span></span>' +
        '<span style="font-size:12px;font-weight:700;color:#0f5964;white-space:nowrap;">Open &amp; edit</span></a>';
    });
    return html + "</div>";
  }

  function makeCard() {
    var card = document.createElement("div");
    card.id = CARD_ID;
    card.style.cssText = "border:1px solid #7fcbd6;border-radius:12px;padding:12px;background:#e6f7f9;";
    var head = document.createElement("div");
    head.style.cssText = "display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;";
    var left = document.createElement("div");
    left.innerHTML =
      '<div style="font-weight:900;color:#0f5964;margin-bottom:6px;">📋 Pre &amp; Post Moderation folder</div>' +
      '<div style="font-size:13px;color:#177e8c;line-height:1.6;">Fill in pre- and post-moderation with item analysis, save it here, create another, or upload a filled form.</div>';
    head.appendChild(left);
    var link = document.createElement("a");
    link.href = "pre-post-moderation.html";
    link.textContent = "Open Moderation";
    link.style.cssText = "display:inline-block;background:#177e8c;color:#fff;font-weight:600;font-size:13px;padding:8px 16px;border-radius:8px;text-decoration:none;cursor:pointer;white-space:nowrap;";
    head.appendChild(link);
    card.appendChild(head);
    var body = document.createElement("div");
    body.id = CARD_ID + "-body";
    body.innerHTML = folderHtml();
    card.appendChild(body);
    return card;
  }

  function render() {
    var body = document.getElementById(CARD_ID + "-body");
    if (body) body.innerHTML = folderHtml();
  }

  function loadRecords() {
    if (state.loading) return;
    state.loading = true;
    fetch("/api/moderation/draft", { credentials: "include" })
      .then(function (r) { return r.ok ? r.json() : null; })
      .catch(function () { return null; })
      .then(function (j) {
        state.records = (j && Array.isArray(j.records)) ? j.records : [];
        state.loaded = true;
        state.loading = false;
        render();
      });
  }

  function tryInject() {
    if (document.getElementById(CARD_ID)) { render(); return; }
    // Directly AFTER the SPIP card (same dashboard grid).
    var spip = document.getElementById("spip-dashboard-card");
    if (spip && spip.parentElement) {
      if (!spip.parentElement.querySelector("#" + CARD_ID)) spip.parentElement.insertBefore(makeCard(), spip.nextSibling);
      return;
    }
    // Fallback: just above the "Chat with Admin" card.
    var divs = document.querySelectorAll("div");
    for (var i = 0; i < divs.length; i++) {
      var el = divs[i];
      if (el.style && el.style.fontWeight === "900" && el.textContent && el.textContent.indexOf("Chat with Admin") !== -1) {
        var chatCard = el.parentElement && el.parentElement.parentElement;
        var grid = chatCard && chatCard.parentElement;
        if (chatCard && grid && !grid.querySelector("#" + CARD_ID)) grid.insertBefore(makeCard(), chatCard);
        return;
      }
    }
  }

  var timer = null;
  function schedule() {
    if (timer) return;
    timer = setTimeout(function () {
      timer = null;
      try { tryInject(); } catch (e) { /* never break the dashboard */ }
    }, 150);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", schedule);
  else schedule();
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
  loadRecords();
})();
