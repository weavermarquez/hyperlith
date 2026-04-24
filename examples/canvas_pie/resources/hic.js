/**
 * HTML-in-Canvas: Multi-chart renderer + staged transition runtime.
 *
 * Server responsibilities:
 *   - emit canvas children as real HTML labels
 *   - set data-chart-type and data-remove-url
 *   - patch the DOM via Datastar/SSE when data changes
 *
 * Client responsibilities:
 *   - draw chart geometry with Canvas 2D
 *   - render HTML labels into the canvas with drawElementImage()
 *   - animate between old/new server states locally
 *   - hit-test chart sections and post targeted remove actions
 */
(function initHicChartRuntime(root) {
  'use strict';

  const TAU = Math.PI * 2;
  const DEFAULT_TRANSITION_MS = 900;

  // ============================================================
  // Pure helpers — exported under __HICChartRuntime.__test for Node tests
  // ============================================================

  function clamp01(value) {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(1, value));
  }

  function easeInCubic(t) {
    t = clamp01(t);
    return t * t * t;
  }

  function easeOutCubic(t) {
    t = clamp01(t);
    return 1 - Math.pow(1 - t, 3);
  }

  function easeInOutCubic(t) {
    t = clamp01(t);
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
  }

  function easeOutBack(t) {
    t = clamp01(t);
    const c1 = 1.70158;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  }

  function transitionPhase(elapsedMs, durationMs, changed) {
    if (!changed) {
      return { phase: 'static', exitT: 1, enterT: 1, done: true };
    }

    const duration = Math.max(1, Number(durationMs) || DEFAULT_TRANSITION_MS);
    const elapsed = Math.max(0, Number(elapsedMs) || 0);

    if (elapsed >= duration) {
      return { phase: 'done', exitT: 1, enterT: 1, done: true };
    }

    const exitEnd = duration * 0.42;
    const holdEnd = duration * 0.50;

    if (elapsed < exitEnd) {
      return {
        phase: 'exit',
        exitT: clamp01(elapsed / exitEnd),
        enterT: 0,
        done: false,
      };
    }

    if (elapsed < holdEnd) {
      return { phase: 'hold', exitT: 1, enterT: 0, done: false };
    }

    return {
      phase: 'enter',
      exitT: 1,
      enterT: clamp01((elapsed - holdEnd) / (duration - holdEnd)),
      done: false,
    };
  }

  function normalizeAngle(angle) {
    let normalized = angle % TAU;
    if (normalized < 0) normalized += TAU;
    return normalized;
  }

  function angleInSpan(angle, start, end) {
    const a = normalizeAngle(angle);
    const s = normalizeAngle(start);
    const e = normalizeAngle(end);
    if (s <= e) return a >= s && a <= e;
    return a >= s || a <= e;
  }

  function pointInPolygon(points, x, y) {
    let inside = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const xi = points[i][0];
      const yi = points[i][1];
      const xj = points[j][0];
      const yj = points[j][1];
      const intersects = ((yi > y) !== (yj > y)) &&
        (x < ((xj - xi) * (y - yi)) / ((yj - yi) || Number.EPSILON) + xi);
      if (intersects) inside = !inside;
    }
    return inside;
  }

  function regionContains(region, x, y) {
    if (!region) return false;

    if (region.kind === 'rect') {
      return x >= region.x && x <= region.x + region.w &&
        y >= region.y && y <= region.y + region.h;
    }

    if (region.kind === 'circle') {
      const dx = x - region.cx;
      const dy = y - region.cy;
      return dx * dx + dy * dy <= region.r * region.r;
    }

    if (region.kind === 'annular-sector') {
      const dx = x - region.cx;
      const dy = y - region.cy;
      const r = Math.hypot(dx, dy);
      if (r < region.innerR || r > region.outerR) return false;
      return angleInSpan(Math.atan2(dy, dx), region.start, region.end);
    }

    if (region.kind === 'polygon') {
      return pointInPolygon(region.points || [], x, y);
    }

    return false;
  }

  function hitTestRegions(regions, x, y) {
    for (let i = regions.length - 1; i >= 0; i--) {
      if (regionContains(regions[i], x, y)) return regions[i];
    }
    return null;
  }

  function chartSignature(model) {
    return JSON.stringify({
      type: model.type,
      items: model.items.map((item) => ({
        id: item.id,
        label: item.label,
        val: Number(item.val.toFixed ? item.val.toFixed(6) : item.val),
        color: item.color,
      })),
    });
  }

  // ============================================================
  // Browser runtime
  // ============================================================

  function setupChartCanvas(canvas) {
    if (!canvas || canvas.__hicChartCanvasSetup) {
      if (canvas && typeof canvas.requestPaint === 'function') canvas.requestPaint();
      return;
    }
    canvas.__hicChartCanvasSetup = true;

    const ctx = canvas.getContext && canvas.getContext('2d');
    if (!ctx || typeof canvas.requestPaint !== 'function' || typeof ctx.drawElementImage !== 'function') {
      canvas.style.border = '3px solid red';
      const doc = canvas.ownerDocument || (root && root.document);
      if (doc) {
        const msg = doc.createElement('p');
        msg.textContent = 'HTML-in-Canvas API not available. Enable chrome://flags/#canvas-draw-element';
        msg.style.cssText = 'color:red;padding:1em;font-weight:bold';
        canvas.parentNode && canvas.parentNode.insertBefore(msg, canvas);
      }
      return;
    }

    const state = {
      model: readModel(canvas),
      signature: null,
      transition: null,
      regions: [],
      raf: null,
    };
    state.signature = chartSignature(state.model);

    function dpr() {
      return root.devicePixelRatio || 1;
    }

    function requestAnimatedPaint() {
      if (state.raf !== null) return;
      state.raf = root.requestAnimationFrame(() => {
        state.raf = null;
        canvas.requestPaint();
        if (state.transition) requestAnimatedPaint();
      });
    }

    function startTransition(toModel, now) {
      state.transition = {
        from: state.model,
        to: toModel,
        toSignature: chartSignature(toModel),
        start: now,
        duration: Number(canvas.dataset.transitionMs) || DEFAULT_TRANSITION_MS,
      };
      requestAnimatedPaint();
    }

    function drawLabel(el, x, y, alpha) {
      if (!el || typeof ctx.drawElementImage !== 'function') return;
      const oldAlpha = ctx.globalAlpha;
      ctx.globalAlpha = oldAlpha * clamp01(alpha == null ? 1 : alpha);
      const transform = ctx.drawElementImage(el, x, y);
      ctx.globalAlpha = oldAlpha;
      if (transform && el.style) {
        el.style.transform = transform.toString ? transform.toString() : String(transform);
      }
    }

    function labelSize(el) {
      return {
        w: (el && el.offsetWidth ? el.offsetWidth : 70) * dpr(),
        h: (el && el.offsetHeight ? el.offsetHeight : 32) * dpr(),
      };
    }

    function maybeRegion(regions, region) {
      if (regions) regions.push(region);
    }

    function renderPie(model, opts) {
      const items = model.items;
      const cx = canvas.width / 2;
      const cy = canvas.height / 2;
      const r = 0.42 * Math.min(canvas.width, canvas.height);
      const progress = shapeProgress(opts.mode, opts.t);
      const scale = opts.mode === 'static' ? 1 : progress;
      const total = itemTotal(items);
      let angle = -Math.PI / 2;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(scale, scale);

      for (const item of items) {
        if (!item.val || item.val <= 0) continue;
        const slice = (item.val / total) * TAU;
        const color = item.color || '#888';

        const grad = ctx.createRadialGradient(0, 0, r * 0.1, 0, 0, r);
        grad.addColorStop(0, 'rgba(255,255,255,0.3)');
        grad.addColorStop(0.4, color);
        grad.addColorStop(1, color);
        ctx.fillStyle = grad;
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.arc(0, 0, r, angle, angle + slice);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = 'rgba(0,0,0,0.3)';
        ctx.lineWidth = 2;
        ctx.stroke();

        if (opts.drawLabels && item.el) {
          const mid = angle + slice / 2;
          const size = labelSize(item.el);
          const dist = r * (slice < 0.4 ? 0.7 : 0.55);
          const x = Math.cos(mid) * dist - size.w / 2;
          const y = Math.sin(mid) * dist - size.h / 2;
          drawLabel(item.el, x, y, opts.labelAlpha);
        }

        if (opts.collectRegions) {
          maybeRegion(opts.regions, {
            id: item.id,
            kind: 'annular-sector',
            cx,
            cy,
            innerR: 0,
            outerR: r,
            start: angle,
            end: angle + slice,
          });
        }

        angle += slice;
      }

      ctx.restore();
    }

    function renderDonut(model, opts) {
      const items = model.items;
      const cx = canvas.width / 2;
      const cy = canvas.height / 2;
      const outerR = 0.42 * Math.min(canvas.width, canvas.height);
      const innerR = outerR * 0.55;
      const progress = shapeProgress(opts.mode, opts.t);
      const scale = opts.mode === 'static' ? 1 : progress;
      const total = itemTotal(items);
      let angle = -Math.PI / 2;

      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(scale, scale);

      for (const item of items) {
        if (!item.val || item.val <= 0) continue;
        const slice = (item.val / total) * TAU;
        const color = item.color || '#888';

        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.arc(0, 0, outerR, angle, angle + slice);
        ctx.arc(0, 0, innerR, angle + slice, angle, true);
        ctx.closePath();
        ctx.fill();

        ctx.strokeStyle = 'rgba(0,0,0,0.3)';
        ctx.lineWidth = 2;
        ctx.stroke();

        if (opts.drawLabels && item.el) {
          const mid = angle + slice / 2;
          const labelR = (outerR + innerR) / 2;
          const dist = slice < 0.5 ? outerR * 1.15 : labelR;
          const size = labelSize(item.el);
          const x = Math.cos(mid) * dist - size.w / 2;
          const y = Math.sin(mid) * dist - size.h / 2;
          drawLabel(item.el, x, y, opts.labelAlpha);
        }

        if (opts.collectRegions) {
          maybeRegion(opts.regions, {
            id: item.id,
            kind: 'annular-sector',
            cx,
            cy,
            innerR,
            outerR,
            start: angle,
            end: angle + slice,
          });
        }

        angle += slice;
      }

      const grad = ctx.createRadialGradient(0, 0, innerR * 0.5, 0, 0, innerR);
      grad.addColorStop(0, '#1a1a2e');
      grad.addColorStop(1, '#16213e');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(0, 0, Math.max(0, innerR - 1), 0, TAU);
      ctx.fill();

      ctx.restore();
    }

    function renderBar(model, opts) {
      const items = model.items;
      const pad = 40 * dpr();
      const w = canvas.width - pad * 2;
      const h = canvas.height - pad * 2;
      const n = items.length;
      if (!n) return;

      const progress = shapeProgress(opts.mode, opts.t);
      const barW = w / n;
      const gap = barW * 0.15;
      const maxVal = Math.max(...items.map((item) => item.val || 0));

      for (let i = 0; i < n; i++) {
        const item = items[i];
        const val = item.val || 0;
        const color = item.color || '#888';
        const fullBarH = maxVal > 0 ? (val / maxVal) * h * 0.85 : 0;
        const barH = fullBarH * progress;
        const x = pad + i * barW + gap;
        const y = pad + h - barH;
        const bw = barW - gap * 2;
        const baseY = pad + h;

        const radius = Math.min(8 * dpr(), bw / 2, Math.max(1, barH));
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(x, y + radius);
        ctx.arcTo(x, y, x + radius, y, radius);
        ctx.arcTo(x + bw, y, x + bw, y + radius, radius);
        ctx.lineTo(x + bw, baseY);
        ctx.lineTo(x, baseY);
        ctx.closePath();
        ctx.fill();

        const grad = ctx.createLinearGradient(x, y, x + bw, y);
        grad.addColorStop(0, 'rgba(255,255,255,0.15)');
        grad.addColorStop(0.5, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(0,0,0,0.1)');
        ctx.fillStyle = grad;
        ctx.fill();

        if (opts.drawLabels && item.el) {
          const size = labelSize(item.el);
          const lx = x + bw / 2 - size.w / 2;
          const ly = Math.max(pad * 0.5, y - size.h - 6 * dpr());
          drawLabel(item.el, lx, ly, opts.labelAlpha);
        }

        if (opts.collectRegions) {
          maybeRegion(opts.regions, {
            id: item.id,
            kind: 'rect',
            x,
            y: pad + h - fullBarH,
            w: bw,
            h: fullBarH,
          });
        }
      }

      ctx.strokeStyle = 'rgba(255,255,255,0.2)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(pad, pad + h);
      ctx.lineTo(pad + w, pad + h);
      ctx.stroke();
    }

    function renderTreemap(model, opts) {
      const items = model.items;
      const pad = 20 * dpr();
      const total = itemTotal(items);
      if (!total) return;

      const progress = shapeProgress(opts.mode, opts.t);
      const rects = treemapRects(items, pad, pad, canvas.width - pad * 2, canvas.height - pad * 2, total);
      const g = 3 * dpr();

      for (const rect of rects) {
        const item = rect.item;
        const color = item.color || '#888';
        const cx = rect.x + rect.w / 2;
        const cy = rect.y + rect.h / 2;
        const scaledW = rect.w * progress;
        const scaledH = rect.h * progress;
        const x = cx - scaledW / 2;
        const y = cy - scaledH / 2;
        const rx = x + g;
        const ry = y + g;
        const rw = Math.max(0, scaledW - g * 2);
        const rh = Math.max(0, scaledH - g * 2);
        const rad = Math.min(8 * dpr(), rw / 4, rh / 4);

        roundedRectPath(ctx, rx, ry, rw, rh, rad);
        ctx.fillStyle = color;
        ctx.fill();

        const gr = ctx.createLinearGradient(rx, ry, rx, ry + rh);
        gr.addColorStop(0, 'rgba(255,255,255,0.1)');
        gr.addColorStop(1, 'rgba(0,0,0,0.15)');
        ctx.fillStyle = gr;
        ctx.fill();

        if (opts.drawLabels && item.el) {
          const size = labelSize(item.el);
          drawLabel(item.el, rx + rw / 2 - size.w / 2, ry + rh / 2 - size.h / 2, opts.labelAlpha);
        }

        if (opts.collectRegions) {
          maybeRegion(opts.regions, {
            id: item.id,
            kind: 'rect',
            x: rect.x + g,
            y: rect.y + g,
            w: Math.max(0, rect.w - g * 2),
            h: Math.max(0, rect.h - g * 2),
          });
        }
      }
    }

    function renderRadar(model, opts) {
      const items = model.items;
      const cx = canvas.width / 2;
      const cy = canvas.height / 2;
      const r = 0.38 * Math.min(canvas.width, canvas.height);
      const n = items.length;
      if (!n) return;

      const progress = shapeProgress(opts.mode, opts.t);
      const angleStep = TAU / n;
      const maxVal = Math.max(...items.map((item) => item.val || 0));

      ctx.strokeStyle = 'rgba(255,255,255,0.1)';
      ctx.lineWidth = 1;
      for (let ring = 1; ring <= 4; ring++) {
        ctx.beginPath();
        ctx.arc(cx, cy, (r * ring) / 4, 0, TAU);
        ctx.stroke();
      }

      ctx.strokeStyle = 'rgba(255,255,255,0.15)';
      for (let i = 0; i < n; i++) {
        const a = -Math.PI / 2 + i * angleStep;
        ctx.beginPath();
        ctx.moveTo(cx, cy);
        ctx.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
        ctx.stroke();
      }

      const points = [];
      ctx.beginPath();
      for (let i = 0; i < n; i++) {
        const item = items[i];
        const norm = maxVal > 0 ? ((item.val || 0) / maxVal) * progress : 0;
        const a = -Math.PI / 2 + i * angleStep;
        const px = cx + Math.cos(a) * r * norm;
        const py = cy + Math.sin(a) * r * norm;
        points.push([px, py]);
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.fillStyle = 'rgba(233, 69, 96, 0.25)';
      ctx.fill();
      ctx.strokeStyle = '#e94560';
      ctx.lineWidth = 2.5 * dpr();
      ctx.stroke();

      for (let i = 0; i < n; i++) {
        const item = items[i];
        const norm = maxVal > 0 ? ((item.val || 0) / maxVal) * progress : 0;
        const a = -Math.PI / 2 + i * angleStep;
        const px = cx + Math.cos(a) * r * norm;
        const py = cy + Math.sin(a) * r * norm;

        ctx.fillStyle = item.color || '#e94560';
        ctx.beginPath();
        ctx.arc(px, py, 5 * dpr(), 0, TAU);
        ctx.fill();

        if (opts.drawLabels && item.el) {
          const size = labelSize(item.el);
          const lDist = r * 1.15;
          const lx = cx + Math.cos(a) * lDist - size.w / 2;
          const ly = cy + Math.sin(a) * lDist - size.h / 2;
          drawLabel(item.el, lx, ly, opts.labelAlpha);
        }

        if (opts.collectRegions) {
          maybeRegion(opts.regions, {
            id: item.id,
            kind: 'circle',
            cx: px,
            cy: py,
            r: 16 * dpr(),
          });
        }
      }
    }

    const renderers = {
      pie: renderPie,
      bar: renderBar,
      treemap: renderTreemap,
      radar: renderRadar,
      donut: renderDonut,
    };

    function drawModel(model, opts) {
      const renderer = renderers[model.type] || renderers.pie;
      renderer(model, opts);
    }

    function drawFrame(now) {
      const liveModel = readModel(canvas);
      const liveSignature = chartSignature(liveModel);

      if (!state.transition && liveSignature !== state.signature) {
        startTransition(liveModel, now);
      } else if (state.transition && liveSignature !== state.transition.toSignature) {
        startTransition(liveModel, now);
      }

      ctx.reset();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      state.regions = [];

      if (!state.transition) {
        drawModel(state.model, {
          mode: 'static',
          t: 1,
          drawLabels: true,
          labelAlpha: 1,
          collectRegions: true,
          regions: state.regions,
        });
        return;
      }

      const phase = transitionPhase(now - state.transition.start, state.transition.duration, true);

      if (phase.phase === 'done') {
        state.model = state.transition.to;
        state.signature = state.transition.toSignature;
        state.transition = null;
        drawModel(state.model, {
          mode: 'static',
          t: 1,
          drawLabels: true,
          labelAlpha: 1,
          collectRegions: true,
          regions: state.regions,
        });
        return;
      }

      if (phase.phase === 'exit') {
        drawModel(state.transition.from, {
          mode: 'exit',
          t: easeInCubic(phase.exitT),
          drawLabels: false,
          labelAlpha: 0,
          collectRegions: false,
          regions: null,
        });
      } else if (phase.phase === 'hold') {
        drawCenterPulse();
      } else if (phase.phase === 'enter') {
        const labelReveal = clamp01((phase.enterT - 0.62) / 0.38);
        drawModel(state.transition.to, {
          mode: 'enter',
          t: easeOutCubic(phase.enterT),
          drawLabels: labelReveal > 0,
          labelAlpha: easeInOutCubic(labelReveal),
          collectRegions: false,
          regions: null,
        });
      }
    }

    function drawCenterPulse() {
      const cx = canvas.width / 2;
      const cy = canvas.height / 2;
      const r = 0.08 * Math.min(canvas.width, canvas.height);
      const grad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r);
      grad.addColorStop(0, 'rgba(233, 69, 96, 0.28)');
      grad.addColorStop(1, 'rgba(233, 69, 96, 0)');
      ctx.fillStyle = grad;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, TAU);
      ctx.fill();
    }

    canvas.onpaint = () => drawFrame(root.performance ? root.performance.now() : Date.now());

    canvas.addEventListener('click', (evt) => {
      if (state.transition) return;
      const hit = hitTestRegions(state.regions, ...eventPoint(canvas, evt));
      if (!hit || !hit.id || !canvas.dataset.removeUrl) return;
      postRemove(canvas.dataset.removeUrl, hit.id);
    });

    canvas.addEventListener('pointermove', (evt) => {
      if (state.transition) {
        canvas.style.cursor = 'default';
        return;
      }
      const hit = hitTestRegions(state.regions, ...eventPoint(canvas, evt));
      canvas.style.cursor = hit ? 'pointer' : 'default';
    });

    canvas.addEventListener('keydown', (evt) => {
      const removableKeys = evt.key === 'Enter' || evt.key === ' ' || evt.key === 'Backspace' || evt.key === 'Delete';
      if (!removableKeys || state.transition || !canvas.dataset.removeUrl) return;

      const target = evt.target;
      const label = target && target.closest ? target.closest('.chart-label') : target;
      if (!label || label.parentElement !== canvas) return;

      const id = label.dataset.id || label.id;
      if (!id) return;

      evt.preventDefault();
      postRemove(canvas.dataset.removeUrl, id);
    });

    new root.ResizeObserver(([entry]) => {
      const box = entry.devicePixelContentBoxSize && entry.devicePixelContentBoxSize[0];
      if (box) {
        canvas.width = box.inlineSize;
        canvas.height = box.blockSize;
      } else {
        const ratio = dpr();
        canvas.width = Math.round(entry.contentRect.width * ratio);
        canvas.height = Math.round(entry.contentRect.height * ratio);
      }
      canvas.requestPaint();
    }).observe(canvas, { box: 'device-pixel-content-box' });

    canvas.requestPaint();
  }

  function readModel(canvas) {
    const children = Array.from(canvas.children || []);
    return {
      type: canvas.dataset.chartType || 'pie',
      items: children.map((el, index) => ({
        id: el.dataset.id || el.id || String(index),
        label: (el.textContent || '').trim(),
        val: Number(el.dataset.val) || 0,
        color: el.dataset.color || '#888',
        el,
      })),
    };
  }

  function itemTotal(items) {
    return Math.max(Number.EPSILON, items.reduce((sum, item) => sum + (Number(item.val) || 0), 0));
  }

  function shapeProgress(mode, easedT) {
    if (mode === 'static') return 1;
    if (mode === 'exit') return 1 - clamp01(easedT);
    if (mode === 'enter') return Math.max(0, easeOutBack(clamp01(easedT)));
    return 1;
  }

  function roundedRectPath(ctx, x, y, w, h, r) {
    r = Math.max(0, Math.min(r, w / 2, h / 2));
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function treemapRects(items, x, y, w, h, total) {
    const sorted = items.slice().sort((a, b) => (b.val || 0) - (a.val || 0));
    const rects = [];
    let remaining = total;
    let rx = x;
    let ry = y;
    let rw = w;
    let rh = h;

    for (let i = 0; i < sorted.length; i++) {
      const item = sorted[i];
      const val = item.val || 0;
      const frac = remaining > 0 ? val / remaining : 0;

      if (i % 2 === 0) {
        const itemW = rw * frac;
        rects.push({ item, x: rx, y: ry, w: itemW, h: rh });
        rx += itemW;
        rw -= itemW;
      } else {
        const itemH = rh * frac;
        rects.push({ item, x: rx, y: ry, w: rw, h: itemH });
        ry += itemH;
        rh -= itemH;
      }
      remaining -= val;
    }

    return rects;
  }

  function eventPoint(canvas, evt) {
    const rect = canvas.getBoundingClientRect();
    const x = (evt.clientX - rect.left) * (canvas.width / rect.width);
    const y = (evt.clientY - rect.top) * (canvas.height / rect.height);
    return [x, y];
  }

  function removeActionUrl(url, id) {
    const joiner = url.includes('?') ? '&' : '?';
    return `${url}${joiner}id=${encodeURIComponent(id)}`;
  }

  function postRemove(url, id) {
    if (!root.fetch) return;
    root.fetch(removeActionUrl(url, id), {
      method: 'POST',
      credentials: 'same-origin',
      headers: { Accept: 'text/event-stream' },
    }).catch((err) => {
      if (root.console && root.console.warn) {
        root.console.warn('Failed to remove chart slice', err);
      }
    });
  }

  const runtime = {
    setupChartCanvas,
    __test: {
      transitionPhase,
      hitTestRegions,
      regionContains,
      chartSignature,
      normalizeAngle,
      angleInSpan,
      pointInPolygon,
      removeActionUrl,
    },
  };

  root.__HICChartRuntime = runtime;
  root.__setupChartCanvas = setupChartCanvas;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = runtime;
  }
})(typeof window !== 'undefined' ? window : globalThis);
