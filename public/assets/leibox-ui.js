/**
 * LeiBox UI Micro-Interactions (Zero-dependency)
 * - Liquid Glass Segmented Tab sliding lens (.lb-glass-tabs -> .lb-glass-thumb)
 * - Mobile glass sidebar drawer
 * - Pointer-tracking specular sheen on glass buttons & preview cards
 * - Floating toolbar scroll state
 */
(() => {
  const prefersReduced = () => window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

  function syncDarkClass() {
    const isDark = document.documentElement.dataset.theme === 'dark';
    document.documentElement.classList.toggle('dark', isDark);
    document.documentElement.classList.toggle('light', !isDark);
  }

  // Observe data-theme changes on <html> so both portal.js and admin.js stay synced
  new MutationObserver(syncDarkClass).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['data-theme']
  });
  syncDarkClass();

  // ---------- 1. Liquid Glass Segmented Tabs Lens ----------
  let isPositioningThumb = false;
  let pendingSyncFrame = 0;

  function positionGlassThumb(container) {
    if (!container || container.classList.contains('hidden')) return;
    isPositioningThumb = true;
    try {
    let thumb = container.querySelector(':scope > .lb-glass-thumb');
    if (!thumb) {
      thumb = document.createElement('span');
      thumb.className = 'lb-glass-thumb';
      thumb.setAttribute('aria-hidden', 'true');
      container.prepend(thumb);
    }
    const active = container.querySelector(':scope > button.active:not(.hidden), :scope > a.active:not(.hidden)');
    if (!active) {
      if (thumb.classList.contains('is-ready')) thumb.classList.remove('is-ready');
      return;
    }
    const left = active.offsetLeft;
    const width = active.offsetWidth;
    if (width <= 0) {
      if (thumb.classList.contains('is-ready')) thumb.classList.remove('is-ready');
      return;
    }
    const nextWidth = `${width}px`;
    const nextTransform = `translate3d(${left}px, 0, 0)`;
    if (thumb.style.width !== nextWidth) thumb.style.width = nextWidth;
    if (thumb.style.transform !== nextTransform) thumb.style.transform = nextTransform;
    if (!thumb.classList.contains('is-ready')) {
      thumb.classList.add('is-ready');
    }
    } finally {
      isPositioningThumb = false;
    }
  }

  function syncAllGlassTabs() {
    document.querySelectorAll('.lb-glass-tabs').forEach(positionGlassThumb);
  }

  function scheduleSyncGlassTabs() {
    if (pendingSyncFrame) return;
    pendingSyncFrame = requestAnimationFrame(() => {
      pendingSyncFrame = 0;
      syncAllGlassTabs();
    });
  }

  const tabObserver = new MutationObserver((records) => {
    if (isPositioningThumb) return;
    const relevant = records.some((r) => {
      if (r.target?.classList?.contains('lb-glass-thumb')) return false;
      if (r.type === 'childList') {
        const changed = [...r.addedNodes, ...r.removedNodes];
        return changed.some((n) => !(n.nodeType === 1 && n.classList.contains('lb-glass-thumb')));
      }
      return true;
    });
    if (relevant) scheduleSyncGlassTabs();
  });

  function bindGlassTabs() {
    document.querySelectorAll('.lb-glass-tabs').forEach((container) => {
      positionGlassThumb(container);
      tabObserver.observe(container, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class', 'aria-selected']
      });
    });
  }

  window.addEventListener('resize', scheduleSyncGlassTabs, { passive: true });
  document.addEventListener('click', (e) => {
    const tabContainer = e.target.closest('.lb-glass-tabs');
    if (tabContainer) {
      scheduleSyncGlassTabs();
    }
  });

  // ---------- 2. Mobile Glass Sidebar Drawer ----------
  function setDrawerOpen(open) {
    const sidebar = document.querySelector('.lb-sidebar');
    const backdrop = document.querySelector('.lb-drawer-backdrop');
    if (!sidebar || !backdrop) return;
    sidebar.classList.toggle('drawer-open', open);
    backdrop.classList.toggle('open', open);
    document.body.style.overflow = open ? 'hidden' : '';
    document.querySelectorAll('[data-drawer-toggle]').forEach((btn) => {
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-drawer-toggle]')) {
      const sidebar = document.querySelector('.lb-sidebar');
      setDrawerOpen(!sidebar?.classList.contains('drawer-open'));
      return;
    }
    if (e.target.closest('.lb-drawer-backdrop') || e.target.closest('[data-drawer-close]')) {
      setDrawerOpen(false);
      return;
    }
    if (window.innerWidth < 1024 && e.target.closest('.lb-sidebar .lb-nav-item')) {
      setDrawerOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') setDrawerOpen(false);
  });

  window.addEventListener('resize', () => {
    if (window.innerWidth >= 1024) setDrawerOpen(false);
  }, { passive: true });

  // ---------- 3. Pointer Specular Refraction Sheen ----------
  document.addEventListener('pointermove', (e) => {
    if (prefersReduced()) return;
    const target = e.target.closest('.btn, .plan-mini-stage');
    if (!target) return;
    const rect = target.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    target.style.setProperty('--mx', `${Math.round(e.clientX - rect.left)}px`);
    target.style.setProperty('--my', `${Math.round(e.clientY - rect.top)}px`);
  }, { passive: true });

  // ---------- 4. Floating Utility Pill Scroll State ----------
  function syncScrollChrome() {
    const scrolled = window.scrollY > 12;
    document.querySelectorAll('.lb-floating-bar').forEach((bar) => {
      bar.classList.toggle('is-scrolled', scrolled);
    });
  }
  window.addEventListener('scroll', syncScrollChrome, { passive: true });

  // Init once DOM ready
  const init = () => {
    syncDarkClass();
    bindGlassTabs();
    syncScrollChrome();
  };
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }

  window.LeiBoxUI = {
    syncDarkClass,
    syncAllGlassTabs,
    positionGlassThumb,
    setDrawerOpen
  };
})();
