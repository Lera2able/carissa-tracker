/* Saved Documents folder (dashboard card).
 * Adds a "My Saved Documents" card to the teacher dashboard, directly after the
 * Pre & Post Moderation card (or the lesson plan / SPIP card, or above "Chat with Admin"
 * as a fallback). Links to my-documents.html, which lists every saved SPIP,
 * moderation form and lesson plan for the signed-in teacher.
 */
(function () {
  "use strict";
  var CARD_ID = "my-documents-dashboard-card";

  function makeCard() {
    var card = document.createElement("div");
    card.id = CARD_ID;
    card.style.cssText = "border:1px solid #c7d2fe;border-radius:12px;padding:12px;background:#eef2ff;";
    var head = document.createElement("div");
    head.style.cssText = "display:flex;justify-content:space-between;align-items:flex-start;gap:10px;flex-wrap:wrap;";
    var left = document.createElement("div");
    left.innerHTML =
      '<div style="font-weight:900;color:#3730a3;margin-bottom:6px;">🗂️ My Saved Documents</div>' +
      '<div style="font-size:13px;color:#4338ca;line-height:1.6;">One folder with every SPIP, moderation form and lesson plan you have saved. Open any of them to keep editing.</div>';
    head.appendChild(left);
    var link = document.createElement("a");
    link.href = "my-documents.html";
    link.textContent = "Open my folder";
    link.style.cssText = "display:inline-block;background:#4f46e5;color:#fff;font-weight:600;font-size:13px;padding:8px 16px;border-radius:8px;text-decoration:none;cursor:pointer;white-space:nowrap;";
    head.appendChild(link);
    card.appendChild(head);
    return card;
  }

  function tryInject() {
    if (document.getElementById(CARD_ID)) return;
    var anchor = document.getElementById("moderation-dashboard-card") ||
      document.getElementById("lesson-plan-dashboard-card") ||
      document.getElementById("spip-dashboard-card");
    if (anchor && anchor.parentElement) {
      anchor.parentElement.insertBefore(makeCard(), anchor.nextSibling);
      return;
    }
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
    }, 400);
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", schedule);
  else schedule();
  new MutationObserver(schedule).observe(document.documentElement, { childList: true, subtree: true });
})();
