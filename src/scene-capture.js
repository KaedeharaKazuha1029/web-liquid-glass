function intersects(rect, viewport) {
  return rect.right > viewport.left && rect.left < viewport.right &&
    rect.bottom > viewport.top && rect.top < viewport.bottom;
}

function isTransparent(color) {
  return !color || color === "transparent" || color === "rgba(0, 0, 0, 0)";
}

function roundedPath(context, x, y, width, height, radius) {
  const safeRadius = Math.max(0, Math.min(radius, width * 0.5, height * 0.5));
  context.beginPath();
  if (typeof context.roundRect === "function") {
    context.roundRect(x, y, width, height, safeRadius);
  } else {
    context.rect(x, y, width, height);
  }
}

// A cached crop is valid when the visible paints match the ones that made
// the bitmap, in order, up to one common vertical translation. This also works
// for nested scrollers. A sticky layer moving independently causes a miss.
export function cropFromCache(cache, paints, pixelRatio, viewHeight) {
  if (!cache || cache.paints.length !== paints.length) return null;
  const shift = paints.length ? paints[0].y - cache.paints[0].y : 0;
  const offset = cache.padding - shift * pixelRatio;
  if (offset < 0 || offset > cache.height - viewHeight) return null;

  for (let i = 0; i < paints.length; i++) {
    const old = cache.paints[i];
    const paint = paints[i];
    if (old.kind !== paint.kind || Math.abs(paint.y - old.y - shift) > 0.00001) return null;
    for (const key in paint) {
      if (key !== "y" && paint[key] !== old[key]) return null;
    }
  }
  return offset;
}

export function coversBackground(paints, width, height, pixelRatio) {
  const intervals = [];
  for (const p of paints) {
    if (p.kind !== "fill" || p.alpha !== 1 || p.radius || p.x > 0 || p.x + p.width < width ||
        !p.color.startsWith("rgb(") || p.color.includes("/")) continue;
    const bottom = p.y + p.height;
    if (p.y <= 0 && bottom >= height) return true;
    // Two rectangles can leave a fractionally covered pixel at their seam.
    intervals.push([Math.ceil(p.y * pixelRatio), Math.floor(bottom * pixelRatio)]);
  }
  let covered = 0;
  for (const [top, bottom] of intervals.sort((a, b) => a[0] - b[0])) {
    if (top > covered) break;
    covered = Math.max(covered, bottom);
  }
  return covered >= height * pixelRatio;
}

function paintImage(context, paint, y) {
  const { source, x, width, height, radius, fit, sourceWidth, sourceHeight } = paint;
  let sx = 0;
  let sy = 0;
  let sw = sourceWidth;
  let sh = sourceHeight;
  let dx = x;
  let dy = y;
  let dw = width;
  let dh = height;
  if (fit === "cover") {
    const scale = Math.max(dw / sw, dh / sh);
    sw = dw / scale;
    sh = dh / scale;
    sx = (sourceWidth - sw) * 0.5;
    sy = (sourceHeight - sh) * 0.5;
  } else if (fit === "contain") {
    const scale = Math.min(dw / sw, dh / sh);
    dw = sw * scale;
    dh = sh * scale;
    dx += (width - dw) * 0.5;
    dy += (height - dh) * 0.5;
  }

  context.save();
  if (radius > 0) {
    roundedPath(context, x, y, width, height, radius);
    context.clip();
  }
  context.drawImage(source, sx, sy, sw, sh, dx, dy, dw, dh);
  context.restore();
}

function paintText(context, paint, y, color) {
  context.save();
  context.font = paint.font;
  context.textAlign = "left";
  context.textBaseline = "alphabetic";
  context.fillStyle = color;
  if ("letterSpacing" in context) context.letterSpacing = paint.spacing;
  context.fillText(paint.text, paint.x, y);
  context.restore();
}

function createSurface(index, readForContrast) {
  const sceneCanvas = document.createElement("canvas");
  const maskCanvas = document.createElement("canvas");
  const scene = sceneCanvas.getContext("2d", { alpha: false, willReadFrequently: readForContrast });
  const mask = maskCanvas.getContext("2d", { alpha: false });
  if (!scene || !mask) throw new Error("Canvas 2D is required to capture the DOM scene.");
  return { index, sceneCanvas, maskCanvas, scene, mask, cache: null };
}

export class DomSceneCapture {
  constructor({
    sceneRoot,
    glassCanvas,
    background = "#111117",
    allowCrossOriginImages = false,
    ignoredElements = [],
    readForContrast = false,
  }) {
    this.sceneRoot = sceneRoot;
    this.glassCanvas = glassCanvas;
    this.background = background;
    this.allowCrossOriginImages = allowCrossOriginImages;
    this.ignoredElements = new Set(ignoredElements);
    this.readForContrast = readForContrast;
    this.lastScrollY = null;
    this.surface = createSurface(0, readForContrast);
    this.surfaces = [this.surface];
    this.textRange = document.createRange();
    this.textLayouts = new WeakMap();
  }

