(function () {
  "use strict";

  const lastPrices = new Map();

  function syncSlidingTabs(groupEl) {
    if (!groupEl) return;
    let indicator = groupEl.querySelector(".bp-tab-indicator");
    if (!indicator) {
      indicator = document.createElement("span");
      indicator.className = "bp-tab-indicator";
      indicator.setAttribute("aria-hidden", "true");
      groupEl.insertBefore(indicator, groupEl.firstChild);
    }

    const tabs = Array.from(groupEl.children).filter(
      (el) => el !== indicator && el.nodeType === 1
    );
    const activeTab =
      tabs.find(
        (el) =>
          el.classList.contains("active") ||
          el.getAttribute("aria-selected") === "true"
      ) || tabs[0];

    if (!activeTab) return;
    const x = activeTab.offsetLeft;
    const w = activeTab.offsetWidth;
    indicator.style.width = w + "px";
    indicator.style.transform = "translateX(" + (x - 4) + "px)";
  }

  function refreshAllSlidingTabs() {
    document.querySelectorAll(".bp-tab-group").forEach(syncSlidingTabs);
  }

  function flashPriceTick(el, nextValue) {
    if (!el) return;
    const numeric = Number(String(nextValue).replace(/[^0-9.-]+/g, ""));
    if (!Number.isFinite(numeric)) return;

    const key = el.id || el.getAttribute("data-symbol") || el;
    const prev = lastPrices.get(key);
    lastPrices.set(key, numeric);

    if (typeof prev !== "number" || prev === numeric) return;

    el.classList.remove("bp-tick-up", "bp-tick-down");
    void el.offsetWidth;
    el.classList.add(numeric > prev ? "bp-tick-up" : "bp-tick-down");
  }

  function setProgressFill(el, percent) {
    if (!el) return;
    const clamped = Math.max(0, Math.min(100, Number(percent) || 0));
    el.style.width = clamped + "%";
    el.setAttribute("aria-valuenow", String(clamped));
  }

  document.addEventListener(
    "pointerdown",
    function (ev) {
      const btn =
        ev.target && ev.target.closest
          ? ev.target.closest("button, .act-btn, .side-item, [role='tab']")
          : null;
      if (!btn || btn.disabled) return;
      btn.classList.add("bp-is-pressing");
    },
    { passive: true }
  );

  function clearPressState() {
    document.querySelectorAll(".bp-is-pressing").forEach(function (el) {
      el.classList.remove("bp-is-pressing");
    });
  }

  document.addEventListener("pointerup", clearPressState, { passive: true });
  document.addEventListener("pointercancel", clearPressState, { passive: true });
  window.addEventListener("blur", clearPressState);

  document.addEventListener("click", function (ev) {
    const tab =
      ev.target && ev.target.closest
        ? ev.target.closest(".bp-tab-group > button, .bp-tab-group > [role='tab']")
        : null;
    if (tab && tab.parentElement) {
      requestAnimationFrame(function () {
        syncSlidingTabs(tab.parentElement);
      });
    }
  });

  window.addEventListener("resize", refreshAllSlidingTabs, { passive: true });
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", refreshAllSlidingTabs);
  } else {
    refreshAllSlidingTabs();
  }

  window.BharatPipsUI = {
    syncSlidingTabs: syncSlidingTabs,
    refreshAllSlidingTabs: refreshAllSlidingTabs,
    flashPriceTick: flashPriceTick,
    setProgressFill: setProgressFill
  };
})();
