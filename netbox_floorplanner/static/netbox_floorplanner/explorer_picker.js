/*
 * Visual Explorer – searchable floor plan list (overview cards and switcher menu).
 * Filters by name, site, location, tenant, description and the racks on the plan.
 */
(function () {
  'use strict';

  function initPicker(root) {
    const input = root.querySelector('[data-vx-search]');
    const groups = [...root.querySelectorAll('[data-vx-group]')];
    const empty = root.querySelector('[data-vx-empty]');
    const items = [...root.querySelectorAll('[data-vx-item]')].map((node) => ({
      node,
      text: node.dataset.text.toLowerCase(),
      racks: JSON.parse(node.dataset.racks || '[]'),
      hits: node.querySelector('[data-vx-hits]'),
    }));

    function filter() {
      const query = input.value.trim();
      const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
      let visible = 0;
      for (const item of items) {
        // Terms not found in the plan's own data have to match one of its racks
        const rest = terms.filter((term) => !item.text.includes(term));
        const racks = rest.length
          ? item.racks.filter((name) => rest.every((term) => name.toLowerCase().includes(term))) : [];
        const match = !rest.length || racks.length > 0;
        item.node.hidden = !match;
        if (match) visible += 1;
        item.hits.hidden = !racks.length;
        item.hits.querySelector('span').textContent = racks.slice(0, 3).join(', ') + (racks.length > 3 ? ' …' : '');
        // Highlight the racks found here when the plan is opened
        item.search = racks.length === 1 ? racks[0] : rest.join(' ');
      }
      for (const group of groups) group.hidden = !group.querySelector('[data-vx-item]:not([hidden])');
      empty.hidden = visible > 0;
    }

    input.addEventListener('input', filter);
    input.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const first = items.find((item) => !item.node.hidden);
      if (first && input.value.trim()) first.node.click();
    });
    for (const item of items) {
      // Set before the browser follows the link, so that opening in a new tab works too
      const updateLink = () => {
        const url = new URL(item.node.href);
        url.searchParams.set('tab', new URL(window.location.href).searchParams.get('tab') || 'floorplan');
        if (item.search) url.searchParams.set('search', item.search);
        else url.searchParams.delete('search');
        item.node.href = url.href;
      };
      for (const event of ['click', 'mousedown', 'focus']) item.node.addEventListener(event, updateLink);
    }
    const dropdown = root.closest('.dropdown');
    if (dropdown) dropdown.addEventListener('shown.bs.dropdown', () => input.focus());
    filter();
  }

  function initPreviews() {
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        observer.unobserve(entry.target);
        fetch(entry.target.dataset.vxPreview, { credentials: 'same-origin' })
          .then((resp) => (resp.ok ? resp.text() : Promise.reject(new Error(resp.statusText))))
          .then((svg) => { entry.target.innerHTML = svg; })
          .catch(() => { /* keep the placeholder icon */ });
      }
    }, { rootMargin: '200px' });
    document.querySelectorAll('[data-vx-preview]').forEach((node) => observer.observe(node));
  }

  function init() {
    document.querySelectorAll('[data-vx-picker]').forEach(initPicker);
    initPreviews();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