  resize(cssWidth, cssHeight, pixelRatio, maxTextureSize = Infinity) {
    this.width = Math.max(1, Math.round(cssWidth * pixelRatio));
    this.height = Math.max(1, Math.round(cssHeight * pixelRatio));
    // At most two extra view heights in total and 1 MiB of additional RGBA
    // pixels per bitmap, including when the padding favors one direction.
    this.paddingLimit = Math.max(0, Math.min(
      this.height,
      Math.floor(262144 / (2 * this.width)),
      Math.floor((maxTextureSize - this.height) / 2),
    ));
    if (this.surfaces.length > 1) {
      const { sceneCanvas, maskCanvas } = this.surfaces.pop();
      sceneCanvas.width = sceneCanvas.height = 1;
      maskCanvas.width = maskCanvas.height = 1;
      this.surface = this.surfaces[0];
    }
    this.invalidate();
  }

  invalidate() {
    for (const surface of this.surfaces) surface.cache = null;
    this.textLayouts = new WeakMap();
  }

  capture(viewport, pixelRatio, scrollOnly = false, allowRaster = true) {
    if (!scrollOnly) this.invalidate();
    const scrollY = window.scrollY ?? 0;
    const direction = scrollOnly ? Math.sign(scrollY - (this.lastScrollY ?? scrollY)) : 0;
    this.lastScrollY = scrollY;
    const paints = [];
    this.collect(this.sceneRoot, viewport, 1, paints);

    // A callback can paint a viewport-relative gradient. Translate it only
    // when the visible paints cover it completely. Canvas pixels can change
    // without any DOM mutation, so always sample a live canvas again.
    const cacheable = !paints.some((paint) => paint.kind === "canvas") &&
      (typeof this.background === "string" ||
        coversBackground(paints, viewport.width, viewport.height, pixelRatio));
    const hasText = paints.some((paint) => paint.kind === "text");
    let fractionalSurface = null;
    if (scrollOnly && cacheable) {
      for (const surface of this.surfaces) {
        const offset = cropFromCache(surface.cache, paints, pixelRatio, this.height);
        if (offset === null) continue;
        const sourceTop = Math.round(offset);
        if (Math.abs(sourceTop - offset) < 0.00001) {
          this.surface = surface;
          return { surface, sourceTop, hasText, upload: false };
        }
        fractionalSurface = surface;
      }
    }
    if (!allowRaster) return null;
    // With a fractional DPR, consecutive scroll offsets can alternate between
    // texel alignments. Keep one extra raster only when that actually happens.
    if (fractionalSurface) {
      const index = 1 - fractionalSurface.index;
      this.surface = this.surfaces[index] ??= createSurface(index, this.readForContrast);
    }

    const margin = cacheable ? this.paddingLimit : 0;
    // Bias the existing space toward the arriving content during document scroll.
    const padding = margin - direction * Math.floor(margin / 2);
    const height = this.height + 2 * margin;
    const { sceneCanvas, maskCanvas, scene, mask } = this.surface;
    if (sceneCanvas.width !== this.width || sceneCanvas.height !== height) {
      sceneCanvas.width = this.width;
      sceneCanvas.height = height;
    }
    if (hasText && (maskCanvas.width !== this.width || maskCanvas.height !== height)) {
      maskCanvas.width = this.width;
      maskCanvas.height = height;
    }

    scene.save();
    scene.setTransform(pixelRatio, 0, 0, pixelRatio, 0, padding);
    const padCss = padding / pixelRatio;
    scene.clearRect(0, -padCss, this.width / pixelRatio, height / pixelRatio);
    scene.fillStyle = typeof this.background === "function"
      ? this.background(scene, viewport)
      : this.background;
    scene.fillRect(0, -padCss, viewport.width, viewport.height + 2 * margin / pixelRatio);
    if (hasText) {
      mask.save();
      mask.setTransform(pixelRatio, 0, 0, pixelRatio, 0, padding);
      mask.clearRect(0, -padCss, this.width / pixelRatio, height / pixelRatio);
    }
    for (const paint of paints) {
      const { x, y, width, height: h, radius, kind } = paint;
      scene.globalAlpha = paint.alpha;
      if (kind === "fill") {
        roundedPath(scene, x, y, width, h, radius);
        scene.fillStyle = paint.color;
        scene.fill();
      } else if (kind === "border") {
        const line = paint.lineWidth;
        roundedPath(scene, x + line / 2, y + line / 2,
          Math.max(0, width - line), Math.max(0, h - line), radius);
        scene.strokeStyle = paint.color;
        scene.lineWidth = line;
        scene.stroke();
      } else if (kind === "text") {
        paintText(scene, paint, y, paint.color);
        mask.globalAlpha = paint.alpha;
        paintText(mask, paint, y, "#fff");
      } else {
        paintImage(scene, paint, y);
      }
    }
    scene.restore();
    if (hasText) mask.restore();
    this.surface.cache = cacheable ? { padding, height, paints } : null;
    return { surface: this.surface, sourceTop: padding, hasText, upload: true };
  }

