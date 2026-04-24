/**
 * HTML-in-Canvas: Multi-chart renderer.
 *
 * Chart type is determined by the server (data-chart-type attribute).
 * Data comes from server-streamed HTML children.
 * The paint handler reads canvas.dataset.chartType and dispatches.
 */

window.__setupChartCanvas = function(canvas) {
  if (typeof canvas.requestPaint !== 'function') {
    canvas.style.border = '3px solid red';
    const msg = document.createElement('p');
    msg.textContent = 'HTML-in-Canvas API not available. Enable chrome://flags/#canvas-draw-element';
    msg.style.cssText = 'color:red;padding:1em;font-weight:bold';
    canvas.parentNode.insertBefore(msg, canvas);
    return;
  }

  const ctx = canvas.getContext('2d');
  const dpr = () => devicePixelRatio || 1;

  // ============================================================
  // Chart renderers — each draws shapes + positions HTML labels
  // ============================================================

  function drawPie(children) {
    const r = 0.42 * Math.min(canvas.width, canvas.height);
    ctx.translate(canvas.width / 2, canvas.height / 2);

    let angle = -Math.PI / 2; // start at top
    for (const el of children) {
      const val = Number(el.dataset.val);
      if (!val || val <= 0) continue;
      const slice = val * Math.PI * 2;
      const color = el.dataset.color || '#888';

      // Wedge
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

      // Slice border
      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Label
      const mid = angle + slice / 2;
      const lw = el.offsetWidth * dpr();
      const lh = el.offsetHeight * dpr();
      const dist = r * (slice < 0.4 ? 0.7 : 0.55);
      const x = Math.cos(mid) * dist - lw / 2;
      const y = Math.sin(mid) * dist - lh / 2;
      const t = ctx.drawElementImage(el, x, y);
      el.style.transform = t;

      angle += slice;
    }
  }

  function drawBar(children) {
    const pad = 40 * dpr();
    const w = canvas.width - pad * 2;
    const h = canvas.height - pad * 2;
    const n = children.length;
    if (!n) return;

    const barW = w / n;
    const gap = barW * 0.15;

    // Find max for scaling
    const maxVal = Math.max(...Array.from(children).map(el => Number(el.dataset.val) || 0));

    for (let i = 0; i < n; i++) {
      const el = children[i];
      const val = Number(el.dataset.val) || 0;
      const color = el.dataset.color || '#888';
      const barH = maxVal > 0 ? (val / maxVal) * h * 0.85 : 0;

      const x = pad + i * barW + gap;
      const y = pad + h - barH;
      const bw = barW - gap * 2;

      // Bar with rounded top
      const radius = Math.min(8 * dpr(), bw / 2);
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(x, y + radius);
      ctx.arcTo(x, y, x + radius, y, radius);
      ctx.arcTo(x + bw, y, x + bw, y + radius, radius);
      ctx.lineTo(x + bw, pad + h);
      ctx.lineTo(x, pad + h);
      ctx.closePath();
      ctx.fill();

      // Subtle highlight
      const grad = ctx.createLinearGradient(x, y, x + bw, y);
      grad.addColorStop(0, 'rgba(255,255,255,0.15)');
      grad.addColorStop(0.5, 'rgba(255,255,255,0)');
      grad.addColorStop(1, 'rgba(0,0,0,0.1)');
      ctx.fillStyle = grad;
      ctx.fill();

      // Label below bar
      const lw = el.offsetWidth * dpr();
      const lh = el.offsetHeight * dpr();
      const lx = x + bw / 2 - lw / 2;
      const ly = y - lh - 6 * dpr();
      const t = ctx.drawElementImage(el, lx, Math.max(pad * 0.5, ly));
      el.style.transform = t;
    }

    // Baseline
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, pad + h);
    ctx.lineTo(pad + w, pad + h);
    ctx.stroke();
  }

  function drawTreemap(children) {
    const pad = 20 * dpr();
    const total = Array.from(children).reduce((s, el) => s + (Number(el.dataset.val) || 0), 0);
    if (!total) return;

    // Simple squarified-ish treemap: split alternating horizontal/vertical
    const rects = [];
    let x = pad, y = pad;
    let w = canvas.width - pad * 2, h = canvas.height - pad * 2;
    const sorted = Array.from(children).sort((a, b) => (Number(b.dataset.val) || 0) - (Number(a.dataset.val) || 0));
    let remaining = total;

    for (let i = 0; i < sorted.length; i++) {
      const el = sorted[i];
      const val = Number(el.dataset.val) || 0;
      const frac = remaining > 0 ? val / remaining : 0;

      let rw, rh;
      if (i % 2 === 0) {
        // Horizontal split
        rw = w * frac;
        rh = h;
        rects.push({ el, x, y, w: rw, h: rh });
        x += rw;
        w -= rw;
      } else {
        // Vertical split
        rw = w + (rects[rects.length - 1]?.w || 0);
        rh = h * frac;
        // Use the width of the previous rect's remaining space
        rw = w;
        rects.push({ el, x, y, w: rw, h: rh });
        y += rh;
        h -= rh;
      }
      remaining -= val;
    }

    const g = 3 * dpr();
    for (const { el, x, y, w, h } of rects) {
      const color = el.dataset.color || '#888';
      ctx.fillStyle = color;

      // Rounded rect with gap
      const rx = x + g, ry = y + g, rw = Math.max(0, w - g * 2), rh = Math.max(0, h - g * 2);
      const rad = Math.min(8 * dpr(), rw / 4, rh / 4);
      ctx.beginPath();
      ctx.moveTo(rx + rad, ry);
      ctx.arcTo(rx + rw, ry, rx + rw, ry + rh, rad);
      ctx.arcTo(rx + rw, ry + rh, rx, ry + rh, rad);
      ctx.arcTo(rx, ry + rh, rx, ry, rad);
      ctx.arcTo(rx, ry, rx + rw, ry, rad);
      ctx.closePath();
      ctx.fill();

      // Overlay gradient
      const gr = ctx.createLinearGradient(rx, ry, rx, ry + rh);
      gr.addColorStop(0, 'rgba(255,255,255,0.1)');
      gr.addColorStop(1, 'rgba(0,0,0,0.15)');
      ctx.fillStyle = gr;
      ctx.fill();

      // Position label in center of rect
      const lw = el.offsetWidth * dpr();
      const lh = el.offsetHeight * dpr();
      const lx = rx + rw / 2 - lw / 2;
      const ly = ry + rh / 2 - lh / 2;
      const t = ctx.drawElementImage(el, lx, ly);
      el.style.transform = t;
    }
  }

  function drawRadar(children) {
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const r = 0.38 * Math.min(canvas.width, canvas.height);
    const n = children.length;
    if (!n) return;

    const angleStep = (Math.PI * 2) / n;

    // Grid rings
    ctx.strokeStyle = 'rgba(255,255,255,0.1)';
    ctx.lineWidth = 1;
    for (let ring = 1; ring <= 4; ring++) {
      ctx.beginPath();
      ctx.arc(cx, cy, r * ring / 4, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Axes
    ctx.strokeStyle = 'rgba(255,255,255,0.15)';
    for (let i = 0; i < n; i++) {
      const a = -Math.PI / 2 + i * angleStep;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(cx + Math.cos(a) * r, cy + Math.sin(a) * r);
      ctx.stroke();
    }

    // Data polygon
    ctx.beginPath();
    const maxVal = Math.max(...Array.from(children).map(el => Number(el.dataset.val) || 0));
    for (let i = 0; i < n; i++) {
      const el = children[i];
      const val = Number(el.dataset.val) || 0;
      const norm = maxVal > 0 ? val / maxVal : 0;
      const a = -Math.PI / 2 + i * angleStep;
      const px = cx + Math.cos(a) * r * norm;
      const py = cy + Math.sin(a) * r * norm;
      if (i === 0) ctx.moveTo(px, py);
      else ctx.lineTo(px, py);
    }
    ctx.closePath();
    ctx.fillStyle = 'rgba(233, 69, 96, 0.25)';
    ctx.fill();
    ctx.strokeStyle = '#e94560';
    ctx.lineWidth = 2.5 * dpr();
    ctx.stroke();

    // Data points + labels
    for (let i = 0; i < n; i++) {
      const el = children[i];
      const val = Number(el.dataset.val) || 0;
      const norm = maxVal > 0 ? val / maxVal : 0;
      const a = -Math.PI / 2 + i * angleStep;
      const px = cx + Math.cos(a) * r * norm;
      const py = cy + Math.sin(a) * r * norm;

      // Dot
      ctx.fillStyle = el.dataset.color || '#e94560';
      ctx.beginPath();
      ctx.arc(px, py, 5 * dpr(), 0, Math.PI * 2);
      ctx.fill();

      // Label at axis tip (outside the polygon)
      const lw = el.offsetWidth * dpr();
      const lh = el.offsetHeight * dpr();
      const lDist = r * 1.15;
      const lx = cx + Math.cos(a) * lDist - lw / 2;
      const ly = cy + Math.sin(a) * lDist - lh / 2;
      const t = ctx.drawElementImage(el, lx, ly);
      el.style.transform = t;
    }
  }

  function drawDonut(children) {
    const outerR = 0.42 * Math.min(canvas.width, canvas.height);
    const innerR = outerR * 0.55;
    ctx.translate(canvas.width / 2, canvas.height / 2);

    let angle = -Math.PI / 2;
    for (const el of children) {
      const val = Number(el.dataset.val);
      if (!val || val <= 0) continue;
      const slice = val * Math.PI * 2;
      const color = el.dataset.color || '#888';

      // Donut segment
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(0, 0, outerR, angle, angle + slice);
      ctx.arc(0, 0, innerR, angle + slice, angle, true);
      ctx.closePath();
      ctx.fill();

      ctx.strokeStyle = 'rgba(0,0,0,0.3)';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Label at midpoint of arc
      const mid = angle + slice / 2;
      const labelR = (outerR + innerR) / 2;
      const lw = el.offsetWidth * dpr();
      const lh = el.offsetHeight * dpr();
      // For small slices, push label outside
      const dist = slice < 0.5 ? outerR * 1.15 : labelR;
      const lx = Math.cos(mid) * dist - lw / 2;
      const ly = Math.sin(mid) * dist - lh / 2;
      const t = ctx.drawElementImage(el, lx, ly);
      el.style.transform = t;

      angle += slice;
    }

    // Center hole overlay for depth effect
    const grad = ctx.createRadialGradient(0, 0, innerR * 0.5, 0, 0, innerR);
    grad.addColorStop(0, '#1a1a2e');
    grad.addColorStop(1, '#16213e');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, innerR - 1, 0, Math.PI * 2);
    ctx.fill();
  }

  // ============================================================
  // Dispatch table
  // ============================================================

  const renderers = { pie: drawPie, bar: drawBar, treemap: drawTreemap, radar: drawRadar, donut: drawDonut };

  canvas.onpaint = () => {
    ctx.reset();
    const chartType = canvas.dataset.chartType || 'pie';
    const renderer = renderers[chartType] || renderers.pie;
    const children = Array.from(canvas.children);
    if (children.length > 0) {
      renderer(children);
    }
  };

  canvas.requestPaint();

  // Device pixel ratio
  new ResizeObserver(([entry]) => {
    const box = entry.devicePixelContentBoxSize[0];
    canvas.width = box.inlineSize;
    canvas.height = box.blockSize;
  }).observe(canvas, { box: ['device-pixel-content-box'] });
};
