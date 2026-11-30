/*
 * NetBox Floor Planner – Visual Explorer (read-only).
 * Tabs: floor plan heatmap, rack elevations with cable overlay, cable topology.
 * Floor plan units: 1 SVG unit = 1 cm (same as the designer).
 */
(function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';

  const ITEM_COLORS = {
    area: '#22c55e', wall: '#475569', door: '#b45309', window: '#0ea5e9', column: '#64748b',
    rack: '#3b82f6', device: '#8b5cf6', cooling: '#06b6d4', power: '#f59e0b', label: '#334155',
  };
  const COLOR_NAMES = {
    green: '#2fb344', red: '#d63939', blue: '#206bc4', cyan: '#17a2b8', yellow: '#f59f00',
    orange: '#f76707', purple: '#ae3ec9', gray: '#868e96', teal: '#0ca678', indigo: '#4263eb',
    pink: '#d6336c', dark: '#343a40', black: '#000000', white: '#ffffff',
  };
  const AIRFLOW = {
    'front-to-rear': ['#2fb344', 'F→R'],
    'rear-to-front': ['#f59f00', 'R→F'],
    'left-to-right': ['#3b82f6', 'Side'],
    'right-to-left': ['#3b82f6', 'Side'],
    'side-to-rear': ['#3b82f6', 'Side'],
    'rear-to-side': ['#3b82f6', 'Side'],
    'bottom-to-top': ['#3b82f6', 'Side'],
    'top-to-bottom': ['#3b82f6', 'Side'],
    passive: ['#868e96', 'Pass'],
    mixed: ['#d6336c', 'Mix'],
  };
  const HIGHLIGHT = '#f59f00';
  const ACCENT = '#14b8a6';

  // Hierarchy hints for the topology layout (left → right)
  const ROLE_TIERS = [
    /wan|internet|edge|border|router|provider|isp/i,
    /firewall|\bfw\b|security/i,
    /load.?balanc|\blb\b|proxy/i,
    /core|spine|backbone/i,
    /distribution|aggregation|agg/i,
    /leaf|access|tor|switch/i,
    /patch|panel/i,
    /server|host|compute|storage|web|app|db|vm/i,
  ];

  /* ---------- helpers ---------- */

  function svg(tag, attrs, parent) {
    const node = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v);
    }
    if (parent) parent.appendChild(node);
    return node;
  }

  function html(tag, attrs, children) {
    const node = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') node.className = v;
      else if (k === 'text') node.textContent = v;
      else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
      else node.setAttribute(k, v === true ? '' : v);
    }
    for (const child of [].concat(children || [])) {
      if (child !== null && child !== undefined && child !== false) {
        node.appendChild(typeof child === 'string' || typeof child === 'number'
          ? document.createTextNode(String(child)) : child);
      }
    }
    return node;
  }

  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const naturalCompare = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' }).compare;
  const numberFormat = new Intl.NumberFormat(document.documentElement.lang || undefined, { maximumFractionDigits: 1 });
  const fmt = (n) => numberFormat.format(n);

  function hexToRgb(hex) {
    const h = hex.replace('#', '');
    return [0, 2, 4].map((i) => parseInt(h.substr(i, 2), 16));
  }
  function mix(a, b, t) {
    const ca = hexToRgb(a), cb = hexToRgb(b);
    return '#' + ca.map((v, i) => Math.round(v + (cb[i] - v) * t).toString(16).padStart(2, '0')).join('');
  }
  function gradient(stops, t) {
    t = clamp(t, 0, 1) * (stops.length - 1);
    const i = Math.min(Math.floor(t), stops.length - 2);
    return mix(stops[i], stops[i + 1], t - i);
  }
  const UTIL_STOPS = ['#2fb344', '#f59f00', '#d63939'];
  const POWER_STOPS = ['#3b82f6', '#f59f00', '#d63939'];

  function textColor(bg) {
    const [r, g, b] = hexToRgb(bg || '#888888');
    return (r * 299 + g * 587 + b * 114) / 1000 > 150 ? '#0f172a' : '#ffffff';
  }

  function shade(hex) {
    // Darken a hex color by ~30 % for borders (same as the designer)
    const m = /^#?([0-9a-f]{6})$/i.exec(hex || '');
    if (!m) return hex;
    const n = parseInt(m[1], 16);
    const f = (v) => Math.round(v * 0.7).toString(16).padStart(2, '0');
    return '#' + f(n >> 16) + f((n >> 8) & 255) + f(n & 255);
  }

  function truncate(text, maxChars) {
    if (!text) return '';
    return text.length > maxChars ? text.slice(0, Math.max(1, maxChars - 1)) + '…' : text;
  }

  function formatPower(w) {
    return w >= 1000 ? fmt(w / 1000) + ' kW' : fmt(w) + ' W';
  }

  function cableColor(cable) {
    if (cable.color) return cable.color;
    const t = cable.type || '';
    if (/^cat|^mrj21/.test(t)) return '#3b82f6';
    if (/smf|mmf|fiber|^os|^om|aoc/.test(t)) return '#22c55e';
    if (/dac|twinax/.test(t)) return '#a855f7';
    if (/power/.test(t)) return '#ef4444';
    if (/coax|rg-/.test(t)) return '#f97316';
    return '#94a3b8';
  }

  /* ---------- pan & zoom for an SVG ---------- */

  class PanZoom {
    constructor(svgEl, onChange) {
      this.svg = svgEl;
      this.vb = { x: 0, y: 0, w: 1000, h: 1000 };
      this.bounds = null;
      this.moved = false;
      this.onChange = onChange;
      svgEl.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.zoomAt(this.toSvg(e), e.deltaY > 0 ? 1.15 : 1 / 1.15);
      }, { passive: false });
      svgEl.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 && e.button !== 1) return;
        const start = this.toSvg(e);
        const sx = e.clientX, sy = e.clientY;
        this.moved = false;
        const move = (ev) => {
          if (!this.moved && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 4) return;
          this.moved = true;
          svgEl.classList.add('vx-panning');
          const p = this.toSvg(ev);
          this.vb.x -= p.x - start.x;
          this.vb.y -= p.y - start.y;
          this.apply();
        };
        const up = () => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          svgEl.classList.remove('vx-panning');
          // Let the click event see "moved" before resetting it
          setTimeout(() => { this.moved = false; }, 0);
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
      });
    }

    toSvg(e) {
      const pt = this.svg.createSVGPoint();
      pt.x = e.clientX;
      pt.y = e.clientY;
      const ctm = this.svg.getScreenCTM();
      return ctm ? pt.matrixTransform(ctm.inverse()) : { x: 0, y: 0 };
    }

    zoomAt(p, factor) {
      const vb = this.vb;
      const w = clamp(vb.w * factor, 20, 1e6);
      factor = w / vb.w;
      vb.x = p.x - (p.x - vb.x) * factor;
      vb.y = p.y - (p.y - vb.y) * factor;
      vb.w = w;
      vb.h *= factor;
      this.apply();
    }

    zoom(factor) {
      this.zoomAt({ x: this.vb.x + this.vb.w / 2, y: this.vb.y + this.vb.h / 2 }, factor);
    }

    fit(bounds) {
      if (bounds) this.bounds = bounds;
      const b = this.bounds;
      if (!b) return;
      const pad = Math.max(b.w, b.h) * 0.04 + 10;
      this.vb = { x: b.x - pad, y: b.y - pad, w: b.w + 2 * pad, h: b.h + 2 * pad };
      this.apply();
    }

    apply() {
      const { x, y, w, h } = this.vb;
      this.svg.setAttribute('viewBox', `${x} ${y} ${w} ${h}`);
      if (this.onChange) this.onChange();
    }
  }

  /* ---------- explorer ---------- */

  class Explorer {
    constructor(root, cfg) {
      this.root = root;
      this.cfg = cfg;
      this.s = cfg.strings || {};
      this.tab = ['floorplan', 'racks', 'cables'].includes(cfg.tab) ? cfg.tab : 'floorplan';
      this.colorMode = 'util';        // floor plan: util | power | status | role
      this.rackColorMode = 'role';    // rack view: role | power | airflow | status
      this.face = 'front';
      this.cableMode = 'selection'; // off | selection | all
      this.cableType = '';
      this.roleFilter = '';
      this.search = '';
      this.selectedRacks = new Set();
      this.selection = null;          // {kind: 'rack'|'device'|'cable', id}
      this.views = {};
      this.buildShell();
      this.load();
    }

    t(key, params) {
      let text = this.s[key] || key;
      for (const [k, v] of Object.entries(params || {})) text = text.replace('{' + k + '}', v);
      return text;
    }

    /* ----- data ----- */

    async load() {
      this.canvas.replaceChildren(html('div', { class: 'vx-empty', text: this.t('Loading…') }));
      try {
        const resp = await fetch(`${this.cfg.data_url}?floorplan=${this.cfg.floorplan}`, {
          credentials: 'same-origin', headers: { Accept: 'application/json' },
        });
        if (!resp.ok) {
          let detail = null;
          try { detail = await resp.json(); } catch (e) { /* not JSON */ }
          const err = new Error(detail && detail.error ? detail.error : resp.status + ' ' + resp.statusText);
          err.traceback = detail && detail.traceback;
          throw err;
        }
        this.data = await resp.json();
      } catch (err) {
        this.canvas.replaceChildren(html('div', { class: 'vx-error' }, [
          html('div', { class: 'text-danger fw-bold', text: String(err) }),
          err.traceback ? html('pre', { class: 'vx-traceback', text: err.traceback }) : null,
        ]));
        return;
      }
      this.index();
      this.buildControls();
      this.render();
    }

    index() {
      const d = this.data;
      this.rackById = new Map(d.racks.map((r) => [r.id, r]));
      this.devById = new Map(d.devices.map((x) => [x.id, x]));
      this.devicesByRack = new Map();
      for (const dev of d.devices) {
        if (!dev.rack_id) continue;
        if (!this.devicesByRack.has(dev.rack_id)) this.devicesByRack.set(dev.rack_id, []);
        this.devicesByRack.get(dev.rack_id).push(dev);
      }
      this.cableById = new Map(d.cables.map((c) => [c.id, c]));
      // device id -> [{cable, local: [ports], remote: [terms]}]
      this.cablesByDevice = new Map();
      for (const cable of d.cables) {
        for (const [side, other] of [['a', 'b'], ['b', 'a']]) {
          const byDev = new Map();
          for (const term of cable[side]) {
            if (!term.device_id) continue;
            if (!byDev.has(term.device_id)) byDev.set(term.device_id, []);
            byDev.get(term.device_id).push(term);
          }
          for (const [devId, local] of byDev) {
            if (!this.cablesByDevice.has(devId)) this.cablesByDevice.set(devId, []);
            this.cablesByDevice.get(devId).push({ cable, local, remote: cable[other] });
          }
        }
      }
      this.maxRackPower = Math.max(0, ...d.racks.map((r) => r.power));
      this.maxDevicePower = Math.max(0, ...d.devices.map((x) => x.power || 0));
    }

    /** Racks connected to the given devices: Map rackId -> cable count. */
    connectedRacks(deviceIds, excludeRack) {
      const result = new Map();
      for (const id of deviceIds) {
        for (const conn of this.cablesByDevice.get(id) || []) {
          const seen = new Set();
          for (const term of conn.remote) {
            const dev = this.devById.get(term.device_id);
            const rackId = dev && dev.rack_id;
            if (!rackId || rackId === excludeRack || seen.has(rackId)) continue;
            seen.add(rackId);
            result.set(rackId, (result.get(rackId) || 0) + 1);
          }
        }
      }
      return result;
    }

    matches(dev) {
      if (!this.search) return true;
      const q = this.search;
      return [dev.name, dev.model, dev.role].some((v) => v && v.toLowerCase().includes(q));
    }

    rackMatches(rack) {
      if (!this.search) return true;
      if (rack.name.toLowerCase().includes(this.search)) return true;
      return (this.devicesByRack.get(rack.id) || []).some((d) => this.matches(d));
    }

    /* ----- shell ----- */

    buildShell() {
      const tabs = [['floorplan', 'mdi-floor-plan', 'Floor plan'], ['racks', 'mdi-server', 'Racks'], ['cables', 'mdi-sitemap', 'Cables']];
      this.tabButtons = {};
      const tabGroup = html('div', { class: 'btn-group btn-group-sm', role: 'group' }, tabs.map(([key, icon, label]) => {
        const btn = html('button', {
          type: 'button', class: 'btn vx-btn vx-tab', onclick: () => this.setTab(key),
        }, [html('i', { class: 'mdi ' + icon }), ' ' + this.t(label)]);
        this.tabButtons[key] = btn;
        return btn;
      }));
      this.controls = html('div', { class: 'vx-controls' });
      this.searchInput = html('input', {
        type: 'search', class: 'form-control form-control-sm vx-search', placeholder: this.t('Search…'),
        oninput: (e) => { this.search = e.target.value.trim().toLowerCase(); this.render(); },
      });
      const tool = (icon, title, fn) => html('button', {
        type: 'button', class: 'btn btn-sm vx-btn', title: this.t(title), 'aria-label': this.t(title), onclick: fn,
      }, html('i', { class: 'mdi ' + icon }));
      const tools = html('div', { class: 'btn-group btn-group-sm' }, [
        tool('mdi-magnify-minus-outline', 'Zoom out', () => this.pz && this.pz.zoom(1.25)),
        tool('mdi-fit-to-screen-outline', 'Fit to screen', () => this.pz && this.pz.fit()),
        tool('mdi-magnify-plus-outline', 'Zoom in', () => this.pz && this.pz.zoom(0.8)),
        tool('mdi-download', 'Export SVG', () => this.exportSvg()),
        tool('mdi-fullscreen', 'Fullscreen', () => {
          if (document.fullscreenElement) document.exitFullscreen();
          else this.root.requestFullscreen && this.root.requestFullscreen();
        }),
      ]);
      const toolbar = html('div', { class: 'vx-toolbar' }, [tabGroup, this.controls, html('div', { class: 'vx-spacer' }), this.searchInput, tools]);

      this.canvas = html('div', { class: 'vx-canvas' });
      this.legend = html('div', { class: 'vx-legend' });
      this.hint = html('div', { class: 'vx-hint', text: this.t('Shift+click: select several racks · Wheel: zoom · Drag: pan') });
      this.panel = html('div', { class: 'vx-panel' });
      this.status = html('div', { class: 'vx-status' });
      const stage = html('div', { class: 'vx-stage' }, [this.canvas, this.legend, this.hint]);
      this.root.replaceChildren(toolbar, html('div', { class: 'vx-body' }, [stage, this.panel]), this.status);
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape' && !e.target.closest('input, select, textarea')) this.select(null);
      });
    }

    setTab(tab) {
      this.tab = tab;
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tab);
      window.history.replaceState(null, '', url);
      const hidden = document.querySelector('.vx-tab-input');
      if (hidden) hidden.value = tab;
      this.buildControls();
      this.render();
    }

    buildControls() {
      for (const [key, btn] of Object.entries(this.tabButtons)) btn.classList.toggle('active', key === this.tab);
      const select = (value, options, onchange) => html('select', {
        class: 'form-select form-select-sm vx-select', onchange: (e) => { onchange(e.target.value); this.render(); },
      }, options.map(([v, label]) => html('option', { value: v, selected: v === value, text: label })));
      const items = [];
      if (this.tab === 'floorplan') {
        items.push(html('span', { class: 'vx-label', text: this.t('Color by') }), select(this.colorMode, [
          ['util', this.t('RU utilization')], ['power', this.t('Power draw')],
          ['status', this.t('Status')], ['role', this.t('Role')],
        ], (v) => { this.colorMode = v; }));
      } else if (this.tab === 'racks') {
        items.push(
          html('span', { class: 'vx-label', text: this.t('Color by') }),
          select(this.rackColorMode, [
            ['role', this.t('Role')], ['power', this.t('Power draw')],
            ['airflow', this.t('Airflow')], ['status', this.t('Status')],
          ], (v) => { this.rackColorMode = v; }),
          select(this.face, [['front', this.t('Front')], ['rear', this.t('Rear')], ['both', this.t('Both')]],
            (v) => { this.face = v; }),
          html('span', { class: 'vx-label', text: this.t('Cables') }),
          select(this.cableMode, [
            ['selection', this.t('Selected device')], ['all', this.t('All (bundled)')], ['off', this.t('None')],
          ], (v) => { this.cableMode = v; }),
        );
      } else {
        const types = new Map(this.data.cables.filter((c) => c.type).map((c) => [c.type, c.type_label]));
        const roles = [...new Set(this.data.devices.map((d) => d.role).filter(Boolean))].sort(naturalCompare);
        items.push(
          select(this.cableType, [['', this.t('All cable types')], ...[...types].sort((a, b) => naturalCompare(a[1], b[1]))],
            (v) => { this.cableType = v; }),
          select(this.roleFilter, [['', this.t('All roles')], ...roles.map((r) => [r, r])],
            (v) => { this.roleFilter = v; }),
        );
      }
      if (this.selectedRacks.size && this.tab !== 'floorplan') {
        items.push(html('button', {
          type: 'button', class: 'btn btn-sm vx-btn active', title: this.t('Clear selection'),
          onclick: () => { this.selectedRacks.clear(); this.buildControls(); this.render(); },
        }, [this.t('{n} racks', { n: this.selectedRacks.size }), ' ', html('i', { class: 'mdi mdi-close' })]));
      }
      this.controls.replaceChildren(...items);
    }

    checkbox(label, checked, onchange) {
      return html('label', { class: 'vx-check' }, [
        html('input', {
          type: 'checkbox', class: 'form-check-input', checked,
          onchange: (e) => { onchange(e.target.checked); this.render(); },
        }),
        ' ' + label,
      ]);
    }

    select(sel) {
      this.selection = sel;
      this.render();
    }

    render() {
      if (!this.data) return;
      this.hint.hidden = this.tab !== 'floorplan';
      if (this.tab === 'floorplan') this.renderFloorplan();
      else if (this.tab === 'racks') this.renderRacks();
      else this.renderTopology();
      this.renderPanel();
      this.renderStatus();
    }

    /** Re-use the SVG + pan/zoom of a tab so the viewport survives re-rendering. */
    stageSvg(key) {
      let view = this.views[key];
      if (!view) {
        const el = svg('svg', { class: 'vx-svg', xmlns: NS });
        view = { svg: el, pz: new PanZoom(el), fitted: false };
        el.addEventListener('click', () => {
          if (view.pz.moved) return;
          if (key === 'floorplan') this.selectedRacks.clear();
          this.select(null);
        });
        this.views[key] = view;
      }
      if (this.canvas.firstChild !== view.svg) this.canvas.replaceChildren(view.svg);
      view.svg.replaceChildren();
      this.pz = view.pz;
      return view;
    }

    finishStage(view, bounds) {
      view.pz.bounds = bounds;
      if (!view.fitted || view.boundsKey !== JSON.stringify(bounds)) {
        view.fitted = true;
        view.boundsKey = JSON.stringify(bounds);
        requestAnimationFrame(() => view.pz.fit(bounds));
      } else {
        view.pz.apply();
      }
    }

    onClick(fn) {
      return (e) => {
        if (this.pz && this.pz.moved) return;
        e.stopPropagation();
        fn(e);
      };
    }

    /* ----- floor plan tab ----- */

    cssVar(name, fallback) {
      return getComputedStyle(this.root).getPropertyValue(name).trim() || fallback;
    }

    /** Floor, grid, border, background image and room dimensions – as in the designer. */
    drawFloor(root, fp) {
      const defs = svg('defs', {}, root);
      const pattern = svg('pattern', { id: 'vx-grid', width: fp.grid_size, height: fp.grid_size, patternUnits: 'userSpaceOnUse' }, defs);
      svg('path', {
        d: `M ${fp.grid_size} 0 L 0 0 0 ${fp.grid_size}`, fill: 'none',
        stroke: this.cssVar('--vx-grid', '#e2e8f0'), 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke',
      }, pattern);
      svg('rect', { x: 0, y: 0, width: fp.width, height: fp.depth, fill: this.cssVar('--vx-floor', '#fff') }, root);
      if (fp.background) {
        svg('image', {
          href: fp.background, x: 0, y: 0, width: fp.width, height: fp.depth,
          opacity: fp.background_opacity, preserveAspectRatio: 'none',
        }, root);
      }
      svg('rect', { x: 0, y: 0, width: fp.width, height: fp.depth, fill: 'url(#vx-grid)' }, root);
      svg('rect', {
        x: 0, y: 0, width: fp.width, height: fp.depth, fill: 'none',
        stroke: this.cssVar('--vx-wall', '#334155'), 'stroke-width': 4, 'vector-effect': 'non-scaling-stroke',
      }, root);
      const fs = clamp(Math.max(fp.width, fp.depth) * 0.025, 10, 200);
      const muted = this.cssVar('--vx-muted', '#6c757d');
      svg('text', { x: fp.width / 2, y: -fs * 0.6, 'font-size': fs, fill: muted, text: fmt(fp.width / 100) + ' m' }, root);
      svg('text', {
        x: 0, y: 0, 'font-size': fs, fill: muted, text: fmt(fp.depth / 100) + ' m',
        transform: `translate(${-fs * 0.6} ${fp.depth / 2}) rotate(-90)`,
      }, root);
    }

    /** Draw a floor plan item like the designer does; opts override fill/text for racks. */
    drawShape(root, item, opts) {
      opts = opts || {};
      const { x, y, w, h } = item;
      const cx = x + w / 2, cy = y + h / 2;
      const color = opts.fill || item.color || ITEM_COLORS[item.type] || '#94a3b8';
      const g = svg('g', {
        class: opts.className || 'vx-shape',
        transform: item.rotation ? `rotate(${item.rotation} ${cx} ${cy})` : null,
        onclick: opts.onclick,
      }, root);
      const base = { x, y, width: w, height: h, 'vector-effect': 'non-scaling-stroke' };
      const type = opts.fill ? 'rack' : item.type;
      switch (type) {
        case 'area':
          svg('rect', { ...base, fill: color, 'fill-opacity': 0.12, stroke: color, 'stroke-width': 2, 'stroke-dasharray': '8 4', rx: 4 }, g);
          break;
        case 'wall':
          svg('rect', { ...base, fill: color, stroke: color, 'stroke-width': 1 }, g);
          break;
        case 'door':
          svg('rect', { ...base, fill: color, stroke: color, 'stroke-width': 1 }, g);
          svg('path', {
            d: `M ${x + w} ${y} A ${w} ${w} 0 0 0 ${x} ${y - w} L ${x} ${y}`, fill: color, 'fill-opacity': 0.08,
            stroke: color, 'stroke-width': 1, 'stroke-dasharray': '4 3', 'vector-effect': 'non-scaling-stroke',
          }, g);
          break;
        case 'window':
          svg('rect', { ...base, fill: this.cssVar('--vx-floor', '#fff'), stroke: color, 'stroke-width': 2 }, g);
          svg('line', { x1: x, y1: cy, x2: x + w, y2: cy, stroke: color, 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }, g);
          break;
        case 'column':
          svg('rect', { ...base, fill: color, 'fill-opacity': 0.35, stroke: color, 'stroke-width': 2 }, g);
          svg('path', { d: `M ${x} ${y} L ${x + w} ${y + h} M ${x + w} ${y} L ${x} ${y + h}`, stroke: color, 'stroke-width': 1, 'vector-effect': 'non-scaling-stroke' }, g);
          break;
        case 'label':
          break;
        default:
          svg('rect', { ...base, fill: color, 'fill-opacity': 0.85, stroke: shade(color), 'stroke-width': 2, rx: 2 }, g);
          if (type === 'rack') {
            const fh = Math.min(h * 0.12, 10);
            svg('rect', { x, y: y + h - fh, width: w, height: fh, fill: shade(color) }, g);
          }
          if (type === 'cooling' || type === 'power') {
            const fsym = Math.min(w, h) * 0.45;
            svg('text', { x: cx, y: y + fsym * 0.6, 'font-size': fsym, fill: '#ffffff', text: type === 'cooling' ? '❄' : '⚡' }, g);
          }
      }
      if (opts.outline) {
        svg('rect', { ...base, x: x - 4, y: y - 4, width: w + 8, height: h + 8, rx: 4, fill: 'none', stroke: opts.outline, 'stroke-width': 4 }, g);
      }

      const text = opts.text !== undefined ? opts.text : item.label;
      if (text) {
        const onShape = ['rack', 'device', 'cooling', 'power'].includes(type);
        const fs = type === 'label'
          ? Math.max(8, h * 0.6)
          : clamp(Math.min(h * 0.3, (w * 1.6) / Math.max(text.length, 3)), 6, 60);
        const showSub = opts.sub && h >= fs * 2.4;
        const ty = type === 'area' ? y + fs * 1.2 : (type === 'cooling' || type === 'power') ? y + h - fs * 0.6 : cy - (showSub ? fs * 0.45 : 0);
        const tx = type === 'area' ? x + fs * 0.5 : cx;
        const fill = onShape ? textColor(color) : (type === 'label' ? (item.color || this.cssVar('--vx-text', '#0f172a')) : shade(color));
        const rot = ((item.rotation || 0) % 360 + 360) % 360;
        const flip = rot > 90 && rot <= 270 ? `rotate(180 ${cx} ${cy})` : null;
        const tg = svg('g', { transform: flip }, g);
        svg('text', {
          x: tx, y: ty, 'font-size': fs, 'font-weight': 600, fill, text,
          'text-anchor': type === 'area' ? 'start' : 'middle', style: type === 'area' ? 'text-anchor:start' : null,
        }, tg);
        if (showSub) svg('text', { x: tx, y: ty + fs * 1.1, 'font-size': fs * 0.8, fill, opacity: 0.9, text: opts.sub }, tg);
      }
      return g;
    }


    rackFill(rack) {
      switch (this.colorMode) {
        case 'power':
          return this.maxRackPower ? gradient(POWER_STOPS, rack.power / this.maxRackPower) : '#64748b';
        case 'status':
          return COLOR_NAMES[rack.status_color] || rack.status_color || '#64748b';
        case 'role':
          return rack.role_color || '#64748b';
        default:
          return gradient(UTIL_STOPS, rack.u_height ? rack.used_u / rack.u_height : 0);
      }
    }

    renderFloorplan() {
      const view = this.stageSvg('floorplan');
      const root = view.svg;
      const fp = this.data.floorplan;
      this.drawFloor(root, fp);

      // Highlight state
      const sel = this.selection;
      let focusDevices = [];
      if (sel && sel.kind === 'device') focusDevices = [sel.id];
      else if (sel && sel.kind === 'rack') focusDevices = (this.devicesByRack.get(sel.id) || []).map((d) => d.id);
      const focusRack = sel && sel.kind === 'rack' ? sel.id
        : sel && sel.kind === 'device' ? (this.devById.get(sel.id) || {}).rack_id : null;
      const connected = focusDevices.length ? this.connectedRacks(focusDevices, focusRack) : new Map();
      const anySelected = this.selectedRacks.size > 0 || connected.size > 0 || focusRack;

      const centers = new Map();
      const items = this.data.items.map((it, idx) => [it, idx]).sort((a, b) => a[0].z - b[0].z || a[1] - b[1]).map((p) => p[0]);
      for (const item of items) {
        const rack = item.rack_id ? this.rackById.get(item.rack_id) : null;
        if (!rack) {
          this.drawShape(root, item);
          continue;
        }
        centers.set(rack.id, { x: item.x + item.w / 2, y: item.y + item.h / 2 });
        const isFocus = rack.id === focusRack;
        const isSel = this.selectedRacks.has(rack.id);
        const isConn = connected.has(rack.id);
        const dim = (this.search && !this.rackMatches(rack)) || (anySelected && !isFocus && !isSel && !isConn);
        const pct = Math.round(100 * rack.used_u / (rack.u_height || 1));
        const g = this.drawShape(root, item, {
          fill: isConn ? HIGHLIGHT : this.rackFill(rack),
          text: item.label || rack.name,
          sub: this.colorMode === 'power' ? formatPower(rack.power) : `${pct} %`,
          outline: isFocus || isSel ? ACCENT : null,
          className: 'vx-rack' + (dim ? ' vx-dim' : ''),
          onclick: this.onClick((e) => this.clickRack(rack, e.shiftKey || e.ctrlKey || e.metaKey)),
        });
        svg('title', { text: `${rack.name} – ${pct} % · ${formatPower(rack.power)}` }, g);
      }

      // Connection arcs
      const from = focusRack && centers.get(focusRack);
      if (from) {
        for (const [rackId, count] of connected) {
          const to = centers.get(rackId);
          if (!to) continue;
          const mx = (from.x + to.x) / 2, my = (from.y + to.y) / 2;
          const dist = Math.hypot(to.x - from.x, to.y - from.y);
          const nx = -(to.y - from.y) / (dist || 1), ny = (to.x - from.x) / (dist || 1);
          const bend = dist * 0.25;
          svg('path', {
            d: `M${from.x},${from.y} Q${mx + nx * bend},${my + ny * bend} ${to.x},${to.y}`,
            class: 'vx-arc', 'stroke-width': clamp(2 + count, 3, 10),
          }, root);
          svg('circle', { cx: to.x, cy: to.y, r: 8, class: 'vx-arc-end' }, root);
        }
        svg('circle', { cx: from.x, cy: from.y, r: 10, class: 'vx-arc-start' }, root);
      }

      this.renderFloorplanLegend(connected, sel);
      this.finishStage(view, { x: 0, y: 0, w: fp.width, h: fp.depth });
    }

    renderFloorplanLegend(connected, sel) {
      const parts = [];
      if (connected.size && sel) {
        const name = sel.kind === 'device' ? this.devById.get(sel.id).name : this.rackById.get(sel.id).name;
        parts.push(html('div', { class: 'vx-legend-title', text: this.t('Connections') }),
          html('div', { class: 'vx-legend-row' }, [
            html('span', { class: 'vx-dot', style: `background:${HIGHLIGHT}` }),
            this.t('Connected to {name}', { name }), ' ',
            html('span', { class: 'text-muted', text: `(${this.t('{n} racks', { n: connected.size })})` }),
          ]));
      }
      if (this.colorMode === 'util') {
        parts.push(html('div', { class: 'vx-legend-title', text: this.t('RU utilization') }),
          this.gradientBar(UTIL_STOPS, '0 %', '100 %'));
      } else if (this.colorMode === 'power') {
        parts.push(html('div', { class: 'vx-legend-title', text: this.t('Power draw') }),
          this.maxRackPower ? this.gradientBar(POWER_STOPS, '0 W', formatPower(this.maxRackPower))
            : html('div', { class: 'text-muted', text: this.t('No data') }));
      } else {
        const key = this.colorMode === 'status' ? 'status_label' : 'role';
        const entries = new Map();
        for (const r of this.data.racks) {
          entries.set(r[key] || '—', this.colorMode === 'status'
            ? COLOR_NAMES[r.status_color] || r.status_color : r.role_color || '#64748b');
        }
        parts.push(html('div', { class: 'vx-legend-title', text: this.t(this.colorMode === 'status' ? 'Status' : 'Role') }),
          this.swatches([...entries]));
      }
      this.legend.replaceChildren(...parts);
    }

    gradientBar(stops, lo, hi) {
      return html('div', {}, [
        html('div', { class: 'vx-gradient', style: `background:linear-gradient(90deg,${stops.join(',')})` }),
        html('div', { class: 'vx-gradient-labels' }, [html('span', { text: lo }), html('span', { text: hi })]),
      ]);
    }

    swatches(entries) {
      return html('div', { class: 'vx-swatches' }, entries.map(([label, color]) =>
        html('span', { class: 'vx-legend-row' }, [html('span', { class: 'vx-dot', style: `background:${color}` }), label])));
    }

    clickRack(rack, additive) {
      if (additive) {
        if (this.selectedRacks.has(rack.id)) this.selectedRacks.delete(rack.id);
        else this.selectedRacks.add(rack.id);
      } else {
        this.selectedRacks = new Set([rack.id]);
      }
      this.select({ kind: 'rack', id: rack.id });
    }

    /* ----- rack elevations ----- */

    deviceFill(dev, mode) {
      switch (mode) {
        case 'power':
          return this.maxDevicePower && dev.power ? gradient(POWER_STOPS, dev.power / this.maxDevicePower) : '#475569';
        case 'airflow':
          return (AIRFLOW[dev.airflow] || ['#475569'])[0];
        case 'status':
          return COLOR_NAMES[dev.status_color] || dev.status_color || '#64748b';
        default:
          return dev.role_color || '#64748b';
      }
    }

    /**
     * Draw one rack elevation at (x, y). Returns Map deviceId -> {x, y, w, h}
     * of the drawn device boxes (in parent coordinates).
     */
    drawElevation(parent, rack, x, y, opts) {
      const { face, unitH, width, mode, highlight, onDevice } = opts;
      const g = svg('g', { class: 'vx-elevation' }, parent);
      const numW = 26;
      const bodyX = x + numW;
      const bodyW = width - numW;
      const units = rack.u_height;
      const start = rack.starting_unit || 1;
      const rowIndex = (u) => (rack.desc_units ? u - start : start + units - 1 - u);
      svg('text', { x: bodyX + bodyW / 2, y: y - 22, class: 'vx-elev-title', text: rack.name }, g);
      svg('text', { x: bodyX + bodyW / 2, y: y - 8, class: 'vx-elev-sub', text: this.t(face === 'rear' ? 'Rear' : 'Front') }, g);
      svg('rect', { x: bodyX - 3, y: y - 3, width: bodyW + 6, height: units * unitH + 6, rx: 3, class: 'vx-elev-frame' }, g);
      for (let i = 0; i < units; i++) {
        const u = rack.desc_units ? start + i : start + units - 1 - i;
        svg('rect', { x: bodyX, y: y + i * unitH, width: bodyW, height: unitH, class: 'vx-elev-slot' }, g);
        svg('text', {
          x: x + numW - 6, y: y + i * unitH + unitH / 2, class: 'vx-elev-num',
          'font-size': clamp(unitH * 0.6, 6, 11), text: u,
        }, g);
      }
      const boxes = new Map();
      const devices = (this.devicesByRack.get(rack.id) || []).filter((d) => d.position !== null && !d.parent_id);
      for (const dev of devices) {
        const onFace = dev.face === face || (!dev.face && face === 'front');
        if (!onFace && !dev.full_depth) continue;
        const h = Math.max(dev.u_height, 0.5);
        const topUnit = rack.desc_units ? dev.position : dev.position + Math.ceil(h) - 1;
        const dy = y + rowIndex(Math.floor(topUnit)) * unitH;
        const dh = h * unitH;
        const fill = this.deviceFill(dev, mode);
        const isSel = highlight === dev.id;
        const dim = (this.search && !this.matches(dev)) || (!onFace && dev.full_depth);
        const dg = svg('g', {
          class: 'vx-device' + (dim ? ' vx-dim' : '') + (isSel ? ' vx-selected' : ''),
          onclick: this.onClick(() => onDevice(dev)),
        }, g);
        svg('title', { text: `${dev.name}\n${dev.manufacturer} ${dev.model}\nU${dev.position}` }, dg);
        svg('rect', {
          x: bodyX + 1, y: dy + 1, width: bodyW - 2, height: dh - 2, rx: 2, fill,
          stroke: isSel ? ACCENT : 'rgba(0,0,0,.3)', 'stroke-width': isSel ? 3 : 1,
          'fill-opacity': onFace ? 1 : 0.35,
        }, dg);
        if (unitH * h >= 8) {
          svg('text', {
            x: bodyX + bodyW / 2, y: dy + dh / 2, class: 'vx-device-label', fill: textColor(fill),
            'font-size': clamp(unitH * 0.6, 6, 11), text: truncate(dev.name, Math.floor(bodyW / 6)),
          }, dg);
        }
        boxes.set(dev.id, { x: bodyX, y: dy, w: bodyW, h: dh });
      }
      return boxes;
    }

    racksInScope() {
      const racks = this.selectedRacks.size
        ? [...this.selectedRacks].map((id) => this.rackById.get(id)).filter(Boolean)
        : [...this.data.racks];
      return racks.sort((a, b) => naturalCompare(a.name, b.name));
    }

    renderRacks() {
      const view = this.stageSvg('racks');
      const root = view.svg;
      const racks = this.racksInScope();
      if (!racks.length) {
        this.legend.replaceChildren();
        svg('text', { x: 0, y: 0, class: 'vx-empty-text', text: this.t('No racks on this floor plan.') }, root);
        this.finishStage(view, { x: -300, y: -100, w: 600, h: 200 });
        return;
      }
      const unitH = 14, width = 200;
      const cablesOn = this.cableMode !== 'off';
      const gap = cablesOn ? 170 : 110, faceGap = cablesOn ? 90 : 30;
      const faces = this.face === 'both' ? ['front', 'rear'] : [this.face];
      const sel = this.selection;
      const highlight = sel && sel.kind === 'device' ? sel.id : null;
      const positions = new Map(); // device id -> box (first face drawn wins)
      const elevations = [];
      let x = 0, maxH = 0;
      for (const rack of racks) {
        faces.forEach((face, fi) => {
          const boxes = this.drawElevation(root, rack, x, 0, {
            face, unitH, width, mode: this.rackColorMode, highlight,
            onDevice: (dev) => this.select({ kind: 'device', id: dev.id }),
          });
          for (const [id, box] of boxes) if (!positions.has(id)) positions.set(id, { ...box, rack: rack.id });
          maxH = Math.max(maxH, rack.u_height * unitH);
          const step = faces.length > 1 && fi === 0 ? faceGap : gap;
          elevations.push({ x: x + 26, right: x + width, gap: step });
          x += width + step;
        });
      }
      if (cablesOn) this.drawRackCables(root, positions, elevations, highlight, sel);

      this.renderRackLegend();
      this.finishStage(view, { x: -10, y: -60, w: x - gap + 40, h: maxH + 80 });
    }

    /**
     * Cables between devices of the elevations, bundled per device pair and
     * routed in vertical lanes right of each elevation so they do not cross
     * the devices. In "selection" mode only the selected device's cables show.
     */
    drawRackCables(root, positions, elevations, highlight, sel) {
      const layer = svg('g', { class: 'vx-cable-layer' }, root);
      const selCable = sel && sel.kind === 'cable' ? this.cableById.get(sel.id) : null;
      const bundles = new Map();
      for (const cable of this.data.cables) {
        const ta = cable.a.find((t) => positions.has(t.device_id));
        const tb = cable.b.find((t) => positions.has(t.device_id));
        if (!ta || !tb || ta.device_id === tb.device_id) continue;
        const involved = [ta.device_id, tb.device_id];
        if (this.cableMode === 'selection') {
          const show = (highlight && involved.includes(highlight))
            || (selCable && selCable.id === cable.id);
          if (!show) continue;
        }
        const [a, b] = ta.device_id < tb.device_id ? [ta.device_id, tb.device_id] : [tb.device_id, ta.device_id];
        const key = a + '-' + b;
        if (!bundles.has(key)) bundles.set(key, { a, b, cables: [] });
        bundles.get(key).cables.push(cable);
      }

      // Group bundles by the elevation whose gutter they use, then assign lanes
      const elevOf = (box) => elevations.find((e) => box.x >= e.x - 1 && box.x <= e.right) || elevations[0];
      const gutters = new Map();
      for (const bundle of bundles.values()) {
        let pa = positions.get(bundle.a), pb = positions.get(bundle.b);
        if (pb.x < pa.x) [pa, pb] = [pb, pa];
        bundle.pa = pa;
        bundle.pb = pb;
        bundle.same = pa.x === pb.x;
        bundle.y1 = pa.y + pa.h / 2;
        bundle.y2 = pb.y + pb.h / 2;
        bundle.top = Math.min(bundle.y1, bundle.y2);
        bundle.bottom = Math.max(bundle.y1, bundle.y2);
        const elev = elevOf(pa);
        if (!gutters.has(elev)) gutters.set(elev, []);
        gutters.get(elev).push(bundle);
      }
      for (const [elev, list] of gutters) {
        // Short in-rack connections innermost, then longer ones, then cross-rack ones
        list.sort((p, q) => (p.same === q.same ? (p.bottom - p.top) - (q.bottom - q.top) : p.same ? -1 : 1));
        const lanes = [];
        for (const bundle of list) {
          let lane = lanes.findIndex((used) => used.every(([t, b]) => bundle.top > b + 3 || bundle.bottom < t - 3));
          if (lane < 0) { lane = lanes.length; lanes.push([]); }
          lanes[lane].push([bundle.top, bundle.bottom]);
          bundle.lane = lane;
        }
        const spacing = Math.min(7, (elev.gap - 24) / Math.max(1, lanes.length));
        for (const bundle of list) {
          const { pa, pb } = bundle;
          const laneX = elev.right + 10 + bundle.lane * spacing;
          const d = bundle.same
            ? `M${pa.x + pa.w},${bundle.y1} H${laneX} V${bundle.y2} H${pb.x + pb.w}`
            : `M${pa.x + pa.w},${bundle.y1} H${laneX} V${bundle.y2} H${pb.x}`;
          const count = bundle.cables.length;
          const colors = new Set(bundle.cables.map(cableColor));
          const active = (highlight && (bundle.a === highlight || bundle.b === highlight))
            || (selCable && bundle.cables.includes(selCable));
          const g = svg('g', {
            class: 'vx-cable' + (active ? ' vx-cable-sel' : '') + (count === 1 && bundle.cables[0].status === 'planned' ? ' vx-planned' : ''),
            onclick: this.onClick(() => this.select(count === 1
              ? { kind: 'cable', id: bundle.cables[0].id }
              : { kind: 'device', id: highlight === bundle.a ? bundle.b : bundle.a })),
          }, layer);
          const names = `${this.devById.get(bundle.a).name} ↔ ${this.devById.get(bundle.b).name}`;
          svg('title', { text: `${names}\n${bundle.cables.map((c) => c.label).join(', ')}` }, g);
          svg('path', { d, class: 'vx-cable-hit' }, g);
          svg('path', {
            d, class: 'vx-cable-line', stroke: colors.size === 1 ? [...colors][0] : '#94a3b8',
            'stroke-width': Math.min(1.5 + (count - 1) * 0.8, 6),
          }, g);
          for (const [px, py] of [[pa.x + pa.w, bundle.y1], [bundle.same ? pb.x + pb.w : pb.x, bundle.y2]]) {
            svg('circle', { cx: px, cy: py, r: 2.5, class: 'vx-cable-end', fill: colors.size === 1 ? [...colors][0] : '#94a3b8' }, g);
          }
          if (count > 1) {
            const lx = laneX, ly = (bundle.y1 + bundle.y2) / 2;
            svg('rect', { x: lx - 8, y: ly - 7, width: 16, height: 14, rx: 7, class: 'vx-bundle-badge' }, g);
            svg('text', { x: lx, y: ly, class: 'vx-bundle-count', text: count }, g);
          }
        }
      }
      return bundles.size;
    }

    renderRackLegend() {
      const parts = [];
      if (this.rackColorMode === 'power') {
        parts.push(html('div', { class: 'vx-legend-title', text: this.t('Power draw') }),
          this.maxDevicePower ? this.gradientBar(POWER_STOPS, '0 W', formatPower(this.maxDevicePower))
            : html('div', { class: 'text-muted', text: this.t('No data') }));
      } else if (this.rackColorMode === 'airflow') {
        const seen = new Map();
        for (const [color, label] of Object.values(AIRFLOW)) seen.set(label, color);
        parts.push(html('div', { class: 'vx-legend-title', text: this.t('Airflow') }), this.swatches([...seen]));
      } else {
        const key = this.rackColorMode === 'status' ? 'status_label' : 'role';
        const entries = new Map();
        for (const rack of this.racksInScope()) {
          for (const d of this.devicesByRack.get(rack.id) || []) {
            entries.set(d[key] || '—', this.deviceFill(d, this.rackColorMode));
          }
        }
        parts.push(html('div', { class: 'vx-legend-title', text: this.t(key === 'role' ? 'Role' : 'Status') }),
          this.swatches([...entries].slice(0, 12)));
      }
      if (this.cableMode === 'selection' && !(this.selection && ['device', 'cable'].includes(this.selection.kind))) {
        parts.push(html('div', { class: 'vx-legend-title', text: this.t('Cables') }),
          html('div', { class: 'text-muted', text: this.t('Click a device to show its cables.') }));
      } else if (this.cableMode !== 'off') {
        const types = new Map();
        for (const c of this.data.cables) types.set(c.type_label || this.t('Unknown'), cableColor(c));
        if (types.size) parts.push(html('div', { class: 'vx-legend-title', text: this.t('Cables') }), this.swatches([...types].slice(0, 8)));
      }
      this.legend.replaceChildren(...parts);
    }

    /* ----- cable topology ----- */

    renderTopology() {
      const view = this.stageSvg('cables');
      const root = view.svg;

      // Scope: cables touching devices of the selected racks (or all)
      const scopeRacks = this.selectedRacks.size ? this.selectedRacks : null;
      const inScope = (id) => {
        const dev = this.devById.get(id);
        return dev && (!scopeRacks || scopeRacks.has(dev.rack_id));
      };
      const roleOk = (id) => !this.roleFilter || (this.devById.get(id) || {}).role === this.roleFilter;
      const cables = this.data.cables.filter((c) => {
        if (this.cableType && c.type !== this.cableType) return false;
        const ids = [...c.a, ...c.b].map((t) => t.device_id).filter(Boolean);
        return ids.some(inScope) && (!this.roleFilter || ids.some(roleOk));
      });
      if (!cables.length) {
        this.legend.replaceChildren();
        svg('text', { x: 0, y: 0, class: 'vx-empty-text', text: this.t('No cables found.') }, root);
        this.finishStage(view, { x: -300, y: -100, w: 600, h: 200 });
        return;
      }

      // Nodes, ports and edges
      const nodes = new Map();
      const node = (id) => {
        if (!nodes.has(id)) {
          const dev = this.devById.get(id) || { id, name: this.t('Unknown'), role: '' };
          nodes.set(id, { dev, ports: new Map(), neighbors: new Set(), layer: null, order: 0 });
        }
        return nodes.get(id);
      };
      const edges = [];
      for (const cable of cables) {
        const a = cable.a.find((t) => t.device_id), b = cable.b.find((t) => t.device_id);
        if (!a || !b) continue;
        const na = node(a.device_id), nb = node(b.device_id);
        if (!na.ports.has(a.name)) na.ports.set(a.name, { name: a.name, peers: [] });
        if (!nb.ports.has(b.name)) nb.ports.set(b.name, { name: b.name, peers: [] });
        na.ports.get(a.name).peers.push(b.device_id);
        nb.ports.get(b.name).peers.push(a.device_id);
        na.neighbors.add(b.device_id);
        nb.neighbors.add(a.device_id);
        edges.push({ cable, a, b });
      }

      // Layering: role tiers where recognisable, BFS for the rest
      const tierOf = (n) => {
        const text = `${n.dev.role || ''} ${n.dev.name || ''}`;
        const i = ROLE_TIERS.findIndex((re) => re.test(n.dev.role || ''));
        return i >= 0 ? i : ROLE_TIERS.findIndex((re) => re.test(text));
      };
      for (const n of nodes.values()) {
        const tier = tierOf(n);
        if (tier >= 0) n.layer = tier * 2;
      }
      if ([...nodes.values()].every((n) => n.layer === null)) {
        const start = [...nodes.values()].sort((a, b) => b.neighbors.size - a.neighbors.size)[0];
        start.layer = 0;
      }
      let changed = true;
      while (changed) {
        changed = false;
        for (const n of nodes.values()) {
          if (n.layer !== null) continue;
          const known = [...n.neighbors].map((id) => nodes.get(id).layer).filter((l) => l !== null);
          if (known.length) { n.layer = Math.max(...known) + 1; changed = true; }
        }
        if (!changed) {
          const rest = [...nodes.values()].find((n) => n.layer === null);
          if (rest) { rest.layer = 0; changed = true; }
        }
      }
      const layerKeys = [...new Set([...nodes.values()].map((n) => n.layer))].sort((a, b) => a - b);
      const layers = layerKeys.map((k) => [...nodes.values()].filter((n) => n.layer === k)
        .sort((a, b) => naturalCompare(a.dev.name, b.dev.name)));
      layers.forEach((list, i) => list.forEach((n, j) => { n.col = i; n.order = j; }));

      // Barycenter ordering to reduce crossings
      for (let pass = 0; pass < 4; pass++) {
        for (const list of layers) {
          for (const n of list) {
            const peers = [...n.neighbors].map((id) => nodes.get(id)).filter((p) => p.col !== n.col);
            n.bary = peers.length ? peers.reduce((s, p) => s + p.order, 0) / peers.length : n.order;
          }
          list.sort((a, b) => a.bary - b.bary).forEach((n, j) => { n.order = j; });
        }
      }

      // Geometry
      const nodeW = 150, headerH = 26, portH = 22, colGap = 260, rowGap = 36;
      let maxY = 0;
      layers.forEach((list, col) => {
        let y = 0;
        for (const n of list) {
          n.ports = new Map([...n.ports].sort((a, b) => {
            const pa = a[1].peers.map((id) => nodes.get(id).order);
            const pb = b[1].peers.map((id) => nodes.get(id).order);
            const ma = pa.length ? Math.min(...pa) : 0, mb = pb.length ? Math.min(...pb) : 0;
            return ma - mb || naturalCompare(a[0], b[0]);
          }));
          n.x = col * (nodeW + colGap);
          n.y = y;
          n.h = headerH + n.ports.size * portH + 8;
          let py = y + headerH + portH / 2;
          for (const port of n.ports.values()) { port.y = py; py += portH; }
          y += n.h + rowGap;
        }
        maxY = Math.max(maxY, y);
      });

      const sel = this.selection;
      const selDevice = sel && sel.kind === 'device' ? sel.id : null;
      const selCable = sel && sel.kind === 'cable' ? sel.id : null;

      // Edges first (below nodes)
      const edgeLayer = svg('g', {}, root);
      const laneCount = new Map();
      for (const { cable, a, b } of edges) {
        const na = nodes.get(a.device_id), nb = nodes.get(b.device_id);
        const pa = na.ports.get(a.name), pb = nb.ports.get(b.name);
        let d;
        if (na.col === nb.col) {
          const x0 = na.x + nodeW;
          const bulge = 30 + Math.abs(pb.y - pa.y) * 0.15;
          d = `M${x0},${pa.y} C${x0 + bulge},${pa.y} ${x0 + bulge},${pb.y} ${x0},${pb.y}`;
        } else {
          const [l, pl, r, pr] = na.col < nb.col ? [na, pa, nb, pb] : [nb, pb, na, pa];
          const x0 = l.x + nodeW, x1 = r.x;
          const key = l.col;
          const lane = laneCount.get(key) || 0;
          laneCount.set(key, lane + 1);
          const mid = x0 + 30 + ((lane * 9) % Math.max(20, x1 - x0 - 60));
          d = `M${x0},${pl.y} H${mid} V${pr.y} H${x1}`;
        }
        const active = cable.id === selCable || (selDevice && (a.device_id === selDevice || b.device_id === selDevice));
        const dim = (selCable || selDevice) && !active;
        const color = cableColor(cable);
        const g = svg('g', {
          class: 'vx-edge' + (dim ? ' vx-dim' : '') + (active ? ' vx-edge-active' : ''),
          onclick: this.onClick(() => this.select({ kind: 'cable', id: cable.id })),
        }, edgeLayer);
        svg('title', { text: `${cable.label}: ${na.dev.name} ${a.name} ↔ ${nb.dev.name} ${b.name}` }, g);
        svg('path', { d, class: 'vx-edge-hit' }, g);
        svg('path', {
          d, stroke: color, class: 'vx-edge-line' + (cable.status === 'planned' ? ' vx-planned' : ''),
        }, g);
      }

      for (const n of nodes.values()) {
        const dim = (this.search && !this.matches(n.dev)) || (selDevice && selDevice !== n.dev.id && !n.neighbors.has(selDevice));
        const g = svg('g', {
          class: 'vx-node' + (dim ? ' vx-dim' : '') + (selDevice === n.dev.id ? ' vx-selected' : '') + (n.dev.external ? ' vx-external' : ''),
          onclick: this.onClick(() => this.select({ kind: 'device', id: n.dev.id })),
        }, root);
        svg('rect', { x: n.x, y: n.y, width: nodeW, height: n.h, rx: 6, class: 'vx-node-box' }, g);
        if (n.dev.role_color) svg('rect', { x: n.x, y: n.y + 6, width: 4, height: n.h - 12, rx: 2, fill: n.dev.role_color }, g);
        svg('text', { x: n.x + nodeW / 2, y: n.y + 17, class: 'vx-node-title', text: truncate(n.dev.name, 20) }, g);
        for (const port of n.ports.values()) {
          svg('rect', { x: n.x + 18, y: port.y - 8, width: nodeW - 36, height: 16, rx: 2, class: 'vx-port' }, g);
          svg('text', { x: n.x + nodeW / 2, y: port.y, class: 'vx-port-label', text: truncate(port.name, 18) }, g);
          svg('circle', { cx: n.x, cy: port.y, r: 2.5, class: 'vx-port-dot' }, g);
          svg('circle', { cx: n.x + nodeW, cy: port.y, r: 2.5, class: 'vx-port-dot' }, g);
        }
      }

      const types = new Map();
      for (const { cable } of edges) types.set(cable.type_label || this.t('Unknown'), cableColor(cable));
      this.legend.replaceChildren(html('div', { class: 'vx-legend-title', text: this.t('Cables') }), this.swatches([...types]));
      this.topoStats = { devices: nodes.size, ports: [...nodes.values()].reduce((s, n) => s + n.ports.size, 0), cables: edges.length };
      this.finishStage(view, { x: -20, y: -20, w: (layers.length - 1) * (nodeW + colGap) + nodeW + 80, h: maxY + 20 });
    }

    /* ----- side panel ----- */

    renderPanel() {
      const sel = this.selection;
      const body = [];
      if (sel && sel.kind === 'rack' && this.rackById.has(sel.id)) body.push(...this.rackPanel(this.rackById.get(sel.id)));
      else if (sel && sel.kind === 'device' && this.devById.has(sel.id)) body.push(...this.devicePanel(this.devById.get(sel.id)));
      else if (sel && sel.kind === 'cable' && this.cableById.has(sel.id)) body.push(...this.cablePanel(this.cableById.get(sel.id)));
      else body.push(html('div', { class: 'vx-panel-empty', text: this.t('Click a rack, device or cable for details.') }));
      this.panel.replaceChildren(...body);
    }

    panelHeader(title, kind, name, url) {
      return html('div', { class: 'vx-panel-head' }, [
        html('div', { class: 'vx-panel-kind', text: this.t(title) }),
        html('div', { class: 'vx-panel-title' }, [
          html('span', { class: 'vx-panel-name', text: name, title: name }),
          html('button', {
            type: 'button', class: 'btn-close btn-sm', 'aria-label': 'Close', onclick: () => this.select(null),
          }),
        ]),
        url ? html('a', { href: url, class: 'vx-link', target: '_blank', rel: 'noopener' }, [
          html('i', { class: 'mdi mdi-open-in-new' }), ' ' + this.t('View in NetBox'),
        ]) : null,
      ]);
    }

    stats(entries) {
      return html('div', { class: 'vx-stats' }, entries.filter(Boolean).map(([value, label, color]) =>
        html('div', { class: 'vx-stat' }, [
          html('div', { class: 'vx-stat-value', style: color ? `color:${color}` : null, text: value }),
          html('div', { class: 'vx-stat-label', text: label }),
        ])));
    }

    actionButton(icon, label, fn) {
      return html('button', { type: 'button', class: 'btn btn-sm vx-btn vx-action', onclick: fn },
        [html('i', { class: 'mdi ' + icon }), ' ' + this.t(label)]);
    }

    rackPanel(rack) {
      const pct = Math.round(100 * rack.used_u / (rack.u_height || 1));
      const out = [
        this.panelHeader('Rack details', 'rack', rack.name, rack.url),
        this.stats([
          [`${rack.u_height}U`, this.t('Height')],
          [String(rack.device_count), this.t('{n} devices', { n: '' }).trim()],
          [`${pct} %`, this.t('used'), gradient(UTIL_STOPS, pct / 100)],
          [formatPower(rack.power), this.t('Power draw')],
          [rack.status_label, this.t('Status'), COLOR_NAMES[rack.status_color]],
        ]),
        html('div', { class: 'vx-actions' }, [
          this.actionButton('mdi-server', 'Show in rack view', () => {
            if (!this.selectedRacks.has(rack.id)) this.selectedRacks = new Set([rack.id]);
            this.setTab('racks');
          }),
          this.actionButton('mdi-sitemap', 'Show in cable topology', () => {
            if (!this.selectedRacks.has(rack.id)) this.selectedRacks = new Set([rack.id]);
            this.setTab('cables');
          }),
        ]),
      ];
      // Mini elevation
      const unitH = clamp(560 / rack.u_height, 8, 14);
      const mini = svg('svg', { class: 'vx-mini', width: '100%', viewBox: `0 -40 260 ${rack.u_height * unitH + 50}` });
      this.drawElevation(mini, rack, 0, 0, {
        face: 'front', unitH, width: 250, mode: 'role', highlight: null,
        onDevice: (dev) => this.select({ kind: 'device', id: dev.id }),
      });
      out.push(mini);
      const connected = this.connectedRacks((this.devicesByRack.get(rack.id) || []).map((d) => d.id), rack.id);
      if (connected.size) out.push(this.connectedList(connected));
      const unracked = (this.devicesByRack.get(rack.id) || []).filter((d) => d.position === null);
      if (unracked.length) {
        out.push(html('div', { class: 'vx-section', text: this.t('Not racked') }),
          html('div', { class: 'vx-list' }, unracked.map((d) => html('button', {
            type: 'button', class: 'vx-list-item', onclick: () => this.select({ kind: 'device', id: d.id }),
          }, [html('span', { text: d.name }), html('span', {
            class: 'text-muted', text: d.parent_id ? this.t('Child device') : d.role,
          })]))));
      }
      return out;
    }

    connectedList(connected) {
      return html('div', {}, [
        html('div', { class: 'vx-section', text: `${this.t('Connected racks')} (${connected.size})` }),
        html('div', { class: 'vx-list' }, [...connected].sort((a, b) => b[1] - a[1]).map(([id, count]) => {
          const r = this.rackById.get(id);
          return html('button', {
            type: 'button', class: 'vx-list-item',
            onclick: () => { this.selectedRacks = new Set([id]); this.select({ kind: 'rack', id }); },
          }, [
            html('span', {}, [html('span', { class: 'vx-dot', style: `background:${HIGHLIGHT}` }), r ? r.name : id]),
            html('span', { class: 'text-muted', text: this.t(count === 1 ? '{n} cable' : '{n} cables', { n: count }) }),
          ]);
        })),
      ]);
    }

    devicePanel(dev) {
      if (dev.external) {
        return [
          this.panelHeader('Device details', 'device', dev.name, dev.url),
          this.stats([[this.t('External'), this.t('Rack')], dev.rack_name ? [dev.rack_name, this.t('Rack')] : null]),
          this.cableList(dev),
        ];
      }
      const rack = this.rackById.get(dev.rack_id);
      const airflow = AIRFLOW[dev.airflow];
      const out = [
        this.panelHeader('Device details', 'device', dev.name, dev.url),
        this.stats([
          [dev.position !== null ? `U${dev.position}` : '—', this.t('Position')],
          [`${dev.u_height}U`, this.t('Height')],
          [dev.status_label, this.t('Status'), COLOR_NAMES[dev.status_color]],
        ]),
        html('table', { class: 'vx-attrs' }, [
          ['Role', dev.role ? html('span', {}, [html('span', { class: 'vx-dot', style: `background:${dev.role_color}` }), dev.role]) : '—'],
          ['Type', `${dev.manufacturer} ${dev.model}`],
          ['Rack', rack ? rack.name : '—'],
          ['Face', dev.face ? this.t(dev.face === 'rear' ? 'Rear' : 'Front') : '—'],
          ['Airflow', airflow ? airflow[1] : dev.airflow || '—'],
          ['Power draw', dev.power ? formatPower(dev.power) : '—'],
        ].map(([k, v]) => html('tr', {}, [html('th', { text: this.t(k) }), html('td', {}, v)]))),
        html('div', { class: 'vx-actions' }, [
          this.tab !== 'floorplan' ? this.actionButton('mdi-floor-plan', 'Floor plan', () => this.setTab('floorplan')) : null,
          this.tab !== 'racks' ? this.actionButton('mdi-server', 'Show in rack view', () => {
            if (rack && this.selectedRacks.size && !this.selectedRacks.has(rack.id)) this.selectedRacks.add(rack.id);
            this.setTab('racks');
          }) : null,
          this.tab !== 'cables' ? this.actionButton('mdi-sitemap', 'Show in cable topology', () => this.setTab('cables')) : null,
        ]),
      ];
      const connected = this.connectedRacks([dev.id], dev.rack_id);
      if (connected.size) out.push(this.connectedList(connected));
      out.push(this.cableList(dev));
      return out;
    }

    cableList(dev) {
      const conns = (this.cablesByDevice.get(dev.id) || []).slice()
        .sort((a, b) => naturalCompare(a.local[0].name, b.local[0].name));
      return html('div', {}, [
        html('div', { class: 'vx-section', text: `${this.t('Cables')} (${conns.length})` }),
        html('div', { class: 'vx-list' }, conns.map(({ cable, local, remote }) => html('button', {
          type: 'button', class: 'vx-list-item vx-cable-item',
          onclick: () => this.select({ kind: 'cable', id: cable.id }),
        }, [
          html('div', {}, [
            html('span', { class: 'vx-dot', style: `background:${cableColor(cable)}` }),
            html('strong', { text: local.map((t) => t.name).join(', ') }),
            html('div', { class: 'vx-remote' }, '→ ' + (remote.map((t) => {
              const r = this.devById.get(t.device_id);
              return `${r ? r.name : this.t('Unknown')}: ${t.name}`;
            }).join(', ') || '—')),
          ]),
          html('span', { class: 'text-muted', text: cable.type || '' }),
        ]))),
      ]);
    }

    cablePanel(cable) {
      const side = (terms) => html('div', { class: 'vx-term-list' }, terms.map((t) => {
        const dev = this.devById.get(t.device_id);
        return html('div', { class: 'vx-term' }, [
          html('div', {}, [
            t.url ? html('a', { href: t.url, target: '_blank', rel: 'noopener', text: t.name }) : html('strong', { text: t.name }),
            html('div', { class: 'text-muted small', text: t.kind }),
          ]),
          dev ? html('button', {
            type: 'button', class: 'vx-linkish', text: dev.name,
            onclick: () => this.select({ kind: 'device', id: dev.id }),
          }) : null,
        ]);
      }));
      return [
        this.panelHeader('Cable details', 'cable', cable.label, cable.url),
        this.stats([
          [cable.type_label || '—', this.t('Type'), cableColor(cable)],
          [cable.status_label, this.t('Status'), cable.status === 'connected' ? '#2fb344' : cable.status === 'planned' ? '#17a2b8' : null],
          cable.length ? [`${fmt(cable.length)} ${cable.length_unit}`, this.t('Length')] : null,
        ]),
        html('div', { class: 'vx-section', text: this.t('A side') }), side(cable.a),
        html('div', { class: 'vx-section', text: this.t('B side') }), side(cable.b),
        cable.color ? html('table', { class: 'vx-attrs' }, html('tr', {}, [
          html('th', { text: this.t('Color') }),
          html('td', {}, [html('span', { class: 'vx-dot', style: `background:${cable.color}` }), cable.color]),
        ])) : null,
      ].filter(Boolean);
    }

    /* ----- status bar & export ----- */

    renderStatus() {
      const d = this.data;
      const totalU = d.racks.reduce((s, r) => s + r.u_height, 0);
      const usedU = d.racks.reduce((s, r) => s + r.used_u, 0);
      const power = d.racks.reduce((s, r) => s + r.power, 0);
      const parts = [html('strong', { text: d.floorplan.name }),
        `${d.floorplan.site}${d.floorplan.location ? ' / ' + d.floorplan.location : ''}`];
      if (this.tab === 'cables' && this.topoStats) {
        const st = this.topoStats;
        parts.push(this.t('{n} devices', { n: st.devices }), this.t('{n} ports', { n: st.ports }), this.t('{n} cables', { n: st.cables }));
      } else {
        parts.push(this.t('{n} racks', { n: d.racks.length }), `${totalU} U`,
          `${this.t('Average utilization')}: ${totalU ? Math.round(100 * usedU / totalU) : 0} %`,
          `${this.t('Total power')}: ${formatPower(power)}`);
      }
      this.status.replaceChildren(...parts.map((p) => html('span', {}, p)));
    }

    exportSvg() {
      const view = this.views[this.tab];
      if (!view) return;
      const clone = view.svg.cloneNode(true);
      const b = view.pz.bounds;
      if (b) clone.setAttribute('viewBox', `${b.x} ${b.y} ${b.w} ${b.h}`);
      const style = document.createElementNS(NS, 'style');
      style.textContent = EXPORT_CSS;
      clone.insertBefore(style, clone.firstChild);
      const blob = new Blob([new XMLSerializer().serializeToString(clone)], { type: 'image/svg+xml' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = `${this.data.floorplan.name}-${this.tab}.svg`.replace(/[^\w.-]+/g, '_');
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
  }

  // Minimal inline styles so exported SVGs look right outside NetBox
  const EXPORT_CSS = `
    text { font-family: system-ui, sans-serif; dominant-baseline: central; text-anchor: middle; }
    .vx-floor { fill: #1f2937; } .vx-item-label, .vx-elev-title, .vx-node-title { fill: #e5e7eb; }
    .vx-elev-frame { fill: #0f172a; stroke: #475569; } .vx-elev-slot { fill: none; stroke: #1e293b; }
    .vx-elev-num { fill: #94a3b8; text-anchor: end; } .vx-elev-sub { fill: #94a3b8; font-size: 10px; }
    .vx-cable, .vx-edge-line { fill: none; stroke-width: 2; } .vx-edge-hit { fill: none; stroke: none; }
    .vx-arc { fill: none; stroke: ${HIGHLIGHT}; } .vx-dim { opacity: .25; }
    .vx-node-box { fill: #1e293b; stroke: #64748b; } .vx-port { fill: #334155; stroke: #64748b; }
    .vx-port-label { fill: #e5e7eb; font-size: 9px; } .vx-port-dot { fill: #94a3b8; }
  `;

  function init() {
    for (const root of document.querySelectorAll('.vx-root[data-vx-config]')) {
      const cfgEl = document.getElementById(root.dataset.vxConfig);
      if (cfgEl) new Explorer(root, JSON.parse(cfgEl.textContent));
    }
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