  dispose() {
    this.invalidate();
    for (const { sceneCanvas, maskCanvas } of this.surfaces) {
      sceneCanvas.width = sceneCanvas.height = 1;
      maskCanvas.width = maskCanvas.height = 1;
    }
  }

  canDrawImage(image, source) {
    if (!source) return false;
    try {
      const url = new URL(source, document.baseURI);
      return url.origin === window.location.origin ||
        (this.allowCrossOriginImages && image.crossOrigin === "anonymous");
    } catch {
      return false;
    }
  }

  getLines(node, text, whole, font, spacing) {
    const range = this.textRange;
    const fragments = Array.from(range.getClientRects(), (r) => [
      r.left - whole.left, r.top - whole.top, r.width, r.height,
    ]).flat();
    const cached = this.textLayouts.get(node);
    if (cached && cached.text === text && cached.font === font && cached.spacing === spacing &&
        fragments.length === cached.fragments.length &&
        fragments.every((value, i) => value === cached.fragments[i])) return cached.lines;

    const lines = [];
    if (fragments.length === 4 && text === text.trim() && !/[^\S ]| {2}/u.test(text)) {
      lines.push({ top: 0, bottom: whole.height, left: 0, text });
    } else {
      for (let i = 0; i < text.length; i++) {
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        const rect = range.getBoundingClientRect();
        if (!rect.width && !rect.height) continue;
        const top = rect.top - whole.top;
        const bottom = rect.bottom - whole.top;
        const left = rect.left - whole.left;
        let line = lines.find((item) => Math.abs(item.top - top) < 2);
        if (!line) {
          line = { top, bottom, left, text: "" };
          lines.push(line);
        }
        line.left = Math.min(line.left, left);
        line.bottom = Math.max(line.bottom, bottom);
        line.text += text[i];
      }
    }
    this.textLayouts.set(node, { text, font, spacing, fragments, lines });
    return lines;
  }

  collectText(node, viewport, style, alpha, paints) {
    const text = node.nodeValue || "";
    if (!text.trim()) return;
    this.textRange.selectNodeContents(node);
    const whole = this.textRange.getBoundingClientRect();
    if (!whole.width || !whole.height || !intersects(whole, viewport)) return;

    const font = [style.fontStyle, style.fontVariant, style.fontWeight, style.fontSize, style.fontFamily].join(" ");
    const fontSize = Number.parseFloat(style.fontSize) || 16;
    const spacing = style.letterSpacing;
    for (const line of this.getLines(node, text, whole, font, spacing)) {
      paints.push({
        kind: "text", text: line.text, font, spacing, color: style.color, alpha,
        x: whole.left - viewport.left + line.left,
        y: whole.top - viewport.top + line.bottom - Math.max(0, (line.bottom - line.top - fontSize) * 0.2),
      });
    }
  }

  collect(node, viewport, parentAlpha, paints) {
    if (!(node instanceof Element) || node === this.glassCanvas || this.ignoredElements.has(node) ||
        node.matches("[data-liquid-glass-canvas], [data-liquid-glass-ignore]")) return;
    const rect = node.getBoundingClientRect();
    if (!intersects(rect, viewport)) return;
    const style = getComputedStyle(node);
    const opacity = Number.parseFloat(style.opacity);
    if (style.display === "none" || style.visibility === "hidden" || opacity === 0) return;

    const box = {
      x: rect.left - viewport.left, y: rect.top - viewport.top,
      width: rect.width, height: rect.height,
      radius: Number.parseFloat(style.borderTopLeftRadius) || 0,
      alpha: Number.isFinite(opacity) ? parentAlpha * opacity : parentAlpha,
    };
    if (!isTransparent(style.backgroundColor)) {
      paints.push({ kind: "fill", ...box, color: style.backgroundColor });
    }
    const lineWidth = Number.parseFloat(style.borderTopWidth) || 0;
    if (lineWidth > 0 && !isTransparent(style.borderTopColor)) {
      paints.push({ kind: "border", ...box, color: style.borderTopColor, lineWidth });
    }
    if (node instanceof HTMLImageElement) {
      const url = node.currentSrc || node.src;
      if (node.complete && node.naturalWidth && node.naturalHeight && this.canDrawImage(node, url)) {
        paints.push({ kind: "image", ...box, source: node, url, sourceWidth: node.naturalWidth,
          sourceHeight: node.naturalHeight, fit: style.objectFit });
      }
    } else if (node instanceof HTMLCanvasElement) {
      if (node.width && node.height) {
        paints.push({ kind: "canvas", ...box, source: node, sourceWidth: node.width, sourceHeight: node.height });
      }
    } else {
      for (const child of node.childNodes) {
        if (child.nodeType === Node.TEXT_NODE) this.collectText(child, viewport, style, box.alpha, paints);
        else this.collect(child, viewport, box.alpha, paints);
      }
    }
  }
}
